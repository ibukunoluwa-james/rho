import type { CommunityPlatform, PaymentProvider, Platform, Provider } from "@rho/core";
import { createDb, schema as s, Vault } from "@rho/db";
import { PaystackProvider, StarsProvider, StripePlatformBilling, StripeProvider } from "@rho/payments";
import {
  DiscordOAuth,
  DiscordPlatform,
  TelegramPlatform,
  WhatsAppCloud,
  WhatsAppPlatform,
} from "@rho/platforms";
import { and, eq } from "drizzle-orm";
import { pino } from "pino";
import { type Config, loadConfig } from "./config.ts";
import type { Ctx, Queue } from "./context.ts";
import { type Mailer, MemoryMailer, SmtpMailer } from "./mailer.ts";
import { BossQueue, createBoss } from "./queue.ts";

export interface Runtime {
  ctx: Ctx;
  close(): Promise<void>;
  /** Present when the job queue was opened. */
  boss?: Awaited<ReturnType<typeof createBoss>>;
}

export interface RuntimeOptions {
  config?: Config;
  /** Database connections. The worker needs two for each access job it runs at the same time. */
  poolSize?: number;
  queue?: Queue;
  mailer?: Mailer;
  now?: () => Date;
}

/** Builds everything from the settings. Only parts with complete settings are switched on. */
export async function createRuntime(opts: RuntimeOptions = {}): Promise<Runtime> {
  const config = opts.config ?? loadConfig();
  const log = pino({
    level: config.LOG_LEVEL,
    // A second line of defence. Nothing should log these in the first place.
    redact: [
      "*.secret",
      "*.token",
      "*.accessToken",
      "*.refreshToken",
      "*.botToken",
      "*.authorization",
      "*.email",
      "*.password",
    ],
  });
  const { db, pool } = createDb(config.DATABASE_URL, { max: opts.poolSize ?? 10 });
  const clock = opts.now
    ? { now: opts.now, stop() {} }
    : config.DEMO_MODE
      ? await demoClock(db)
      : { now: () => new Date(), stop() {} };
  const now = clock.now;

  let boss: Runtime["boss"];
  let queue = opts.queue;
  if (!queue) {
    boss = await createBoss(config.DATABASE_URL, log);
    queue = new BossQueue(boss);
  }

  const payments: Partial<Record<Provider, PaymentProvider>> = {
    stars: new StarsProvider({ apiRoot: config.TELEGRAM_API_ROOT, now }),
  };
  let stripe: StripeProvider | undefined;
  if (config.STRIPE_SECRET_KEY && config.STRIPE_CONNECT_WEBHOOK_SECRET) {
    stripe = new StripeProvider({
      secretKey: config.STRIPE_SECRET_KEY,
      connectWebhookSecret: config.STRIPE_CONNECT_WEBHOOK_SECRET,
      apiBase: config.STRIPE_API_BASE,
      now,
    });
    payments.stripe = stripe;
  }
  if (config.PAYSTACK_ENABLED)
    payments.paystack = new PaystackProvider({ apiBase: config.PAYSTACK_API_BASE, now });
  const platformBilling =
    config.STRIPE_SECRET_KEY && config.STRIPE_PLATFORM_WEBHOOK_SECRET && config.STRIPE_PLATFORM_PRICE_ID
      ? new StripePlatformBilling({
          secretKey: config.STRIPE_SECRET_KEY,
          webhookSecret: config.STRIPE_PLATFORM_WEBHOOK_SECRET,
          priceId: config.STRIPE_PLATFORM_PRICE_ID,
          apiBase: config.STRIPE_API_BASE,
          now,
        })
      : undefined;

  const telegram = new TelegramPlatform({
    apiRoot: config.TELEGRAM_API_ROOT,
    linkRoot: config.TELEGRAM_LINK_ROOT,
    now,
  });
  const discord = config.DISCORD_BOT_TOKEN
    ? new DiscordPlatform({ botToken: config.DISCORD_BOT_TOKEN, apiBase: config.DISCORD_API_BASE, now })
    : undefined;
  const discordOAuth =
    config.DISCORD_CLIENT_ID && config.DISCORD_CLIENT_SECRET
      ? new DiscordOAuth({
          clientId: config.DISCORD_CLIENT_ID,
          clientSecret: config.DISCORD_CLIENT_SECRET,
          apiBase: config.DISCORD_API_BASE,
          authorizeUrl: config.DISCORD_AUTHORIZE_URL,
          now,
        })
      : undefined;
  const whatsappCloud =
    config.WHATSAPP_PHONE_NUMBER_ID &&
    config.WHATSAPP_ACCESS_TOKEN &&
    config.WHATSAPP_APP_SECRET &&
    config.WHATSAPP_VERIFY_TOKEN
      ? new WhatsAppCloud({
          phoneNumberId: config.WHATSAPP_PHONE_NUMBER_ID,
          accessToken: config.WHATSAPP_ACCESS_TOKEN,
          appSecret: config.WHATSAPP_APP_SECRET,
          verifyToken: config.WHATSAPP_VERIFY_TOKEN,
          templateName: config.WHATSAPP_TEMPLATE,
          apiBase: config.WHATSAPP_API_BASE,
        })
      : undefined;
  const lastInboundAt = async (phone: string) => {
    const [row] = await db
      .select({ at: s.identities.lastInboundAt })
      .from(s.identities)
      .where(and(eq(s.identities.platform, "whatsapp"), eq(s.identities.externalUserId, phone)));
    return row?.at ?? null;
  };
  const platforms: Partial<Record<Platform, CommunityPlatform>> = {
    telegram,
    whatsapp: new WhatsAppPlatform({ cloud: whatsappCloud, lastInboundAt, now }),
    ...(discord ? { discord } : {}),
  };

  const mailer: Mailer =
    opts.mailer ??
    (config.SMTP_URL
      ? new SmtpMailer(config.SMTP_URL, config.MAIL_FROM ?? `no-reply@${new URL(config.APP_URL).hostname}`)
      : config.NODE_ENV === "production" && !config.DEMO_MODE
        ? {
            configured: false,
            send: async () => {
              throw new Error("Email is not set up. Set SMTP_URL.");
            },
          }
        : new MemoryMailer((m) => void saveDevMail(db, m).catch(() => {})));

  const ctx: Ctx = {
    config,
    db,
    log,
    now,
    queue,
    mailer,
    payments,
    platforms,
    stripe,
    platformBilling,
    discord,
    discordOAuth,
    telegram,
    whatsappCloud,
    vault: new Vault(config.ENCRYPTION_KEYS),
  };
  return {
    ctx,
    boss,
    async close() {
      clock.stop();
      await boss?.stop({ graceful: true, timeout: 10_000 });
      await pool.end();
    },
  };
}

type DbHandle = ReturnType<typeof createDb>["db"];

/** Development without a mail server: the last messages can be read at /dev/mail. */
async function saveDevMail(db: DbHandle, mail: { to: string; subject: string; text: string }): Promise<void> {
  const at = new Date();
  await db.insert(s.heartbeats).values({
    name: `mail:${at.getTime()}:${Math.random().toString(36).slice(2, 8)}`,
    at,
    detail: { ...mail },
  });
}

/** The demo can jump ahead in time. Every process reads the same offset from the database. */
async function demoClock(db: DbHandle): Promise<{ now: () => Date; stop(): void }> {
  let offset = 0;
  const read = async () => {
    const [row] = await db.select().from(s.heartbeats).where(eq(s.heartbeats.name, "demo_clock"));
    offset = Number(row?.detail.offsetMs ?? 0);
  };
  await read();
  const timer = setInterval(() => void read().catch(() => {}), 500);
  timer.unref();
  return { now: () => new Date(Date.now() + offset), stop: () => clearInterval(timer) };
}
