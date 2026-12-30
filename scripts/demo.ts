/**
 * npm run demo: the whole product on this computer, with stand-ins for Discord, Telegram, Stripe and
 * Paystack. No accounts, no real money. Starts from the same fresh example every time.
 *
 *   npm run demo            builds the web app once, then starts
 *   npm run demo -- --dev   no build; pages compile when you open them
 */
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, readdirSync, statSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { schema as s } from "@rho/db";
import { runMigrations } from "@rho/db/migrate";
import { admin } from "@rho/db/testing";
import * as engine from "@rho/engine";
import {
  startDiscordSimulator,
  startPaystackSimulator,
  startStripeSimulator,
  startTelegramSimulator,
} from "@rho/simulators";
import { eq, sql } from "drizzle-orm";
import { devDatabaseUrl, ensureDatabase, startPg } from "./pg.ts";
import { onStop, ROOT, run, runToEnd, waitForUrl } from "./processes.ts";

const base = Number(process.env.DEMO_PORT ?? 3000);
const PORT = {
  web: base,
  control: base + 100,
  stripe: base + 101,
  paystack: base + 102,
  discord: base + 103,
  telegram: base + 104,
};
const at = (port: number) => `http://localhost:${port}`;
const APP = at(PORT.web);
const MAIN_TOKEN = "1000:demo-main-bot";
const DAY = 86_400_000;
const isDev = process.argv.includes("--dev");
const quiet = process.argv.includes("--test");

/* ------------------------------------------------------------- database */

console.log("Preparing the demo database…");
await startPg();
// This database belongs to the demo. The stand-ins forget everything when they stop, so it starts empty too.
// One for each port: two demos on one database would wipe each other and take each other's jobs.
const DATABASE = `rho_demo_${base}`;
await admin(`drop database if exists ${DATABASE} with (force)`);
await ensureDatabase(DATABASE);
const databaseUrl = devDatabaseUrl(DATABASE);
await runMigrations(databaseUrl);

/* ------------------------------------------------------------ stand-ins */

/** The example community opened this many days ago, so there is something to look at. */
const OPENED = 38;
let offset = -OPENED * DAY;
const now = () => new Date(Date.now() + offset);
const WEBHOOK_SECRET = "whsec_demo";
const accountIds = new Map<string, string>();
const stripe = await startStripeSimulator({
  port: PORT.stripe,
  now,
  secretKey: "sk_test_demo",
  publicUrl: at(PORT.stripe),
  webhookUrl: `${APP}/api/webhooks/stripe`,
  webhookSecret: WEBHOOK_SECRET,
  platformWebhookUrl: `${APP}/api/webhooks/stripe-platform`,
  platformWebhookSecret: WEBHOOK_SECRET,
});
const paystack = await startPaystackSimulator({
  port: PORT.paystack,
  now,
  publicUrl: at(PORT.paystack),
  webhookUrlFor: (key) =>
    accountIds.has(key) ? `${APP}/api/webhooks/paystack/${accountIds.get(key)}` : undefined,
});
const discord = await startDiscordSimulator({
  port: PORT.discord,
  now,
  clientId: "demo-client",
  clientSecret: "demo-secret",
  botToken: "demo-discord-bot",
  publicUrl: at(PORT.discord),
});
const telegram = await startTelegramSimulator({
  port: PORT.telegram,
  now,
  managerToken: MAIN_TOKEN,
  publicUrl: at(PORT.telegram),
});
const price = stripe.createPlatformPrice({ id: "price_demo_fee", amount: 1900 });

