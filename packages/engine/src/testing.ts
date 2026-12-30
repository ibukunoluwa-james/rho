import {
  type AccountCheck,
  type ActualMember,
  type AdmitResult,
  addPeriods,
  type CheckoutRequest,
  type CheckoutResult,
  type CommunityPlatform,
  type CommunityRef,
  type DomainEvent,
  type HealthReport,
  type IdentityRef,
  type MembershipBillingRef,
  type OutgoingMessage,
  type PaymentAccountRef,
  type PaymentProvider,
  type Platform,
  type Presence,
  type Provider,
  type RemoveResult,
  type RenewalRequest,
  type RenewalResult,
  type SubscriptionSnapshot,
  TemporaryError,
  type VerifiedWebhook,
} from "@rho/core";
import { schema as s, Vault } from "@rho/db";
import { createTestDb, type TestDb } from "@rho/db/testing";
import { TelegramPlatform } from "@rho/platforms";
import { eq } from "drizzle-orm";
import { loadConfig } from "./config.ts";
import type { Ctx, JobMap, JobName, Logger, Queue } from "./context.ts";
import { HANDLERS } from "./jobs.ts";
import { applyEvent } from "./ledger.ts";
import { MemoryMailer } from "./mailer.ts";
import type { AccountRow, CommunityRow, CreatorRow, IdentityRow, MembershipRow, PlanRow } from "./store.ts";
import { Timetable } from "./timetable.ts";

/* Stand-ins for the outside world, kept in memory. For tests of the engine's own behaviour. */

export class FakeProvider implements PaymentProvider {
  /** Every call fails, as if the provider were unreachable. */
  down = false;
  readonly history: DomainEvent[] = [];
  /** What the provider would answer about one membership's subscription. */
  readonly snapshots = new Map<string, SubscriptionSnapshot>();
  readonly checkouts: CheckoutRequest[] = [];
  readonly charges: RenewalRequest[] = [];
  readonly ended: string[] = [];
  readonly refunds: string[] = [];
  /** The new dates of charges we moved, and each time renewal was switched. */
  readonly moved: Date[] = [];
  readonly renewalSet: boolean[] = [];
  account: AccountCheck = { ok: true, country: "NG", problems: [] };
  onCharge: (req: RenewalRequest) => RenewalResult | Promise<RenewalResult> = () => ({
    ok: false,
    pending: false,
    reason: "Card declined",
  });
  /** Runs in the middle of the last look before a removal. */
  onSnapshot: (() => Promise<void>) | undefined;
  #n = 0;

  constructor(
    readonly id: Provider,
    readonly selfManagedRenewals: boolean,
  ) {}

  #up() {
    if (this.down) throw new TemporaryError(`${this.id} does not answer`);
  }
  async checkAccount() {
    this.#up();
    return this.account;
  }
  async createCheckout(req: CheckoutRequest): Promise<CheckoutResult> {
    this.#up();
    this.checkouts.push(req);
    const reference = `co_${++this.#n}`;
    return { url: `https://pay.test/${reference}`, reference };
  }
  async verifyWebhook(rawBody: string): Promise<VerifiedWebhook> {
    return JSON.parse(rawBody) as VerifiedWebhook;
  }
  async toDomainEvents(webhook: VerifiedWebhook): Promise<DomainEvent[]> {
    this.#up();
    return (webhook.payload as { events: DomainEvent[] }).events.map(reviveDates);
  }
  async getSnapshot(ref: MembershipBillingRef): Promise<SubscriptionSnapshot> {
    await this.onSnapshot?.();
    this.#up();
    return this.snapshots.get(ref.membershipId) ?? { state: "ended", autoRenew: false, payments: [] };
  }
  async collectRenewal(req: RenewalRequest): Promise<RenewalResult> {
    this.#up();
    this.charges.push(req);
    return this.onCharge(req);
  }
  async setAutoRenew(_ref: MembershipBillingRef, autoRenew: boolean) {
    this.#up();
    this.renewalSet.push(autoRenew);
  }
  moveNextCharge?: NonNullable<PaymentProvider["moveNextCharge"]> = async (_ref, date) => {
    this.#up();
    this.moved.push(date);
  };
  async endSubscription(ref: MembershipBillingRef) {
    this.#up();
    if (ref.subscriptionId) this.ended.push(ref.subscriptionId);
  }
  async refund(_ref: MembershipBillingRef, providerPaymentId: string) {
    this.#up();
    this.refunds.push(providerPaymentId);
  }
  async *listRecentEvents(_account: PaymentAccountRef, since: Date): AsyncIterable<DomainEvent> {
    this.#up();
    for (const e of this.history) if (e.occurredAt >= since) yield e;
  }
}

