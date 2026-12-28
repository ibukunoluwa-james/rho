import type { DiscordWorld, SimGuild, SimMember, SimUser } from "./discord-state.ts";

const MEMBERS_SHOWN = 100;
const MESSAGES_SHOWN = 20;

const STYLE = `
:root { color-scheme: light dark; --line: light-dark(#d9d9de, #3a3a40); --soft: light-dark(#f5f5f7, #1f1f23);
  --text: light-dark(#1b1b1f, #ececf0); --muted: light-dark(#5c5c66, #a5a5b0); --accent: light-dark(#0b5cad, #7db8f5); }
* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.5 system-ui, sans-serif; color: var(--text); background: light-dark(#fff, #151518); }
.banner { padding: 8px 16px; background: #ffe08a; color: #3d2e00; font-weight: 600; text-align: center; }
main { max-width: 960px; margin: 0 auto; padding: 24px 16px 64px; }
main.narrow { max-width: 440px; }
h1 { font-size: 24px; line-height: 1.25; margin: 0 0 8px; } h2 { font-size: 18px; margin: 0; }
p { margin: 0 0 16px; } .muted { color: var(--muted); font-size: 14px; }
fieldset { border: 1px solid var(--line); border-radius: 8px; margin: 0 0 16px; padding: 8px 12px; }
legend { padding: 0 4px; font-weight: 600; }
.choice { display: flex; gap: 10px; align-items: center; min-height: 44px; }
.list { max-height: 260px; overflow: auto; }
input[type=text] { width: 100%; min-height: 44px; padding: 8px 12px; font: inherit; color: inherit;
  background: transparent; border: 1px solid var(--line); border-radius: 8px; }
label.field { display: block; font-weight: 600; margin: 8px 0 4px; }
button { min-height: 44px; padding: 8px 16px; font: inherit; font-weight: 600; border-radius: 8px; cursor: pointer;
  border: 1px solid var(--line); background: var(--soft); color: inherit; }
button.primary { background: var(--accent); color: light-dark(#fff, #10243a); border-color: transparent; }
button.small { min-height: 32px; padding: 2px 12px; font-size: 14px; }
.actions { display: flex; gap: 8px; } .error { color: light-dark(#b3261e, #ff9d94); font-weight: 600; }
section { border: 1px solid var(--line); border-radius: 12px; padding: 16px; margin: 0 0 24px; }
.row { display: flex; gap: 8px; align-items: end; flex-wrap: wrap; margin: 12px 0; } .row input { max-width: 240px; }
table { width: 100%; border-collapse: collapse; } td, th { text-align: left; padding: 6px 8px; border-top: 1px solid var(--line); }
th { font-size: 14px; color: var(--muted); font-weight: 600; } td:last-child { text-align: right; }
.scroll { overflow-x: auto; } .tag { display: inline-block; padding: 0 8px; margin-right: 4px; border-radius: 6px;
  background: var(--soft); border: 1px solid var(--line); font-size: 14px; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
`;

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function page(title: string, body: string, isNarrow = true): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>
<style>${STYLE}</style></head><body><div class="banner">Discord simulator, for testing only. This is not Discord.</div>
<main${isNarrow ? ' class="narrow"' : ""}>${body}</main></body></html>`;
}

const BUTTONS = `<div class="actions">
<button class="primary" type="submit" name="action" value="authorize" data-testid="authorize">Authorize</button>
<button type="submit" name="action" value="cancel" data-testid="cancel">Cancel</button></div>`;

const errorLine = (error?: string): string =>
  error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : "";

export function messagePage(title: string, text: string): string {
  return page(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p>`);
}

/** The form posts back to its own address, which carries the original request. */
export function choosePersonPage(input: { people: SimUser[]; scopes: string[]; error?: string }): string {
  const people = input.people
    .map(
      (user) => `<label class="choice"><input type="radio" name="user" value="${user.id}"
 data-testid="user-${escapeHtml(user.username)}"><span>${escapeHtml(user.displayName)}
 <span class="muted">${escapeHtml(user.username)}</span></span></label>`,
    )
    .join("");
  const chooser =
    people && `<fieldset><legend>Pick a person</legend><div class="list">${people}</div></fieldset>`;
  return page(
    "Sign in to the Discord simulator",
    `<h1>Who is signing in?</h1><p class="muted">Access requested: ${escapeHtml(input.scopes.join(", "))}</p>
${errorLine(input.error)}<form method="post">${chooser}
<label class="field" for="new-user">Or type a name for a new person</label>
<p><input type="text" id="new-user" name="new_user_name" maxlength="32" autocomplete="off" data-testid="new-user-name"></p>
${BUTTONS}</form>`,
  );
}

