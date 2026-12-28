import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type ServerType, serve } from "@hono/node-server";
import { type Context, Hono } from "hono";
import { type CheckoutOutcome, TelegramCore } from "./telegram-core.ts";
import { methods, type Params } from "./telegram-methods.ts";
import { TELEGRAM_PAGE } from "./telegram-page.ts";
import {
  BotApiFailure,
  type ChatType,
  type SimBot,
  type SimChat,
  type SimMessage,
  type SimSubscription,
  type SimUser,
} from "./telegram-types.ts";

export interface TelegramSimulatorOptions {
  /** 0 or missing picks a free port. */
  port?: number;
  now?: () => Date;
  /** Token of the main bot, `<number>:<text>`. That bot exists from the start and may manage bots. */
  managerToken: string;
  managerUsername?: string;
  /** Address people reach the simulator at, when that differs from `url`. */
  publicUrl?: string;
  /** First wait before a failed update is sent again. Default 100 ms; it doubles each time. */
  retryDelayMs?: number;
  /** How long a payment waits for the bot's answer. Default 10 seconds, like Telegram. */
  preCheckoutTimeoutMs?: number;
}

type BotRef = number | string;

/** The same actions are available as `POST /_sim/api/<name>` with a JSON body of the named fields. */
export interface TelegramControls {
  createUser(input?: { firstName?: string; lastName?: string; username?: string }): SimUser;
  createGroup(input: { userId: number; title: string; type?: ChatType; username?: string }): SimChat;
  addBotAsAdmin(input: {
    chatId: number;
    bot: BotRef;
    userId?: number;
    canInviteUsers?: boolean;
    canRestrictMembers?: boolean;
  }): void;
  /** Turns a basic group into a supergroup, which gives it a new id. */
  upgradeGroup(input: { chatId: number }): SimChat;
  sendMessage(input: { userId: number; bot: BotRef; text: string }): void;
  sendGroupMessage(input: { userId: number; chatId: number; text: string }): void;
  /** `button` is the label or the callback data. */
  tapButton(input: { userId: number; bot: BotRef; button: string }): ReturnType<TelegramCore["tapButton"]>;
  payInvoice(input: { userId: number; link: string; outcome?: "success" | "fail" }): Promise<CheckoutOutcome>;
  tapJoinLink(input: { userId: number; link: string }): ReturnType<TelegramCore["tapJoinLink"]>;
  /** An admin adds somebody by hand. `byUserId` defaults to the owner. */
  addMember(input: { chatId: number; userId: number; byUserId?: number; asAdmin?: boolean }): void;
  /** Without `byUserId` the person leaves by themselves. `ban` keeps them out. */
  removeMember(input: { chatId: number; userId: number; byUserId?: number; ban?: boolean }): void;
  /** Moves the simulator's clock to a date and carries out every renewal due by then. */
  advance(input: { to?: string | Date; days?: number }): { renewed: number; failed: number; ended: number };
  setFailRenewals(input: { userId: number; fail: boolean }): void;
  /** The person turns renewal off in Telegram's settings. */
  cancelSubscription(input: { userId: number; subscriptionId?: string }): void;
  resumeSubscription(input: { userId: number; subscriptionId?: string }): void;
  blockBot(input: { userId: number; bot: BotRef; blocked?: boolean }): void;
  /** The next `count` updates, for any bot, are lost for good. */
  dropUpdates(input: { count: number }): void;
  /** Every call gets 502 and nothing is delivered until it is switched off. */
  setDown(input: { down: boolean }): void;
  /** The next `count` calls get 429 with `retry_after`. */
  setRateLimit(input: { retryAfter: number; count?: number }): void;
  chatLog(input: { userId: number; bot: BotRef }): SimMessage[];
  createManagedBot(input: { userId: number; name: string; username: string; manager?: BotRef }): SimBot;
  /** The owner makes a new token in BotFather. The old one stops working at once. */
  rotateToken(input: { bot: BotRef }): string;
  changeOwner(input: { bot: BotRef; userId: number }): void;
  /** Resolves when every update has been delivered or given up on. */
  settled(): Promise<void>;
}