function reviveDates(event: DomainEvent): DomainEvent {
  const copy: Record<string, unknown> = { ...event };
  for (const key of ["occurredAt", "periodStart", "periodEnd"])
    if (typeof copy[key] === "string") copy[key] = new Date(copy[key]);
  return copy as unknown as DomainEvent;
}

export class FakePlatform implements CommunityPlatform {
  down = false;
  readonly inside = new Map<string, ActualMember>();
  readonly calls: string[] = [];
  readonly messages: { to: string; message: OutgoingMessage }[] = [];
  health: HealthReport = { ok: true, problems: [] };
  canMessage = false;
  onAdmit: ((id: string) => Promise<AdmitResult | undefined>) | undefined;
  onRemove: ((id: string) => Promise<RemoveResult | undefined>) | undefined;

  constructor(
    readonly id: Platform,
    readonly canListMembers: boolean,
  ) {}

  #up() {
    if (this.down) throw new TemporaryError(`${this.id} does not answer`);
  }
  put(...ids: string[]) {
    for (const id of ids) this.inside.set(id, { externalUserId: id, displayName: id });
  }
  async admit(_c: CommunityRef, i: IdentityRef): Promise<AdmitResult> {
    this.#up();
    this.calls.push(`admit:${i.externalUserId}`);
    const special = await this.onAdmit?.(i.externalUserId);
    if (special) return special;
    if (this.inside.has(i.externalUserId)) return { status: "already_in" };
    this.put(i.externalUserId);
    return { status: "added" };
  }
  async remove(_c: CommunityRef, i: IdentityRef): Promise<RemoveResult> {
    this.#up();
    this.calls.push(`remove:${i.externalUserId}`);
    const special = await this.onRemove?.(i.externalUserId);
    if (special) return special;
    return this.inside.delete(i.externalUserId) ? { status: "removed" } : { status: "already_out" };
  }
  async getPresence(_c: CommunityRef, id: string): Promise<Presence> {
    this.#up();
    return this.inside.has(id) ? "in" : "out";
  }
  async *listMembers(): AsyncIterable<ActualMember> {
    this.#up();
    for (const m of [...this.inside.values()]) if (this.canListMembers || m.isProtected) yield m;
  }
  async countMembers() {
    this.#up();
    return this.inside.size;
  }
  async checkHealth() {
    this.#up();
    return this.health;
  }
  async sendMessage(_c: CommunityRef, i: IdentityRef, message: OutgoingMessage) {
    this.#up();
    if (this.canMessage) this.messages.push({ to: i.externalUserId, message });
    return this.canMessage;
  }
  count(call: string): number {
    return this.calls.filter((c) => c === call).length;
  }
}

/** Holds jobs until the test runs them. Delayed jobs wait for the test's clock. */
export class TestQueue implements Queue {
  jobs: { name: JobName; data: JobMap[JobName]; at: number }[] = [];
  /** Jobs vanish, as if the queue were broken. */
  broken = false;
  constructor(private readonly now: () => Date) {}
  async send<N extends JobName>(
    name: N,
    data: JobMap[N],
    opts: { delaySeconds?: number } = {},
  ): Promise<void> {
    if (this.broken) throw new Error("The queue is broken");
    const key = JSON.stringify(data);
    if (this.jobs.some((j) => j.name === name && JSON.stringify(j.data) === key)) return;
    this.jobs.push({ name, data, at: this.now().getTime() + (opts.delaySeconds ?? 0) * 1000 });
  }
  take() {
    const i = this.jobs.findIndex((j) => j.at <= this.now().getTime());
    return i < 0 ? undefined : this.jobs.splice(i, 1)[0];
  }
}

export interface WorldOptions {
  platform?: Platform;
  provider?: Provider;
  mode?: "report_only" | "enforcing";
  renewalWindowHours?: number;
  now?: Date;
}

export interface Person {
  name: string;
  identity: IdentityRow;
  membershipId: string;
}

let spare: TestDb | undefined;
const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/** One creator with one community, two plans, and a clock the test controls. */
export class World {
  readonly timetable: Timetable;
  #n = 0;
  private constructor(
    readonly ctx: Ctx,
    readonly testDb: TestDb,
    readonly clock: { now: Date },
    readonly queue: TestQueue,
    readonly mailer: MemoryMailer,
    readonly provider: FakeProvider,
    readonly platform: FakePlatform,
    readonly creator: CreatorRow,
    readonly account: AccountRow,
    readonly community: CommunityRow,
    readonly monthly: PlanRow,
    readonly pass: PlanRow,
  ) {
    this.timetable = new Timetable(ctx);
  }

