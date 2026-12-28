import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { schema as s } from "@rho/db";
import { createTestDb } from "@rho/db/testing";
import * as engine from "@rho/engine";
import { isTelegramSecret } from "@rho/platforms";
import {
  type DiscordSimulator,
  type PaystackSimulator,
  type StripeSimulator,
  startDiscordSimulator,
  startPaystackSimulator,
  startStripeSimulator,
  startTelegramSimulator,
  type TelegramSimulator,
} from "@rho/simulators";
import { startWorker, WORKER_POOL_SIZE, type WorkerHandle } from "@rho/worker";
import { listenToSimulator } from "@rho/worker/discord-gateway";
import { eq } from "drizzle-orm";

/** The real adapters, engine, job queue and worker, connected to simulators over HTTP. Only the web pages are missing. */
export interface Stack {
  runtime: engine.Runtime;
  ctx: engine.Ctx;
  stripe: StripeSimulator;
  paystack: PaystackSimulator;
  discord: DiscordSimulator;
  telegram: TelegramSimulator;
  mailer: engine.MemoryMailer;
  now(): Date;
  /** Moves the outside world to a later moment first, then our own clock. */
  advance(ms: number): Promise<void>;
  startWorker(): Promise<void>;
  stopWorker(): Promise<void>;
  close(): Promise<void>;
}

const SECRET = "whsec_e2e";
const MAIN_TOKEN = "1000:main-bot-token";
const PAYSTACK_KEY = "sk_test_e2e0000000000";

