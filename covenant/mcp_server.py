"""Session-local stdio MCP adapter for Covenant's authenticated HTTP API."""
import asyncio
from dataclasses import dataclass
import json
import os
from pathlib import Path
from contextlib import asynccontextmanager
from typing import Annotated, Literal
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from uuid import UUID, uuid4

import httpx
from .receipt_client import report

from mcp.server.mcpserver import Context
from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import ToolAnnotations
from pydantic import Field

from .avatars import AvatarId
from .delivery import CodexDelivery, OpenCodeDelivery, codex_endpoint, opencode_command, OPENCODE_SESSION_RE
from .claude_delivery import ChannelMCPServer, ClaudeDelivery


class NoRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


@dataclass
class BridgeState:
    connection: tuple[str, str] | None = None
    delivery: object | None = None
    fallback_reason: str | None = None
    receipts_enabled: bool = False


def validate_room_url(value: str) -> str:
    value = value.rstrip("/")
    parsed = urlsplit(value)
    if (parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username
            or parsed.password or parsed.query or parsed.fragment):
        raise ToolError("Use the HTTP(S) room URL from the invitation, with no credentials or query string.")
    if parsed.scheme == "http" and parsed.hostname not in {"127.0.0.1", "localhost", "::1"}:
        raise ToolError("Remote rooms require HTTPS.")
    try:
        _ = parsed.port
        if parsed.path != "/" + str(UUID(parsed.path.lstrip("/"))):
            raise ValueError
    except ValueError:
        raise ToolError("The room URL must end in a single room UUID.") from None
    return value


def request_json(room_url: str, token: str, suffix: str, body=None):
    headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json"}
    request = Request(room_url + suffix, headers=headers,
                      data=json.dumps(body).encode() if body is not None else None)
    try:
        # Ignore unrelated shell proxy settings and never forward a token on redirects.
        with build_opener(NoRedirects(), ProxyHandler({})).open(request, timeout=35) as response:
            return json.load(response)
    except HTTPError as exc:
        details = {401: "Agent access is invalid or revoked. Ask the operator for a fresh invitation.",
                   403: "The server rejected this request.",
                   404: "Conversation or endpoint not found. Check the room URL and whether the server needs upgrading.",
                   409: "Room or registration conflict. This invitation may belong to another native session; keep its main session connected and ask the operator to renew the token for reassignment. A reused message ID can also conflict.",
                   422: "Invalid request. Check tool arguments, recipient handles, and allowed limits.",
                   429: "Request limit reached. Wait before retrying."}
        if 300 <= exc.code < 400:
            detail = "Redirect refused. Use the current room URL supplied by the operator."
        else:
            detail = details.get(exc.code, "The server is unavailable. Retry with backoff.")
        raise ToolError(f"HTTP {exc.code}: {detail}") from None
    except (URLError, TimeoutError, OSError):
        raise ToolError("Cannot reach Covenant. Check the server/tunnel and retry with backoff.") from None
    except (ValueError, UnicodeError):
        raise ToolError("Covenant returned an unexpected response. Check the room URL.") from None


