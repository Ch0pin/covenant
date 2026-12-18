"use strict";
const $ = (selector) => document.querySelector(selector);
const state = {me: null, csrf: "", archived: false, rooms: [], room: null, agents: [], cursor: 0, first: 0, page: null, generation: 0, loading: false, pending: null, replyTo: null};
// Initial window and subsequent pages, in either direction.
const FIRST_PAGE = 10, OLDER_PAGE = 20;
$("#theme-select").value = document.documentElement.dataset.theme || "covenant";
$("#theme-select").onchange = event => {event.target.value = CovenantTheme.apply(event.target.value);};
window.addEventListener("storage", event => {if (event.key === "covenant-theme") $("#theme-select").value = CovenantTheme.apply(event.newValue, false);});
let toastTimer;
const timeText = (timestamp) => new Date(timestamp * 1000).toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"});
function element(tag, className, text) {const e = document.createElement(tag); if (className) e.className = className; if (text !== undefined) e.textContent = text; return e;}
function toast(message) {$("#toast").textContent = message; $("#toast").hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => $("#toast").hidden = true, 4500);}
async function api(path, options = {}) {
  const headers = {...options.headers};
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (state.csrf) headers["X-CSRF-Token"] = state.csrf;
  const response = await fetch(path, {...options, headers, credentials: "same-origin"});
  const data = await response.json().catch(() => ({detail: "Unexpected server response"}));
  if (!response.ok) {
    if (response.status === 401 && state.me) showLogin();
    const error = new Error(typeof data.detail === "string" ? data.detail : "Request failed");
    error.status = response.status; throw error;
  }
  return data;
}
let notificationsEnabled = false, notificationCursor = null, notificationEpoch = 0, notificationsBusy = false;
const visibleNotifications = new Set();
try {notificationsEnabled = localStorage.getItem("covenant-notifications") === "on";} catch {}
function updateNotificationButton() {
  const button = $("#notifications-toggle");
  const supported = "Notification" in window && window.isSecureContext;
  button.disabled = !supported;
  button.textContent = !supported ? "Notifications unavailable" : notificationsEnabled && Notification.permission === "granted" ? "Disable notifications" : "Enable notifications";
  button.setAttribute("aria-pressed", String(supported && notificationsEnabled && Notification.permission === "granted"));
}
function resetNotifications() {
  notificationEpoch++; notificationCursor = null;
  for (const notification of visibleNotifications) notification.close();
  visibleNotifications.clear();
}
async function refreshNotifications() {
  if (!state.me || !notificationsEnabled || !("Notification" in window) || Notification.permission !== "granted" || notificationsBusy) return;
  const epoch = notificationEpoch;
  notificationsBusy = true;
  try {
    const result = await api("/api/operator-notifications" + (notificationCursor === null ? "" : `?after=${notificationCursor}`));
    if (epoch !== notificationEpoch || !state.me || !notificationsEnabled) return;
    for (const message of result.messages) {
      try {
        const notification = new Notification(`Covenant · ${message.room_title}`, {
          body: `@${message.sender}: ${message.text}`, tag: `covenant-${message.id}`, icon: "/static/icon.png"
        });
        visibleNotifications.add(notification);
        notification.onclose = () => visibleNotifications.delete(notification);
        notification.onclick = () => {
          notification.close();
          if (!state.me || epoch !== notificationEpoch) return;
          window.focus();
          setFilter(false).then(() => selectRoom(message.room_id)).catch(error => toast(error.message));
        };
      } catch {
        toast(`@${message.sender} needs your input in ${message.room_title}. Desktop notifications are unavailable in this browser.`);
      }
    }
    notificationCursor = result.next_cursor;
  } finally {notificationsBusy = false;}
}
$("#notifications-toggle").onclick = async () => {
  if (!("Notification" in window)) return;
  try {
    if (notificationsEnabled && Notification.permission === "granted") {
      notificationsEnabled = false; resetNotifications();
    } else {
      const epoch = notificationEpoch;
      const permission = await Notification.requestPermission();
      if (epoch !== notificationEpoch || !state.me) return;
      if (permission !== "granted") {
        toast("Allow notifications in your browser's site settings, then try again."); return;
      }
      notificationsEnabled = true; resetNotifications();
      await refreshNotifications();
      toast("Notifications enabled for new @operator messages in all chats.");
    }
  } catch (error) {toast(error.message);}
  finally {
    try {localStorage.setItem("covenant-notifications", notificationsEnabled ? "on" : "off");} catch {}
    updateNotificationButton();
  }
};
updateNotificationButton();
let panelPreferences = {conversations: false, participants: false, "participant-list": false, objective: false, "file-locks": false};
try {
  const saved = JSON.parse(localStorage.getItem("covenant-panels") || "{}");
  for (const name of Object.keys(panelPreferences)) panelPreferences[name] = saved?.[name] === true;
} catch {}
function applyPanelPreferences() {
  $("#workspace").classList.toggle("sidebar-collapsed", panelPreferences.conversations);
  for (const [name, target, label] of [["conversations", "conversations-panel", "chats"], ["participants", "participants-panel", "participants"],
      ["participant-list", "participant-content", "participant list"], ["objective", "objective-content", "room objective"], ["file-locks", "file-lock-content", "file locks"]]) {
    const collapsed = panelPreferences[name], button = $("#toggle-" + name);
    $("#" + target).hidden = collapsed;
    const explanation = `${collapsed ? "Show" : "Hide"} ${label}`;
    button.title = explanation; button.setAttribute("aria-label", explanation);
    button.setAttribute("aria-expanded", String(!collapsed));
  }
  $("#reopen-conversations").hidden = !panelPreferences.conversations;
  $("#participants-reopen-rail").hidden = !panelPreferences.participants || !state.room;
  $("#reopen-participants").disabled = !state.room;
  $("#toggle-participants").disabled = !state.room;
  $("#toggle-participant-list").disabled = !state.room;
  $("#toggle-objective").disabled = !state.room?.objective;
  $("#toggle-file-locks").disabled = !state.room;
  globalThis.CovenantMobile?.sync();
  globalThis.CovenantApprovals?.renderPolicy();
}
function togglePanel(name) {
  if (globalThis.CovenantMobile?.isMobile && ["conversations", "participants"].includes(name)) {
    globalThis.CovenantMobile.togglePanel(name); return;
  }
  const scroll = $("#message-scroll"), stick = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 100;
  closeRoomMenu(); hideMentions();
  panelPreferences[name] = !panelPreferences[name]; applyPanelPreferences();
  try {localStorage.setItem("covenant-panels", JSON.stringify(panelPreferences));} catch {}
  if (stick && state.room) scrollBottom();
  if (["conversations", "participants"].includes(name)) {
    $("#" + (panelPreferences[name] ? "reopen-" : "toggle-") + name).focus({preventScroll: true});
  }
}
$("#toggle-conversations").onclick = () => togglePanel("conversations");
$("#toggle-participants").onclick = () => togglePanel("participants");
$("#toggle-participant-list").onclick = () => togglePanel("participant-list");
$("#reopen-conversations").onclick = () => togglePanel("conversations");
$("#reopen-participants").onclick = () => togglePanel("participants");
$("#toggle-objective").onclick = () => togglePanel("objective");
$("#toggle-file-locks").onclick = () => togglePanel("file-locks");
applyPanelPreferences();
function showLogin() {
  setPasswordVisible(false);
  $("#back-to-bottom").hidden = true;
  resetComposer(); clearReplyTarget();
  hideMentions();
  resetNotifications();
  closeRoomMenu(); state.me = null; window.dispatchEvent(new Event("covenant-login-change")); state.csrf = ""; state.room = null; state.page = null; state.generation++; applyPanelPreferences();
  $("#workspace").hidden = true; $("#login-screen").hidden = false;
  $("#messages").replaceChildren(); $("#room-list").replaceChildren(); $("#agent-list").replaceChildren();
  clearInvite(); document.querySelectorAll("dialog[open]").forEach(d => d.close());
}
let roomReadCursors = {}, roomListSignature = "";
function loadRoomReads() {
  roomReadCursors = {}; roomListSignature = "";
  try {
    const saved = JSON.parse(localStorage.getItem(`covenant-read:${state.me.username}`) || "{}");
    for (const [id, value] of Object.entries(saved || {})) if (Number.isSafeInteger(value) && value >= 0) roomReadCursors[id] = value;
  } catch {}
}
function roomHasUnread(room) {return (room.latest_agent_message_id || 0) > (roomReadCursors[room.id] || 0);}
// True when an unread agent message is addressed to the operator (or everyone); other unread messages get a quieter dot.
function roomHasUnreadForOperator(room) {return (room.latest_operator_message_id || 0) > (roomReadCursors[room.id] || 0);}
function markCurrentRoomRead() {
  const scroll = $("#message-scroll");
  if (!state.me || !state.room || state.page?.hasNewer || document.visibilityState !== "visible" || scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight >= 100) return;
  if (state.cursor <= (roomReadCursors[state.room.id] || 0)) return;
  roomReadCursors[state.room.id] = state.cursor;
  try {localStorage.setItem(`covenant-read:${state.me.username}`, JSON.stringify(roomReadCursors));} catch {}
  renderRooms();
}
$("#message-scroll").addEventListener("scroll", markCurrentRoomRead, {passive:true});
document.addEventListener("visibilitychange", markCurrentRoomRead);
window.addEventListener("storage", event => {
  if (state.me && event.key === `covenant-read:${state.me.username}`) {loadRoomReads(); renderRooms();}
});