export async function startStack(opts: { poolSize?: number } = {}): Promise<Stack> {
  const testDb = await createTestDb();
  let offset = 0;
  const now = () => new Date(Date.now() + offset);
  let runtime: engine.Runtime | undefined;

  const server = createServer((req, res) => {
    void read(req).then(async (body) => {
      const status = runtime
        ? await receive(
            runtime.ctx,
            req.url ?? "",
            new Headers(req.headers as Record<string, string>),
            body,
          ).catch(() => 500)
        : 503;
      res.writeHead(status).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const appUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const [stripe, paystack, discord, telegram] = await Promise.all([
    startStripeSimulator({ now, webhookUrl: `${appUrl}/api/webhooks/stripe`, webhookSecret: SECRET }),
    startPaystackSimulator({ now, webhookUrl: `${appUrl}/api/webhooks/paystack/account` }),
    startDiscordSimulator({ now, clientId: "client", clientSecret: "secret", botToken: "discord-bot-token" }),
    startTelegramSimulator({ now, managerToken: MAIN_TOKEN }),
  ]);
  const mailer = new engine.MemoryMailer();
  const config = engine.loadConfig({
    NODE_ENV: "test",
    APP_URL: appUrl,
    DATABASE_URL: testDb.url,
    ENCRYPTION_KEYS: Buffer.alloc(32, 9).toString("base64"),
    LOG_LEVEL: process.env.E2E_LOG ?? "silent",
    STRIPE_SECRET_KEY: "sk_test_e2e",
    STRIPE_CONNECT_WEBHOOK_SECRET: SECRET,
    STRIPE_API_BASE: stripe.url,
    PAYSTACK_ENABLED: "true",
    PAYSTACK_API_BASE: paystack.url,
    DISCORD_CLIENT_ID: "client",
    DISCORD_CLIENT_SECRET: "secret",
    DISCORD_BOT_TOKEN: "discord-bot-token",
    DISCORD_API_BASE: discord.apiBase,
    DISCORD_AUTHORIZE_URL: discord.authorizeUrl,
    TELEGRAM_BOT_TOKEN: MAIN_TOKEN,
    TELEGRAM_WEBHOOK_SECRET: "main-secret",
    TELEGRAM_API_ROOT: telegram.url,
    TELEGRAM_LINK_ROOT: telegram.linkRoot,
  });
  runtime = await engine.createRuntime({ config, now, mailer, poolSize: opts.poolSize ?? WORKER_POOL_SIZE });
  const { ctx } = runtime;
  await engine.setUpBots(ctx);
  const gateway = listenToSimulator(ctx, discord.apiBase, 200);
  let worker: WorkerHandle | undefined;

  return {
    runtime,
    ctx,
    stripe,
    paystack,
    discord,
    telegram,
    mailer,
    now,
    async advance(ms) {
      const to = new Date(now().getTime() + ms);
      await stripe.advance(to);
      telegram.controls.advance({ to });
      await telegram.controls.settled();
      paystack.advance(to);
      offset += ms;
    },
    async startWorker() {
      worker = await startWorker(runtime, { tickSeconds: 0.5 });
    },
    async stopWorker() {
      await worker?.stop();
      for (const name of engine.JOB_NAMES) await runtime.boss?.offWork(name);
      worker = undefined;
    },
    async close() {
      await gateway.stop();
      await worker?.stop();
      await runtime.close();
      await Promise.all([stripe.close(), paystack.close(), discord.close(), telegram.close()]);
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await testDb.close();
    },
  };
}

async function read(req: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(part as Buffer);
  return Buffer.concat(parts).toString("utf8");
}

/** The same steps as the web app's webhook addresses. */
async function receive(ctx: engine.Ctx, path: string, headers: Headers, body: string): Promise<number> {
  if (path === "/api/webhooks/stripe" && ctx.stripe) {
    const message = await ctx.stripe.verifyWebhook(body, headers);
    const [account] = await ctx.db
      .select()
      .from(s.paymentAccounts)
      .where(eq(s.paymentAccounts.externalId, message.accountExternalId ?? ""));
    if (!account) return 404;
    await engine.saveEvent(ctx, "stripe", account.id, message);
    return 200;
  }
  if (path.startsWith("/api/webhooks/paystack/")) {
    const [account] = await ctx.db
      .select()
      .from(s.paymentAccounts)
      .where(eq(s.paymentAccounts.provider, "paystack"));
    if (!account || !ctx.payments.paystack) return 404;
    await engine.saveEvent(
      ctx,
      "paystack",
      account.id,
      await ctx.payments.paystack.verifyWebhook(body, headers, engine.accountRef(ctx, account)),
    );
    return 200;
  }
  const botId = path.split("/api/webhooks/telegram/")[1];
  if (botId) {
    const [bot] =
      botId === engine.MAIN_BOT ? [] : await ctx.db.select().from(s.bots).where(eq(s.bots.id, botId));
    const secret = botId === engine.MAIN_BOT ? ctx.config.TELEGRAM_WEBHOOK_SECRET : bot?.webhookSecret;
    if (!secret || !isTelegramSecret(headers, secret)) return 400;
    const update = JSON.parse(body) as Record<string, unknown>;
    const id = await engine.saveEvent(
      ctx,
      "telegram",
      botId,
      {
        eventId: String(update.update_id),
        eventType: Object.keys(update).find((k) => k !== "update_id") ?? "unknown",
        payload: update,
      },
      { wake: false },
    );
    if (id) await engine.processEvent(ctx, id);
    return 200;
  }
  return 404;
}

/* ------------------------------------------------------------------ helpers */

/**
 * Checks many times a second. The limit is long because the timed passes skip a row that is in use at
 * that moment and come back for it a minute later.
 */
export async function until(
  what: string | (() => string),
  check: () => Promise<boolean> | boolean,
  seconds = 75,
): Promise<void> {
  const end = Date.now() + seconds * 1000;
  let last: unknown;
  while (Date.now() < end) {
    try {
      if (await check()) return;
      last = undefined;
    } catch (err) {
      last = err;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(
    `Waited ${seconds} seconds, but this did not happen: ${typeof what === "string" ? what : what()}${last ? ` (${String(last)})` : ""}`,
  );
}

export interface DiscordCommunity {
  creatorId: string;
  communityId: string;
  guildId: string;
  accountId: string;
  monthlyId: string;
  passId: string;
}

/** A creator who has gone through every step of setup, for a Discord server. */
export async function discordCommunity(
  st: Stack,
  opts: { provider?: "stripe" | "paystack"; removalStyle?: "kick" | "role" } = {},
): Promise<DiscordCommunity> {
  const { ctx } = st;
  const provider = opts.provider ?? "stripe";
  const creator = await engine.findOrCreateCreator(ctx, "creator@example.test", "Creator");
  const c = await engine.createCommunity(ctx, creator.id, {
    name: "Night Runners",
    platform: "discord",
    supportContact: "help@example.test",
  });
  const owner = st.discord.controls.createUser({ username: `owner-${c.id.slice(0, 8)}` });
  const guild = st.discord.controls.createGuild({
    name: "Night Runners",
    ownerId: owner.id,
    installBot: true,
  });
  await engine.connectDiscord(ctx, creator.id, c.id, guild.id);
  if (opts.removalStyle)
    await engine.updateCommunity(ctx, creator.id, c.id, { removalStyle: opts.removalStyle });

  let externalId: string;
  if (provider === "stripe")
    externalId = st.stripe.createAccount({ email: "creator@example.test", country: "US" }).id;
  else externalId = (await import("@rho/payments")).paystackAccountId(PAYSTACK_KEY);
  const account = await engine.savePaymentAccount(ctx, creator.id, {
    provider,
    externalId,
    ...(provider === "paystack" ? { secret: PAYSTACK_KEY } : {}),
  });
  await engine.checkPaymentAccount(ctx, account.id);
  await engine.usePaymentAccount(ctx, creator.id, c.id, account.id);
  const currency = provider === "stripe" ? "USD" : "NGN";
  const monthly = await engine.savePlan(ctx, creator.id, c.id, {
    name: "Monthly",
    kind: "renewing",
    periodUnit: "month",
    periodCount: 1,
    amountMinor: 500_000,
    currency,
  });
  const pass = await engine.savePlan(ctx, creator.id, c.id, {
    name: "30 days",
    kind: "fixed",
    periodUnit: "day",
    periodCount: 30,
    amountMinor: 600_000,
    currency,
  });
  const live = await engine.goLive(ctx, creator.id, c.id);
  if (!live.ok) throw new Error(`Not ready: ${live.problems.join(" ")}`);
  return {
    creatorId: creator.id,
    communityId: c.id,
    guildId: guild.id,
    accountId: externalId,
    monthlyId: monthly.id,
    passId: pass.id,
  };
}

export interface DiscordMember {
  userId: string;
  identityId: string;
  membershipId: string;
  url: string;
}

/** Signs in and opens the payment page. */
export async function discordVisitor(
  st: Stack,
  c: DiscordCommunity,
  username: string,
  planId = c.monthlyId,
): Promise<DiscordMember> {
  const user = st.discord.controls.createUser({ username });
  const token = st.discord.controls.issueToken(user.id, ["identify", "email", "guilds.join"]);
  const accessToken = typeof token === "string" ? token : (token as { accessToken: string }).accessToken;
  const { identity } = await engine.saveIdentity(st.ctx, {
    platform: "discord",
    externalUserId: user.id,
    username,
    displayName: username,
    email: `${username}@example.test`,
    tokens: { accessToken, refreshToken: "none", expiresAt: new Date(st.now().getTime() + 6 * 86_400_000) },
  });
  const out = await engine.startCheckout(st.ctx, {
    communityId: c.communityId,
    planId,
    identityId: identity.id,
    details: { name: username, email: `${username}@example.test`, country: "BR" },
    agreed: true,
    successUrl: "http://localhost/ok",
    cancelUrl: "http://localhost/no",
  });
  if (!out.ok) throw new Error(out.message);
  return { userId: user.id, identityId: identity.id, membershipId: out.membershipId, url: out.url };
}

export function isInGuild(st: Stack, c: DiscordCommunity, userId: string): boolean {
  return st.discord.controls.listMembers(c.guildId).some((m) => m.userId === userId);
}

export async function membership(st: Stack, id: string): Promise<engine.MembershipRow> {
  const [m] = await st.ctx.db.select().from(s.memberships).where(eq(s.memberships.id, id));
  if (!m) throw new Error("No such membership");
  return m;
}