const env: Record<string, string> = {
  APP_NAME: "Rho",
  APP_URL: APP,
  DATABASE_URL: databaseUrl,
  DEMO_MODE: "true",
  LOG_LEVEL: "warn",
  ENCRYPTION_KEYS: randomBytes(32).toString("base64"),
  SUPPORT_EMAIL: "support@demo.test",
  OPERATOR_NAME: "the Rho demo",
  OPERATOR_EMAIL: "operator@demo.test",
  STRIPE_SECRET_KEY: "sk_test_demo",
  STRIPE_CONNECT_WEBHOOK_SECRET: WEBHOOK_SECRET,
  STRIPE_PLATFORM_WEBHOOK_SECRET: WEBHOOK_SECRET,
  STRIPE_PLATFORM_PRICE_ID: price.id,
  STRIPE_API_BASE: at(PORT.stripe),
  PAYSTACK_ENABLED: "true",
  PAYSTACK_API_BASE: at(PORT.paystack),
  DISCORD_CLIENT_ID: "demo-client",
  DISCORD_CLIENT_SECRET: "demo-secret",
  DISCORD_BOT_TOKEN: "demo-discord-bot",
  DISCORD_API_BASE: discord.apiBase,
  DISCORD_AUTHORIZE_URL: discord.authorizeUrl,
  TELEGRAM_BOT_TOKEN: MAIN_TOKEN,
  TELEGRAM_BOT_USERNAME: "RhoDemoBot",
  TELEGRAM_WEBHOOK_SECRET: randomBytes(16).toString("hex"),
  TELEGRAM_API_ROOT: at(PORT.telegram),
  TELEGRAM_LINK_ROOT: `${at(PORT.telegram)}/t.me`,
};

/* ----------------------------------------------------- web app and worker */

const web = join(ROOT, "apps/web");
const next = join(ROOT, "node_modules/next/dist/bin/next");
const standalone = join(web, ".next/standalone/apps/web");
if (isDev) run("web", [next, "dev", "-H", "localhost", "-p", String(PORT.web)], { cwd: web, env });
else {
  if (!isBuildFresh()) {
    console.log("Building the web app. This takes a minute or two, and only happens after a change…");
    await runToEnd("build", [next, "build"], { cwd: web, env: { ...env, NODE_ENV: "production" } });
  }
  cpSync(join(web, ".next/static"), join(standalone, ".next/static"), { recursive: true });
  if (existsSync(join(web, "public")))
    cpSync(join(web, "public"), join(standalone, "public"), { recursive: true });
  run("web", [join(standalone, "server.js")], {
    cwd: standalone,
    env: { ...env, NODE_ENV: "production", PORT: String(PORT.web), HOSTNAME: "localhost" },
  });
}

function isBuildFresh(): boolean {
  const marker = join(web, ".next/BUILD_ID");
  if (!existsSync(marker) || !existsSync(join(standalone, "server.js"))) return false;
  const built = statSync(marker).mtimeMs;
  const newer = (dir: string): boolean =>
    readdirSync(dir, { withFileTypes: true }).some((e) => {
      if (e.name === "node_modules" || e.name.startsWith(".") || e.name === "test") return false;
      const path = join(dir, e.name);
      return e.isDirectory() ? newer(path) : statSync(path).mtimeMs > built;
    });
  return (
    !newer(web) &&
    !["core", "db", "engine", "payments", "platforms"].some((p) => newer(join(ROOT, "packages", p, "src")))
  );
}

/* -------------------------------------------------------------- example */

const runtime = await engine.createRuntime({
  config: engine.loadConfig({ ...env, NODE_ENV: "development" }),
  now,
  poolSize: 6,
});
const { ctx } = runtime;
await saveClock();
await waitForUrl(`${APP}/api/health`);
run("worker", ["--import", "tsx", "apps/worker/src/main.ts"], { env });
const example = await makeExample();

async function until(what: string, check: () => Promise<boolean> | boolean): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`The demo could not be prepared: ${what}`);
}