export interface TelegramSimulator {
  /** Use as `apiRoot`. */
  url: string;
  /** Use as `linkRoot`: stands in for https://t.me. */
  linkRoot: string;
  /** The live state, for reading in tests. */
  state: TelegramCore;
  controls: TelegramControls;
  close(): Promise<void>;
}

export async function startTelegramSimulator(opts: TelegramSimulatorOptions): Promise<TelegramSimulator> {
  const core = new TelegramCore({
    now: opts.now ?? (() => new Date()),
    retryDelayMs: opts.retryDelayMs ?? 100,
    preCheckoutTimeoutMs: opts.preCheckoutTimeoutMs ?? 10_000,
  });
  const managerId = Number(opts.managerToken.split(":")[0]);
  if (!Number.isSafeInteger(managerId) || managerId <= 0)
    throw new Error("managerToken must look like a bot token: <number>:<text>");
  core.addBot({
    id: managerId,
    token: opts.managerToken,
    name: "rho",
    username: opts.managerUsername ?? "RhoDemoBot",
    canManageBots: true,
  });

  const controls = makeControls(core, managerId);
  const server = await listen(makeApp(core, controls), opts.port ?? 0);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  core.linkRoot = `${(opts.publicUrl ?? url).replace(/\/+$/, "")}/t.me`;

  return {
    url,
    linkRoot: core.linkRoot,
    state: core,
    controls,
    close: async () => {
      await core.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        (server as Server).closeAllConnections();
      });
    },
  };
}

function listen(app: Hono, port: number): Promise<ServerType> {
  return new Promise((resolve, reject) => {
    const server = serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, () => resolve(server));
    server.once("error", reject);
  });
}

/* --------------------------------------------------------------------- server */

function makeApp(core: TelegramCore, controls: TelegramControls): Hono {
  const app = new Hono();

  app.on(["GET", "POST"], "/:bot{bot[^/]+}/:method", async (c) => {
    if (core.down) return c.html("<html><body><h1>502 Bad Gateway</h1></body></html>", 502);
    const fail = (status: number, description: string, parameters?: Params) =>
      c.json(
        { ok: false, error_code: status, description, ...(parameters ? { parameters } : {}) },
        status as 400,
      );

    const token = decodeURIComponent(c.req.param("bot")).slice("bot".length);
    if (!/^\d+:[A-Za-z0-9_-]+$/.test(token)) return fail(404, "Not Found");
    const bot = [...core.bots.values()].find((b) => b.token === token);
    if (!bot) return fail(401, "Unauthorized");
    if (core.rateLimit && core.rateLimit.remaining > 0) {
      core.rateLimit.remaining -= 1;
      const { retryAfter } = core.rateLimit;
      c.header("Retry-After", String(retryAfter));
      return fail(429, `Too Many Requests: retry after ${retryAfter}`, { retry_after: retryAfter });
    }
    const wanted = c.req.param("method").toLowerCase();
    const name = Object.keys(methods).find((m) => m.toLowerCase() === wanted);
    const method = name ? methods[name] : undefined;
    if (!method) return fail(404, "Not Found: method not found");
    try {
      return c.json({ ok: true, result: method(core, bot, await readParams(c)) });
    } catch (err) {
      if (err instanceof BotApiFailure) return fail(err.status, err.message, err.parameters);
      throw err;
    }
  });

  // Links that would start with https://t.me open the page with that link.
  app.get("/t.me/*", (c) => {
    const { pathname, search } = new URL(c.req.url);
    const link = core.linkRoot + pathname.slice("/t.me".length) + search;
    return c.redirect(`/_sim?open=${encodeURIComponent(link)}`);
  });
  app.get("/", (c) => c.redirect("/_sim"));
  app.get("/_sim", (c) => c.html(TELEGRAM_PAGE));
  app.get("/_sim/api/state", (c) => c.json(pageState(core, Number(c.req.query("user")))));
  app.post("/_sim/api/openLink", async (c) => {
    const { link } = await readParams(c);
    return c.json(describeLink(core, String(link)));
  });
  app.on(["GET", "POST"], "/_sim/api/:name", async (c) => {
    const name = c.req.param("name");
    if (!Object.hasOwn(controls, name)) return c.json({ error: `There is no action called ${name}.` }, 404);
    // The body is typed by whoever calls it. Wrong ids are reported by the state itself.
    const action = controls[name as keyof TelegramControls] as (input: Params) => unknown;
    try {
      return c.json({ ok: true, result: plain(await action(await readParams(c))) });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "It did not work." }, 400);
    }
  });
  return app;
}

