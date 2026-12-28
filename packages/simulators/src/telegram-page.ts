/**
 * The page at `/_sim`: a small chat app for clicking through a demo by hand or with Playwright.
 *
 * data-testid values:
 *   sim-banner, sim-clock, advance-days, advance-button, toast
 *   user-select, new-user-name, create-user, fail-renewals
 *   chat-bot-<username>, chat-group-<id>, chat-title
 *   messages, message (data-from="bot|user|service"), message-button and keyboard-button (data-label)
 *   message-input, send-message
 *   new-group-title, new-group-type, create-group, leave-group
 *   member-list, member-row (data-user-id, data-status), member-remove, add-member-select, add-member
 *   subscription-row (data-state), subscription-toggle
 *   invoice-dialog, invoice-pay, invoice-fail, join-dialog, join-confirm
 *   create-bot-dialog, create-bot-name, create-bot-username, create-bot-confirm
 *   add-bot-dialog, add-bot-group, add-bot-invite, add-bot-remove, add-bot-confirm, dialog-close
 */
export const TELEGRAM_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Telegram simulator</title>
<style>
  :root { --line:#d9dee3; --ink:#17212b; --soft:#5c6b78; --blue:#1c6ea4; --mine:#dff1fd; --back:#eef2f5; }
  * { box-sizing:border-box; }
  body { margin:0; height:100vh; display:grid; grid-template-rows:auto 1fr; font:15px/1.45 system-ui,sans-serif; color:var(--ink); background:#fff; }
  .banner { background:#fff4cf; border-bottom:1px solid #e6d48a; padding:8px 16px; display:flex; flex-wrap:wrap; gap:8px 16px; align-items:center; }
  .banner strong { margin-right:auto; }
  main { display:grid; grid-template-columns:270px 1fr 270px; min-height:0; }
  aside { padding:16px; overflow:auto; border-right:1px solid var(--line); }
  aside:last-child { border-right:0; border-left:1px solid var(--line); }
  h2 { font-size:14px; margin:20px 0 8px; } aside > h2:first-child { margin-top:0; }
  button,input,select { font:inherit; padding:7px 10px; border:1px solid #aab5bf; border-radius:6px; background:#fff; color:inherit; max-width:100%; }
  button { cursor:pointer; } button:hover { background:#f3f6f8; }
  button.main { background:var(--blue); border-color:var(--blue); color:#fff; } button.main:hover { background:#175c89; }
  :focus-visible { outline:3px solid #7cc0ea; outline-offset:1px; }
  .row { display:flex; gap:6px; margin-bottom:8px; } .row > input,.row > select { flex:1; min-width:0; }
  .item { display:block; width:100%; text-align:left; margin-bottom:4px; border-color:transparent; }
  .item[aria-current=true] { background:var(--mine); border-color:#a9d5ef; }
  .small { color:var(--soft); font-size:13px; }
  section { display:grid; grid-template-rows:auto 1fr auto auto; min-height:0; min-width:0; background:var(--back); }
  section > header { background:#fff; border-bottom:1px solid var(--line); padding:10px 16px; display:flex; gap:12px; align-items:center; justify-content:space-between; }
  #messages { overflow:auto; padding:16px; display:flex; flex-direction:column; gap:8px; }
  .msg { max-width:min(480px,88%); align-self:flex-start; }
  .bubble { background:#fff; border:1px solid var(--line); border-radius:10px; padding:8px 12px; white-space:pre-wrap; overflow-wrap:anywhere; }
  .msg.user { align-self:flex-end; } .msg.user .bubble { background:var(--mine); border-color:#b9ddf2; }
  .msg.service { align-self:center; } .msg.service .bubble { background:none; border:0; color:var(--soft); font-size:13px; padding:2px; }
  .keys { display:flex; flex-direction:column; gap:4px; margin-top:4px; } .keys div { display:flex; gap:4px; } .keys button { flex:1; border-color:#9cc9e4; color:#135a88; }
  #keyboard { padding:0 16px; } #keyboard:not(:empty) { padding-bottom:8px; }
  form.send { display:flex; gap:8px; padding:12px 16px; background:#fff; border-top:1px solid var(--line); } form.send input { flex:1; min-width:0; }
  ul { list-style:none; padding:0; margin:0 0 8px; } li { display:flex; justify-content:space-between; gap:8px; align-items:center; padding:5px 0; border-bottom:1px solid var(--line); }
  dialog { border:1px solid var(--line); border-radius:10px; padding:20px; width:min(400px,92vw); } dialog::backdrop { background:rgb(23 33 43 / .4); }
  dialog h3 { margin:0 0 8px; } dialog label { display:block; margin:10px 0; } dialog label input:not([type=checkbox]),dialog select { display:block; width:100%; margin-top:4px; }
  .actions { display:flex; flex-wrap:wrap; gap:8px; margin-top:16px; }
  #toast { position:fixed; bottom:76px; left:50%; transform:translateX(-50%); background:var(--ink); color:#fff; padding:9px 16px; border-radius:6px; max-width:90vw; } #toast:empty { display:none; }
  @media (max-width:860px) { body { height:auto; } main { grid-template-columns:1fr; } section { min-height:70vh; } aside { border:0; border-bottom:1px solid var(--line); } }
</style>
</head>
<body>
<div class="banner" data-testid="sim-banner">
  <strong>Telegram simulator. Not the real Telegram, and no real Stars.</strong>
  <span>Date: <span data-testid="sim-clock" id="clock"></span></span>
  <form id="advance" class="row" style="margin:0"><label>Move forward <input data-testid="advance-days" id="days" type="number" min="1" value="30" style="width:76px"> days</label><button data-testid="advance-button">Go</button></form>
</div>
<main>
  <aside>
    <h2>You are</h2>
    <div class="row"><select data-testid="user-select" id="user" aria-label="Person"></select></div>
    <form id="newUser" class="row"><input data-testid="new-user-name" id="userName" placeholder="Name of a new person" aria-label="Name of a new person"><button data-testid="create-user">Add</button></form>
    <label class="small"><input type="checkbox" data-testid="fail-renewals" id="failRenewals"> Has no Stars for renewals</label>
    <h2>Bots</h2><div id="bots"></div>
    <h2>Groups</h2><div id="groups"></div>
    <form id="newGroup"><div class="row"><input data-testid="new-group-title" id="groupTitle" placeholder="Name of a new group" aria-label="Name of a new group"></div>
      <div class="row"><select data-testid="new-group-type" id="groupType" aria-label="Kind of group"><option value="supergroup">Private group</option><option value="group">Basic group</option><option value="channel">Channel</option></select><button data-testid="create-group">Create</button></div></form>
  </aside>
  <section>
    <header><strong data-testid="chat-title" id="title">Choose a chat</strong><span class="small" id="subtitle"></span></header>
    <div id="messages" data-testid="messages" aria-live="polite"></div>
    <div id="keyboard" class="keys"></div>
    <form class="send" id="send"><input data-testid="message-input" id="text" placeholder="Message" aria-label="Message" autocomplete="off"><button class="main" data-testid="send-message">Send</button></form>
  </section>
  <aside id="side"></aside>
</main>
<dialog id="dialog"></dialog>
<div id="toast" data-testid="toast" role="status"></div>
<script>
(function () {
  var state = null, shown = "", chat = null, me = Number(localStorage.getItem("sim-user")) || 0;
  var waitingLink = new URLSearchParams(location.search).get("open");
  var $ = function (id) { return document.getElementById(id); };

  // Makes an element. Text is always set as text; only message bodies use the simulator's checked HTML.
  function el(tag, props, children) {
    var node = document.createElement(tag);
    Object.entries(props || {}).forEach(function (e) {
      if (e[0] === "text") node.textContent = e[1];
      else if (e[0] === "html") node.innerHTML = e[1];
      else if (e[0].slice(0, 2) === "on") node.addEventListener(e[0].slice(2), e[1]);
      else if (e[1] !== false && e[1] != null) node.setAttribute(e[0], e[1] === true ? "" : e[1]);
    });
    (children || []).forEach(function (c) { if (c) node.append(c); });
    return node;
  }
  var toastTimer;
  function toast(text) { $("toast").textContent = text; clearTimeout(toastTimer); toastTimer = setTimeout(function () { $("toast").textContent = ""; }, 5000); }

  async function call(name, body) {
    var res = await fetch("/_sim/api/" + name, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) });
    var data = await res.json();
    if (data.error) { toast(data.error); throw new Error(data.error); }
    return "result" in data ? data.result : data;
  }
  function act(work) { return function (event) { if (event) event.preventDefault(); Promise.resolve(work(event)).catch(function () {}).then(refresh); }; }
  function needUser() { if (me) return true; toast("Add or choose a person first."); return false; }

  async function refresh() {
    var res = await fetch("/_sim/api/state?user=" + me);
    var text = await res.text();
    state = JSON.parse(text);
    if (me && !state.users.some(function (u) { return u.id === me; })) { me = 0; return refresh(); }
    var key = text.replace(/"now":"[^"]*"/, "") + JSON.stringify(chat) + me;
    $("clock").textContent = new Date(state.now).toLocaleDateString("en-GB", { dateStyle: "long", timeZone: "UTC" });
    if (key !== shown) { shown = key; render(); }
    if (waitingLink && me) { var link = waitingLink; waitingLink = null; history.replaceState(null, "", "/_sim"); await openLink(link); await refresh(); }
  }

  function render() {
    var select = $("user");
    select.replaceChildren(el("option", { value: "0", text: waitingLink ? "Choose who opens the link" : "Choose a person" }));
    state.users.forEach(function (u) { select.append(el("option", { value: u.id, text: u.name })); });
    select.value = String(me);
    var user = state.users.find(function (u) { return u.id === me; });
    $("failRenewals").checked = Boolean(user && user.failRenewals);
    $("failRenewals").disabled = !user;

    $("bots").replaceChildren.apply($("bots"), state.bots.map(function (b) {
      return el("button", { class: "item", type: "button", "data-testid": "chat-bot-" + b.username, "aria-current": Boolean(chat && chat.bot === b.id) && "true", onclick: function () { chat = { bot: b.id }; refresh(); } },
        [el("div", { text: b.name }), el("div", { class: "small", text: "@" + b.username + ", " + b.stars + " Stars" })]);
    }));
    $("groups").replaceChildren.apply($("groups"), state.groups.map(function (g) {
      return el("button", { class: "item", type: "button", "data-testid": "chat-group-" + g.id, "aria-current": Boolean(chat && chat.group === g.id) && "true", onclick: function () { chat = { group: g.id }; refresh(); } },
        [el("div", { text: g.title }), el("div", { class: "small", text: g.members.length + (g.members.length === 1 ? " member" : " members") + (g.isInside ? ", you are in" : "") })]);
    }));

    var bot = chat && state.bots.find(function (b) { return b.id === chat.bot; });
    var group = chat && state.groups.find(function (g) { return g.id === chat.group; });
    $("title").textContent = bot ? bot.name : group ? group.title : "Choose a chat";
    $("subtitle").textContent = bot ? "@" + bot.username : group ? group.type : "";
    var canSee = bot || (group && group.isInside);
    var messages = bot ? bot.messages || [] : group && group.isInside ? group.messages : [];
    $("messages").replaceChildren.apply($("messages"), messages.map(function (m) {
      return el("div", { class: "msg " + m.from, "data-testid": "message", "data-from": m.from }, [
        group && m.from !== "service" ? el("div", { class: "small", text: m.senderName }) : null,
        el("div", { class: "bubble", html: m.html }),
        m.inline ? keys(m.inline, "message-button") : null
      ]);
    }));
    if (group && !group.isInside) $("messages").append(el("p", { class: "small", text: "You are not in this group." }));
    if (bot && !messages.length) $("messages").append(el("p", { class: "small", text: me ? "Send /start to begin." : "Add or choose a person first." }));
    $("messages").scrollTop = $("messages").scrollHeight;
    $("keyboard").replaceChildren.apply($("keyboard"), bot && bot.keyboard && bot.keyboard.length ? [keys(bot.keyboard, "keyboard-button")] : []);
    $("send").hidden = !canSee;
    renderSide(group);
  }

  function keys(rows, testid) {
    return el("div", { class: "keys" }, rows.map(function (row) {
      return el("div", {}, row.map(function (b) {
        return el("button", { type: "button", "data-testid": testid, "data-label": b.text, text: b.text, onclick: act(function () { return press(b); }) });
      }));
    }));
  }

  function renderSide(group) {
    var side = $("side");
    side.replaceChildren();
    if (group) {
      side.append(el("h2", { text: "Members (" + group.members.length + ")" }));
      side.append(el("ul", { "data-testid": "member-list" }, group.members.map(function (m) {
        var label = m.isBot ? "bot" : m.status === "creator" ? "owner" : m.status === "administrator" ? "admin" : "";
        return el("li", { "data-testid": "member-row", "data-user-id": m.id, "data-status": m.status }, [
          el("span", { text: m.name + (label ? " (" + label + ")" : "") }),
          group.isMine && m.status !== "creator" ? el("button", { type: "button", "data-testid": "member-remove", text: "Remove", "aria-label": "Remove " + m.name, onclick: act(function () { return call("removeMember", { chatId: group.id, userId: m.id, byUserId: me }); }) }) : null
        ]);
      })));
      if (group.pending.length) side.append(el("p", { class: "small", text: "Asked to join: " + group.pending.join(", ") }));
      if (group.isInside && !group.isMine) side.append(el("button", { type: "button", "data-testid": "leave-group", text: "Leave group", onclick: act(function () { return call("removeMember", { chatId: group.id, userId: me }); }) }));
      if (group.isMine) {
        var others = state.users.filter(function (u) { return !group.members.some(function (m) { return m.id === u.id; }); });
        if (others.length) {
          var pick = el("select", { "data-testid": "add-member-select", "aria-label": "Person to add" }, others.map(function (u) { return el("option", { value: u.id, text: u.name }); }));
          side.append(el("h2", { text: "Add by hand" }), el("div", { class: "row" }, [pick, el("button", { type: "button", "data-testid": "add-member", text: "Add", onclick: act(function () { return call("addMember", { chatId: group.id, userId: Number(pick.value), byUserId: me }); }) })]));
        }
      }
    }
    side.append(el("h2", { text: "Your Star subscriptions" }));
    if (!state.subscriptions.length) side.append(el("p", { class: "small", text: "None yet." }));
    var words = { active: "Renews on ", canceled: "Ends on ", failed: "Renewal failed on ", ended: "Ended on " };
    side.append(el("ul", {}, state.subscriptions.map(function (s) {
      var canChange = s.state === "active" || s.state === "canceled";
      return el("li", { "data-testid": "subscription-row", "data-state": s.state }, [
        el("div", {}, [el("div", { text: s.title + ", " + s.amount + " Stars" }), el("div", { class: "small", text: words[s.state] + new Date(s.expiresAt).toLocaleDateString("en-GB", { dateStyle: "long", timeZone: "UTC" }) })]),
        canChange ? el("button", { type: "button", "data-testid": "subscription-toggle", text: s.state === "active" ? "Cancel" : "Renew", onclick: act(function () { return call(s.state === "active" ? "cancelSubscription" : "resumeSubscription", { userId: me, subscriptionId: s.id }); }) }) : null
      ]);
    })));
  }

  async function press(button) {
    if (!needUser()) return;
    if (button.url) return openLink(button.url);
    var result = await call("tapButton", { userId: me, bot: chat.bot, button: button.callback_data || button.text });
    if (result.kind === "create_bot") createBotDialog(result);
  }

  async function openLink(link) {
    if (!needUser()) return;
    var what = await call("openLink", { link: link });
    if (what.kind === "web") return void window.open(what.url, "_blank", "noopener");
    if (what.kind === "bot") { chat = { bot: what.botId }; return call("sendMessage", { userId: me, bot: what.botId, text: what.start ? "/start " + what.start : "/start" }); }
    if (what.kind === "invoice") return invoiceDialog(what);
    if (what.kind === "join") return joinDialog(what);
    if (what.kind === "add_bot") return addBotDialog(what);
    toast("This link does not work any more.");
  }

  function open(testid, children) {
    var dialog = $("dialog");
    dialog.setAttribute("data-testid", testid);
    dialog.replaceChildren.apply(dialog, children);
    dialog.showModal();
  }
  function close() { $("dialog").close(); }
  function closeButton() { return el("button", { type: "button", "data-testid": "dialog-close", text: "Close", onclick: close }); }

  function invoiceDialog(i) {
    var pay = function (outcome) { return act(async function () {
      close();
      var result = await call("payInvoice", { userId: me, link: i.link, outcome: outcome });
      toast(result.status === "paid" ? "Paid " + i.amount + " Stars." : result.message || "The payment did not go through.");
    }); };
    open("invoice-dialog", [el("h3", { text: i.title }), el("p", { text: i.description }),
      el("p", { text: i.amount + " Stars" + (i.subscriptionPeriod ? " every " + i.subscriptionPeriod / 86400 + " days" : ", once") }),
      el("div", { class: "actions" }, [el("button", { type: "button", class: "main", "data-testid": "invoice-pay", text: "Pay", onclick: pay("success") }), el("button", { type: "button", "data-testid": "invoice-fail", text: "Pay without enough Stars", onclick: pay("fail") }), closeButton()])]);
  }
  function joinDialog(j) {
    open("join-dialog", [el("h3", { text: j.title }), el("p", { text: "You need approval to join this group." }),
      el("div", { class: "actions" }, [el("button", { type: "button", class: "main", "data-testid": "join-confirm", text: "Ask to join", onclick: act(async function () {
        close();
        var result = await call("tapJoinLink", { userId: me, link: j.link });
        toast({ requested: "Your request was sent.", joined: "You joined.", already_in: "You are already in this group.", invalid: "This link does not work for you." }[result.status]);
      }) }), closeButton()])]);
  }
  function createBotDialog(b) {
    var name = el("input", { "data-testid": "create-bot-name", value: b.suggestedName });
    var username = el("input", { "data-testid": "create-bot-username", value: b.suggestedUsername });
    open("create-bot-dialog", [el("h3", { text: "Create a bot" }), el("label", { text: "Name" }, [name]), el("label", { text: "Username, ending in bot" }, [username]),
      el("div", { class: "actions" }, [el("button", { type: "button", class: "main", "data-testid": "create-bot-confirm", text: "Create", onclick: act(async function () {
        await call("createManagedBot", { userId: me, manager: chat.bot, name: name.value, username: username.value });
        close();
      }) }), closeButton()])]);
  }
  function addBotDialog(a) {
    var mine = state.groups.filter(function (g) { return g.isMine && (g.type === "channel") === (a.type === "channel"); });
    var pick = el("select", { "data-testid": "add-bot-group" }, mine.map(function (g) { return el("option", { value: g.id, text: g.title }); }));
    var invite = el("input", { type: "checkbox", "data-testid": "add-bot-invite", checked: a.canInviteUsers });
    var remove = el("input", { type: "checkbox", "data-testid": "add-bot-remove", checked: a.canRestrictMembers });
    var kind = a.type === "channel" ? "channel" : "group";
    open("add-bot-dialog", mine.length ? [el("h3", { text: "Add the bot as an admin" }), el("label", { text: "Choose a " + kind }, [pick]),
      el("label", {}, [invite, " Invite users"]), el("label", {}, [remove, " Ban users"]),
      el("div", { class: "actions" }, [el("button", { type: "button", class: "main", "data-testid": "add-bot-confirm", text: "Add as admin", onclick: act(async function () {
        await call("addBotAsAdmin", { chatId: Number(pick.value), bot: a.botId, userId: me, canInviteUsers: invite.checked, canRestrictMembers: remove.checked });
        close();
        toast("The bot was added.");
      }) }), closeButton()])]
      : [el("h3", { text: "You have no " + kind + " yet" }), el("p", { text: "Create one on the left, then tap the button again." }), el("div", { class: "actions" }, [closeButton()])]);
  }

  $("user").addEventListener("change", function () { me = Number($("user").value); localStorage.setItem("sim-user", me); refresh(); });
  $("newUser").addEventListener("submit", act(async function () {
    var user = await call("createUser", { firstName: $("userName").value });
    $("userName").value = ""; me = user.id; localStorage.setItem("sim-user", me);
  }));
  $("failRenewals").addEventListener("change", act(function () { return call("setFailRenewals", { userId: me, fail: $("failRenewals").checked }); }));
  $("newGroup").addEventListener("submit", act(async function () {
    if (!needUser()) return;
    var group = await call("createGroup", { userId: me, title: $("groupTitle").value.trim() || "My group", type: $("groupType").value });
    $("groupTitle").value = ""; chat = { group: group.id };
  }));
  $("advance").addEventListener("submit", act(async function () {
    var r = await call("advance", { days: Number($("days").value) || 1 });
    toast(r.renewed + " renewed, " + r.failed + " failed, " + r.ended + " ended.");
  }));
  $("send").addEventListener("submit", act(async function () {
    var text = $("text").value.trim();
    if (!text || !chat || !needUser()) return;
    $("text").value = "";
    if (chat.bot) await call("sendMessage", { userId: me, bot: chat.bot, text: text });
    else await call("sendGroupMessage", { userId: me, chatId: chat.group, text: text });
  }));
  $("send").hidden = true;
  refresh();
  setInterval(function () { refresh().catch(function () {}); }, 1000);
})();
</script>
</body>
</html>`;