async function makeExample() {
  console.log("Creating an example creator with two communities…");
  const creator = await engine.findOrCreateCreator(ctx, "creator@demo.test", "Demo Creator");
  // Long enough that jumping ahead does not close the example communities.
  await ctx.db
    .update(s.creators)
    .set({ trialEndsAt: new Date(now().getTime() + 365 * DAY) })
    .where(eq(s.creators.id, creator.id));

  /* Discord, paid through Stripe */
  const d = await engine.createCommunity(ctx, creator.id, {
    name: "Night Runners",
    platform: "discord",
    supportContact: "help@demo.test",
  });
  await engine.updateCommunity(ctx, creator.id, d.id, {
    description: "Weekly training plans, race talk and a coach who answers.",
  });
  const owner = discord.controls.createUser({
    username: "creator",
    displayName: "Demo Creator",
    email: "creator@demo.test",
    emailVerified: true,
  });
  const guild = discord.controls.createGuild({ name: "Night Runners", ownerId: owner.id, installBot: true });
  await engine.connectDiscord(ctx, creator.id, d.id, guild.id);
  const connected = stripe.createAccount({ email: "creator@demo.test", country: "US" });
  const stripeAccount = await engine.savePaymentAccount(ctx, creator.id, {
    provider: "stripe",
    externalId: connected.id,
  });
  await engine.checkPaymentAccount(ctx, stripeAccount.id);
  await engine.usePaymentAccount(ctx, creator.id, d.id, stripeAccount.id);
  const monthly = await engine.savePlan(ctx, creator.id, d.id, {
    name: "Monthly",
    kind: "renewing",
    periodUnit: "month",
    periodCount: 1,
    amountMinor: 1200,
    currency: "USD",
  });
  const pass = await engine.savePlan(ctx, creator.id, d.id, {
    name: "90-day pass",
    description: "One full training season.",
    kind: "fixed",
    periodUnit: "day",
    periodCount: 90,
    amountMinor: 3000,
    currency: "USD",
  });
  await engine.goLive(ctx, creator.id, d.id);

  const arrive = async (name: string, country: string, plan: { id: string }) => {
    const user = discord.controls.createUser({
      username: name,
      displayName: name[0]?.toUpperCase() + name.slice(1),
      email: `${name}@demo.test`,
      emailVerified: true,
    });
    const issued = discord.controls.issueToken(user.id, ["identify", "email", "guilds.join"]) as
      | string
      | { accessToken: string };
    const { identity } = await engine.saveIdentity(ctx, {
      platform: "discord",
      externalUserId: user.id,
      username: name,
      displayName: user.displayName,
      email: `${name}@demo.test`,
      tokens: {
        accessToken: typeof issued === "string" ? issued : issued.accessToken,
        refreshToken: "",
        expiresAt: new Date(now().getTime() + 6 * DAY),
      },
    });
    const out = await engine.startCheckout(ctx, {
      communityId: d.id,
      planId: plan.id,
      identityId: identity.id,
      details: { name: user.displayName, email: `${name}@demo.test`, country },
      agreed: true,
      successUrl: `${APP}/join/${d.slug}/status`,
      cancelUrl: `${APP}/join/${d.slug}`,
    });
    if (!out.ok) throw new Error(`The demo could not be prepared: ${name} could not pay.`);
    return stripe.completeCheckout(out.url);
  };

  // Five weeks of a community. The worker takes part, so everything below really happened.
  const target = now().getTime() + OPENED * DAY;
  const reach = async (daysAgo: number) => {
    const ms = target - daysAgo * DAY - now().getTime();
    // First in, then a jump: their Discord sign-in does not last a week.
    await settled();
    await jump(ms);
    await settled(now());
  };
  const monthAgo = new Date(target);
  monthAgo.setUTCMonth(monthAgo.getUTCMonth() - 1);
  const oneMonth = (target - monthAgo.getTime()) / DAY;

  await arrive("amara", "NG", monthly);
  await arrive("bruno", "BR", monthly);
  await arrive("chen", "SG", pass);
  const dalia = await arrive("dalia", "EG", monthly);
  await arrive("emeka", "NG", monthly);
  await stripe.cancel(String(dalia.subscription), { atPeriodEnd: true });
  // Renews six hours before "now", with a card that no longer works.
  await reach(oneMonth + 0.25);
  const freya = await arrive("freya", "SE", monthly);
  await stripe.setCard(String(freya.customer), "fails");
  await arrive("goran", "HR", monthly);
  await arrive("hana", "JP", pass);
  await reach(oneMonth - 5);
  for (const [name, country] of [
    ["imani", "KE"],
    ["jonas", "DE"],
  ] as const) {
    const session = await arrive(name, country, monthly);
    await stripe.cancel(String(session.subscription), { atPeriodEnd: true });
  }
  await arrive("kofi", "GH", monthly);
  await arrive("lucia", "ES", monthly);
  await reach(18);
  await arrive("mateo", "MX", monthly);
  await arrive("nadia", "MA", pass);
  await arrive("olu", "NG", monthly);
  const petra = await arrive("petra", "CZ", pass);
  await reach(11);
  await stripe.refund(String(petra.payment_intent));
  await arrive("quang", "VN", monthly);
  await arrive("rosa", "PT", monthly);
  await arrive("samir", "IN", monthly);
  await reach(4);
  await arrive("tove", "NO", pass);
  await arrive("umar", "PK", monthly);
  await arrive("vera", "UA", monthly);
  await reach(0.1);
  await arrive("wanjiru", "KE", monthly);
  await reach(0);
  // Two people who never paid, for the member check to find.
  for (const name of ["old_friend", "sneaky_sam"]) discord.controls.addMemberByName(guild.id, name);
  await engine.requestGapCheck(ctx, creator.id, d.id);

  /* Telegram, paid in Stars */
  const t = await engine.createCommunity(ctx, creator.id, {
    name: "Chess Club",
    platform: "telegram",
    supportContact: "@democreator",
  });
  await engine.updateCommunity(ctx, creator.id, t.id, {
    description: "Two puzzles a day and a live game every Sunday.",
  });
  const tgOwner = telegram.controls.createUser({
    firstName: "Demo",
    lastName: "Creator",
    username: "democreator",
  });
  await until("our main Telegram bot is ready", async () => {
    const code = await engine.issueToken(ctx, "telegram_link", creator.id, {}, 30);
    telegram.controls.sendMessage({ userId: tgOwner.id, bot: "RhoDemoBot", text: `/start ${code}` });
    await telegram.controls.settled();
    return (
      (await ctx.db.select().from(s.creators).where(eq(s.creators.id, creator.id)))[0]?.telegramUserId != null
    );
  });
  const bot = telegram.controls.createManagedBot({
    userId: tgOwner.id,
    name: "Chess Club",
    username: "chess_club_demo_bot",
  });
  await until(
    "the creator's bot is ready",
    async () => (await ctx.db.select().from(s.bots))[0]?.readyAt != null,
  );
  const group = telegram.controls.createGroup({
    userId: tgOwner.id,
    title: "Chess Club",
    type: "supergroup",
  });
  telegram.controls.addBotAsAdmin({ chatId: group.id, bot: bot.id, userId: tgOwner.id });
  await until("the Telegram group is connected", async () =>
    Boolean((await ctx.db.select().from(s.communities).where(eq(s.communities.id, t.id)))[0]?.inviteLink),
  );
  await engine.savePlan(ctx, creator.id, t.id, {
    name: "Monthly",
    kind: "renewing",
    periodUnit: "day",
    periodCount: 30,
    amountMinor: 500,
    currency: "XTR",
  });
  await engine.savePlan(ctx, creator.id, t.id, {
    name: "90-day pass",
    kind: "fixed",
    periodUnit: "day",
    periodCount: 90,
    amountMinor: 1300,
    currency: "XTR",
  });
  await engine.goLive(ctx, creator.id, t.id);
  return {
    creator,
    discordSlug: d.slug,
    telegramLink: `${at(PORT.telegram)}/t.me/${bot.username}?start=${t.slug}`,
    guildId: guild.id,
  };
}