  static async create(opts: WorldOptions = {}): Promise<World> {
    const testDb = spare ?? (await createTestDb());
    spare = undefined;
    const clock = { now: opts.now ?? new Date("2026-03-10T12:00:00Z") };
    const now = () => new Date(clock.now);
    const queue = new TestQueue(now);
    const mailer = new MemoryMailer();
    const kind = opts.platform ?? "discord";
    const platform = new FakePlatform(kind, kind === "discord");
    const provider = new FakeProvider(opts.provider ?? "stripe", opts.provider === "paystack");
    const key = Buffer.alloc(32, 7).toString("base64");
    const config = loadConfig({
      NODE_ENV: "test",
      APP_URL: "http://localhost:3000",
      DATABASE_URL: testDb.url,
      ENCRYPTION_KEYS: key,
      OPERATOR_EMAIL: "operator@example.test",
      LOG_LEVEL: "silent",
    });
    const ctx: Ctx = {
      config,
      db: testDb.db,
      vault: new Vault(key),
      queue,
      mailer,
      log: silent,
      now,
      payments: { [provider.id]: provider },
      platforms: { [kind]: platform },
      telegram: new TelegramPlatform({ apiRoot: "http://127.0.0.1:1", now }),
    };
    const one = <T>(rows: T[]): T => {
      const [row] = rows;
      if (!row) throw new Error("Nothing was saved.");
      return row;
    };
    const at = clock.now;
    const creator = one(
      await ctx.db
        .insert(s.creators)
        .values({ email: "creator@example.test", name: "Creator", createdAt: at })
        .returning(),
    );
    const account = one(
      await ctx.db
        .insert(s.paymentAccounts)
        .values({
          creatorId: creator.id,
          provider: provider.id,
          externalId: "acct_1",
          status: "active",
          createdAt: at,
        })
        .returning(),
    );
    const community = one(
      await ctx.db
        .insert(s.communities)
        .values({
          creatorId: creator.id,
          platform: kind,
          externalId: "group-1",
          name: "Night Runners",
          slug: "night-runners",
          status: "active",
          mode: opts.mode ?? "enforcing",
          renewalWindowHours: opts.renewalWindowHours ?? 24,
          paymentAccountId: account.id,
          supportContact: "help@example.test",
          createdAt: at,
        })
        .returning(),
    );
    const currency = provider.id === "stars" ? "XTR" : "USD";
    const monthly = one(
      await ctx.db
        .insert(s.plans)
        .values({
          communityId: community.id,
          name: "Monthly",
          kind: "renewing",
          periodUnit: "month",
          periodCount: 1,
          amountMinor: 1000,
          currency,
        })
        .returning(),
    );
    const pass = one(
      await ctx.db
        .insert(s.plans)
        .values({
          communityId: community.id,
          name: "30-day pass",
          kind: "fixed",
          periodUnit: "day",
          periodCount: 30,
          amountMinor: 1200,
          currency,
        })
        .returning(),
    );
    return new World(
      ctx,
      testDb,
      clock,
      queue,
      mailer,
      provider,
      platform,
      creator,
      account,
      community,
      monthly,
      pass,
    );
  }

  /** Empties the database, so the next test can use it. Creating one takes far longer. */
  async close(): Promise<void> {
    await this.timetable.idle();
    if (spare) return this.testDb.close();
    // Deleting is much faster than "truncate", which makes a new file for every table and index.
    await this.testDb.pool.query(`do $$ declare t text; begin
      set local session_replication_role = replica;
      for t in select quote_ident(tablename) from pg_tables where schemaname = 'public' loop execute 'delete from ' || t; end loop;
    end $$`);
    spare = this.testDb;
  }

  /** Call once at the end of a test file. */
  static async dispose(): Promise<void> {
    await spare?.close();
    spare = undefined;
  }

  /** A person who opened the payment page for a plan but has not paid. */
  async visitor(name: string, plan: PlanRow = this.monthly): Promise<Person> {
    const { db } = this.ctx;
    const [member] = await db
      .insert(s.members)
      .values({ name, email: `${name}@example.test`, country: "BR" })
      .returning();
    if (!member) throw new Error("No member");
    const [identity] = await db
      .insert(s.identities)
      .values({
        memberId: member.id,
        platform: this.community.platform,
        externalUserId: name,
        username: name,
      })
      .returning();
    if (!identity) throw new Error("No identity");
    const [m] = await db
      .insert(s.memberships)
      .values({ communityId: this.community.id, memberId: member.id, identityId: identity.id })
      .returning();
    if (!m) throw new Error("No membership");
    await this.offer(m.id, plan);
    return { name, identity, membershipId: m.id };
  }

