import { z } from "zod";

const flag = z
  .enum(["true", "false", "1", "0", ""])
  .optional()
  .transform((v) => v === "true" || v === "1");
const optional = z
  .string()
  .optional()
  .transform((v) => (v?.trim() ? v.trim() : undefined));

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  APP_NAME: z.string().default("Rho"),
  /** Public address of the web app, without a slash at the end. */
  APP_URL: z.url().transform((u) => u.replace(/\/+$/, "")),
  DATABASE_URL: z.string().min(1),
  ENCRYPTION_KEYS: z.string().min(1),
  SUPPORT_EMAIL: optional,
  /** Who runs this service, for the privacy page. The terms are the operator's own document. */
  OPERATOR_NAME: optional,
  TERMS_URL: optional,
  OPERATOR_EMAIL: optional,
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error", "silent"]).default("info"),

  SMTP_URL: optional,
  MAIL_FROM: optional,

  DISCORD_CLIENT_ID: optional,
  DISCORD_CLIENT_SECRET: optional,
  DISCORD_BOT_TOKEN: optional,

  TELEGRAM_BOT_TOKEN: optional,
  TELEGRAM_BOT_USERNAME: optional,
  TELEGRAM_WEBHOOK_SECRET: optional,

  STRIPE_SECRET_KEY: optional,
  STRIPE_CONNECT_WEBHOOK_SECRET: optional,
  STRIPE_PLATFORM_WEBHOOK_SECRET: optional,
  /** The flat monthly fee creators pay. Leave empty to run without one. */
  STRIPE_PLATFORM_PRICE_ID: optional,
  TRIAL_DAYS: z.coerce.number().int().min(0).max(365).default(30),

  PAYSTACK_ENABLED: flag,

  WHATSAPP_PHONE_NUMBER_ID: optional,
  WHATSAPP_ACCESS_TOKEN: optional,
  WHATSAPP_APP_SECRET: optional,
  WHATSAPP_VERIFY_TOKEN: optional,
  WHATSAPP_BUSINESS_NUMBER: optional,
  WHATSAPP_TEMPLATE: optional,

  /** Points the adapters at the local simulators. Refused in production. */
  DEMO_MODE: flag,
  DISCORD_API_BASE: optional,
  DISCORD_AUTHORIZE_URL: optional,
  TELEGRAM_API_ROOT: optional,
  TELEGRAM_LINK_ROOT: optional,
  STRIPE_API_BASE: optional,
  PAYSTACK_API_BASE: optional,
  WHATSAPP_API_BASE: optional,
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Some settings are missing or wrong. See .env.example.\n${lines.join("\n")}`);
  }
  const c = parsed.data;
  const overrides = [
    c.DISCORD_API_BASE,
    c.DISCORD_AUTHORIZE_URL,
    c.TELEGRAM_API_ROOT,
    c.TELEGRAM_LINK_ROOT,
    c.STRIPE_API_BASE,
    c.PAYSTACK_API_BASE,
    c.WHATSAPP_API_BASE,
  ];
  if (c.NODE_ENV === "production" && !c.DEMO_MODE && overrides.some(Boolean))
    throw new Error("The *_API_BASE settings are for tests and the demo. Remove them in production.");
  if (c.DEMO_MODE && !/^https?:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(c.APP_URL))
    throw new Error(
      "DEMO_MODE only runs on this computer. Set APP_URL to a localhost address, or turn it off.",
    );
  if (c.NODE_ENV === "production" && !c.DEMO_MODE && !c.APP_URL.startsWith("https://"))
    throw new Error("APP_URL must start with https:// in production.");
  return c;
}