/** Waits until everybody is where they belong, and until the worker has looked for due work since a time. */
async function settled(since = new Date(0)): Promise<void> {
  const open = async () => {
    const { rows } = await ctx.db.execute<{ busy: boolean }>(sql`select
      exists (select 1 from provider_events where processed_at is null)
      or exists (select 1 from memberships where desired <> actual and access_error_code is null)
      or not exists (select 1 from heartbeats where name = 'task:access' and at >= ${since.toISOString()}::timestamptz)
      as busy`);
    return rows[0]?.busy === true;
  };
  await stripe.flush();
  await until("the worker is done", async () => !(await open()));
}

/* --------------------------------------------------------- control page */

/** The outside world moves first, then our own clock, so renewals happen before anybody looks for them. */
async function jump(ms: number): Promise<void> {
  const to = new Date(now().getTime() + ms);
  await stripe.advance(to);
  telegram.controls.advance({ to });
  await telegram.controls.settled();
  paystack.advance(to);
  offset += ms;
  await saveClock();
}

async function saveClock(): Promise<void> {
  const row = { at: new Date(), detail: { offsetMs: offset } };
  await ctx.db
    .insert(s.heartbeats)
    .values({ name: "demo_clock", ...row })
    .onConflictDoUpdate({ target: s.heartbeats.name, set: row });
}

