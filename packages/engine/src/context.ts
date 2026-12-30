import type { CommunityPlatform, PaymentProvider, Platform, Provider } from "@rho/core";
import type { Db, DbOrTx, Vault } from "@rho/db";
import type { StripePlatformBilling, StripeProvider } from "@rho/payments";
import type { DiscordOAuth, DiscordPlatform, TelegramPlatform, WhatsAppCloud } from "@rho/platforms";
import type { Config } from "./config.ts";
import type { Mailer } from "./mailer.ts";

export interface Logger {
  debug(obj: object, msg?: string): void;
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

/** Wake-up calls. The database is the real to-do list, so a lost job only costs a minute. */
export interface JobMap {
  access: { membershipId: string };
  event: { eventId: string };
  "end-billing": { membershipId: string };
  notify: { notificationId: string };
  "gap-check": { communityId: string };
  "apply-gap": { runId: string };
  poll: { accountId: string };
  health: { communityId: string };
}
export type JobName = keyof JobMap;

export interface Queue {
  send<N extends JobName>(name: N, data: JobMap[N], opts?: { delaySeconds?: number }): Promise<void>;
}

export interface Ctx {
  config: Config;
  db: Db;
  vault: Vault;
  queue: Queue;
  mailer: Mailer;
  log: Logger;
  /** The only source of time. */
  now(): Date;
  payments: Partial<Record<Provider, PaymentProvider>>;
  platforms: Partial<Record<Platform, CommunityPlatform>>;
  /* The same adapters with their extra methods. */
  stripe?: StripeProvider;
  platformBilling?: StripePlatformBilling;
  discord?: DiscordPlatform;
  discordOAuth?: DiscordOAuth;
  telegram: TelegramPlatform;
  whatsappCloud?: WhatsAppCloud;
}

/** Jobs to send once the transaction has been saved. */
export class AfterCommit {
  readonly #jobs: (() => Promise<void>)[] = [];
  constructor(private readonly ctx: Ctx) {}
  send<N extends JobName>(name: N, data: JobMap[N], opts?: { delaySeconds?: number }): void {
    this.#jobs.push(() => this.ctx.queue.send(name, data, opts));
  }
  async run(): Promise<void> {
    for (const job of this.#jobs) {
      try {
        await job();
      } catch (err) {
        // The regular sweep picks the work up from the database.
        this.ctx.log.warn({ err: errorText(err) }, "Could not send a wake-up job");
      }
    }
  }
}

/** Runs `work` in one transaction, then sends the jobs it asked for. */
export async function inTx<T>(ctx: Ctx, work: (tx: DbOrTx, after: AfterCommit) => Promise<T>): Promise<T> {
  const after = new AfterCommit(ctx);
  const result = await ctx.db.transaction((tx) => work(tx, after));
  await after.run();
  return result;
}

/**
 * Whether members can prove their number at all. Without a WhatsApp Business number nobody can join,
 * so such a community cannot be made or opened.
 */
export function canCheckPhones(ctx: Ctx): boolean {
  return Boolean(ctx.config.WHATSAPP_BUSINESS_NUMBER && ctx.whatsappCloud);
}

export function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 500);
}

/**
 * Repeats a pass that skips rows in use at that moment. Without the second look, those would wait for
 * the next minute. Returns how many rows were handled in total.
 */
export async function untilNoneSkipped(
  pass: () => Promise<number>,
  anyLeft: () => Promise<boolean>,
): Promise<number> {
  let total = 0;
  for (let quietRounds = 0; quietRounds < 5; ) {
    const n = await pass();
    total += n;
    if (!(await anyLeft())) break;
    if (n > 0) continue;
    quietRounds++;
    await new Promise((r) => setTimeout(r, 300));
  }
  return total;
}