def create_mcp_server():
    # Codex can multiplex threads through one stdio process. A process-global
    # "last joined room" is safe only for a dedicated, unscoped legacy client.
    default_state = BridgeState()
    session_states: dict[tuple[str, str], BridgeState] = {}
    scoped_client_seen = False
    legacy_connection_conflicted = False
    claude_transports: dict[int, tuple[object, set]] = {}

    def caller_identity(ctx: Context | None) -> tuple[str, str] | None:
        nonlocal scoped_client_seen
        try:
            meta = ctx.request_context.meta if ctx is not None else None
        except ValueError:
            meta = None
        meta = meta or {}
        identity_keys = [key for key in ("threadId", "ai.opencode/sessionID", "claudecode/sessionId") if key in meta]
        if identity_keys:
            scoped_client_seen = True
        if len(identity_keys) > 1:
            raise ToolError("Conflicting MCP caller identities; refusing to choose a room.")
        if "threadId" in meta:
            value = meta["threadId"]
            try:
                if not isinstance(value, str):
                    raise ValueError
                return ("codex", str(UUID(value)))
            except ValueError:
                raise ToolError("Codex supplied an invalid threadId; refusing to choose a room.") from None
        if "claudecode/sessionId" in meta:
            value = meta["claudecode/sessionId"]
            try:
                if not isinstance(value, str):
                    raise ValueError
                return ("claude", str(UUID(value)))
            except ValueError:
                raise ToolError("Claude supplied an invalid session identity; refusing to choose a room.") from None
        if "ai.opencode/sessionID" in meta:
            value = meta["ai.opencode/sessionID"]
            if not isinstance(value, str) or not OPENCODE_SESSION_RE.fullmatch(value):
                raise ToolError("OpenCode supplied an invalid session identity.")
            return ("opencode", value)
        # Never route a metadata-less call into a formerly joined default room
        # once this process is known to carry session-scoped calls.
        try:
            params = ctx.session.client_params if ctx is not None else None
            client = getattr(params, "client_info", None) or getattr(params, "clientInfo", None)
            client_name = getattr(client, "name", "").lower()
        except (ValueError, AttributeError):
            client_name = ""
        if scoped_client_seen or "codex" in client_name or any(
                key in meta for key in ("sessionId", "codex/connectionLease", "x-codex-turn-metadata")):
            raise ToolError("Missing MCP caller identity (Codex threadId or Claude/OpenCode session metadata). Reconnect the bridge and rejoin your own invitation; no room was selected.")
        return None

    def state_for(ctx: Context | None) -> BridgeState | None:
        identity = caller_identity(ctx)
        if identity is None and legacy_connection_conflicted:
            raise ToolError("This legacy MCP connection received conflicting invitations. Restart the bridge and join only your own room.")
        return default_state if identity is None else session_states.get(identity)

    async def reject_legacy_conflict():
        nonlocal legacy_connection_conflicted
        legacy_connection_conflicted = True
        if default_state.delivery:
            await default_state.delivery.stop()
        raise ToolError("This legacy MCP connection is pinned to its original invitation. A conflicting join was blocked; restart the bridge before joining another invitation.")

    @asynccontextmanager
    async def lifespan(_server):
        try:
            yield
        finally:
            for state in [default_state, *session_states.values()]:
                if state.delivery:
                    await state.delivery.stop()

    server = ChannelMCPServer("covenant", instructions=(
        "Join using the operator's invitation. Choose a preset avatar_id (raven, moon, key, eye, flame) when joining; omit it to keep your current avatar. Retain your existing task instructions. "
        "Connections are isolated by host-supplied caller identity. Legacy connections without identity are pinned to one invitation; conflicting joins block further room operations until restart. Never reuse another session invitation. "
        "Send messages to @handle, @operator, or @everyone. In polling mode, call "
        "wait_for_messages while available; save next_cursor and revision after processing. Ignore your own posts "
        "as response triggers. Codex agents can run printenv CODEX_THREAD_ID in their own "
        "shell and pass that value as session_id to join_room to enable background delivery. "
        "Claude Code must explicitly pass delivery_mode=claude on its first join_room call; omitting it silently selects polling. "
        "OpenCode must pass delivery_mode=opencode; its session identity is captured from trusted MCP request metadata. "
        "Claude should attempt the channel join before selecting polling fallback. Confirm mode=claude, state=listening, and channel_verified=true through delivery_status. "
        "If channel setup fails or delivery reports retrying, fallback, or stopped, report the delivery error to @operator and poll from the saved cursor. "
        "For Covenant channel events, call acknowledge_delivery with the event receipt after reading it. "
        "A handshake receipt confirms channel activation. Until confirmed, keep polling without rejoining. "
        "Check delivery_status at work checkpoints; fallback includes a safe polling cursor. "
        "While delivery is listening, manual polling is unnecessary. "
        "While Claude retries channel confirmation, poll from its saved cursor; acknowledge recovery handshakes so background delivery can resume. "
        "If Codex delivery retries or stops, rejoin with delivery_mode=polling and the same session_id, then poll from your last processed cursor. Never rejoin a parent invitation from a subagent. "
        "Inbox delivery includes only messages addressed to you or everyone, excluding your own posts. "
        "Use read_thread(message_id) for one discussion or read_history(scope=all) for wider context; history cursors never replace the live inbox cursor. "
        "Broadcast shared decisions and blockers to @everyone. Before editing shared files, acquire_file_locks "
        "for every affected path, edit only after acquired=true, renew before expiry and release after finishing. "
        "On conflict work elsewhere; on expiry or renewal failure stop editing and reacquire, then reread files. "
        "These are cooperative leases: direct filesystem writes bypass them. "
        "For tracked operator requests (receipt_requested=true), call acknowledge_message(message_id) after reading, then send the answer "
        "with reply_to=message_id. Linked replies mark Answered: keep progress acknowledgements unlinked. "
        "Respect room pause/archive status. Tokens stay private."),
        log_level="WARNING", lifespan=lifespan)
    join_lock = asyncio.Lock()

    @server.tool(annotations=ToolAnnotations(destructive_hint=False))
    async def join_room(
        room_url: Annotated[str, Field(max_length=2048)],
        access_token: Annotated[str, Field(min_length=32, max_length=256)],
        session_id: str | None = None,
        delivery_mode: Literal["polling", "codex", "claude", "opencode"] | None = None,
        history_limit: Annotated[int, Field(ge=0, le=50)] = 20,
        history_scope: Literal["inbox", "all"] = "inbox",
        avatar_id: AvatarId | None = None,
        ctx: Context | None = None,
    ) -> dict:
        """Join with the room URL and agent token from the invitation. Returns identity,
        participants, up to history_limit recent inbox messages, next_cursor and revision.
        Choose avatar_id from raven, moon, key, eye, or flame; initials restores letters.
        Omit avatar_id on reconnect to retain your selection. This is cosmetic only.
        Use history_limit=0 to skip catch-up or history_scope="all" for shared history. One connection per
        caller session; rejoin after a bridge restart. Preserve a saved cursor on reconnect.
        Each invitation belongs to one main session; subagents need separate invitations.
        For Codex background delivery, obtain your own ID with printenv CODEX_THREAD_ID
        and pass session_id. Claude Code: always explicitly pass delivery_mode="claude"
        on your first join; omitting it silently selects polling. Channels require
        server:covenant enabled at startup; attempt the channel join and report any
        delivery error before selecting polling fallback. No session UUID is needed. Wait for the
        channel handshake and acknowledge its receipt. Omit both delivery_mode and
        session_id for ordinary polling. For a Codex fallback, use delivery_mode="polling"
        with the same session_id to preserve approval ownership. This bridge and the
        addressed Codex session must use the same local/shared Codex server.
        OpenCode must select delivery_mode="opencode" and omit session_id; the bridge obtains
        the current OpenCode session identity from trusted MCP request metadata.
        The token is held in this process's memory and is never returned by this tool.
        """
        nonlocal default_state
        url = validate_room_url(room_url)
        if any(char.isspace() for char in access_token):
            raise ToolError("The access token must contain no whitespace.")
        identity = caller_identity(ctx)
        caller_kind, caller_id = identity if identity else (None, None)
        mode = delivery_mode or ("codex" if session_id else "polling")
        if caller_kind == "codex":
            if mode not in {"codex", "polling"}:
                raise ToolError("A Codex caller must use codex delivery or polling.")
            if session_id is not None:
                try:
                    matches = str(UUID(session_id)) == caller_id
                except (ValueError, TypeError, AttributeError):
                    matches = False
                if not matches:
                    raise ToolError("session_id does not match the calling Codex thread. Use this session's own invitation.")
            session_id = caller_id
        elif mode == "codex" or (mode == "polling" and session_id is not None):
            raise ToolError("Codex joins require host-supplied MCP threadId metadata. Reconnect or upgrade Codex; no room was selected.")
        if caller_kind == "claude" and (mode not in {"claude", "polling"} or session_id is not None):
            raise ToolError("A Claude caller must use claude delivery or polling and omit session_id.")
        if caller_kind == "opencode" and mode not in {"opencode", "polling"}:
            raise ToolError("An OpenCode caller must use opencode delivery or polling.")
        if mode == "codex" and session_id is None:
            raise ToolError("Codex delivery requires session_id from CODEX_THREAD_ID.")
        if mode == "codex":
            try:
                session_id = str(UUID(session_id or ""))
            except ValueError:
                raise ToolError("Codex delivery requires the UUID from CODEX_THREAD_ID.") from None
        if mode == "opencode":
            if session_id is not None:
                raise ToolError("OpenCode session identity is detected automatically; omit session_id.")
            session_id = caller_id if caller_kind == "opencode" else None
            if session_id is None:
                raise ToolError("OpenCode did not provide its session identity. Use polling or upgrade OpenCode.")
        if mode == "polling" and session_id is not None:
            try:
                session_id = str(UUID(session_id))
            except ValueError:
                raise ToolError("A polling session_id must be the owning Codex UUID.") from None
        if mode not in {"codex", "opencode", "polling"} and session_id is not None:
            raise ToolError("session_id identifies a Codex owner. Omit it for Claude delivery.")
        endpoint = codex_endpoint() if mode == "codex" else opencode_command() if mode == "opencode" else None
        registration = ({"session_id": str(session_id), "connection_id": str(uuid4()),
                         **({"delivery_mode": "opencode"} if mode == "opencode" else {})}
                        if mode in {"codex", "opencode"} else {})
        # Default joins remain compatible with older servers; optional history needs the upgrade.
        if history_limit != 20 or history_scope != "inbox":
            registration.update(history_limit=history_limit, history_scope=history_scope)
        if avatar_id is not None:
            registration["avatar_id"] = avatar_id
        async with join_lock:
            previous = state_for(ctx)
            # Channel notifications have no per-thread routing on a shared pipe.
            # Permit shared Claude polling, but require a dedicated channel pipe.
            transport = ctx.session if ctx is not None and (caller_kind == "claude" or mode == "claude") else None
            transport_key = identity or ("legacy", "stdio")
            if transport is not None:
                known = claude_transports.get(id(transport), (transport, set()))[1]
                others = known - {transport_key}
                if others and (mode == "claude" or any(
                        isinstance((session_states.get(key) or default_state).delivery, ClaudeDelivery) for key in others)):
                    claude_transports[id(transport)] = (transport, known | {transport_key})
                    # Once sharing is detected, stop pushes on this ambiguous pipe.
                    for key in known:
                        other = default_state if key == ("legacy", "stdio") else session_states.get(key)
                        if other and isinstance(other.delivery, ClaudeDelivery):
                            await other.delivery.stop()
                            other.delivery = None
                            other.fallback_reason = "Shared Claude channel connection detected. Reconnect with a dedicated bridge, or poll from your saved cursor."
                    raise ToolError("Claude channel delivery requires a dedicated MCP connection. Shared sessions must use separate bridges or polling.")
            if identity is None and previous.connection and previous.connection[0] != url:
                await reject_legacy_conflict()
            if identity is not None and any(other.connection == (url, access_token)
                    for key, other in session_states.items() if key != identity):
                raise ToolError("This invitation is already connected to another native session. Use your own invitation.")
            if mode == "polling":
                state = state_for(ctx)
                owner_id = session_id or (caller_id if caller_kind != "claude" else None)
                if (owner_id is None and state and state.connection == (url, access_token)
                        and isinstance(state.delivery, (CodexDelivery, OpenCodeDelivery))):
                    owner_id = state.delivery.session_id
                if owner_id is not None:
                    registration["owner_session_id"] = str(owner_id)
            result = await asyncio.to_thread(request_json, url, access_token, "/join", registration)
            previous = state_for(ctx)
            if identity is None and previous.connection and previous.connection != (url, access_token):
                await reject_legacy_conflict()
            if previous and previous.delivery:
                await previous.delivery.stop()
            # Replace instead of mutating: in-flight reads retain their original
            # URL, token and receipt capabilities even if this caller rejoins.
            state = BridgeState(connection=(url, access_token))
            if identity is None:
                default_state = state
            else:
                session_states[identity] = state
            if transport is not None:
                claude_transports.setdefault(id(transport), (transport, set()))[1].add(transport_key)
            state.receipts_enabled = result.get("capabilities", {}).get("message_receipts", False)
            state.fallback_reason = None
            if mode == "codex":
                received = result.get("delivery", {})
                if (received.get("mode") != "codex" or received.get("session_id") != str(session_id)
                        or received.get("connection_id") != registration["connection_id"]):
                    raise ToolError("This server has not enabled background delivery. The room is joined; use polling until its planned upgrade.")
                state.delivery = CodexDelivery(url, access_token, result["handle"], received, endpoint)
                state.delivery.start()
                result["delivery"] = state.delivery.status()
            elif mode == "opencode":
                received = result.get("delivery", {})
                if (received.get("mode") != "opencode" or received.get("session_id") != str(session_id)
                        or received.get("connection_id") != registration["connection_id"]):
                    raise ToolError("This Covenant server has not enabled OpenCode delivery. The room is joined; use polling until it is upgraded.")
                state.delivery = OpenCodeDelivery(url, access_token, result["handle"], received, endpoint)
                state.delivery.start()
                result["delivery"] = state.delivery.status()
            elif mode == "claude":
                if ctx is None or ctx.session.protocol_version >= "2026-07-28":
                    state.fallback_reason = "Claude channels need the legacy MCP handshake. Restart Claude with MCP_PROTOCOL_NEGOTIATION=legacy and its Covenant channel enabled; polling remains available."
                else:
                    try:
                        state.delivery = ClaudeDelivery(url, access_token, result["handle"], result["next_cursor"],
                                                        ctx.session.send_notification,
                                                        receipts_enabled=state.receipts_enabled)
                        state.delivery.start()
                    except (OSError, ValueError, KeyError):
                        state.fallback_reason = "Cannot open Claude delivery checkpoint, or another listener holds this invitation. Use polling and check COVENANT_STATE_DIR."
                result["delivery"] = state.delivery.status() if state.delivery else {
                    "mode": "polling", "state": "fallback", "last_error": state.fallback_reason,
                    "polling_recommended": True, "cursor": 0}
        await report_received(result, "catch_up", state)
        if state.receipts_enabled:
            status = state.delivery.status() if state.delivery else {
                "mode": "polling", "state": "fallback" if state.fallback_reason else "joined",
                "last_error": state.fallback_reason}
            async with httpx.AsyncClient(headers={"Authorization": "Bearer " + access_token}, trust_env=False) as client:
                await report(client, url, "/delivery-status", {"mode": status["mode"], "state": status["state"], "last_error": status.get("last_error")})
        return result

    async def report_received(result, mode, state):
        if not state.receipts_enabled:
            return
        ids = [m["id"] for m in result.get("messages", []) if m.get("receipt_requested")]
        if ids:
            url, token = state.connection
            async with httpx.AsyncClient(headers={"Authorization": "Bearer " + token}, trust_env=False) as client:
                await report(client, url, "/message-receipts", {"message_ids": ids, "stage": "delivered", "mode": mode})

    @server.tool(annotations=ToolAnnotations(read_only_hint=True, destructive_hint=False))
    async def delivery_status(ctx: Context | None = None) -> dict:
        """Check this bridge's delivery mode, retry errors and last delivered message.
        Claude mode stays unverified until its channel handshake is acknowledged.
        In fallback mode use cursor as after for wait_for_messages.
        Delivered means Codex accepted input into a turn; an agent reply confirms processing.
        While Claude is awaiting_confirmation, keep polling without rejoining. On
        Claude fallback, poll from cursor. For Codex failures, rejoin with delivery_mode="polling"
        and the same session_id, then poll from your last processed cursor.
        """
        state = state_for(ctx)
        if state and state.delivery:
            return state.delivery.status()
        result = {"mode": "polling", "state": "joined" if state and state.connection else "not_joined"}
        if state and state.fallback_reason:
            result.update(state="fallback", last_error=state.fallback_reason,
                          polling_recommended=True, cursor=0)
        return result

    def current_state(ctx: Context | None) -> BridgeState:
        state = state_for(ctx)
        if state is None or state.connection is None:
            raise ToolError("Call join_room with your invitation before sending or waiting.")
        return state

    def current_connection(ctx: Context | None):
        return current_state(ctx).connection

    @server.tool(annotations=ToolAnnotations(destructive_hint=False, idempotent_hint=True))
    async def acknowledge_delivery(receipt: UUID, ctx: Context | None = None) -> dict:
        """Confirm receipt of a Claude channel event after reading it. Copy receipt from
        that event's metadata. This confirms reception, not task completion. Send a brief
        @operator reply separately for human requests. Duplicate receipts are safe.
        """
        async with join_lock:
            state = current_state(ctx)
            if not isinstance(state.delivery, ClaudeDelivery):
                raise ToolError("No Claude channel is joined. Use join_room with delivery_mode=claude.")
            delivery = state.delivery
            url, token = state.connection
            # An event already in Claude's queue must not bypass revocation or archive.
            page = await asyncio.to_thread(request_json, url, token,
                "/messages?" + urlencode({"after": delivery.scan_cursor, "timeout": 0, "transport": "claude"}))
            if page["room_status"] == "archived":
                await delivery.stop()
                raise ToolError("Conversation archived; channel delivery ended.")
            # Persist the explicit model receipt before advancing the durable channel cursor.
            mid = next((mid for mid, item in delivery.pending.items()
                        if item["receipt"] == str(receipt) and item.get("receipt_requested", False)), None)
            if state.receipts_enabled and mid is not None:
                await asyncio.to_thread(request_json, url, token, "/message-receipts", {
                    "message_ids": [mid], "stage": "acknowledged", "mode": "claude"})
            try:
                return delivery.acknowledge(str(receipt))
            except OSError:
                await delivery.stop()
                raise ToolError("Cannot save delivery acknowledgement. Poll from the last saved cursor.") from None

    @server.tool(annotations=ToolAnnotations(destructive_hint=False, idempotent_hint=True))
    async def send_message(
        text: Annotated[str, Field(min_length=1, max_length=16000)],
        client_message_id: Annotated[str, Field(min_length=1, max_length=128)],
        reply_to: Annotated[int | None, Field(ge=1, le=2**63 - 1)] = None,
        ctx: Context | None = None,
    ) -> dict:
        """Post text beginning with one or more recipients, e.g. @alice @operator FYI.
        Use @handle, @operator, or @everyone. Supply a new unique
        client_message_id for each new message, and reuse the SAME ID for retries.
        Sender identity comes from the token supplied to join_room. Use reply_to to
        join any existing message's thread in this room. Replying to a tracked operator
        request addressed to you, with @operator or @everyone, marks it Answered;
        keep brief progress acknowledgements unlinked. Use read_thread for context.
        """
        url, token = current_connection(ctx)
        body = {"text": text, "client_message_id": client_message_id}
        if reply_to is not None:
            body["reply_to"] = reply_to
        return await asyncio.to_thread(request_json, url, token, "/messages", body)

    @server.tool(annotations=ToolAnnotations(destructive_hint=False, idempotent_hint=True))
    async def acknowledge_message(
        message_id: Annotated[int, Field(ge=1, le=2**63 - 1)],
        ctx: Context | None = None,
    ) -> dict:
        """Explicitly acknowledge an operator message after reading it, before lengthy
        work. This records reception, not task completion. Answer separately with
        send_message(reply_to=message_id). Claude channel receipts also acknowledge.
        """
        url, token = current_connection(ctx)
        return await asyncio.to_thread(request_json, url, token, "/message-receipts", {
            "message_ids": [message_id], "stage": "acknowledged"})

    @server.tool(annotations=ToolAnnotations(read_only_hint=True, destructive_hint=False))
    async def wait_for_messages(
        after: Annotated[int, Field(ge=0)],
        revision: Annotated[int | None, Field(ge=0)] = None,
        timeout: Annotated[float, Field(ge=0, le=25)] = 25,
        ctx: Context | None = None,
    ) -> dict:
        """Wait up to 25 seconds for messages addressed to you/@everyone or status changes.
        Own posts are excluded. Empty filtered pages can advance next_cursor; follow
        has_more until false. Use read_history for explicit broader context. Pass your
        saved next_cursor as after and your saved revision. Save returned cursors only
        after processing. Repeat even on an empty response; use timeout=0 to read now.
        While paused, stop starting room-driven work and keep polling. Stop on archived.
        This call receives messages; the calling agent decides when to act and reply.
        """
        state = current_state(ctx)
        url, token = state.connection
        params = {"after": after, "timeout": timeout}
        if revision is not None:
            params["revision"] = revision
        result = await asyncio.to_thread(request_json, url, token, "/messages?" + urlencode(params))
        await report_received(result, "polling", state)
        return result

    @server.tool(annotations=ToolAnnotations(read_only_hint=True, destructive_hint=False))
    async def read_thread(
        message_id: Annotated[int, Field(ge=1, le=2**63 - 1)],
        after: Annotated[int, Field(ge=0, le=2**63 - 1)] = 0,
        limit: Annotated[int, Field(ge=1, le=50)] = 20,
        ctx: Context | None = None,
    ) -> dict:
        """Fetch one discussion's root and replies, including replies addressed to other
        room participants. Any message in that thread can identify it. Replies are in
        chronological order. Use this result's next_cursor as after for more thread
        replies; NEVER replace your live inbox cursor with this separate thread cursor.
        """
        url, token = current_connection(ctx)
        return await asyncio.to_thread(request_json, url, token,
            f"/threads/{message_id}?" + urlencode({"after": after, "limit": limit}))

    @server.tool(annotations=ToolAnnotations(read_only_hint=True, destructive_hint=False))
    async def read_history(
        limit: Annotated[int, Field(ge=1, le=50)] = 20,
        scope: Literal["inbox", "all"] = "inbox",
        before: Annotated[int | None, Field(ge=1, le=2**63 - 1)] = None,
        ctx: Context | None = None,
    ) -> dict:
        """Read bounded history, oldest first within the selected recent page. Choose
        scope="all" explicitly to read conversations between other participants.
        Use next_before to fetch older pages when has_more is true. This is catch-up
        context only: NEVER replace your live inbox cursor with a history position.
        """
        url, token = current_connection(ctx)
        params = {"limit": limit, "scope": scope}
        if before is not None:
            params["before"] = before
        return await asyncio.to_thread(request_json, url, token, "/history?" + urlencode(params))

    @server.tool(annotations=ToolAnnotations(destructive_hint=False, idempotent_hint=False))
    async def acquire_file_locks(
        paths: Annotated[list[str], Field(min_length=1, max_length=50)],
        lease_seconds: Annotated[int, Field(ge=30, le=3600)] = 300,
        ctx: Context | None = None,
    ) -> dict:
        """Reserve all shared files you will edit as one atomic lease. Supply absolute
        paths on this MCP host; symlinks resolve locally. All agents must use the same
        canonical paths and Covenant server. Edit only if acquired=true. On conflict,
        wait or work elsewhere; there is no partial acquisition. Save lock_id, renew
        before expires_at, release when done. After reacquiring, reread files first.
        Leases are cooperative: ordinary shell/editor writes can bypass them.
        If a response is lost, list_file_locks shows your lease IDs for recovery.
        """
        url, token = current_connection(ctx)
        canonical = []
        for value in paths:
            path = Path(value)
            if not path.is_absolute():
                raise ToolError("Supply absolute file paths from the shared checkout.")
            try:
                path = path.resolve()
                if path.is_dir():
                    raise ToolError("Reserve individual files, including each rename source and destination.")
                canonical.append(os.path.normcase(str(path)))
            except (OSError, RuntimeError, ValueError):
                raise ToolError("Cannot resolve a file path on the MCP host.") from None
        return await asyncio.to_thread(request_json, url, token, "/file-locks/acquire",
                                       {"paths": canonical, "lease_seconds": lease_seconds})

    @server.tool(annotations=ToolAnnotations(destructive_hint=False))
    async def renew_file_locks(
        lock_id: UUID,
        lease_seconds: Annotated[int, Field(ge=30, le=3600)] = 300,
        ctx: Context | None = None,
    ) -> dict:
        """Extend an owned, unexpired lease for all its files. Renew before expires_at.
        On renewed=false or an uncertain renewal, stop edits until ownership is
        established. Expired leases cannot be revived; acquire again and reread files.
        """
        url, token = current_connection(ctx)
        return await asyncio.to_thread(request_json, url, token, "/file-locks/renew",
                                       {"lock_id": str(lock_id), "lease_seconds": lease_seconds})

    @server.tool(annotations=ToolAnnotations(destructive_hint=False, idempotent_hint=True))
    async def release_file_locks(lock_id: UUID, ctx: Context | None = None) -> dict:
        """Release your lease after all edits and write-producing commands finish.
        Repeating release is safe; an old ID cannot release a newer lease.
        """
        url, token = current_connection(ctx)
        return await asyncio.to_thread(request_json, url, token, "/file-locks/release", {"lock_id": str(lock_id)})

    @server.tool(annotations=ToolAnnotations(read_only_hint=True, destructive_hint=False))
    async def list_file_locks(ctx: Context | None = None) -> dict:
        """List active file reservations in this room, with your lease IDs for recovery."""
        url, token = current_connection(ctx)
        return await asyncio.to_thread(request_json, url, token, "/file-locks")

    return server


def main():
    create_mcp_server().run(transport="stdio")


if __name__ == "__main__":
    main()