const down = { discord: false, telegram: false, stripe: false };
const actions: Record<string, () => Promise<unknown> | unknown> = {
  hour: () => jump(DAY / 24),
  day: () => jump(DAY),
  week: () => jump(7 * DAY),
  month: () => jump(31 * DAY),
  stranger: () =>
    discord.controls.addMemberByName(example.guildId, `stranger_${Math.floor(Math.random() * 1000)}`),
  "fail-cards": () => {
    for (const store of Object.values(stripe.state.stores))
      for (const sub of store.subscriptions) stripe.setCard(String(sub.customer), "fails");
  },
  "discord-down": () => {
    down.discord = !down.discord;
    discord.controls.setDown(down.discord);
  },
  "telegram-down": () => {
    down.telegram = !down.telegram;
    telegram.controls.setDown({ down: down.telegram });
  },
  "stripe-down": () => {
    down.stripe = !down.stripe;
    stripe.setDown(down.stripe);
  },
};

const STYLE = `:root{color-scheme:light dark;--wall:#eaeff4;--room:#fff;--ink:#17233a;--soft:#4b5a70;--line:#c9d3de;--edge:#76859a;--link:#1b4f91}
@media(prefers-color-scheme:dark){:root{--wall:#111a26;--room:#1a2533;--ink:#e9eef5;--soft:#a9b6c7;--line:#344357;--edge:#7f90a6;--link:#9cc5f5}}
*{box-sizing:border-box}body{font:1.0625rem/1.5 system-ui,sans-serif;margin:0;background:var(--wall);color:var(--ink)}
header{background:#17233a;color:#f1f5fa;padding:2.5rem 1rem 2rem}header>*,main{max-width:60rem;margin-inline:auto}h1{font-size:2rem;margin-block:0 .5rem}header p{margin-block:.25rem}
time{color:#ffd23f;font-weight:700}main{padding:2rem 1rem 4rem;display:grid;gap:2.5rem 3rem}@media(min-width:52rem){main{grid-template-columns:3fr 2fr}}
h2{font-size:1.25rem;margin:0 0 .75rem}ul{list-style:none;margin:0;padding:0;border-top:1px solid var(--line)}li{border-bottom:1px solid var(--line);padding:.9rem 0}li p{margin:.15rem 0 0;color:var(--soft)}section+section{margin-top:2.5rem}
a,.as-link{color:var(--link);font-weight:700;text-underline-offset:.2em}form{display:inline}.row{display:flex;flex-wrap:wrap;gap:.5rem}
button{font:inherit;font-weight:600;color:var(--ink);background:var(--room);border:1px solid var(--edge);border-radius:.375rem;min-height:2.75rem;padding:.4rem 1rem;cursor:pointer;text-align:left}button:hover{border-color:var(--ink)}
button.as-link{color:var(--link);background:none;border:0;padding:0;min-height:0;text-decoration:underline}:focus-visible{outline:3px solid var(--link);outline-offset:2px}body[data-busy]{cursor:progress}body[data-busy] button{opacity:.6}`;