async function readParams(c: Context): Promise<Params> {
  const query: Params = c.req.query();
  if (c.req.method === "GET") return query;
  const type = c.req.header("content-type") ?? "";
  if (type.includes("json")) return { ...query, ...((await c.req.json().catch(() => ({}))) as Params) };
  if (type.includes("form")) return { ...query, ...(await c.req.parseBody()) };
  return query;
}

/** Turns maps and sets into plain JSON. */
function plain(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value ?? null, (_key, v: unknown) => {
      if (v instanceof Map) return Object.fromEntries(v);
      return v instanceof Set ? [...v] : v;
    }),
  );
}

/* ------------------------------------------------------------------- controls */

function makeControls(core: TelegramCore, managerId: number): TelegramControls {
  const ownerOf = (chat: SimChat): number =>
    [...chat.members].find(([, m]) => m.status === "creator")?.[0] ?? 0;
  const subscriptionOf = (userId: number, id?: string): SimSubscription => {
    const found = core.subscriptions.findLast(
      (s) => s.userId === userId && !s.ended && (id === undefined || s.id === id),
    );
    if (!found) throw new Error("This person has no running subscription.");
    return found;
  };

  return {
    createUser: ({ firstName, lastName, username } = {}) => {
      const id = core.newId();
      const user: SimUser = {
        id,
        firstName: firstName?.trim() || `Person ${id}`,
        ...(lastName ? { lastName } : {}),
        ...(username ? { username: username.replace(/^@/, "") } : {}),
        started: new Set(),
        blocked: new Set(),
        failRenewals: false,
      };
      core.users.set(id, user);
      return user;
    },
    createGroup: ({ userId, title, type, username }) =>
      core.createChat(userId, title, type ?? "supergroup", username),
    addBotAsAdmin: ({ chatId, bot, userId, canInviteUsers, canRestrictMembers }) => {
      const chat = core.chat(chatId);
      core.setMember(
        chat,
        core.findBot(bot).id,
        {
          status: "administrator",
          canInviteUsers: canInviteUsers ?? true,
          canRestrictMembers: canRestrictMembers ?? true,
        },
        userId ?? ownerOf(chat),
      );
    },
    upgradeGroup: ({ chatId }) => core.upgradeGroup(chatId),
    sendMessage: ({ userId, bot, text }) => core.sendText(userId, bot, text),
    sendGroupMessage: ({ userId, chatId, text }) => core.sendGroupText(userId, chatId, text),
    tapButton: ({ userId, bot, button }) => core.tapButton(userId, bot, button),
    payInvoice: ({ userId, link, outcome }) => core.payInvoice(userId, link, outcome ?? "success"),
    tapJoinLink: ({ userId, link }) => core.tapJoinLink(userId, link),
    addMember: ({ chatId, userId, byUserId, asAdmin }) => {
      const chat = core.chat(chatId);
      core.user(userId);
      core.setMember(
        chat,
        userId,
        { status: asAdmin ? "administrator" : "member" },
        byUserId ?? ownerOf(chat),
      );
    },
    removeMember: ({ chatId, userId, byUserId, ban }) =>
      core.setMember(core.chat(chatId), userId, { status: ban ? "kicked" : "left" }, byUserId ?? userId),
    advance: ({ to, days }) =>
      core.advance(to !== undefined ? new Date(to).getTime() : core.nowMs() + (days ?? 0) * 86_400_000),
    setFailRenewals: ({ userId, fail }) => {
      core.user(userId).failRenewals = fail;
    },
    cancelSubscription: ({ userId, subscriptionId }) =>
      core.changeSubscription(subscriptionOf(userId, subscriptionId), true),
    resumeSubscription: ({ userId, subscriptionId }) =>
      core.changeSubscription(subscriptionOf(userId, subscriptionId), false),
    blockBot: ({ userId, bot, blocked }) => core.setBlocked(userId, bot, blocked ?? true),
    dropUpdates: ({ count }) => {
      core.dropNext = count;
    },
    setDown: ({ down }) => core.setDown(down),
    setRateLimit: ({ retryAfter, count }) => {
      core.rateLimit = { retryAfter, remaining: count ?? 1 };
    },
    chatLog: ({ userId, bot }) => core.dialog(core.findBot(bot).id, Number(userId)).messages,
    createManagedBot: ({ userId, name, username, manager }) =>
      core.createManagedBot(userId, manager ?? managerId, name, username),
    rotateToken: ({ bot }) => core.replaceToken(core.findBot(bot)),
    changeOwner: ({ bot, userId }) => {
      const found = core.findBot(bot);
      core.user(userId);
      found.ownerId = userId;
      core.managedBotUpdate(found);
    },
    settled: () => core.settled(),
  };
}