  async offer(membershipId: string, plan: PlanRow): Promise<void> {
    await this.ctx.db.insert(s.checkouts).values({
      membershipId,
      planId: plan.id,
      paymentAccountId: this.account.id,
      reference: `ref_${++this.#n}`,
      kind: plan.kind,
      periodUnit: plan.periodUnit,
      periodCount: plan.periodCount,
      amountMinor: plan.amountMinor,
      currency: plan.currency,
      createdAt: this.ctx.now(),
    });
  }

  /** The event a provider sends for a payment. Change any part of it through `over`. */
  payment(
    p: Person,
    over: Partial<Extract<DomainEvent, { type: "payment.succeeded" }>> = {},
  ): Extract<DomainEvent, { type: "payment.succeeded" }> {
    const kind = over.kind ?? "first";
    const at = over.occurredAt ?? this.ctx.now();
    const plan = kind === "fixed" ? this.pass : this.monthly;
    const providerDates =
      kind !== "fixed" && !this.provider.selfManagedRenewals
        ? { periodStart: at, periodEnd: addPeriods(at, { unit: "month", count: 1 }) }
        : {};
    return {
      type: "payment.succeeded",
      provider: this.provider.id,
      providerPaymentId: `pay_${++this.#n}`,
      membershipId: p.membershipId,
      amountMinor: plan.amountMinor,
      currency: plan.currency,
      kind,
      occurredAt: at,
      ...providerDates,
      ...(kind === "fixed" ? {} : { subscriptionId: `sub_${p.name}`, customerId: `cus_${p.name}` }),
      ...(this.provider.selfManagedRenewals ? { authorization: `auth_${p.name}` } : {}),
      ...over,
    };
  }

  async apply(event: DomainEvent): Promise<void> {
    await applyEvent(this.ctx, this.account, event);
  }

  /** Pays and runs the jobs that follow. */
  async pay(p: Person, over: Parameters<World["payment"]>[1] = {}) {
    const event = this.payment(p, over);
    await this.apply(event);
    await this.drain();
    return event;
  }

  /** A member who paid and is inside. */
  async member(name: string, over: Parameters<World["payment"]>[1] = {}): Promise<Person> {
    const p = await this.visitor(name, over.kind === "fixed" ? this.pass : this.monthly);
    await this.pay(p, over);
    return p;
  }

  async row(p: Person): Promise<MembershipRow> {
    const [m] = await this.ctx.db.select().from(s.memberships).where(eq(s.memberships.id, p.membershipId));
    if (!m) throw new Error("No such membership");
    return m;
  }

  isInside(p: Person): boolean {
    return this.platform.inside.has(p.name);
  }

  /** Runs every waiting job, one after another, until none is left for this moment. */
  async drain(): Promise<void> {
    for (let n = 0; n < 20_000; n++) {
      const job = this.queue.take();
      if (!job) return;
      try {
        await (HANDLERS[job.name] as (ctx: Ctx, data: unknown) => Promise<unknown>)(this.ctx, job.data);
      } catch (err) {
        // The real queue notes the failure and goes on. Anything but an outage is a bug.
        if (!(err instanceof TemporaryError)) throw err;
      }
    }
    throw new Error("The jobs never end.");
  }

  /** Moves the clock without anything happening in between, as if the server had been off. */
  jump(ms: number): void {
    this.clock.now = new Date(this.clock.now.getTime() + ms);
  }

  /** What the worker does every few seconds. */
  async tick(): Promise<void> {
    await this.timetable.tick();
    await this.drain();
  }

  /** Lets time pass with the worker running, in steps. */
  async wait(ms: number, step = 60 * 60_000): Promise<void> {
    const end = this.clock.now.getTime() + ms;
    while (this.clock.now.getTime() < end) {
      this.clock.now = new Date(Math.min(end, this.clock.now.getTime() + step));
      await this.tick();
    }
  }

  async actions(p?: Person): Promise<string[]> {
    const rows = await this.ctx.db.select().from(s.auditLog).orderBy(s.auditLog.at, s.auditLog.id);
    return rows.filter((r) => !p || r.membershipId === p.membershipId).map((r) => r.action);
  }

  async notes(kind?: string) {
    const rows = await this.ctx.db.select().from(s.notifications);
    return kind ? rows.filter((r) => r.kind === kind) : rows;
  }
}