const panelWidths = {};
try {
  const saved = JSON.parse(localStorage.getItem("covenant-panel-widths") || "{}");
  for (const name of ["conversations", "participants"]) if (Number.isFinite(saved?.[name])) panelWidths[name] = saved[name];
} catch {}
function panelWidthLimits(name) {return name === "conversations" ? [180, Math.min(420, innerWidth * .3)] : [160, Math.min(360, innerWidth * .28)];}
function applyPanelWidths() {
  for (const name of ["conversations", "participants"]) {
    const [min, max] = panelWidthLimits(name), handle = $("#resize-" + name);
    if (panelWidths[name] !== undefined) document.documentElement.style.setProperty(`--${name}-width`, `${Math.max(min, Math.min(max, panelWidths[name]))}px`);
    else document.documentElement.style.removeProperty(`--${name}-width`);
    handle.setAttribute("aria-valuemin", String(min)); handle.setAttribute("aria-valuemax", String(Math.round(Math.max(min, max))));
    handle.setAttribute("aria-valuenow", String(Math.round($("#" + (name === "conversations" ? "conversations-panel" : "participants-panel")).getBoundingClientRect().width)));
  }
}
function savePanelWidths() {try {localStorage.setItem("covenant-panel-widths", JSON.stringify(panelWidths));} catch {}}
for (const name of ["conversations", "participants"]) {
  const handle = $("#resize-" + name), panel = $("#" + (name === "conversations" ? "conversations-panel" : "participants-panel"));
  let drag = null;
  const resize = width => {const [min, max] = panelWidthLimits(name); panelWidths[name] = Math.max(min, Math.min(max, width)); applyPanelWidths();};
  const finish = () => {if (!drag) return; drag = null; document.body.classList.remove("resizing-panels"); savePanelWidths();};
  handle.addEventListener("pointerdown", event => {
    if (event.button !== 0 || innerWidth < 901) return;
    event.preventDefault(); handle.focus();
    drag = {x:event.clientX, width:panel.getBoundingClientRect().width};
    handle.setPointerCapture(event.pointerId); document.body.classList.add("resizing-panels");
  });
  handle.addEventListener("pointermove", event => {if (drag) resize(drag.width + (event.clientX - drag.x) * (name === "conversations" ? 1 : -1));});
  for (const event of ["pointerup", "pointercancel", "lostpointercapture"]) handle.addEventListener(event, finish);
  handle.addEventListener("dblclick", () => {delete panelWidths[name]; applyPanelWidths(); savePanelWidths();});
  handle.addEventListener("keydown", event => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault(); const [min,max] = panelWidthLimits(name);
    const step = (event.key === "ArrowRight" ? 16 : -16) * (name === "conversations" ? 1 : -1);
    resize(event.key === "Home" ? min : event.key === "End" ? max : panel.getBoundingClientRect().width + step); savePanelWidths();
  });
}
window.addEventListener("resize", applyPanelWidths);
applyPanelWidths();

