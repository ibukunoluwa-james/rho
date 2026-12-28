import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { CommunityRef, DomainEvent, PaymentAccountRef } from "@rho/core";
import { decodeInvoicePayload, StarsProvider } from "../../payments/src/stars.ts";
import { startTelegramSimulator, type TelegramSimulator } from "../../simulators/src/telegram.ts";
import type {
  BotCommunity,
  BotStatusReport,
  ChatConnection,
  ManagedBotInfo,
  ManagerBackend,
  ManagerState,
  MemberBotBackend,
  MemberProfile,
  MemberState,
  PresenceReport,
  SaveBotInput,
} from "../src/telegram/backend.ts";
import {
  handleMemberUpdate,
  isTelegramSecret,
  MANAGER_BOT_UPDATES,
  parseUpdate,
  TelegramPlatform,
} from "../src/telegram/index.ts";
import { handleManagerUpdate } from "../src/telegram/manager.ts";

export const MANAGER_TOKEN = "42:MANAGER_token_for_tests_1234567890";
const MANAGER_SECRET = "manager-secret";
const DAY = 86_400_000;

type Payment = Extract<DomainEvent, { type: "payment.succeeded" }>;

export interface Membership {
  id: string;
  userId: string;
  profile: MemberProfile;
  payments: Map<string, Payment & { refunded?: boolean; paidUntil: number }>;
  autoRenew: boolean;
  subscriptionId: string | null;
  inside: boolean;
  problems: string[];
}

/** A small stand-in for the engine: same rules, kept in memory. */
export class MemoryBackend implements MemberBotBackend {
  readonly community: BotCommunity = {
    id: "0b6f7f0e-3f5e-4c39-9a55-6b2e6f0f2f10",
    slug: "ada-club",
    name: "Ada & <Friends>",
    description: "Weekly calls <3",
    termsText: "Be kind & don't share <links>.",
    supportContact: "ada@example.com",
    plans: [
      {
        id: "7d8f9a10-1111-4222-8333-444455556666",
        name: "Monthly",
        description: null,
        kind: "renewing",
        stars: 500,
        periodText: "30 days",
      },
    ],
  };
  readonly states = new Map<string, MemberState>();
  readonly members = new Map<string, Membership>();
  readonly presence: PresenceReport[] = [];
  readonly botReports: BotStatusReport[] = [];
  readonly canMessage = new Map<string, boolean>();
  readonly claims = new Map<string, string | null>();
  readonly guests = new Set<string>();
  chatId: string | null = null;
  inviteLink: string | null = null;
  /** Makes the next calls of one method throw, to test repeated updates. */
  failOnce: string | null = null;
  slowPreCheckout = false;
  readonly #world: TelegramWorld;
  readonly #ownerId: string;
  readonly #botId: string;

  constructor(world: TelegramWorld, ownerId: string, botId: string) {
    this.#world = world;
    this.#ownerId = ownerId;
    this.#botId = botId;
  }

  member(userId: string): Membership {
    let m = this.members.get(userId);
    if (!m) {
      const n = String(this.members.size + 1).padStart(12, "0");
      m = {
        id: `aaaaaaaa-bbbb-4ccc-8ddd-${n}`,
        userId,
        profile: { agreedToTerms: false, name: null, email: null, country: null },
        payments: new Map(),
        autoRenew: false,
        subscriptionId: null,
        inside: false,
        problems: [],
      };
      this.members.set(userId, m);
    }
    return m;
  }

  paidUntil(m: Membership): number {
    return Math.max(0, ...[...m.payments.values()].filter((p) => !p.refunded).map((p) => p.paidUntil));
  }

  apply(event: DomainEvent): void {
    const all = [...this.members.values()];
    if (event.type === "payment.succeeded") {
      const m = all.find((x) => x.id === event.membershipId);
      if (!m || m.payments.has(event.providerPaymentId)) return;
      const paidUntil = event.periodEnd?.getTime() ?? event.occurredAt.getTime() + 90 * DAY;
      m.payments.set(event.providerPaymentId, { ...event, paidUntil });
      m.autoRenew = event.kind !== "fixed";
      m.subscriptionId = event.subscriptionId ?? m.subscriptionId;
    } else if (event.type === "payment.refunded") {
      for (const m of all) {
        const p = m.payments.get(event.providerPaymentId);
        if (p) p.refunded = true;
      }
    } else if (event.type === "subscription.changed" || event.type === "renewal.failed") {
      const m = all.find((x) => x.id === event.membershipId);
      if (!m) return;
      if (event.type === "subscription.changed") m.autoRenew = event.autoRenew;
      else m.problems.push(event.reason);
    }
  }