/* ------------------------------------------------------------- the chat page */

/** What a link means, so the page can do what the Telegram app would do. */
function describeLink(core: TelegramCore, link: string): Params {
  if (!link.startsWith(`${core.linkRoot}/`)) return { kind: "web", url: link };
  const url = new URL(link);
  const target = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
  if (target.startsWith("$")) {
    const invoice = core.invoices.get(target);
    if (!invoice) return { kind: "unknown" };
    const { payload: _payload, ...shown } = invoice;
    return { kind: "invoice", ...shown };
  }
  if (target.startsWith("+")) {
    const chat = [...core.chats.values()].find((c) => c.invites.some((i) => i.link.endsWith(`/${target}`)));
    return chat ? { kind: "join", link, chatId: chat.id, title: chat.title } : { kind: "unknown" };
  }
  const bot = [...core.bots.values()].find((b) => b.username.toLowerCase() === target.toLowerCase());
  if (!bot) return { kind: "unknown" };
  if (url.searchParams.has("startgroup") || url.searchParams.has("startchannel")) {
    const rights = (url.searchParams.get("admin") ?? "").split(/[ +]/);
    return {
      kind: "add_bot",
      botId: bot.id,
      type: url.searchParams.has("startchannel") ? "channel" : "supergroup",
      canInviteUsers: rights.includes("invite_users"),
      canRestrictMembers: rights.includes("restrict_members"),
    };
  }
  return { kind: "bot", botId: bot.id, start: url.searchParams.get("start") };
}

function pageState(core: TelegramCore, userId: number): Params {
  const isKnown = core.users.has(userId);
  return {
    now: new Date(core.nowMs()).toISOString(),
    users: [...core.users.values()].map((u) => ({
      id: u.id,
      name: core.accountName(u.id),
      failRenewals: u.failRenewals,
    })),
    bots: [...core.bots.values()].map((b) => ({
      id: b.id,
      name: b.name,
      username: b.username,
      stars: b.starBalance,
      canManageBots: b.canManageBots,
      waiting: b.queue.length,
      ...(isKnown
        ? { messages: core.dialog(b.id, userId).messages, keyboard: core.dialog(b.id, userId).keyboard }
        : {}),
    })),
    groups: [...core.chats.values()].map((chat) => ({
      id: chat.id,
      title: chat.title,
      type: chat.type,
      isMine: chat.members.get(userId)?.status === "creator",
      isInside: core.isInside(chat, userId),
      members: [...chat.members.entries()]
        .filter(([id]) => core.isInside(chat, id))
        .map(([id, m]) => ({ id, name: core.accountName(id), status: m.status, isBot: core.bots.has(id) })),
      pending: [...chat.pending.keys()].map((id) => core.accountName(id)),
      messages: chat.messages.slice(-100),
    })),
    subscriptions: core.subscriptions
      .filter((s) => s.userId === userId)
      .map((s) => ({
        id: s.id,
        title: s.title,
        amount: s.amount,
        expiresAt: new Date(s.expiresAt * 1000).toISOString(),
        state: s.ended ? "ended" : s.failed ? "failed" : s.canceled ? "canceled" : "active",
      })),
  };
}