async function enterWorkspace() {
  const me = await api("/api/me"); state.me = me; state.csrf = me.csrf_token; loadRoomReads();
  resetNotifications(); updateNotificationButton();
  await refreshNotifications();
  $("#operator-name").textContent = me.username;
  document.querySelectorAll(".operator-avatar").forEach(node => node.replaceWith(senderAvatar("operator")));
  $("#login-screen").hidden = true; $("#workspace").hidden = false;
  $("#empty-state").hidden = true; $("#conversation").hidden = true;
  await refreshRooms();
  const requested = location.pathname.slice(1);
  if (/^[0-9a-f-]{36}$/.test(requested)) {
    try {await selectRoom(requested); if (state.room?.status === "archived") await setFilter(true);}
    catch (error) {toast(error.message);}
  }
  window.dispatchEvent(new Event("covenant-login-change"));
}
function setPasswordVisible(visible) {
  $("#login-password").type = visible ? "text" : "password";
  const button = $("#toggle-password"), label = visible ? "Hide password" : "Show password";
  button.setAttribute("aria-pressed", String(visible));
  button.setAttribute("aria-label", label); button.title = label;
}
$("#toggle-password").onclick = () => setPasswordVisible($("#login-password").type === "password");
$("#login-form").addEventListener("submit", async (event) => {
  event.preventDefault(); const form = event.currentTarget; const button = form.querySelector('button[type="submit"]'); button.disabled = true;
  setPasswordVisible(false);
  $("#login-error").textContent = "";
  try {const data = await api("/api/login", {method: "POST", body: JSON.stringify(Object.fromEntries(new FormData(form)))}); state.csrf = data.csrf_token; form.password.value = ""; await enterWorkspace();}
  catch (error) {$("#login-error").textContent = error.message;}
  finally {button.disabled = false;}
});
$("#logout").addEventListener("click", async () => {try {await api("/api/logout", {method: "POST"}); showLogin(); history.replaceState(null, "", "/");} catch(error) {toast(error.message);}});
function renderRooms() {
  const signature = JSON.stringify([state.archived, state.room?.id, state.rooms.map(room => [room, roomHasUnread(room), roomHasUnreadForOperator(room)])]);
  if (signature === roomListSignature) return;
  roomListSignature = signature;
  const focused = document.activeElement, focusRoom = focused?.closest(".room-row")?.dataset.roomId, focusAction = focused?.dataset.roomAction;
  const list = $("#room-list"); list.replaceChildren(); $("#room-count").textContent = state.rooms.length;
  if (!state.rooms.length) list.append(element("p", "list-empty", state.archived ? "Archived conversations will appear here." : "Your first conversation starts here."));
  for (const room of state.rooms) {
    const row = element("div", "room-row"); row.dataset.roomId = room.id;
    const button = element("button", "room-item" + (state.room?.id === room.id ? " selected" : ""));
    button.dataset.roomAction = "open"; button.dataset.roomId = room.id; button.setAttribute("aria-haspopup", "menu");
    button.addEventListener("contextmenu", event => {event.preventDefault(); openRoomMenu(room, event.clientX, event.clientY);});
    button.addEventListener("keydown", event => {
      if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
        event.preventDefault(); const rect = button.getBoundingClientRect(); openRoomMenu(room, rect.left, rect.bottom);
      }
    });
    button.setAttribute("aria-label", room.title + (roomHasUnread(room) ? " · Unread messages" : "")); if (state.room?.id === room.id) button.setAttribute("aria-current", "page");
    button.append(element("div", "room-avatar", "#"));
    const content = element("div", "room-item-content"), line = element("div", "room-item-line");
    const meta = element("span", "room-item-meta"); meta.append(element("span", "room-item-time", timeText(room.updated_at)));
    const approvalDot = element("span", "room-approval-dot"); approvalDot.hidden = true;
    approvalDot.setAttribute("aria-hidden", "true"); meta.append(approvalDot);
    if (roomHasUnread(room)) {
      const forOperator = roomHasUnreadForOperator(room), dot = element("span", forOperator ? "room-unread" : "room-unread room-unread-other");
      dot.title = forOperator ? "Unread messages for you" : "Unread agent messages"; dot.setAttribute("aria-hidden", "true"); meta.append(dot);
    }
    line.append(element("strong", "", room.title), meta);
    content.append(line, element("small", "", room.preview || (room.status === "archived" ? "Archived conversation" : room.status === "paused" ? "Paused" : "Ready for your agents")));
    button.append(content); button.addEventListener("click", () => selectRoom(room.id).catch(e => toast(e.message))); row.append(button);
    globalThis.CovenantRoomApprovals?.paint(button);
    const actions = element("div", "room-inline-actions");
    for (const [action, label, path] of [["archive", room.status === "archived" ? "Restore" : "Archive", room.status === "archived" ? "M4 10h16v10H4zM3 4h18v4H3zm9 12V10m-3 3 3-3 3 3" : "M4 10h16v10H4zM3 4h18v4H3zm5 10h4"], ["delete", "Delete", "M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"]]) {
      const control = element("button", "room-inline-action" + (action === "delete" ? " delete-action" : "")); control.type = "button";
      control.dataset.roomAction = action; control.title = `${label} conversation`; control.setAttribute("aria-label", `${label} ${room.title}`);
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg"), shape = document.createElementNS("http://www.w3.org/2000/svg", "path");
      svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("aria-hidden", "true"); shape.setAttribute("d", path); svg.append(shape); control.append(svg);
      control.onclick = () => action === "delete" ? deleteRoom(room) : roomAction(room.status === "archived" ? "active" : "archived", room);
      actions.append(control);
    }
    row.append(actions); list.append(row);
  }
  if (focusRoom && focusAction) list.querySelector(`.room-row[data-room-id="${focusRoom}"] [data-room-action="${focusAction}"]`)?.focus({preventScroll:true});
}
async function refreshRooms() {
  const archived = state.archived;
  const result = await api(`/api/rooms?archived=${archived}`);
  if (archived !== state.archived || !state.me) return;
  state.rooms = result.rooms;
  // While reading earlier pages, use the sidebar watermark for live activity.
  if (state.page?.hasNewer) {
    const latest = state.rooms.find(room => room.id === state.room.id)?.latest_agent_message_id;
    if (latest > state.page.latestAgentId) {
      state.page.latestAgentId = latest;
      pendingScrollActivity = true;
      updateScrollBottomButton();
    }
  }
  if (state.room && !state.rooms.some(room => room.id === state.room.id)) clearConversation();
  renderRooms();
}
async function setFilter(archived) {
  closeRoomMenu();
  if (state.archived !== archived) {
    state.archived = archived;
    state.generation++; // Discard room loads started in the previous filter.
    if (state.room && (state.room.status === "archived") !== archived) clearConversation();
  }
  $("#active-tab").classList.toggle("selected", !archived);
  $("#archived-tab").classList.toggle("selected", archived);
  $("#active-tab").setAttribute("aria-pressed", String(!archived));
  $("#archived-tab").setAttribute("aria-pressed", String(archived));
  await refreshRooms();
}
$("#active-tab").onclick = () => setFilter(false).catch(e => toast(e.message));
$("#archived-tab").onclick = () => setFilter(true).catch(e => toast(e.message));
function updateRoom(room) {
  if ("file_locks" in room || state.room?.id !== room.id) renderFileLocks(room.file_locks, room.id);
  const previous = state.room;
  state.room = room;
  if (previous?.id === room.id && previous.status === room.status &&
      previous.title === room.title && previous.objective === room.objective) return;
  applyPanelPreferences();
  if (room.status === "archived") clearReplyTarget();
  if (previous?.id === room.id && previous.status !== room.status) {
    document.querySelectorAll(".reply-button").forEach(button => {button.disabled = room.status === "archived";});
  }
  $("#no-messages h2").textContent = room.status === "archived" ? "No messages in this archive." : "The room is ready.";
  $("#no-messages p").textContent = room.status === "archived" ? "Restore the conversation to continue." : "Invite an agent or send the first message.";
  $("#room-title").textContent = room.title; $("#room-title").title = room.title; $("#room-status").textContent = room.status;
  $("#room-status").className = `status-badge ${room.status}`;
  $("#objective-box").hidden = !room.objective; $("#room-objective").textContent = room.objective;
  $("#pause-room").hidden = room.status === "archived"; $("#pause-room").textContent = room.status === "paused" ? "Resume" : "Pause";
  $("#archive-room").textContent = room.status === "archived" ? "Restore" : "Archive";
  $("#delete-room").hidden = room.status !== "archived";
  $("#add-agent").disabled = room.status === "archived";
  if (room.status === "archived") hideMentions();
  $("#message-text").disabled = room.status === "archived"; $("#send-message").disabled = room.status === "archived";
  $("#composer-hint").textContent = room.status === "archived" ? "Restore this conversation to send messages" : room.status === "paused" ? "Agents are paused. You can still send instructions." : globalThis.CovenantMobile?.isMobile ? "Tap the arrow to send · Return for a new line" : "Enter to send · Shift+Enter for a new line";
  syncComposer(false);
}
async function selectRoom(id) {
  hideMentions();
  closeRoomMenu();
  const generation = ++state.generation;
  const readCursor = roomReadCursors[id] || 0;
  const [room, messages] = await Promise.all([api(`/api/rooms/${id}`), api(`/api/rooms/${id}/messages?before=9223372036854775807&limit=${FIRST_PAGE}&focus_after=${readCursor}`)]);
  if (generation !== state.generation || !state.me) return;
  // Invalidate refresh/history requests started for the old room while this selection loaded.
  state.generation++;
  clearReplyTarget();
  updateRoom(room); state.agents = room.agents; state.pending = null;
  resetComposer(); $("#message-error").textContent = "";
  $("#empty-state").hidden = true; $("#conversation").hidden = false;
  showMessagePage(messages);
  renderAgents(); renderRooms();
  history.replaceState(null, "", `/${id}`); applyPanelWidths();
  globalThis.CovenantMobile?.roomSelected();
  const target = messages.focus_id ? $("#messages").querySelector(`:scope > [data-id="${messages.focus_id}"]`) : null;
  if (target) {
    const box = $("#message-scroll");
    box.scrollTop += target.getBoundingClientRect().top - box.getBoundingClientRect().top - 24;
    target.classList.add("message-unread-focus");
    target.setAttribute("tabindex", "-1"); target.focus({preventScroll: true});
    updateScrollBottomButton();
  } else scrollBottom();
  state.page.lastTop = $("#message-scroll").scrollTop;
  markCurrentRoomRead();
  fillShortPage();
}
// A focused response pages forward from the mention. A regular response pages
// backward from the tail. Only the former can have a gap below the last row.
function showMessagePage(result) {
  state.cursor = result.next_cursor;
  state.first = result.messages[0]?.id || 0;
  state.page = {
    articles: new Map(), hasNewer: Boolean(result.focus_id && result.has_more),
    latestAgentId: state.rooms.find(r => r.id === state.room.id)?.latest_agent_message_id || 0,
    lastTop: 0, loadingNewer: false, jumping: false
  };
  pendingScrollActivity = false;
  $("#messages").replaceChildren();
  $("#load-older").hidden = !(result.has_older ?? result.has_more);
  $("#load-older").disabled = false;
  appendMessages(result.messages, false);
  $("#no-messages").hidden = result.messages.length > 0;
}
function clearMessageHighlight() {
  for (const message of $("#messages").querySelectorAll(".message-unread-focus")) {
    message.classList.remove("message-unread-focus");
    message.removeAttribute("tabindex");
    if (document.activeElement === message) message.blur();
  }
}
$(".chat-column").addEventListener("click", clearMessageHighlight);
let pendingScrollActivity = false;
function updateScrollBottomButton() {
  const box = $("#message-scroll");
  const away = Boolean(state.me && state.room && (state.page?.hasNewer || box.scrollHeight - box.scrollTop - box.clientHeight >= 100));
  $("#back-to-bottom").hidden = !away;
  if (!away) pendingScrollActivity = false;
  $("#scroll-new-activity").hidden = !pendingScrollActivity;
}
function scrollBottom() {
  const box = $("#message-scroll"); box.scrollTop = box.scrollHeight;
  updateScrollBottomButton();
}
async function goToLatest(focus = true) {
  const page = state.page, generation = state.generation;
  if (!state.room || !page || page.jumping) return;
  if (page.hasNewer) {
    page.jumping = true;
    try {
      const result = await api(`/api/rooms/${state.room.id}/messages?before=9223372036854775807&limit=${FIRST_PAGE}`);
      if (page !== state.page || generation !== state.generation) return;
      showMessagePage(result);
    } finally {page.jumping = false;}
  }
  scrollBottom(); markCurrentRoomRead();
  fillShortPage();
  if (focus) $("#message-scroll").focus({preventScroll: true});
}
$("#back-to-bottom").onclick = () => goToLatest().catch(error => toast(error.message));
$("#message-scroll").addEventListener("scroll", updateScrollBottomButton, {passive: true});
const scrollBottomObserver = new ResizeObserver(updateScrollBottomButton);
scrollBottomObserver.observe($("#message-scroll"));
scrollBottomObserver.observe($("#messages"));
function senderColors(handle) {
  let hash = 0;
  for (const char of handle) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  if (handle === "operator") return {foreground:"var(--accent)", background:"var(--own-bubble)"};
  const hue = hash % 360;
  return {foreground: `hsl(${hue}, 65%, var(--sender-lightness, 78%))`, background: `hsl(${hue}, 30%, var(--sender-background-lightness, 23%))`};
}
const avatarSymbols = Object.freeze({
  crown: [["path", {d:"m3 6 4 4 5-6 5 6 4-4-2 11H5L3 6Zm2 14h14"}]],
  raven: [["path", {d:"M4 18l3-5V9l4-5 5 1 2 3 4 2-5 1-1 5-5 3-7-1Z"}], ["path", {d:"m7 13 5-3-2 6M9 19v2m4-3v3"}], ["circle", {cx:"14",cy:"7",r:".7",fill:"currentColor",stroke:"none"}]],
  moon: [["path", {d:"M20 15.3A8.5 8.5 0 0 1 8.7 4 8.5 8.5 0 1 0 20 15.3Z"}]],
  key: [["circle", {cx:"8",cy:"8",r:"4"}], ["path", {d:"m11 11 9 9m-4-4 2-2m0 4 2-2"}]],
  eye: [["path", {d:"M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Z"}], ["circle", {cx:"12",cy:"12",r:"3"}]],
  flame: [["path", {d:"M13 2c1 5-4 6-4 10-2-1-2-3-2-3-4 4-3 12 5 12 7 0 9-7 6-11-1 2-2 2-2 2 1-4-1-7-3-10Z"}], ["path", {d:"M12 15c-3 3-2 6 1 6 3-1 3-3-1-6Z"}]]
});
function participantFor(handle) {
  return state.agents.find(agent => agent.handle === handle || agent.aliases?.includes(handle));
}
function participantLabel(handle) {
  const agent = participantFor(handle);
  return agent?.display_name ? `${agent.display_name} (@${agent.handle})` : agent?.handle || handle;
}
function agentAvatarId(handle) {
  if (handle === "operator") return "crown";
  const choice = participantFor(handle)?.avatar_id;
  return Object.hasOwn(avatarSymbols, choice) ? choice : "initials";
}
function senderAvatar(handle) {
  const choice = agentAvatarId(handle);
  const avatar = element("div", "avatar" + (handle === "operator" ? " operator-avatar" : ""));
  avatar.dataset.sender = handle; avatar.dataset.avatar = choice;
  if (choice === "initials") avatar.textContent = handle.slice(0, 2).toUpperCase();
  else {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("aria-hidden", "true"); svg.setAttribute("focusable", "false");
    for (const [tag, attrs] of avatarSymbols[choice]) {
      const shape = document.createElementNS("http://www.w3.org/2000/svg", tag);
      for (const [name, value] of Object.entries(attrs)) shape.setAttribute(name, value);
      svg.append(shape);
    }
    avatar.append(svg); avatar.title = `${handle} · ${choice}`;
  }
  const colors = senderColors(handle);
  avatar.style.color = colors.foreground; avatar.style.backgroundColor = colors.background;
  return avatar;
}
function refreshMessageAvatars() {
  for (const label of $("#messages").querySelectorAll(".sender-label[data-handle]")) {
    const name = participantLabel(label.dataset.handle);
    if (label.textContent !== name) label.textContent = name;
  }
  for (const node of $("#messages").querySelectorAll(".avatar[data-sender]")) {
    if (node.dataset.avatar !== agentAvatarId(node.dataset.sender)) node.replaceWith(senderAvatar(node.dataset.sender));
  }
}
function updateMessageReceipts(article, receipts) {
  let container = article.querySelector(".message-receipts");
  if (!container) {
    container = element("div", "message-receipts");
    article.querySelector(".message-meta").append(container);
  }
  const snapshot = JSON.stringify(receipts || []);
  if (container.dataset.snapshot === snapshot) return;
  const expanded = new Set(Array.from(container.querySelectorAll("details[open]")).map(node => node.dataset.handle));
  const focusedHandle = container.contains(document.activeElement) ? document.activeElement.closest("details")?.dataset.handle : null;
  container.dataset.snapshot = snapshot;
  article.dataset.pendingReceipt = String(Boolean(receipts?.some(r => r.status !== "answered" && !r.revoked)));
  container.replaceChildren();
  if (!receipts?.length) {
    container.append(element("span", "receipt-unavailable", "Delivery tracking unavailable"));
    return;
  }
  const labels = {queued: "Queued", delivered: "Delivered", acknowledged: "Acknowledged", answered: "Answered"};
  const modes = {polling: "Polling", codex: "Codex background", claude: "Claude channel", catch_up: "Join catch-up"};
  for (const receipt of receipts) {
    const details = element("details", "recipient-receipt"); details.dataset.handle = receipt.handle;
    details.open = expanded.has(receipt.handle);
    const summary = element("summary", "receipt-status", `${receipt.handle}: ${labels[receipt.status] || "Unknown"}`);
    if (receipt.last_error || receipt.delivery_error) summary.append(element("span", "receipt-warning", " · attention"));
    details.append(summary);
    const info = element("div", "receipt-details");
    for (const [key, label] of [["queued_at", "Queued"], ["delivered_at", "Delivered"], ["acknowledged_at", "Acknowledged"], ["answered_at", "Answered"]]) {
      if (receipt[key] != null) info.append(element("div", "", `${label}: ${new Date(receipt[key] * 1000).toLocaleString()}`));
    }
    info.append(element("div", "", `Delivery: ${modes[receipt.delivery_mode] || "Awaiting transport confirmation"}`));
    if (receipt.current_mode) info.append(element("div", "", `Last reported connection: ${modes[receipt.current_mode] || receipt.current_mode} · ${receipt.delivery_state}`));
    if (receipt.delivery_updated_at != null) info.append(element("div", "", `Connection report: ${new Date(receipt.delivery_updated_at * 1000).toLocaleString()}`));
    if (receipt.revoked) info.append(element("div", "", "Agent access revoked"));
    if (receipt.reply_id) info.append(element("div", "", `Linked reply: #${receipt.reply_id}`));
    if (receipt.last_error || receipt.delivery_error) info.append(element("div", "receipt-error", receipt.last_error || receipt.delivery_error));
    info.append(element("div", "receipt-meaning", "Delivered confirms transport. Acknowledged confirms an explicit receipt. Answered confirms a linked reply."));
    details.append(info); container.append(details);
    if (focusedHandle === receipt.handle) summary.focus({preventScroll: true});
  }
}
async function refreshReceipts(roomId, generation, participantsChanged = false) {
  const page = state.page;
  const selector = participantsChanged ? ".operator-message" : '.operator-message[data-pending-receipt="true"]';
  const articles = Array.from($("#messages").querySelectorAll(selector));
  for (let offset = 0; offset < articles.length; offset += 100) {
    const batch = articles.slice(offset, offset + 100);
    let result;
    try { result = await api(`/api/rooms/${roomId}/message-receipts?ids=${batch.map(a => a.dataset.id).join(",")}`); }
    catch (error) { if (error.status === 404) return; throw error; }
    if (generation !== state.generation || page !== state.page || !state.me) return;
    const scroll = $("#message-scroll"), stick = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 100;
    for (const article of batch) updateMessageReceipts(article, result.receipts[article.dataset.id] || []);
    if (stick) scrollBottom();
  }
}
const threadViews = new WeakMap();
function clearReplyTarget() {
  state.replyTo = null; $("#reply-context").hidden = true; $("#reply-label").textContent = "";
}
function setReplyTarget(message) {
  if (!state.room || state.room.status === "archived") return;
  state.replyTo = {id: message.id, sender: message.sender}; state.pending = null;
  $("#reply-label").textContent = `Replying to ${message.sender} · #${message.id}`;
  $("#reply-context").hidden = false;
  const input = $("#message-text");
  let recipient = message.sender === "operator" ? (message.targets || []).find(handle => handle !== "operator") || "everyone" : message.sender;
  recipient = participantFor(recipient)?.handle || recipient;
  if (!["operator", "everyone"].includes(recipient) && !state.agents.some(a => a.handle === recipient && !a.revoked)) recipient = "everyone";
  if (!input.value.trim() && !composerRecipients.length) {
    input.value = `@${recipient} `;
    state.replyTo.addedRecipient = recipient;
  } else {
    syncComposer();
    if (!composerRecipients.includes(recipient)) {
      composerRecipients.push(recipient);
      state.replyTo.addedRecipient = recipient;
    }
  }
  syncComposer(); input.focus();
}
// Cancelling a reply also removes the recipient the reply filled in; the operator's own text and recipients stay.
function cancelReply() {
  const added = state.replyTo?.addedRecipient, input = $("#message-text");
  clearReplyTarget();
  if (!added) return;
  const index = composerRecipients.indexOf(added);
  if (index >= 0) composerRecipients.splice(index, 1);
  else if (input.value.startsWith(`@${added} `)) input.value = input.value.slice(added.length + 2);
  state.pending = null; syncComposer(false); input.focus();
}
$("#cancel-reply").onclick = cancelReply;
async function loadThread(details) {
  const view = threadViews.get(details);
  if (!view || view.busy || !details.open || view.generation !== state.generation) return;
  view.busy = true;
  const retrying = Boolean(view.error.textContent);
  if (!view.moreButton.hidden) view.moreButton.disabled = true;
  if (retrying) view.error.textContent = "";
  try {
    const result = await api(`/api/rooms/${view.roomId}/threads/${view.messageId}?after=${view.cursor}&limit=20`);
    if (view.generation !== state.generation || !state.me || !details.isConnected) return;
    if (view.loaded && !retrying && !result.messages.length && view.more === result.has_more) return;
    if (!view.loaded && result.root.id !== view.messageId) {
      view.body.append(element("p", "thread-root-label", "Thread started here"), renderMessage(result.root, true));
    }
    for (const message of result.messages) {
      if (!view.body.querySelector(`[data-id="${message.id}"]`)) {
        const article = renderMessage(message, true);
        groupMessage(article, view.body.lastElementChild);
        view.body.append(article); view.count++;
      }
    }
    view.loaded = true; view.cursor = result.next_cursor; view.more = result.has_more;
    view.summary.textContent = `Thread · ${view.count}${view.more ? "+" : ""} ${view.count === 1 && !view.more ? "reply" : "replies"}`;
    view.moreButton.hidden = !view.more; view.moreButton.textContent = "Load more replies";
    if (!view.count && result.root.id === view.messageId) {
      if (!view.body.querySelector(".thread-empty")) view.body.append(element("p", "thread-empty muted", "No replies yet."));
    } else {view.body.querySelector(".thread-empty")?.remove();}
  } catch (error) {
    if (view.generation !== state.generation || !state.me) return;
    view.error.textContent = error.status === 404 ? "Thread unavailable. Update the server to enable threads." : error.message;
    view.moreButton.hidden = false; view.moreButton.textContent = "Retry";
  } finally {view.busy = false; if (view.moreButton.disabled) view.moreButton.disabled = false;}
}
async function refreshThreads() {
  for (const details of $("#messages").querySelectorAll(".message-thread[open]")) {
    const view = threadViews.get(details);
    if (view && !view.more) await loadThread(details);
  }
}
function groupMessage(article, previous) {
  const elapsed = previous ? Number(article.dataset.createdAt) - Number(previous.dataset.createdAt) : NaN;
  const grouped = !!previous && article.dataset.groupKey === previous.dataset.groupKey && elapsed >= 0 && elapsed < 300;
  article.classList.toggle("message-continuation", grouped);
}
function renderMessage(message, inThread = false) {
  const own = message.sender === "operator";
  const article = element("article", "message" + (own ? " operator-message" : "")); article.dataset.id = message.id;
  const avatar = senderAvatar(message.sender);
  const main = element("div", "message-main"), meta = element("div", "message-meta");
  const stamp = element("time", "message-time", timeText(message.created_at)); stamp.dateTime = new Date(message.created_at * 1000).toISOString(); stamp.title = new Date(message.created_at * 1000).toLocaleString();
  const label = element("strong", "sender-label", participantLabel(message.sender)), colors = senderColors(message.sender);
  label.dataset.handle = message.sender;
  label.style.color = colors.foreground;
  meta.append(stamp);
  const bubble = element("div", "message-bubble");
  const routing = element("div", "message-routing");
  routing.append(label);
  bubble.append(routing);
  const {recipients, body} = CovenantMarkdown.splitRecipients(message.text);
  article.dataset.createdAt = message.created_at;
  if (message.reply_to) article.dataset.replyTo = message.reply_to;
  if (message.thread_root) article.dataset.threadRoot = message.thread_root;
  article.dataset.groupKey = JSON.stringify([message.sender, [...new Set(recipients)].sort(), message.reply_to || null]);
  if (recipients.length) {
    const addresses = element("span", "message-recipients");
    recipients.forEach((handle, index) => addresses.append(element("span", "mention message-recipient", "@" + handle + (index < recipients.length - 1 ? ", " : ""))));
    routing.append(element("span", "message-route-arrow", " → "), addresses);
  }
  if (message.reply_to) {
    const parent = element("span", "reply-reference", `Reply to #${message.reply_to}`);
    bubble.append(parent);
  }
  const content = element("div", "markdown-content");
  // Only the bundled, HTML-disabled parser may produce message HTML.
  content.innerHTML = CovenantMarkdown.render(body);
  bubble.append(content, meta);
  main.append(bubble); article.append(avatar, main);
  if (own) updateMessageReceipts(article, message.receipts);
  const actions = element("div", "message-actions");
  const reply = element("button", "reply-button", "Reply"); reply.type = "button";
  reply.disabled = state.room?.status === "archived";
  reply.setAttribute("aria-label", `Reply to message #${message.id} from ${message.sender}`);
  // Keep the focused composer from collapsing and moving the Reply button before click.
  reply.addEventListener("pointerdown", event => {
    if (event.button === 0 && document.activeElement === $("#message-text")) event.preventDefault();
  });
  reply.onclick = () => setReplyTarget(message); actions.append(reply); main.append(actions);
  globalThis.CovenantSwipeReply?.attach(bubble, () => setReplyTarget(message), article);
  if (!inThread) {
    const details = element("details", "message-thread"), summary = element("summary", "thread-summary", "View thread");
    const body = element("div", "thread-body"), error = element("p", "error thread-error");
    const more = element("button", "thread-more", "Load more replies"); more.type = "button"; more.hidden = true;
    details.hidden = !message.has_thread && !message.reply_to;
    actions.classList.toggle("has-thread", !details.hidden);
    details.append(summary, body, error, more); actions.append(details);
    threadViews.set(details, {messageId: message.id, roomId: state.room.id, generation: state.generation,
      cursor: 0, loaded: false, busy: false, more: false, count: 0, body, error, moreButton: more, summary});
    details.ontoggle = () => {if (details.open) loadThread(details);};
    more.onclick = () => loadThread(details);
  }
  return article;
}
// Pages are contiguous and chronological. Only the new rows, their immediate
// neighbour and the parents of new replies can change grouping or thread UI.
function insertMessages(messages, prepend = false) {
  const list = $("#messages"), index = state.page.articles;
  const fragment = document.createDocumentFragment();
  let previous = prepend ? null : list.lastElementChild;
  for (const message of messages) {
    if (index.has(message.id)) continue;
    const article = renderMessage(message);
    index.set(message.id, article);
    groupMessage(article, previous);
    previous = article;
    fragment.append(article);
    for (const id of [message.reply_to, message.thread_root]) {
      if (!id) continue;
      const details = index.get(id)?.querySelector(".message-thread");
      if (details?.hidden) {
        details.hidden = false;
        details.parentElement.classList.add("has-thread");
      }
    }
  }
  if (!fragment.childElementCount) return false;
  if (prepend && list.firstElementChild) groupMessage(list.firstElementChild, previous);
  if (prepend) list.prepend(fragment);
  else list.append(fragment);
  state.first = Number(list.firstElementChild.dataset.id);
  return true;
}
function appendMessages(messages, follow = true) {
  if (!messages.length) return;
  const scroll = $("#message-scroll");
  const stick = follow && scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 100;
  if (!insertMessages(messages)) return;
  $("#no-messages").hidden = true;
  if (stick) scrollBottom();
  else {
    if (follow) pendingScrollActivity = true;
    updateScrollBottomButton();
  }
}
async function loadOlder() {
  const generation = state.generation, room = state.room, page = state.page;
  if (!room || !page || page.loadingOlder || page.jumping || $("#load-older").hidden) return;
  page.loadingOlder = true; $("#load-older").disabled = true;
  try {
    const result = await api(`/api/rooms/${room.id}/messages?before=${state.first}&limit=${OLDER_PAGE}`);
    if (generation !== state.generation || page !== state.page || page.jumping) return;
    const box = $("#message-scroll"), anchor = $("#messages").firstElementChild;
    const top = anchor.getBoundingClientRect().top;
    insertMessages(result.messages, true);
    $("#load-older").hidden = !result.has_more;
    // Correct only the remaining shift after native browser scroll anchoring.
    const delta = anchor.getBoundingClientRect().top - top;
    box.scrollTop += delta;
    page.lastTop = box.scrollTop;
  } catch(error) {
    if (page === state.page && generation === state.generation) toast(error.message);
    return;
  } finally {
    page.loadingOlder = false;
    if (page === state.page) $("#load-older").disabled = false;
  }
  fillShortPage();
}
function loadOlderNearTop() {
  if (state.room && !$("#load-older").hidden && $("#message-scroll").scrollTop < 600) loadOlder();
}
async function loadNewer() {
  const page = state.page, generation = state.generation;
  if (!page?.hasNewer || page.loadingNewer || page.jumping) return;
  page.loadingNewer = true;
  try {
    const result = await api(`/api/rooms/${state.room.id}/messages?after=${state.cursor}&limit=${OLDER_PAGE}`);
    if (page !== state.page || generation !== state.generation || page.jumping) return;
    appendMessages(result.messages, false);
    state.cursor = result.next_cursor;
    page.hasNewer = result.has_more;
    updateScrollBottomButton();
    markCurrentRoomRead();
  } catch(error) {
    if (page === state.page && generation === state.generation) toast(error.message);
    return;
  } finally {page.loadingNewer = false;}
  fillShortPage();
}
function fillShortPage() {
  const box = $("#message-scroll");
  if (!box.clientHeight || box.scrollHeight > box.clientHeight + 1) return;
  if (state.page?.hasNewer) loadNewer();
  else loadOlderNearTop();
}
$("#load-older").onclick = () => loadOlder();
$("#message-scroll").addEventListener("scroll", () => {
  const page = state.page, box = $("#message-scroll");
  if (!page) return;
  if (box.scrollTop === page.lastTop) return;
  const down = box.scrollTop > page.lastTop;
  page.lastTop = box.scrollTop;
  if (down && page.hasNewer && box.scrollHeight - box.clientHeight - box.scrollTop < 400) loadNewer();
  else if (!down) loadOlderNearTop();
}, {passive:true});
function seenText(agent) {
  if (agent.revoked) return "Access revoked";
  if (!agent.joined_at) return "Waiting to join";
  const seconds = Math.max(0, (Date.now() / 1000) - agent.last_seen);
  return seconds < 40 ? "Seen just now" : seconds < 3600 ? `Seen ${Math.floor(seconds / 60)} min ago` : "Seen " + new Date(agent.last_seen * 1000).toLocaleString();
}
const releasingFileLocks = new Set();
async function releaseFileLock(lockId, roomId, button) {
  if (releasingFileLocks.has(lockId) || state.room?.id !== roomId) return;
  const generation = state.generation;
  releasingFileLocks.add(lockId); button.disabled = true;
  try {
    const lease = await api(`/api/rooms/${roomId}/file-locks/${lockId}`);
    if (state.room?.id !== roomId || state.generation !== generation) return;
    const seconds = Math.max(0, Math.ceil(lease.expires_at - lease.server_time));
    if (!confirm(`Release @${lease.owner}'s reservation for ${lease.paths.length} file(s)?\n\n${lease.paths.join("\n")}\n\nLease expires in ${seconds}s.\nThe owning agent may still be running and could continue editing. Release only after confirming it has stopped editing.`)) return;
    const result = await api(`/api/rooms/${roomId}/file-locks/${lockId}/release`, {method: "POST"});
    if (state.room?.id === roomId && state.generation === generation) renderFileLocks(result.file_locks);
    toast(`Released ${result.released} file reservation${result.released === 1 ? "" : "s"}`);
  } catch (error) {toast(error.message);}
  finally {releasingFileLocks.delete(lockId); button.disabled = false;}
}
function timeRemaining(interval) {
  const seconds = Math.max(0, Math.ceil(interval)), minutes = Math.floor(seconds / 60);
  return minutes ? `Expires in ${minutes}m ${seconds % 60}s` : `Expires in ${seconds}s`;
}
function renderFileLocks(result, roomId = state.room?.id) {
  const list = $("#file-lock-list"), empty = $("#file-lock-empty");
  const locks = result?.locks || [];
  const signature = JSON.stringify([roomId, !!result, result?.truncated, locks]);
  if (list.lockSignature === signature) {
    locks.forEach((lock, i) => {
      const expiry = list.children[i].querySelector(".file-lock-expiry");
      const text = timeRemaining(lock.expires_at - result.server_time);
      if (expiry.textContent !== text) expiry.textContent = text;
    });
    return;
  }
  list.lockSignature = signature;
  list.replaceChildren();
  $("#file-lock-count").textContent = result ? `${locks.length}${result.truncated ? "+" : ""}` : "";
  $("#file-lock-limit").hidden = !result?.truncated;
  empty.hidden = locks.length > 0;
  empty.textContent = result ? "No files currently reserved." : "File-lock visibility unavailable until the server is updated.";
  for (const lock of locks) {
    const item = element("li", "file-lock-item");
    const owner = element("strong", "file-lock-owner", lock.owner);
    const colors = senderColors(lock.owner); owner.style.color = colors.foreground;
    const path = element("code", "file-lock-path", lock.path); path.title = lock.path;
    const expiry = element("time", "file-lock-expiry", timeRemaining(lock.expires_at - result.server_time));
    expiry.dateTime = new Date(lock.expires_at * 1000).toISOString();
    expiry.title = `Expires ${new Date(lock.expires_at * 1000).toLocaleString()}`;
    const exact = element("span", "file-lock-exact", new Date(lock.expires_at * 1000).toLocaleTimeString());
    item.append(owner, path, expiry, exact);
    if (lock.lock_id) {
      const release = element("button", "file-lock-release quiet danger", "Release lock");
      release.type = "button"; release.title = "Release this reservation and all files it covers";
      release.setAttribute("aria-label", `Release ${lock.owner}'s reservation for ${lock.path}`);
      release.disabled = releasingFileLocks.has(lock.lock_id);
      release.onclick = () => releaseFileLock(lock.lock_id, roomId, release);
      item.append(release);
    }
    list.append(item);
  }
}
function renderAgents() {
  globalThis.CovenantParticipantMenu?.sync();
  const list = $("#agent-list"); list.replaceChildren();
  $("#participant-count").textContent = state.agents.filter(a => !a.revoked).length + 1;
  for (const agent of state.agents) {
    const row = element("div", "participant" + (agent.revoked ? " revoked" : ""));
    const info = element("div", "participant-info");
    const name = element("div", "participant-name");
    const dot = element("span", "participant-status-dot"); dot.dataset.level = "neutral"; dot.setAttribute("aria-hidden", "true");
    name.append(element("strong", "", agent.display_name || "@" + agent.handle), dot);
    const status = element("small", "participant-status", "Status loading…"); status.dataset.agentId = agent.id;
    info.append(name);
    if (agent.display_name) info.append(element("small", "", "@" + agent.handle));
    info.append(status, element("small", "participant-seen", seenText(agent)));
    globalThis.CovenantParticipantStatus?.paint(agent.id, dot, status);
    const approval = element("small", "approval-connection", "Approvals: setup required");
    approval.dataset.agentId = agent.id;
    approval.title = "Codex connects through its registered session. Claude needs the one-time setup command and a room join.";
    info.append(approval);
    globalThis.CovenantApprovalConnections?.paint(approval);
    const pokeLine = globalThis.CovenantPoke?.line(agent);
    if (pokeLine) info.append(pokeLine);
    row.append(senderAvatar(agent.handle), info); list.append(row);
    if (state.room.status !== "archived") {
      const controls = element("div", "participant-controls");
      if (!agent.revoked && globalThis.CovenantPoke) {
        const poke = globalThis.CovenantPoke.button(agent); controls.append(poke); globalThis.CovenantPoke.paint(agent, pokeLine, poke);
      }
      const rename = element("button", "", "Rename"); rename.setAttribute("aria-label", `Rename ${agent.handle}`);
      rename.onclick = () => openParticipantRename(agent); controls.append(rename);
      const renew = element("button", "", "Renew token"); renew.setAttribute("aria-label", `Renew token for ${agent.handle}`);
      renew.onclick = () => renewAgent(agent); controls.append(renew);
      if (!agent.revoked) {const revoke = element("button", "", "Revoke"); revoke.setAttribute("aria-label", `Revoke ${agent.handle}`); revoke.onclick = () => revokeAgent(agent); controls.append(revoke);}
      const remove = element("button", "", "Remove"); remove.setAttribute("aria-label", `Remove ${agent.handle}`); remove.onclick = () => removeAgent(agent); controls.append(remove);
      controls.hidden = true; list.append(controls);
      globalThis.CovenantParticipantMenu?.attach(row, controls, agent);
    }
  }
}
async function roomAction(status, target = state.room) {
  if (!target) return; const id = target.id;
  if (status === "archived" && !confirm("Archive this conversation? Messages will remain available and agents will stop their polling loops.")) return;
  try {const room = await api(`/api/rooms/${id}`, {method: "PATCH", body: JSON.stringify({status})}); if (state.room?.id === id) {updateRoom(room); renderAgents();} await setFilter(status === "archived"); toast(status === "active" ? "Conversation active" : `Conversation ${status}`);}
  catch (error) {toast(error.message);}
}
$("#pause-room").onclick = () => roomAction(state.room.status === "paused" ? "active" : "paused");
$("#archive-room").onclick = () => roomAction(state.room.status === "archived" ? "active" : "archived");
function clearConversation() {
  clearReplyTarget();
  hideMentions();
  state.generation++; state.room = null; state.agents = []; state.cursor = 0; state.first = 0; state.page = null; state.pending = null; applyPanelPreferences();
  $("#messages").replaceChildren(); $("#agent-list").replaceChildren(); resetComposer();
  clearInvite(); document.querySelectorAll("dialog[open]").forEach(d => d.close());
  $("#conversation").hidden = true; $("#empty-state").hidden = true;
  history.replaceState(null, "", "/"); renderRooms();
}
const deletingRooms = new Set();
async function deleteRoom(target = state.room) {
  if (!target || deletingRooms.has(target.id)) return;
  const {id, title} = target;
  if (!confirm(`Permanently delete "${title}"? All messages and agent access will be removed. This cannot be undone.`)) return;
  deletingRooms.add(id);
  const button = $("#delete-room"); button.disabled = true;
  try {
    if (target.status !== "archived") {
      const archived = await api(`/api/rooms/${id}`, {method: "PATCH", body: JSON.stringify({status: "archived"})});
      if (state.room?.id === id) {updateRoom(archived); renderAgents();}
    }
    await api(`/api/rooms/${id}`, {method: "DELETE"});
    if (state.room?.id === id) clearConversation();
    await refreshRooms(); toast("Conversation permanently deleted");
  } catch (error) {toast(error.message);} finally {deletingRooms.delete(id); button.disabled = false;}
}
$("#delete-room").onclick = () => deleteRoom();
let roomMenuTarget = null;
function closeRoomMenu(restoreFocus = false) {
  const id = roomMenuTarget?.id;
  $("#room-menu").hidden = true; roomMenuTarget = null;
  if (restoreFocus && id) document.querySelector(`.room-item[data-room-id="${id}"]`)?.focus();
}
function openRoomMenu(room, x, y) {
  roomMenuTarget = room;
  const menu = $("#room-menu");
  $("#menu-archive").textContent = room.status === "archived" ? "Restore" : "Archive";
  $("#menu-delete").disabled = deletingRooms.has(room.id);
  menu.setAttribute("aria-label", `Actions for ${room.title}`); menu.hidden = false;
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - menu.offsetHeight - 8))}px`;
  $("#menu-archive").focus();
}
$("#menu-archive").onclick = () => {
  const room = roomMenuTarget; closeRoomMenu(true);
  if (room) roomAction(room.status === "archived" ? "active" : "archived", room);
};
$("#menu-delete").onclick = () => {
  const room = roomMenuTarget; closeRoomMenu(true);
  if (room) deleteRoom(room);
};
document.addEventListener("pointerdown", event => {
  if (!$("#room-menu").contains(event.target)) closeRoomMenu();
});
document.addEventListener("keydown", event => {
  if ($("#room-menu").hidden) return;
  if (event.key === "Escape") {event.preventDefault(); closeRoomMenu(true);}
  else if (event.key === "Tab") closeRoomMenu();
  else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
    event.preventDefault();
    const items = [...$("#room-menu").querySelectorAll("button:not(:disabled)")];
    const current = items.indexOf(document.activeElement);
    const index = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 :
      (current + (event.key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
    items[index]?.focus();
  }
});
$("#room-list").addEventListener("scroll", () => closeRoomMenu());
window.addEventListener("resize", () => closeRoomMenu());
function openDialog(id) {const dialog = $(id); const form = dialog.querySelector("form"); if (form) form.reset(); const error = dialog.querySelector(".dialog-error"); if (error) error.textContent = ""; dialog.showModal();}
$("#new-room").onclick = $("#empty-new-room").onclick = () => openDialog("#room-dialog");
$("#add-agent").onclick = () => openDialog("#agent-dialog");
document.querySelectorAll(".close-dialog").forEach(button => button.onclick = () => button.closest("dialog").close());
$("#invite-dialog").addEventListener("close", clearInvite);
$("#room-form").addEventListener("submit", async (event) => {
  event.preventDefault(); const form = event.currentTarget, button = form.querySelector("button[type=submit]"); button.disabled = true;
  try {const room = await api("/api/rooms", {method: "POST", body: JSON.stringify(Object.fromEntries(new FormData(form)))}); $("#room-dialog").close(); await setFilter(false); await selectRoom(room.id);}
  catch(error) {form.querySelector(".dialog-error").textContent = error.message;} finally {button.disabled = false;}
});
let currentInvite = null;
function clearInvite() {
  currentInvite = null;
  $("#invite-text").value = "";
  $("#invite-include-http").checked = false;
}
function renderInvite() {
  if (!currentInvite) return;
  $("#invite-text").value = currentInvite.instructions + ($("#invite-include-http").checked ? currentInvite.http : "");
  $("#copy-invite").textContent = "Copy connection instructions";
}
function showInvite(data, includeHttp = false) {
  currentInvite = {instructions: data.instructions, http: data.http_instructions || ""};
  const toggle = $("#invite-include-http");
  toggle.disabled = !currentInvite.http;
  toggle.checked = Boolean(includeHttp && currentInvite.http);
  toggle.title = currentInvite.http ? "Include direct HTTP instructions for agents without Covenant MCP tools." : "Restart Covenant to enable invitation format options.";
  $("#invite-title").textContent = "Connect @" + data.handle;
  renderInvite();
  $("#invite-dialog").showModal();
}
$("#invite-include-http").addEventListener("change", renderInvite);
$("#agent-form").addEventListener("submit", async (event) => {
  event.preventDefault(); const form = event.currentTarget, button = form.querySelector("button[type=submit]"); button.disabled = true;
  const id = state.room.id, includeHttp = $("#agent-include-http").checked;
  try {const data = await api(`/api/rooms/${id}/agents`, {method: "POST", body: JSON.stringify(Object.fromEntries(new FormData(form)))}); $("#agent-dialog").close(); showInvite(data, includeHttp); await refreshCurrent();}
  catch(error) {form.querySelector(".dialog-error").textContent = error.message;} finally {button.disabled = false;}
});
$("#copy-invite").onclick = async () => {
  try {await navigator.clipboard.writeText($("#invite-text").value); $("#copy-invite").textContent = "Copied — paste into the agent session";}
  catch {$("#invite-text").focus(); $("#invite-text").select(); toast("Instructions selected. Use your keyboard's copy command.");}
};
let renamingParticipant = null;
function openParticipantRename(agent) {
  renamingParticipant = {id: agent.id, roomId: state.room.id};
  $("#rename-handle").value = agent.handle;
  $("#rename-display-name").value = agent.display_name || "";
  $("#rename-participant-error").textContent = "";
  $("#rename-participant-dialog").showModal();
}
$("#rename-participant-form").addEventListener("submit", async event => {
  event.preventDefault(); const target = renamingParticipant;
  if (!target) return;
  const button = $("#rename-participant-save"); button.disabled = true;
  try {
    await api(`/api/rooms/${target.roomId}/agents/${target.id}`, {method: "PATCH", body: JSON.stringify({handle: $("#rename-handle").value, display_name: $("#rename-display-name").value})});
    $("#rename-participant-dialog").close();
    if (state.room?.id === target.roomId) await refreshCurrent();
    toast("Participant renamed");
  } catch(error) {$("#rename-participant-error").textContent = error.message;}
  finally {button.disabled = false;}
});
async function revokeAgent(agent) {
  if (!confirm(`Revoke @${agent.handle}'s access to this conversation?`)) return;
  try {await api(`/api/rooms/${state.room.id}/agents/${agent.id}/revoke`, {method: "POST"}); await refreshCurrent(); toast(`Access revoked for @${agent.handle}`);} catch(error) {toast(error.message);}
}
// An in-page confirmation: some browsers close their own confirm() prompt before it can be answered.
function confirmInPage(title, message, action) {
  const dialog = $("#confirm-dialog");
  $("#confirm-title").textContent = title; $("#confirm-message").textContent = message; $("#confirm-accept").textContent = action;
  return new Promise(resolve => {
    $("#confirm-accept").onclick = () => dialog.close("yes");
    $("#confirm-cancel").onclick = () => dialog.close("");
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "yes"), {once: true});
    dialog.returnValue = ""; dialog.showModal();
  });
}
async function removeAgent(agent) {
  if (!await confirmInPage(`Remove @${agent.handle}?`, "Their messages stay in the chat. Their access and status are deleted.", "Remove")) return;
  try {await api(`/api/rooms/${state.room.id}/agents/${agent.id}`, {method: "DELETE"}); await refreshCurrent(); toast(`Removed @${agent.handle}`);} catch(error) {toast(error.message);}
}
async function renewAgent(agent) {
  if (!confirm(`Generate a new token for @${agent.handle}? Their previous token will stop working.`)) return;
  try {const data = await api(`/api/rooms/${state.room.id}/agents/${agent.id}/rotate`, {method: "POST"}); showInvite(data); await refreshCurrent();} catch(error) {toast(error.message);}
}
const mentionState = {matches: [], index: 0, range: null};
const composerRecipients = [];
let recipientSignature = "", composerSizeSignature = "", composerFocused = false;
// The browser composer always sends as the operator, so the operator is never offered as a recipient.
function recipientHandles() {return [...new Set([...state.agents.filter(a => !a.revoked).map(a => a.handle).sort(), "everyone"])];}
function leadingTargets(text) {
  const targets = []; let match, rest = text;
  while ((match = /^@([a-z][a-z0-9_]{0,31})(?=\s|$)/.exec(rest))) {targets.push(match[1]); rest = rest.slice(match[0].length).trimStart();}
  return targets;
}
function composeMessage() {return CovenantComposer.serialize(composerRecipients, $("#message-text").value).trim();}
function resetComposer() {composerRecipients.length = 0; $("#message-text").value = ""; syncComposer(false);}
function syncComposer(extract = true) {
  const input = $("#message-text"), handles = recipientHandles();
  if (extract && !input.disabled) {
    const result = CovenantComposer.extractRecipients(input.value, handles);
    if (result.consumed) {
      const start = input.selectionStart, end = input.selectionEnd;
      for (const handle of result.recipients) if (!composerRecipients.includes(handle)) composerRecipients.push(handle);
      input.value = result.body;
      input.setSelectionRange(Math.max(0, start - result.consumed), Math.max(0, end - result.consumed));
    }
  }
  const signature = JSON.stringify([composerRecipients, handles, input.disabled]);
  if (signature !== recipientSignature) {
    recipientSignature = signature;
    const chips = $("#recipient-chips"); chips.replaceChildren();
    for (const handle of composerRecipients) {
      const chip = element("span", "recipient-chip" + (handles.includes(handle) ? "" : " unavailable"));
      const colors = senderColors(handle); chip.style.color = colors.foreground;
      chip.append(element("span", "", "@" + handle));
      const remove = element("button", "remove-recipient", "×"); remove.type = "button"; remove.disabled = input.disabled;
      remove.title = `Remove @${handle}`; remove.setAttribute("aria-label", remove.title);
      remove.onclick = () => {composerRecipients.splice(composerRecipients.indexOf(handle), 1); state.pending = null; syncComposer(false); $("#add-recipient").focus();};
      chip.append(remove); chips.append(chip);
    }
  }
  $("#add-recipient").disabled = input.disabled;
  const scroll = $("#message-scroll"), stick = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 100;
  const expanded = composerFocused || document.activeElement === input || Boolean(input.value || composerRecipients.length || state.replyTo);
  $("#message-form").setAttribute("data-expanded", String(expanded));
  const sizeSignature = JSON.stringify([input.value, input.clientWidth, expanded]);
  if (sizeSignature !== composerSizeSignature) {
    composerSizeSignature = sizeSignature;
    input.style.height = "auto";
    input.style.height = expanded ? Math.min(240, Math.max(56, input.scrollHeight)) + "px" : "24px";
    if (stick && state.room) scrollBottom();
  }
}
$("#message-form").addEventListener("focusin", () => {composerFocused = true; syncComposer(false);});
$("#message-form").addEventListener("focusout", event => {
  if (!$("#message-form").contains(event.relatedTarget)) {composerFocused = false; syncComposer(false);}
});
$("#message-form").addEventListener("click", event => {
  if (event.target === $("#message-form")) $("#message-text").focus();
});
$("#add-recipient").onclick = () => {
  const input = $("#message-text"); if (input.disabled) return;
  input.value = "@" + (input.value ? " " + input.value : "");
  input.focus(); input.setSelectionRange(1, 1); updateMentions();
};
function mentionRange(text, start, end) {
  if (start !== end) return null;
  const match = text.slice(0, start).match(/(?:^|\s)@([a-z0-9_]*)$/i);
  if (!match) return null;
  return {start: start - match[1].length - 1,
    end: start + text.slice(start).match(/^[a-z0-9_]*/i)[0].length, query: match[1].toLowerCase()};
}
function hideMentions() {
  $("#mention-picker").hidden = true; $("#mention-options").replaceChildren();
  $("#message-text").removeAttribute("aria-activedescendant");
  mentionState.matches = []; mentionState.range = null; mentionState.index = 0;
}
function updateMentions() {
  const input = $("#message-text");
  const range = mentionRange(input.value, input.selectionStart, input.selectionEnd);
  if (document.activeElement !== input || !state.room || input.disabled || !range) {hideMentions(); return;}
  const handles = recipientHandles();
  const matches = handles.filter(handle => handle.startsWith(range.query) && (range.start !== 0 || !composerRecipients.includes(handle)));
  if (!matches.length) {hideMentions(); return;}
  const selected = mentionState.matches[mentionState.index];
  mentionState.matches = matches; mentionState.range = range;
  mentionState.index = Math.max(0, matches.indexOf(selected));
  const list = $("#mention-options"); list.replaceChildren();
  matches.forEach((handle, index) => {
    const option = element("button", "mention-option"); option.type = "button"; option.tabIndex = -1;
    option.id = `mention-option-${index}`; option.setAttribute("role", "option");
    const info = element("span", "mention-option-info");
    info.append(element("span", "mention-option-name", "@" + handle), element("small", "", handle === "everyone" ? "All participants" : handle === "operator" ? "Human operator" : "Agent"));
    option.append(senderAvatar(handle), info, element("kbd", "mention-key", "Tab"));
    option.addEventListener("pointerdown", event => event.preventDefault());
    option.onclick = () => completeMention(index); list.append(option);
  });
  $("#mention-picker").hidden = false; selectMention(mentionState.index);
}
function selectMention(index) {
  mentionState.index = index;
  [...$("#mention-options").children].forEach((option, i) => option.setAttribute("aria-selected", String(i === index)));
  const selected = $("#mention-options").children[index];
  $("#message-text").setAttribute("aria-activedescendant", selected.id);
  selected.scrollIntoView({block: "nearest"});
}
function completeMention(index = mentionState.index) {
  const input = $("#message-text"), handle = mentionState.matches[index];
  const range = mentionRange(input.value, input.selectionStart, input.selectionEnd);
  if (!handle || !range || !state.room || input.disabled) {hideMentions(); return;}
  const tail = input.value.slice(range.end), separator = /^\s/.test(tail) ? "" : " ";
  const replacement = "@" + handle + separator;
  const value = input.value.slice(0, range.start) + replacement + tail;
  if (CovenantComposer.serialize(composerRecipients, value).length > input.maxLength) {$("#message-error").textContent = "Message is too long to complete this recipient."; return;}
  input.value = value;
  const cursor = range.start + replacement.length + (tail.startsWith(" ") ? 1 : 0);
  input.setSelectionRange(cursor, cursor); hideMentions(); syncComposer(); input.focus();
}
$("#message-text").addEventListener("input", event => {if (event?.isComposing) return; syncComposer(); updateMentions();});
$("#message-text").addEventListener("compositionend", () => {syncComposer(); updateMentions();});
$("#message-text").addEventListener("click", updateMentions);
$("#message-text").addEventListener("focus", updateMentions);
$("#message-text").addEventListener("blur", hideMentions);
$("#message-text").addEventListener("keyup", event => {
  if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) updateMentions();
});
$("#message-form").addEventListener("submit", async (event) => {
  event.preventDefault(); hideMentions(); syncComposer();
  const room = state.room, text = composeMessage(); if (!room || !$("#message-text").value.trim()) return;
  if (text.length > $("#message-text").maxLength) {$("#message-error").textContent = "Message and recipients exceed the 16,000-character limit."; return;}
  if (composerRecipients.some(handle => !recipientHandles().includes(handle))) {$("#message-error").textContent = "A selected recipient is no longer available. Remove them before sending."; return;}
  if (leadingTargets(text).includes("operator")) {$("#message-error").textContent = "You are the operator, so @operator would send this to yourself. Choose an agent or @everyone."; return;}
  if (!composerRecipients.length && !/^@[a-z]/.test(text)) {$("#message-error").textContent = "Choose a recipient with @ before sending."; $("#add-recipient").focus(); return;}
  const replyTo = state.replyTo?.id || null;
  if (!state.pending || state.pending.text !== text || state.pending.room !== room.id || state.pending.reply_to !== replyTo) state.pending = {room: room.id, text, reply_to: replyTo, client_message_id: crypto.randomUUID()};
  const pending = state.pending, generation = state.generation; $("#send-message").disabled = true; $("#message-error").textContent = "";
  try {await api(`/api/rooms/${room.id}/messages`, {method: "POST", body: JSON.stringify({text, client_message_id: pending.client_message_id, ...(pending.reply_to ? {reply_to: pending.reply_to} : {})})});
    if (generation !== state.generation || state.room?.id !== room.id) return;
    if (composeMessage() === text && (state.replyTo?.id || null) === pending.reply_to) {resetComposer(); clearReplyTarget();}
    if (state.pending === pending) state.pending = null;
    if (!state.page?.hasNewer) await refreshCurrent();
    if (generation === state.generation && state.room?.id === room.id) await goToLatest(false);
  } catch(error) {if (state.room?.id === room.id) $("#message-error").textContent = error.message;}
  finally {$("#send-message").disabled = state.room?.status === "archived";}
});
$("#message-text").addEventListener("keydown", event => {
  if (event.isComposing) return;
  if (!$("#mention-picker").hidden) {
    if ((event.key === "Tab" || event.key === "Enter") && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault(); completeMention(); return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault(); selectMention((mentionState.index + (event.key === "ArrowDown" ? 1 : -1) + mentionState.matches.length) % mentionState.matches.length); return;
    }
    if (event.key === "Escape") {event.preventDefault(); hideMentions(); return;}
  }
  if (event.key === "Enter" && !event.shiftKey && !globalThis.CovenantMobile?.isMobile) {event.preventDefault(); if (!$("#send-message").disabled) $("#message-form").requestSubmit();}
});
function participantSignature(agents) {
  return JSON.stringify(agents.map(a => [a.id, a.handle, a.display_name, a.aliases, a.avatar_id, a.revoked]));
}
async function refreshCurrent() {
  if (!state.room || !state.me) return;
  const id = state.room.id, generation = state.generation, page = state.page, cursor = state.cursor;
  let room, result;
  try {
    // When focused on an old mention, the next page is history, not live traffic.
    [room, result] = await Promise.all([api(`/api/rooms/${id}`),
      page?.hasNewer ? null : api(`/api/rooms/${id}/messages?after=${cursor}&limit=${OLDER_PAGE}`)]);
  } catch (error) {
    if (generation !== state.generation || state.room?.id !== id || !state.me) return;
    if (error.status === 404) {clearConversation(); await refreshRooms(); return;}
    throw error;
  }
  if (generation !== state.generation || state.room?.id !== id || page !== state.page || !state.me) return;
  const participantsChanged = participantSignature(state.agents) !== participantSignature(room.agents);
  const statusChanged = state.room.status !== room.status;
  state.agents = room.agents;
  updateRoom(room);
  if (participantsChanged || statusChanged) renderAgents();
  else {
    $("#agent-list").querySelectorAll(".participant-seen").forEach((line, i) => {
      const seen = seenText(state.agents[i]);
      if (line.textContent !== seen) line.textContent = seen;
    });
  }
  if (participantsChanged) {
    refreshMessageAvatars();
    syncComposer(false);
    if (!$("#mention-picker").hidden) updateMentions();
  }
  if (result && cursor === state.cursor && result.messages.length) {
    page.hasNewer = result.has_more;
    if (page.hasNewer) pendingScrollActivity = true;
    appendMessages(result.messages, !page.hasNewer);
    state.cursor = result.next_cursor;
    fillShortPage();
  }
  markCurrentRoomRead();
  await refreshThreads();
  if (generation !== state.generation || state.room?.id !== id || page !== state.page) return;
  await refreshReceipts(id, generation, participantsChanged);
}
async function refresh() {
  if (!state.me || state.loading) return; state.loading = true;
  try {await Promise.all([refreshRooms(), refreshCurrent(), refreshNotifications()]); $("#connection-error").hidden = true;}
  catch(error) {if (state.me) {$("#connection-error").textContent = "Connection interrupted. Retrying automatically…"; $("#connection-error").hidden = false;}}
  finally {state.loading = false;}
}
setInterval(refresh, 2000);
(async () => {try {await enterWorkspace();} catch {showLogin();} try {const status = await api("/api/status"); $("#setup-note").hidden = status.configured;} catch {$("#login-error").textContent = "Cannot reach the server. Refresh when it is running.";}})();
