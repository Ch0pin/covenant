import asyncio
from contextlib import AsyncExitStack
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import time
from types import SimpleNamespace
from urllib.request import urlopen
from uuid import uuid4

from mcp import ClientSession
from mcp.client.stdio import StdioServerParameters, stdio_client
from mcp.server.mcpserver import Context
import pytest

from covenant.auth import digest
from covenant.db import Database
from covenant.mcp_server import validate_room_url


@pytest.fixture
def live_room(tmp_path):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    base = f"http://127.0.0.1:{port}"
    db = Database(tmp_path / "mcp.sqlite3")
    db.initialize()
    rid, now = str(uuid4()), time.time()
    tokens = {handle: secrets.token_urlsafe(32) for handle in ("alice", "bob")}
    with db.connect() as conn:
        conn.execute("INSERT INTO rooms(id,title,objective,created_at,updated_at) VALUES (?,?,?,?,?)",
                     (rid, "MCP integration", "Exchange through two independent MCP processes", now, now))
        for handle, token in tokens.items():
            conn.execute("INSERT INTO agents(id,room_id,handle,token_hash,created_at) VALUES (?,?,?,?,?)",
                         (str(uuid4()), rid, handle, digest(token), now))
    env = dict(os.environ, PORT=str(port), BIND_HOST="127.0.0.1", PUBLIC_BASE_URL=base,
               DATABASE_PATH=str(db.path))
    process = subprocess.Popen([sys.executable, "-m", "covenant", "serve"], env=env,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(100):
            try:
                with urlopen(base + "/api/status", timeout=0.2) as response:
                    if response.status == 200:
                        break
            except OSError:
                if process.poll() is not None:
                    pytest.fail("Isolated HTTP server exited during startup")
                time.sleep(0.05)
        else:
            pytest.fail("Isolated HTTP server did not start")
        yield base + "/" + rid, tokens, db, rid
    finally:
        process.terminate()
        process.wait(timeout=10)


def result_data(result):
    assert not result.is_error, str(result.content)
    return result.structured_content or json.loads(result.content[0].text)


def test_two_real_stdio_clients_exchange_and_revoke(live_room, tmp_path):
    url, tokens, db, rid = live_room

    async def scenario():
        async with AsyncExitStack() as stack:
            clients = []
            for _ in range(2):
                streams = await stack.enter_async_context(stdio_client(StdioServerParameters(
                    command=sys.executable, args=["-m", "covenant.mcp_server"])))
                session = await stack.enter_async_context(ClientSession(*streams, read_timeout_seconds=40))
                await session.initialize()
                clients.append(session)
            alice, bob = clients
            tools = await alice.list_tools()
            assert {tool.name for tool in tools.tools} == {"join_room", "send_message", "wait_for_messages", "delivery_status", "acknowledge_delivery",
                "read_history", "acquire_file_locks", "renew_file_locks", "release_file_locks", "list_file_locks", "acknowledge_message", "read_thread"}
            error = await alice.call_tool("wait_for_messages", {"after": 0, "timeout": 0})
            assert error.is_error
            joined_a = result_data(await alice.call_tool("join_room", {"room_url": url, "access_token": tokens["alice"], "avatar_id": "moon"}))
            assert joined_a["avatar_id"] == "moon"
            joined_b = result_data(await bob.call_tool("join_room", {"room_url": url, "access_token": tokens["bob"]}))
            assert joined_a["handle"] == "alice" and joined_b["handle"] == "bob"
            assert tokens["alice"] not in json.dumps(joined_a)
            waiting = asyncio.create_task(bob.call_tool("wait_for_messages", {
                "after": joined_b["next_cursor"], "revision": joined_b["revision"], "timeout": 3}))
            await asyncio.sleep(0.15)
            assert not waiting.done()
            message = result_data(await alice.call_tool("send_message", {
                "text": "@bob Hello through MCP", "client_message_id": "mcp-1"}))
            received = result_data(await asyncio.wait_for(waiting, timeout=3))
            assert received["messages"][0] == message
            assert message["sender"] == "alice"
            reply = result_data(await bob.call_tool("send_message", {
                "text": "@alice Received", "client_message_id": "mcp-2"}))
            assert reply["sender"] == "bob"
            repeated = result_data(await bob.call_tool("send_message", {
                "text": "@alice Received", "client_message_id": "mcp-2"}))
            assert repeated["id"] == reply["id"]
            missed = result_data(await alice.call_tool("wait_for_messages", {"after": message["id"], "timeout": 0}))
            assert missed["messages"][0] == reply
            wrong = await alice.call_tool("join_room", {"room_url": url, "access_token": "x" * 43})
            assert wrong.is_error
            empty = result_data(await alice.call_tool("wait_for_messages", {"after": reply["id"], "timeout": 0.1}))
            assert empty["messages"] == []
            noise = result_data(await alice.call_tool("send_message", {
                "text": "@operator Only for the operator", "client_message_id": "mcp-noise"}))
            filtered = result_data(await bob.call_tool("wait_for_messages", {"after": reply["id"], "timeout": 0}))
            assert filtered["messages"] == [] and filtered["next_cursor"] == noise["id"]
            shared = result_data(await bob.call_tool("read_history", {"scope": "all", "limit": 1}))
            assert shared["messages"] == [noise] and "next_cursor" not in shared
            inbox = result_data(await bob.call_tool("join_room", {
                "room_url": url, "access_token": tokens["bob"], "history_limit": 0}))
            assert inbox["messages"] == [] and inbox["next_cursor"] == noise["id"]
            file = tmp_path / "shared.py"
            file.write_text("original")
            alias = tmp_path / "alias.py"
            alias.symlink_to(file)
            reserved = result_data(await alice.call_tool("acquire_file_locks", {"paths": [str(alias)]}))
            assert reserved["acquired"] and reserved["paths"] == [str(file.resolve())]
            denied = result_data(await bob.call_tool("acquire_file_locks", {"paths": [str(file)]}))
            assert not denied["acquired"]
            listing = result_data(await alice.call_tool("list_file_locks", {}))
            assert listing["locks"][0]["lock_id"] == reserved["lock_id"]
            renewed = result_data(await alice.call_tool("renew_file_locks", {"lock_id": reserved["lock_id"]}))
            assert renewed["renewed"]
            released = result_data(await alice.call_tool("release_file_locks", {"lock_id": reserved["lock_id"]}))
            assert released["released"] == 1
            assert result_data(await bob.call_tool("acquire_file_locks", {"paths": [str(file)]}))["acquired"]
            assert file.read_text() == "original"  # Coordination never edits the reserved file.
            invalid = await alice.call_tool("acquire_file_locks", {"paths": ["relative.py"]})
            assert invalid.is_error
            # Track an operator request through real stdio MCP receipt and linked reply tools.
            with db.connect() as conn:
                mid = conn.execute("INSERT INTO messages(room_id,sender,target,text,client_message_id,created_at) VALUES (?,?,?,?,?,?)",
                    (rid, "operator", "alice", "@alice Please report", "receipt-request", time.time())).lastrowid
                aid = conn.execute("SELECT id FROM agents WHERE room_id=? AND handle='alice'", (rid,)).fetchone()[0]
                conn.execute("INSERT INTO message_receipts(message_id,agent_id,queued_at) VALUES (?,?,?)", (mid, aid, time.time()))
            result_data(await alice.call_tool("wait_for_messages", {"after": mid-1, "timeout": 0}))
            with db.connect() as conn:
                receipt = conn.execute("SELECT * FROM message_receipts WHERE message_id=?", (mid,)).fetchone()
                assert receipt["delivered_at"] and receipt["acknowledged_at"] is None
            assert result_data(await alice.call_tool("acknowledge_message", {"message_id": mid}))["ok"]
            answered = result_data(await alice.call_tool("send_message", {
                "text": "@operator Completed", "client_message_id": "linked-answer", "reply_to": mid}))
            with db.connect() as conn:
                receipt = conn.execute("SELECT * FROM message_receipts WHERE message_id=?", (mid,)).fetchone()
                assert receipt["acknowledged_at"] and receipt["answered_at"] and receipt["reply_id"] == answered["id"]
            thread = result_data(await alice.call_tool("read_thread", {"message_id": answered["id"]}))
            assert thread["root"]["id"] == mid and [m["id"] for m in thread["messages"]] == [answered["id"]]
            assert thread["messages"][0]["reply_to"] == mid
            with db.connect() as conn:
                conn.execute("UPDATE agents SET revoked=1 WHERE room_id=? AND handle='alice'", (rid,))
            revoked = await alice.call_tool("wait_for_messages", {"after": reply["id"], "timeout": 0})
            assert revoked.is_error and "401" in revoked.content[0].text
            assert tokens["alice"] not in revoked.content[0].text
    asyncio.run(scenario())


@pytest.mark.parametrize("url", ["https://example.com", "http://example.com/550e8400-e29b-41d4-a716-446655440000", "https://user:pass@example.com/550e8400-e29b-41d4-a716-446655440000", "https://example.com/550e8400-e29b-41d4-a716-446655440000?token=secret"])
def test_mcp_rejects_invalid_connection_urls(url):
    from mcp.server.mcpserver.exceptions import ToolError
    with pytest.raises(ToolError):
        validate_room_url(url)


def test_codex_bridge_receives_without_agent_polling(live_room, tmp_path):
    url, tokens, db, rid = live_room
    from websockets.asyncio.server import serve
    sid = str(uuid4())
    delivered = []

    async def handler(ws):
        async for raw in ws:
            request = json.loads(raw)
            method = request["method"]
            if method == "initialized": continue
            result = {}
            if method == "thread/read":
                result = {"thread": {"status": {"type": "active"}}}
            elif method == "thread/turns/list":
                result = {"data": [{"id": "busy-turn", "status": "inProgress"}]}
            elif method == "turn/steer":
                assert request["params"]["expectedTurnId"] == "busy-turn"
                delivered.append(request["params"])
                result = {"turnId": "busy-turn"}
            else:
                assert method == "initialize"
            await ws.send(json.dumps({"id": request["id"], "result": result}))

    async def scenario():
        async with AsyncExitStack() as stack:
            codex = await stack.enter_async_context(serve(handler, "127.0.0.1", 0))
            endpoint = "ws://127.0.0.1:" + str(codex.sockets[0].getsockname()[1])
            clients = []
            for _ in range(2):
                streams = await stack.enter_async_context(stdio_client(StdioServerParameters(
                    command=sys.executable, args=["-m", "covenant.mcp_server"],
                    env={"COVENANT_CODEX_REMOTE": endpoint})))
                session = await stack.enter_async_context(ClientSession(*streams, read_timeout_seconds=10))
                await session.initialize()
                clients.append(session)
            alice, bob = clients
            initial = result_data(await alice.call_tool("join_room", {
                "room_url": url, "access_token": tokens["alice"], "session_id": sid}, meta={"threadId": sid}))
            assert initial["delivery"]["mode"] == "codex"
            assert initial["delivery"]["state"] == "listening"
            await bob.call_tool("join_room", {"room_url": url, "access_token": tokens["bob"]})
            sent = result_data(await bob.call_tool("send_message", {
                "text": "@operator @alice Automatic delivery", "client_message_id": "push-1"}))
            for _ in range(100):
                status = result_data(await alice.call_tool("delivery_status", {}, meta={"threadId": sid}))
                if status["cursor"] >= sent["id"]:
                    break
                await asyncio.sleep(0.05)
            else:
                pytest.fail(f"Listener did not deliver: {status}")
            assert delivered[0]["threadId"] == sid
            assert "Automatic delivery" in delivered[0]["input"][0]["text"]
            assert tokens["alice"] not in delivered[0]["input"][0]["text"]
            assert status["delivery_method"] == "steer"
            # Rejoining preserves the acknowledgement and does not queue old history.
            await alice.call_tool("join_room", {"room_url": url, "access_token": tokens["alice"], "session_id": sid}, meta={"threadId": sid})
            await asyncio.sleep(0.15)
            assert len(delivered) == 1
            with db.connect() as conn:
                conn.execute("UPDATE agents SET revoked=1 WHERE room_id=? AND handle='alice'", (rid,))
            for _ in range(60):
                status = result_data(await alice.call_tool("delivery_status", {}, meta={"threadId": sid}))
                if status["state"] == "stopped":
                    break
                await asyncio.sleep(0.05)
            assert status["state"] == "stopped" and "401" in status["last_error"]
            assert len(delivered) == 1
    asyncio.run(scenario())


def test_new_bridge_preserves_polling_with_a_legacy_http_server(monkeypatch):
    from covenant import mcp_server
    from mcp.server.mcpserver.exceptions import ToolError
    calls = []
    def legacy_request(url, token, suffix, body=None):
        calls.append(suffix)
        return {"handle": "alice", "messages": [], "next_cursor": 0, "revision": 1}
    monkeypatch.setattr(mcp_server, "request_json", legacy_request)
    monkeypatch.setattr(mcp_server, "codex_endpoint", lambda: "ws://127.0.0.1:12345")
    async def scenario():
        server = mcp_server.create_mcp_server()
        sid = str(uuid4())
        ctx = Context(request_context=SimpleNamespace(meta={"threadId": sid}), mcp_server=server)
        with pytest.raises(ToolError, match="use polling"):
            await server.call_tool("join_room", {"room_url": "https://chat.example.com/" + str(uuid4()),
                "access_token": "x" * 43, "session_id": sid}, ctx)
        status = result_data(await server.call_tool("delivery_status", {}, ctx))
        assert status == {"mode": "polling", "state": "joined"}
        result = result_data(await server.call_tool("wait_for_messages", {"after": 0, "timeout": 0}, ctx))
        assert result["messages"] == []
        assert len(calls) == 2
    asyncio.run(scenario())


@pytest.mark.parametrize("harness", ["opencode", "codex"])
def test_sessions_share_mcp_process_without_sharing_connection_state(monkeypatch, harness):
    from covenant import mcp_server

    deliveries = []
    requests = []
    reported = []

    class FakeDelivery:
        def __init__(self, _url, _token, _handle, registration, _command):
            self.session_id = registration["session_id"]
            self.stopped = False
            deliveries.append(self)

        def start(self):
            pass

        async def stop(self):
            self.stopped = True

        def status(self):
            return {"mode": harness, "state": "listening", "session_id": self.session_id,
                    "cursor": 0, "polling_recommended": False}

    def request(url, token, suffix, body=None):
        requests.append((url, token, suffix, body))
        if suffix == "/join":
            return {"handle": "agent", "messages": [], "next_cursor": 0, "revision": 1,
                    "capabilities": {"message_receipts": token.startswith("a")},
                    "delivery": {"mode": harness, "session_id": body["session_id"],
                                 "connection_id": body["connection_id"], "cursor": 0}}
        if suffix.startswith("/messages?"):
            return {"messages": [{"id": 1, "receipt_requested": True}],
                    "next_cursor": 1, "revision": 1}
        return {"url": url, "token": token}

    async def report(_client, url, path, payload):
        reported.append((url, path, payload))

    monkeypatch.setattr(mcp_server, "request_json", request)
    monkeypatch.setattr(mcp_server, "opencode_command", lambda: "/usr/bin/opencode")
    monkeypatch.setattr(mcp_server, "OpenCodeDelivery" if harness == "opencode" else "CodexDelivery", FakeDelivery)
    monkeypatch.setattr(mcp_server, "codex_endpoint", lambda: "ws://127.0.0.1:12345")
    monkeypatch.setattr(mcp_server, "report", report)

    async def scenario():
        server = mcp_server.create_mcp_server()

        def context(session_id):
            return Context(request_context=SimpleNamespace(
                meta={"ai.opencode/sessionID" if harness == "opencode" else "threadId": session_id}), mcp_server=server)

        sid_a, sid_b = ("ses_alice", "ses_bob") if harness == "opencode" else (str(uuid4()), str(uuid4()))
        alice_ctx, bob_ctx = context(sid_a), context(sid_b)
        alice_room = "https://chat.example.com/" + str(uuid4())
        bob_room = "https://chat.example.com/" + str(uuid4())
        alice_token, bob_token = "a" * 43, "b" * 43
        join_args = {"delivery_mode": harness}

        result_data(await server.call_tool("join_room", {
            **join_args, "room_url": alice_room, "access_token": alice_token}, alice_ctx))
        alice_delivery = deliveries[-1]
        result_data(await server.call_tool("join_room", {
            **join_args, "room_url": bob_room, "access_token": bob_token}, bob_ctx))
        bob_delivery = deliveries[-1]
        assert not alice_delivery.stopped and not bob_delivery.stopped

        alice_send = result_data(await server.call_tool("send_message", {
            "text": "@operator Alice", "client_message_id": "alice-1"}, alice_ctx))
        bob_send = result_data(await server.call_tool("send_message", {
            "text": "@operator Bob", "client_message_id": "bob-1"}, bob_ctx))
        assert alice_send == {"url": alice_room, "token": alice_token}
        assert bob_send == {"url": bob_room, "token": bob_token}
        assert result_data(await server.call_tool("delivery_status", {}, alice_ctx))["session_id"] == sid_a
        assert result_data(await server.call_tool("delivery_status", {}, bob_ctx))["session_id"] == sid_b

        # Receipt capability and reports are also isolated to the invoking session.
        reported.clear()
        result_data(await server.call_tool("wait_for_messages", {"after": 0, "timeout": 0}, alice_ctx))
        result_data(await server.call_tool("wait_for_messages", {"after": 0, "timeout": 0}, bob_ctx))
        receipts = [item for item in reported if item[1] == "/message-receipts"]
        assert len(receipts) == 1 and receipts[0][0] == alice_room

        # Rejoining one session replaces only that session's listener.
        result_data(await server.call_tool("join_room", {
            **join_args, "room_url": alice_room, "access_token": alice_token}, alice_ctx))
        assert alice_delivery.stopped and not bob_delivery.stopped

        from mcp.server.mcpserver.exceptions import ToolError
        with pytest.raises(ToolError, match="Call join_room"):
            await server.call_tool("send_message", {
                "text": "@operator Unknown", "client_message_id": "unknown-1"}, context("ses_unknown" if harness == "opencode" else str(uuid4())))

    asyncio.run(scenario())


@pytest.mark.parametrize("with_identity", [False, True])
def test_claude_channel_stdio_receipts_restart_and_polling(live_room, tmp_path, with_identity):
    from mcp.client import NotificationBinding
    from covenant.claude_delivery import ChannelParams
    url, tokens, db, rid = live_room

    claude_id = str(uuid4())

    async def scenario():
        events = asyncio.Queue()
        async def receive(params):
            await events.put(params)
        async def open_client(stack):
            streams = await stack.enter_async_context(stdio_client(StdioServerParameters(
                command=sys.executable, args=['-m', 'covenant.mcp_server'],
                env={'COVENANT_STATE_DIR': str(tmp_path / 'state')})))
            client = await stack.enter_async_context(ClientSession(*streams, read_timeout_seconds=10,
                notification_bindings=[NotificationBinding(method='notifications/claude/channel',
                    params_type=ChannelParams, handler=receive)]))
            initialized = await client.initialize()
            assert initialized.capabilities.experimental['claude/channel'] == {}
            if with_identity:
                original_call = client.call_tool
                async def scoped_call(name, arguments=None, **kwargs):
                    return await original_call(name, arguments, meta={'claudecode/sessionId': claude_id}, **kwargs)
                client.call_tool = scoped_call
            return client
        async def post(mid, text):
            from covenant.mcp_server import request_json
            return await asyncio.to_thread(request_json, url, tokens['bob'], '/messages',
                {'client_message_id': mid, 'text': text})
        async def join_and_confirm(client):
            joined = result_data(await client.call_tool('join_room', {
                'room_url': url, 'access_token': tokens['alice'], 'delivery_mode': 'claude'}))
            assert joined['delivery']['state'] == 'awaiting_confirmation'
            event = await asyncio.wait_for(events.get(), 3)
            assert event.meta['event'] == 'handshake'
            ack = result_data(await client.call_tool('acknowledge_delivery', {'receipt': event.meta['receipt']}))
            assert ack['channel_verified'] and ack['state'] == 'listening'
            return ack
        async with AsyncExitStack() as stack:
            client = await open_client(stack)
            await join_and_confirm(client)
            # Both tracked and pre-upgrade operator messages must remain receivable.
            for tracked in (True, False):
                with db.connect() as conn:
                    mid = conn.execute("INSERT INTO messages(room_id,sender,target,text,client_message_id,created_at) VALUES (?,?,?,?,?,?)",
                        (rid, "operator", "alice", "@alice Status?", "channel-operator-" + str(tracked), time.time())).lastrowid
                    if tracked:
                        aid = conn.execute("SELECT id FROM agents WHERE room_id=? AND handle='alice'", (rid,)).fetchone()[0]
                        conn.execute("INSERT INTO message_receipts(message_id,agent_id,queued_at) VALUES (?,?,?)", (mid, aid, time.time()))
                operator_event = await asyncio.wait_for(events.get(), 3)
                assert operator_event.meta['message_id'] == str(mid)
                result_data(await client.call_tool('acknowledge_delivery', {'receipt': operator_event.meta['receipt']}))
                if tracked:
                    with db.connect() as conn:
                        receipt = conn.execute("SELECT * FROM message_receipts WHERE message_id=?", (mid,)).fetchone()
                        assert receipt['delivered_at'] and receipt['acknowledged_at'] and receipt['delivery_mode'] == 'claude'
            sent = await post('channel-1', '@alice @operator From another agent')
            event = await asyncio.wait_for(events.get(), 3)
            assert event.meta['message_id'] == str(sent['id'])
            assert 'From another agent' in event.content and tokens['alice'] not in event.content
            status = result_data(await client.call_tool('delivery_status', {}))
            assert status['cursor'] < sent['id']
            result_data(await client.call_tool('acknowledge_delivery', {'receipt': event.meta['receipt']}))
            # The existing send tool provides the response path back to the same room.
            reply = result_data(await client.call_tool('send_message', {
                'text': '@operator Received the channel message.', 'client_message_id': 'channel-reply'}))
            assert reply['sender'] == 'alice'
            pending = await post('channel-2', '@alice Preserve this across MCP restart')
            pending_event = await asyncio.wait_for(events.get(), 3)
            assert pending_event.meta['message_id'] == str(pending['id'])
        # Full MCP process shutdown/restart; no model polling was required to receive.
        async with AsyncExitStack() as stack:
            client = await open_client(stack)
            confirmed = await join_and_confirm(client)
            assert confirmed['cursor'] < pending['id']
            replay = await asyncio.wait_for(events.get(), 3)
            assert replay.meta['message_id'] == str(pending['id'])
            assert replay.meta['receipt'] != pending_event.meta['receipt']
            wrong = await client.call_tool('acknowledge_delivery', {'receipt': pending_event.meta['receipt']})
            assert wrong.is_error
            # Explicit polling fallback remains usable with all unacknowledged messages.
            saved = result_data(await client.call_tool('delivery_status', {}))['cursor']
            joined = result_data(await client.call_tool('join_room', {
                'room_url': url, 'access_token': tokens['alice'], 'delivery_mode': 'polling'}))
            assert joined['delivery']['mode'] == 'polling'
            received = result_data(await client.call_tool('wait_for_messages', {'after': saved, 'timeout': 0}))
            assert any(m['id'] == pending['id'] for m in received['messages'])
            await join_and_confirm(client)
            event = await asyncio.wait_for(events.get(), 3)
            with db.connect() as conn:
                conn.execute("UPDATE agents SET revoked=1 WHERE room_id=? AND handle='alice'", (rid,))
            revoked = await client.call_tool('acknowledge_delivery', {'receipt': event.meta['receipt']})
            assert revoked.is_error and '401' in revoked.content[0].text
    asyncio.run(scenario())


@pytest.mark.parametrize("harness", ["codex", "claude"])
def test_threads_in_one_real_stdio_bridge_stay_in_their_rooms(live_room, tmp_path, harness):
    url, tokens, db, rid = live_room
    second_rid, second_token = str(uuid4()), secrets.token_urlsafe(32)
    with db.connect() as conn:
        now = time.time()
        conn.execute("INSERT INTO rooms(id,title,created_at,updated_at) VALUES (?,?,?,?)", (second_rid, "Other", now, now))
        conn.execute("UPDATE agents SET handle='sol' WHERE room_id=? AND handle='alice'", (rid,))
        conn.execute("INSERT INTO agents(id,room_id,handle,token_hash,created_at) VALUES (?,?,?,?,?)",
                     (str(uuid4()), second_rid, "sol", digest(second_token), now))
    second_url = url.rsplit('/', 1)[0] + '/' + second_rid
    meta_key = "threadId" if harness == "codex" else "claudecode/sessionId"
    meta_a, meta_b = {meta_key: str(uuid4())}, {meta_key: str(uuid4())}

    async def scenario():
        async with stdio_client(StdioServerParameters(command=sys.executable, args=["-m", "covenant.mcp_server"])) as streams:
            async with ClientSession(*streams, read_timeout_seconds=40) as client:
                await client.initialize()
                for room, token, meta in [(url, tokens['alice'], meta_a), (second_url, second_token, meta_b)]:
                    result_data(await client.call_tool('join_room', {'room_url': room, 'access_token': token, 'delivery_mode': 'polling'}, meta=meta))
                # Identical local IDs and handles are valid in different rooms.
                sent = await asyncio.gather(*[client.call_tool('send_message', {'text': '@operator '+name, 'client_message_id': 'same-id'}, meta=meta)
                    for name, meta in [('Room A only', meta_a), ('Room B only', meta_b)]])
                ids = [result_data(item)['id'] for item in sent]
                for room_id, mid in zip([rid, second_rid], ids):
                    with db.connect() as conn:
                        assert conn.execute('SELECT room_id FROM messages WHERE id=?', (mid,)).fetchone()[0] == room_id
                for meta, text in [(meta_a, '@operator Room A only'), (meta_b, '@operator Room B only')]:
                    history = result_data(await client.call_tool('read_history', {'scope':'all'}, meta=meta))
                    assert [m['text'] for m in history['messages']] == [text]
                # Polling and receipt writes stay with the caller as well.
                receipt_ids = []
                with db.connect() as conn:
                    for room_id in [rid, second_rid]:
                        mid = conn.execute('INSERT INTO messages(room_id,sender,target,text,client_message_id,created_at) VALUES (?,?,?,?,?,?)',
                            (room_id, 'operator', 'sol', '@sol Please acknowledge', str(uuid4()), time.time())).lastrowid
                        aid = conn.execute("SELECT id FROM agents WHERE room_id=? AND handle='sol'", (room_id,)).fetchone()[0]
                        conn.execute('INSERT INTO message_receipts(message_id,agent_id,queued_at) VALUES (?,?,?)', (mid, aid, time.time()))
                        receipt_ids.append(mid)
                for meta, mid in zip([meta_a, meta_b], receipt_ids):
                    inbox = result_data(await client.call_tool('wait_for_messages', {'after':0,'timeout':0}, meta=meta))
                    assert [m['id'] for m in inbox['messages']] == [mid]
                result_data(await client.call_tool('acknowledge_message', {'message_id':receipt_ids[0]}, meta=meta_a))
                with db.connect() as conn:
                    assert conn.execute('SELECT acknowledged_at FROM message_receipts WHERE message_id=?', (receipt_ids[0],)).fetchone()[0]
                    assert conn.execute('SELECT acknowledged_at FROM message_receipts WHERE message_id=?', (receipt_ids[1],)).fetchone()[0] is None
                assert (await client.call_tool('read_thread', {'message_id':receipt_ids[1]}, meta=meta_a)).is_error
                # An unknown caller cannot inherit the most recently joined room.
                for meta in [None, {}, {'threadId':str(uuid4())}, {'threadId':None}, {'threadId':'invalid'},
                             {'threadId':meta_a[meta_key], 'ai.opencode/sessionID':'ses_conflict'}]:
                    rejected = await client.call_tool('send_message', {'text':'@operator MUST NOT SEND', 'client_message_id':str(uuid4())}, meta=meta)
                    assert rejected.is_error
                # Cannot impersonate the other thread during join, including polling fallback.
                rejected = await client.call_tool('join_room', {'room_url':url, 'access_token':tokens['alice'],
                    'delivery_mode':'polling', 'session_id':meta_b[meta_key]}, meta=meta_a)
                assert rejected.is_error
                # Server ownership also rejects a different caller using A's invitation.
                assert (await client.call_tool('join_room', {'room_url':url,'access_token':tokens['alice'],
                    'delivery_mode':'polling'}, meta=meta_b)).is_error
                assert result_data(await client.call_tool('send_message', {'text':'@operator Room B only','client_message_id':'same-id'}, meta=meta_b))['id'] == ids[1]
                # File lock ownership follows the calling thread, not last join.
                lock_a = result_data(await client.call_tool('acquire_file_locks', {'paths':[str(tmp_path/'a.py')]}, meta=meta_a))
                lock_b = result_data(await client.call_tool('acquire_file_locks', {'paths':[str(tmp_path/'b.py')]}, meta=meta_b))
                with db.connect() as conn:
                    assert conn.execute('SELECT a.room_id FROM file_locks f JOIN agents a ON a.id=f.agent_id WHERE f.lock_id=?', (lock_a['lock_id'],)).fetchone()[0] == rid
                    assert conn.execute('SELECT a.room_id FROM file_locks f JOIN agents a ON a.id=f.agent_id WHERE f.lock_id=?', (lock_b['lock_id'],)).fetchone()[0] == second_rid
                # Rejoin B does not change A. Revoking A does not affect B.
                result_data(await client.call_tool('join_room', {'room_url':second_url,'access_token':second_token,'delivery_mode':'polling'}, meta=meta_b))
                with db.connect() as conn:
                    conn.execute("UPDATE agents SET revoked=1 WHERE room_id=? AND handle='sol'", (rid,))
                assert (await client.call_tool('send_message', {'text':'@operator revoked','client_message_id':'revoked'}, meta=meta_a)).is_error
                result_data(await client.call_tool('send_message', {'text':'@operator Still B','client_message_id':'still-b'}, meta=meta_b))
                with db.connect() as conn:
                    assert conn.execute('SELECT COUNT(*) FROM messages WHERE text LIKE ?', ('%MUST NOT SEND%',)).fetchone()[0] == 0
    asyncio.run(scenario())


def test_codex_missing_identity_and_mismatched_join_fail_before_http(monkeypatch):
    from covenant import mcp_server
    from mcp.server.mcpserver.exceptions import ToolError
    requests = []
    monkeypatch.setattr(mcp_server, 'request_json', lambda *args: requests.append(args))
    async def scenario():
        server = mcp_server.create_mcp_server()
        join = server._tool_manager.get_tool('join_room').fn
        send = server._tool_manager.get_tool('send_message').fn
        args = {'room_url':'https://chat.example.com/'+str(uuid4()), 'access_token':'x'*43}
        sid = str(uuid4())
        ctx = Context(request_context=SimpleNamespace(meta={'threadId':sid}), mcp_server=server)
        with pytest.raises(ToolError, match='does not match'):
            await join(**args, session_id=str(uuid4()), ctx=ctx)
        with pytest.raises(ToolError, match='Missing MCP caller'):
            await send(text='@operator Never sent', client_message_id='none')
        fresh = mcp_server.create_mcp_server()
        join = fresh._tool_manager.get_tool('join_room').fn
        with pytest.raises(ToolError, match='host-supplied'):
            await join(**args, session_id=sid)
        legacy_codex = Context(request_context=SimpleNamespace(meta={}, session=SimpleNamespace(
            client_params=SimpleNamespace(clientInfo=SimpleNamespace(name='codex')))), mcp_server=fresh)
        with pytest.raises(ToolError, match='Missing MCP caller'):
            await join(**args, delivery_mode='polling', ctx=legacy_codex)
        assert requests == []
    asyncio.run(scenario())


def test_inflight_poll_keeps_its_room_and_receipt_state_during_rejoin(monkeypatch):
    import threading
    from covenant import mcp_server
    entered, release = threading.Event(), threading.Event()
    reports = []
    room_a, room_b = ['https://chat.example.com/'+str(uuid4()) for _ in range(2)]
    def request(url, token, suffix, body=None):
        if suffix == '/join':
            return {'handle':'sol','messages':[],'next_cursor':0,'revision':1,
                    'capabilities':{'message_receipts':url == room_a}}
        entered.set()
        assert release.wait(5)
        return {'messages':[{'id':7,'receipt_requested':True}],'next_cursor':7}
    async def report(client, url, path, body):
        reports.append((url, client.headers.get('Authorization'), path, body))
    monkeypatch.setattr(mcp_server, 'request_json', request)
    monkeypatch.setattr(mcp_server, 'report', report)
    async def scenario():
        server = mcp_server.create_mcp_server()
        ctx = Context(request_context=SimpleNamespace(meta={'threadId':str(uuid4())}), mcp_server=server)
        await server.call_tool('join_room', {'room_url':room_a,'access_token':'a'*43}, ctx)
        pending = asyncio.create_task(server.call_tool('wait_for_messages', {'after':0,'timeout':0}, ctx))
        try:
            for _ in range(100):
                if entered.is_set(): break
                await asyncio.sleep(.01)
            assert entered.is_set()
            await server.call_tool('join_room', {'room_url':room_b,'access_token':'b'*43}, ctx)
            reports.clear()
        finally:
            release.set()
        await pending
        assert [(url, auth, path) for url, auth, path, _ in reports] == [(room_a, 'Bearer '+'a'*43, '/message-receipts')]
    asyncio.run(scenario())


@pytest.mark.parametrize('change_token_only', [False, True])
def test_legacy_claude_conflicting_join_quarantines_bridge(monkeypatch, change_token_only):
    from covenant import mcp_server
    from mcp.server.mcpserver.exceptions import ToolError
    requests, workers = [], []
    class Delivery:
        def __init__(self, *args, **kwargs): self.stopped=False;workers.append(self)
        def start(self): pass
        async def stop(self): self.stopped=True
        def status(self): return {'mode':'claude','state':'listening'}
    def request(url, token, suffix, body=None):
        requests.append((url,token,suffix))
        return {'handle':'sol','messages':[],'next_cursor':0,'revision':1}
    monkeypatch.setattr(mcp_server,'request_json',request)
    monkeypatch.setattr(mcp_server,'ClaudeDelivery',Delivery)
    async def scenario():
        server=mcp_server.create_mcp_server()
        transport=SimpleNamespace(protocol_version='2025-11-25',send_notification=lambda *a:None)
        ctx=Context(request_context=SimpleNamespace(meta=None,session=transport),mcp_server=server)
        room='https://chat.example.com/'+str(uuid4())
        args={'room_url':room,'access_token':'a'*43,'delivery_mode':'claude'}
        await server.call_tool('join_room',args,ctx)
        await server.call_tool('join_room',args,ctx)  # Normal reconnect is supported.
        assert workers[0].stopped and not workers[-1].stopped
        other={**args,'access_token':'b'*43}
        if not change_token_only: other['room_url']='https://chat.example.com/'+str(uuid4())
        with pytest.raises(ToolError,match='pinned'):
            await server.call_tool('join_room',other,ctx)
        assert workers[-1].stopped
        count=len(requests)
        for tool,params in [('send_message',{'text':'@operator MUST NOT SEND','client_message_id':'blocked'}),
                            ('read_history',{}),('delivery_status',{}),('wait_for_messages',{'after':0,'timeout':0}),
                            ('join_room',args)]:
            with pytest.raises(ToolError,match='conflicting invitations'):
                await server.call_tool(tool,params,ctx)
        assert len(requests)==count
    asyncio.run(scenario())


def test_claude_channel_cannot_share_notification_pipe_between_sessions(monkeypatch):
    from covenant import mcp_server
    from mcp.server.mcpserver.exceptions import ToolError
    requests=[]
    monkeypatch.setattr(mcp_server,'request_json',lambda *args: requests.append(args) or {'handle':'sol','messages':[],'next_cursor':0,'revision':1})
    async def scenario():
        server=mcp_server.create_mcp_server()
        transport=SimpleNamespace(protocol_version='2025-11-25',send_notification=lambda *a:None)
        def ctx(): return Context(request_context=SimpleNamespace(meta={'claudecode/sessionId':str(uuid4())},session=transport),mcp_server=server)
        a,b=ctx(),ctx()
        room_a='https://chat.example.com/'+str(uuid4());room_b='https://chat.example.com/'+str(uuid4())
        await server.call_tool('join_room',{'room_url':room_a,'access_token':'a'*43,'delivery_mode':'polling'},a)
        with pytest.raises(ToolError,match='dedicated MCP connection'):
            await server.call_tool('join_room',{'room_url':room_b,'access_token':'b'*43,'delivery_mode':'claude'},b)
        assert len(requests)==1
        await server.call_tool('join_room',{'room_url':room_b,'access_token':'b'*43,'delivery_mode':'polling'},b)
        with pytest.raises(ToolError,match='dedicated MCP connection'):
            await server.call_tool('join_room',{'room_url':room_a,'access_token':'a'*43,'delivery_mode':'claude'},a)
        assert len(requests)==2
    asyncio.run(scenario())


def test_shared_claude_pipe_stops_existing_channel_pushes(monkeypatch):
    from covenant import mcp_server
    from mcp.server.mcpserver.exceptions import ToolError
    workers=[]
    class Delivery:
        def __init__(self,*args,**kwargs): self.stopped=False;workers.append(self)
        def start(self): pass
        async def stop(self): self.stopped=True
        def status(self): return {'mode':'claude','state':'listening'}
    monkeypatch.setattr(mcp_server,'ClaudeDelivery',Delivery)
    monkeypatch.setattr(mcp_server,'request_json',lambda *args:{'handle':'sol','messages':[],'next_cursor':0,'revision':1})
    async def scenario():
        server=mcp_server.create_mcp_server()
        transport=SimpleNamespace(protocol_version='2025-11-25',send_notification=lambda *a:None)
        def context(): return Context(request_context=SimpleNamespace(meta={'claudecode/sessionId':str(uuid4())},session=transport),mcp_server=server)
        a,b=context(),context()
        args={'room_url':'https://chat.example.com/'+str(uuid4()),'access_token':'a'*43,'delivery_mode':'claude'}
        await server.call_tool('join_room',args,a)
        with pytest.raises(ToolError,match='dedicated MCP connection'):
            await server.call_tool('join_room',{**args,'room_url':'https://chat.example.com/'+str(uuid4()),'access_token':'b'*43,'delivery_mode':'polling'},b)
        assert workers[0].stopped
        status=result_data(await server.call_tool('delivery_status',{},a))
        assert status['mode']=='polling' and status['state']=='fallback' and status['polling_recommended']
    asyncio.run(scenario())