  #maybeFail(method: string): void {
    if (this.failOnce !== method) return;
    this.failOnce = null;
    throw new Error(`${method} failed on purpose`);
  }

  async getState(userId: string) {
    return this.states.get(userId) ?? null;
  }
  async setState(userId: string, state: MemberState) {
    this.#maybeFail("setState");
    this.states.set(userId, JSON.parse(JSON.stringify(state)) as MemberState);
  }
  async listCommunities() {
    return [this.community];
  }
  async getProfile(_communityId: string, userId: string) {
    return this.members.get(userId)?.profile ?? null;
  }
  async saveProfile(_c: string, person: { userId: string }, patch: Partial<MemberProfile>) {
    const m = this.member(person.userId);
    m.profile = { ...m.profile, ...patch };
  }
  async getStatus(_communityId: string, userId: string) {
    const m = this.members.get(userId);
    const until = m ? this.paidUntil(m) : 0;
    const active = until > this.#world.now().getTime() || this.guests.has(userId);
    return {
      state: active ? ("active" as const) : until > 0 ? ("ended" as const) : ("none" as const),
      planName: until > 0 ? "Monthly" : null,
      endsAt: until > 0 ? new Date(until).toISOString() : null,
      autoRenew: m?.autoRenew ?? false,
      isSubscription: Boolean(m?.subscriptionId),
      inside: m?.inside ?? false,
      joinUrl: this.inviteLink,
    };
  }
  startCheckoutReason: "paid_ahead" | "try_later" | null = null;
  async startCheckout(_c: string, planId: string, userId: string) {
    if (this.startCheckoutReason) return { ok: false as const, reason: this.startCheckoutReason };
    const plan = this.community.plans.find((p) => p.id === planId);
    if (!plan) return { ok: false as const, reason: "plan_closed" as const };
    const { url } = await this.#world.stars.createCheckout({
      account: this.account(),
      membershipId: this.member(userId).id,
      communityName: this.community.name,
      plan: {
        id: plan.id,
        name: plan.name,
        kind: plan.kind,
        period: { unit: "day", count: plan.kind === "renewing" ? 30 : 90 },
        amountMinor: plan.stars,
        currency: "XTR",
        providerRefs: {},
      },
      customer: {},
      successUrl: "",
      cancelUrl: "",
    });
    return { ok: true as const, invoiceUrl: url };
  }
  async checkPreCheckout(q: { userId: string; invoicePayload: string; amount: number }) {
    if (this.slowPreCheckout) await new Promise((resolve) => setTimeout(resolve, 60_000).unref());
    this.#maybeFail("checkPreCheckout");
    const invoice = decodeInvoicePayload(q.invoicePayload);
    if (!invoice) return { ok: false as const, reason: "unknown_invoice" as const };
    if (this.members.get(q.userId)?.id !== invoice.membershipId)
      return { ok: false as const, reason: "wrong_person" as const };
    const plan = this.community.plans.find((p) => p.id === invoice.planId);
    if (!plan) return { ok: false as const, reason: "plan_closed" as const };
    if (plan.stars !== q.amount) return { ok: false as const, reason: "price_changed" as const };
    return { ok: true as const };
  }
  async paymentReceived(notice: { userId: string; chargeId: string }) {
    return this.members.get(notice.userId)?.payments.has(notice.chargeId)
      ? { communityId: this.community.id }
      : null;
  }
  async setAutoRenew(_c: string, userId: string, autoRenew: boolean) {
    const m = this.members.get(userId);
    if (!m?.subscriptionId) return { ok: false as const, reason: "no_subscription" as const };
    await this.#world.stars.setAutoRenew(this.billing(m), autoRenew);
    if (!autoRenew) m.autoRenew = false;
    return { ok: true as const };
  }
  async claimPlace(token: string, person: { userId: string }) {
    const by = this.claims.get(token);
    if (by === undefined) return { status: "not_found" as const };
    if (by !== null && by !== person.userId) return { status: "used" as const };
    this.claims.set(token, person.userId);
    this.guests.add(person.userId);
    return { status: "claimed" as const, communityId: this.community.id };
  }
  async hasAccess(chatId: string, userId: string) {
    if (chatId !== this.chatId) return { known: false as const };
    const allowed = (await this.getStatus(this.community.id, userId)).state === "active";
    const { id: communityId, name: communityName, slug: communitySlug } = this.community;
    return { known: true as const, allowed, communityId, communityName, communitySlug };
  }
  async reportPresence(report: PresenceReport) {
    this.presence.push(report);
    const m = this.members.get(report.userId);
    if (m) m.inside = report.presence === "in";
  }
  #connection(): ChatConnection {
    const { id, name } = this.community;
    return { communityId: id, communityName: name, needsInviteLink: this.inviteLink === null };
  }
  async reportBotStatus(report: BotStatusReport) {
    this.botReports.push(report);
    if (report.byUserId !== this.#ownerId || report.status === "removed") return null;
    this.chatId = report.chatId;
    return this.#connection();
  }
  async chatMigrated(oldChatId: string, newChatId: string) {
    if (this.chatId !== oldChatId && this.chatId !== newChatId) return null;
    if (this.chatId === oldChatId) this.inviteLink = null;
    this.chatId = newChatId;
    return this.#connection();
  }
  async saveInviteLink(_communityId: string, inviteLink: string) {
    this.inviteLink = inviteLink;
  }
  async setCanMessage(person: { userId: string }, canMessage: boolean) {
    this.canMessage.set(person.userId, canMessage);
  }

  account(): PaymentAccountRef {
    const bot = this.#world.savedBots.get(this.#botId);
    return { id: "acc", provider: "stars", externalId: this.#botId, secret: bot?.token };
  }
  billing(m: Membership) {
    return {
      membershipId: m.id,
      account: this.account(),
      subscriptionId: m.subscriptionId,
      externalUserId: m.userId,
    };
  }
  ref(): CommunityRef {
    return {
      id: this.community.id,
      platform: "telegram",
      name: this.community.name,
      externalId: this.chatId ?? "",
      removalStyle: "kick",
      inviteLink: this.inviteLink,
      botToken: this.account().secret,
    };
  }
}

interface SavedBot extends SaveBotInput {
  secret: string;
  ready: boolean;
  backend: MemoryBackend;
}

/** The simulator, our real code behind a real webhook server, and a memory database. */
export class TelegramWorld implements ManagerBackend {
  sim!: TelegramSimulator;
  telegram!: TelegramPlatform;
  stars!: StarsProvider;
  time = Date.parse("2027-01-31T10:00:00Z");
  readonly savedBots = new Map<string, SavedBot>();
  readonly linked = new Map<string, string>();
  readonly codes = new Map<string, string | null>([["code-1", null]]);
  readonly managerStates = new Map<string, ManagerState>();
  /** Handles every update twice, as Telegram does when our answer gets lost. */
  twice = false;
  readonly updates: { bot: string; type: string }[] = [];
  #server!: Server;
  #base = "";

  readonly now = () => new Date(this.time);

  async start(): Promise<this> {
    this.sim = await startTelegramSimulator({
      managerToken: MANAGER_TOKEN,
      now: this.now,
      retryDelayMs: 5,
      preCheckoutTimeoutMs: 9_500,
    });
    const opts = { apiRoot: this.sim.url, now: this.now, timeoutMs: 5_000 };
    this.telegram = new TelegramPlatform({ ...opts, linkRoot: this.sim.linkRoot });
    this.stars = new StarsProvider({
      ...opts,
      webhookSecretFor: (account) => this.savedBots.get(account.externalId)?.secret ?? null,
    });
    this.#server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const headers = new Headers(req.headers as Record<string, string>);
        this.#receive(req.url ?? "", Buffer.concat(chunks).toString(), headers)
          .then(() => res.writeHead(200).end())
          .catch(() => res.writeHead(500).end());
      });
    });
    await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", resolve));
    this.#base = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    await this.telegram.setWebhook({
      token: MANAGER_TOKEN,
      url: `${this.#base}/manager`,
      secretToken: MANAGER_SECRET,
      allowedUpdates: MANAGER_BOT_UPDATES,
    });
    return this;
  }

  async stop(): Promise<void> {
    await this.sim.close();
    this.#server.closeAllConnections();
    await new Promise((resolve) => this.#server.close(resolve));
  }

  async #receive(path: string, body: string, headers: Headers): Promise<void> {
    for (let i = 0; i < (this.twice ? 2 : 1); i++) {
      const update = parseUpdate(JSON.parse(body));
      this.updates.push({ bot: path, type: Object.keys(update)[1] ?? "" });
      if (path === "/manager") {
        if (!isTelegramSecret(headers, MANAGER_SECRET)) throw new Error("wrong secret");
        await handleManagerUpdate(update, { token: MANAGER_TOKEN, telegram: this.telegram, backend: this });
        continue;
      }
      const bot = this.savedBots.get(path.slice("/bot/".length));
      if (!bot) throw new Error("unknown bot");
      const webhook = await this.stars.verifyWebhook(body, headers, bot.backend.account());
      for (const event of await this.stars.toDomainEvents(webhook, bot.backend.account()))
        bot.backend.apply(event);
      await handleMemberUpdate(update, {
        token: bot.token,
        username: bot.username,
        telegram: this.telegram,
        backend: bot.backend,
      });
    }
  }

  /* ManagerBackend */

  async getState(id: string) {
    return this.managerStates.get(id) ?? null;
  }
  async setState(id: string, state: ManagerState) {
    this.managerStates.set(id, state);
  }
  async linkCreator(code: string, person: { userId: string }) {
    const by = this.codes.get(code);
    if (by === undefined || (by !== null && by !== person.userId)) return { status: "expired" as const };
    this.codes.set(code, person.userId);
    this.linked.set(person.userId, "creator-1");
    return { status: "linked" as const };
  }
  async getCreator(id: string) {
    const creatorId = this.linked.get(id);
    return creatorId ? { creatorId, suggestedBotName: "Ada's Club" } : null;
  }
  async saveBot(input: SaveBotInput) {
    if (!this.linked.has(input.ownerTelegramId)) return { status: "unknown_owner" as const };
    const old = this.savedBots.get(input.telegramBotId);
    const saved: SavedBot = {
      ...input,
      secret: old?.secret ?? `secret_${input.telegramBotId}`,
      ready: old?.ready ?? false,
      backend: old?.backend ?? new MemoryBackend(this, input.ownerTelegramId, input.telegramBotId),
    };
    this.savedBots.set(input.telegramBotId, saved);
    return {
      status: "saved" as const,
      webhookUrl: `${this.#base}/bot/${input.telegramBotId}`,
      webhookSecret: saved.secret,
      ready: saved.ready,
    };
  }
  async markBotReady(id: string) {
    const bot = this.savedBots.get(id);
    if (bot) bot.ready = true;
  }
  async listBots(userId: string) {
    return [...this.savedBots.values()]
      .filter((b) => b.ownerTelegramId === userId)
      .map((b): ManagedBotInfo & { status: "active"; communities: string[] } => ({
        telegramBotId: b.telegramBotId,
        username: b.username,
        name: b.name,
        status: "active",
        communities: b.backend.chatId ? [b.backend.community.name] : [],
      }));
  }
  dashboardUrl() {
    return "https://rho.example/dashboard";
  }

  /* Shortcuts */

  /** A creator with a linked account, a bot, and a private group that the bot looks after. */
  async readyGroup() {
    const { controls } = this.sim;
    const owner = controls.createUser({ firstName: "Ada" });
    controls.sendMessage({ userId: owner.id, bot: "RhoDemoBot", text: "/start code-1" });
    await controls.settled();
    const bot = controls.createManagedBot({ userId: owner.id, name: "Ada Club", username: "ada_club_bot" });
    await controls.settled();
    controls.sendMessage({ userId: owner.id, bot: bot.id, text: "/start" });
    const group = controls.createGroup({ userId: owner.id, title: "Ada VIP" });
    controls.addBotAsAdmin({ chatId: group.id, bot: bot.id });
    await controls.settled();
    const saved = this.savedBots.get(String(bot.id));
    if (!saved) throw new Error("the bot was not saved");
    return { owner, bot, group, backend: saved.backend };
  }

  async say(userId: number, bot: number | string, text: string): Promise<void> {
    this.sim.controls.sendMessage({ userId, bot, text });
    await this.sim.controls.settled();
  }
  async tap(userId: number, bot: number | string, button: string) {
    const result = this.sim.controls.tapButton({ userId, bot, button });
    await this.sim.controls.settled();
    return result;
  }
  /** Text of the bot's messages to this person. */
  said(userId: number, bot: number | string): string[] {
    return this.sim.controls
      .chatLog({ userId, bot })
      .filter((m) => m.from === "bot")
      .map((m) => m.html);
  }
  /** Address behind the newest button whose label starts like this. */
  url(userId: number, bot: number | string, label: string): string {
    const buttons = this.sim.controls
      .chatLog({ userId, bot })
      .flatMap((m) => m.inline?.flat() ?? [])
      .filter((b) => b.text.startsWith(label) && b.url);
    const found = buttons.at(-1)?.url;
    if (!found) throw new Error(`no button ${label}`);
    return found;
  }
  /** Runs the whole conversation up to the payment button. */
  async answerQuestions(userId: number, bot: number | string): Promise<void> {
    await this.say(userId, bot, "/start");
    await this.tap(userId, bot, "I agree");
    await this.say(userId, bot, "Bola Ade");
    await this.say(userId, bot, "bola@example.com");
    await this.say(userId, bot, "Nigeria");
  }
  async pay(userId: number, bot: number | string, outcome: "success" | "fail" = "success") {
    const result = await this.sim.controls.payInvoice({
      userId,
      link: this.url(userId, bot, "Pay "),
      outcome,
    });
    await this.sim.controls.settled();
    return result;
  }
  async join(userId: number, link: string) {
    const result = this.sim.controls.tapJoinLink({ userId, link });
    await this.sim.controls.settled();
    return result;
  }
  async moveTo(date: string) {
    this.time = Date.parse(date);
    const result = this.sim.controls.advance({ to: date });
    await this.sim.controls.settled();
    return result;
  }
}