export function chooseServerPage(input: {
  person: SimUser;
  servers: SimGuild[];
  selectedId?: string;
  isLocked: boolean;
  permissions: string[];
  error?: string;
}): string {
  const servers = input.servers
    .map(
      (guild) => `<label class="choice"><input type="radio" name="guild" value="${guild.id}"
 data-testid="guild-${guild.id}"${guild.id === input.selectedId ? " checked" : ""}><span>${escapeHtml(guild.name)}</span></label>`,
    )
    .join("");
  const chooser =
    servers && `<fieldset><legend>Pick a server</legend><div class="list">${servers}</div></fieldset>`;
  const create = input.isLocked
    ? ""
    : `<label class="field" for="new-guild">Or type a name for a new server</label>
<p><input type="text" id="new-guild" name="new_guild_name" maxlength="100" autocomplete="off" data-testid="new-guild-name"></p>`;
  return page(
    "Add the bot",
    `<h1>Add the bot to a server</h1><p class="muted">Signed in as ${escapeHtml(input.person.displayName)}.
 The bot asks for: ${escapeHtml(input.permissions.join(", ") || "no permissions")}.</p>${errorLine(input.error)}
<form method="post"><input type="hidden" name="user" value="${input.person.id}">
<input type="hidden" name="step" value="server">${chooser}${create}${BUTTONS}</form>`,
  );
}

/* ------------------------------------------------------------ live overview */

const LIVE_SCRIPT = `
const live = document.getElementById("live");
const status = document.getElementById("status");
let shown = "";
async function refresh() {
  // Redrawing would wipe a name that is being typed.
  if (live.contains(document.activeElement) && document.activeElement.value) return;
  try {
    const html = await (await fetch("/_sim/live")).text();
    if (html !== shown) { live.innerHTML = html; shown = html; }
  } catch { status.textContent = "The simulator is not answering."; }
}
async function control(name, body) {
  const res = await fetch("/_sim/api/" + name, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body) });
  const answer = await res.json();
  status.textContent = res.ok ? "" : answer.error;
  return res.ok ? answer : null;
}
live.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-kick]");
  if (!button) return;
  await control("removeMember", { guildId: button.dataset.guild, userId: button.dataset.kick });
  refresh();
});
live.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  const added = await control("addMember", { guildId: form.dataset.guild, username: form.elements.username.value });
  if (added) form.reset();
  refresh();
});
refresh();
setInterval(refresh, 1500);
`;

export function overviewPage(): string {
  return page(
    "Discord simulator",
    `<h1>Servers</h1><p class="muted">Updates by itself. Adding or kicking here is what a person would do by hand.</p>
<p id="status" class="error" role="status"></p><div id="live"></div><script>${LIVE_SCRIPT}</script>`,
    false,
  );
}

export function overviewFragment(world: DiscordWorld): string {
  const servers = [...world.guilds.values()].map(serverSection).join("");
  return `${servers || "<p>No servers yet.</p>"}${messagesSection(world)}`;
}

function serverSection(guild: SimGuild): string {
  // Real test people first, so they are not lost among the filler members.
  const members = [...guild.members.values()].sort(
    (a, b) => Number(a.user.isSeeded) - Number(b.user.isSeeded),
  );
  const hidden = members.length - MEMBERS_SHOWN;
  const rows = members.slice(0, MEMBERS_SHOWN).map((member) => memberRow(guild, member));
  return `<section data-testid="server-${guild.id}"><h2>${escapeHtml(guild.name)}</h2>
<p class="muted"><span data-testid="member-count">${members.length}</span> members</p>
<form class="row" data-guild="${guild.id}"><div><label class="field" for="add-${guild.id}">Add someone by hand</label>
<input type="text" id="add-${guild.id}" name="username" required maxlength="32" autocomplete="off" placeholder="Name"></div>
<button type="submit">Add</button></form>
<div class="scroll"><table><thead><tr><th>Name</th><th>Roles</th><th></th></tr></thead><tbody>${rows.join("")}</tbody></table></div>
${hidden > 0 ? `<p class="muted">And ${hidden} more.</p>` : ""}</section>`;
}

function memberRow(guild: SimGuild, { user, roles }: SimMember): string {
  const names = [...roles].map((id) => guild.roles.get(id)?.name ?? "deleted role");
  if (user.id === guild.ownerId) names.unshift("Owner");
  if (user.isBot) names.unshift("Bot");
  const tags = names.map((name) => `<span class="tag">${escapeHtml(name)}</span>`).join("");
  const kick =
    user.id === guild.ownerId
      ? ""
      : `<button class="small" data-guild="${guild.id}" data-kick="${user.id}"
 aria-label="Kick ${escapeHtml(user.displayName)}">Kick</button>`;
  return `<tr data-testid="member-${escapeHtml(user.username)}"><td>${escapeHtml(user.displayName)}</td><td>${tags}</td><td>${kick}</td></tr>`;
}

function messagesSection(world: DiscordWorld): string {
  const rows = world.messages
    .slice(-MESSAGES_SHOWN)
    .reverse()
    .map((message) => {
      const links = message.buttons
        .map((b) => ` <a href="${escapeHtml(b.url)}">${escapeHtml(b.label)}</a>`)
        .join("");
      const name = world.users.get(message.userId)?.displayName ?? message.userId;
      return `<tr><td>${escapeHtml(name)}</td><td>${escapeHtml(message.text)}${links}</td></tr>`;
    });
  if (rows.length === 0) return "";
  return `<section><h2>Direct messages from the bot</h2><div class="scroll"><table><thead><tr><th>To</th><th>Message</th></tr></thead>
<tbody>${rows.join("")}</tbody></table></div></section>`;
}