const page =
  () => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Rho demo</title>
<style>${STYLE}</style>
<header><h1>Rho demo</h1><p>Everything here runs on this computer. Discord, Telegram, Stripe and Paystack are stand-ins, and no real money moves.</p>
<p>In the demo it is <time data-testid="demo-time">${engine.formatDate(now())}</time>.</p></header>
<main><div><section><h2>Look around</h2><ul>
<li><form method="post" action="/login"><button class="as-link" data-testid="open-dashboard">Open the creator's dashboard</button></form><p>Two communities. Night Runners has been open for five weeks.</p></li>
<li><a href="${APP}/join/${example.discordSlug}">Join Night Runners on Discord</a><p>Pay as a new member. Create any person when Discord asks.</p></li>
<li><a href="${example.telegramLink}">Join Chess Club on Telegram</a><p>Create a person first, then talk to the bot.</p></li>
<li><a href="${at(PORT.discord)}/_sim">Look at the Discord server</a><p>Who is really inside.</p></li>
<li><a href="${APP}/dev/mail">Read the messages</a><p>Everything that would have been emailed.</p></li>
<li><a href="${APP}">Open the front page</a><p>What a new creator sees first.</p></li></ul></section></div>
<div><section><h2>Move time forward</h2><div class="row">${button("hour", "1 hour")}${button("day", "1 day")}${button("week", "1 week")}${button("month", "31 days")}</div>
<p>Renewals, reminders and removals follow within a few seconds.</p></section>
<section><h2>Make something go wrong</h2><div class="row">${button("fail-cards", "All saved cards fail from now on")}${button("stranger", "Somebody joins the Discord server without paying")}
${button("discord-down", `Turn Discord ${down.discord ? "back on" : "off"}`)}${button("telegram-down", `Turn Telegram ${down.telegram ? "back on" : "off"}`)}${button("stripe-down", `Turn Stripe ${down.stripe ? "back on" : "off"}`)}</div></section></div></main>
<script>addEventListener("submit",()=>{document.body.dataset.busy=""})</script></html>`;
const button = (action: string, label: string) =>
  `<form method="post" action="/do/${action}"><button data-testid="do-${action}">${label}</button></form>`;

const control = createServer((req, res) => {
  void handle(req).then(
    ({ status, headers, body }) => res.writeHead(status, headers).end(body),
    (err: unknown) => res.writeHead(500).end(engine.errorText(err)),
  );
});
async function handle(
  req: IncomingMessage,
): Promise<{ status: number; headers: Record<string, string>; body?: string }> {
  if (req.method !== "POST")
    return {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      body: page(),
    };
  // Only this page's own buttons may change the demo.
  if (req.headers.origin && req.headers.origin !== at(PORT.control)) return { status: 403, headers: {} };
  if (req.url === "/login") {
    const token = await engine.issueToken(ctx, "creator_login", "creator@demo.test", {}, 15);
    return { status: 303, headers: { location: `${APP}/login/verify?token=${token}` } };
  }
  const action = actions[req.url?.replace("/do/", "") ?? ""];
  if (!action) return { status: 404, headers: {} };
  await action();
  return { status: 303, headers: { location: "/" } };
}
control.listen(PORT.control, "localhost");

console.log(`\nThe demo is ready. Start here: ${at(PORT.control)}\nStop it with Ctrl+C.\n`);
if (quiet) process.send?.("ready");
onStop(async () => {
  await runtime.close();
  await Promise.all([stripe.close(), paystack.close(), discord.close(), telegram.close()]);
});
