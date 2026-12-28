import type { AddressInfo } from "node:net";
import { createAdaptorServer } from "@hono/node-server";
import { type Context, Hono } from "hono";
import { discordApi, RateLimiter } from "./discord-api.ts";
import { DiscordControls } from "./discord-controls.ts";
import { authorizePages, tokenApi } from "./discord-oauth.ts";
import { overviewFragment, overviewPage } from "./discord-pages.ts";
import { type DiscordSimEvent, DiscordWorld, SimulatorError } from "./discord-state.ts";

export type { RateLimit as DiscordSimRateLimit } from "./discord-api.ts";
export { DiscordControls, type DiscordSimGuild, type DiscordSimMember } from "./discord-controls.ts";
export {
  type DiscordSimEvent,
  DiscordWorld,
  type SimAuditEntry as DiscordSimAuditEntry,
  type SimGuild as DiscordSimGuildState,
  type SimMessage as DiscordSimMessage,
  type SimUser as DiscordSimUser,
} from "./discord-state.ts";

export interface DiscordSimulatorOptions {
  /** 0 or nothing picks a free port. */
  port?: number;
  now?: () => Date;
  clientId: string;
  clientSecret: string;
  botToken: string;
  /** The address people's browsers use, when it differs from the local one. */
  publicUrl?: string;
}

export interface DiscordSimulator {
  url: string;
  /** For the adapter's `apiBase`. */
  apiBase: string;
  /** For the sign-in's `authorizeUrl`. */
  authorizeUrl: string;
  state: DiscordWorld;
  controls: DiscordControls;
  /** Reports people joining, leaving and changing roles, like the bot's live connection would. */
  onEvent(listener: (event: DiscordSimEvent) => void): () => void;
  close(): Promise<void>;
}

/** A pretend Discord that real bot libraries can talk to. For tests and demos on this machine only. */
export async function startDiscordSimulator(opts: DiscordSimulatorOptions): Promise<DiscordSimulator> {
  const world = new DiscordWorld(opts.now ?? (() => new Date()));
  const limiter = new RateLimiter();
  const controls = new DiscordControls(world, limiter);

  const app = new Hono();
  const refuseWhenDown = async (c: Context, next: () => Promise<void>) => {
    if (controls.isDown) return c.text("upstream connect error", 503);
    await next();
  };
  app.use("/api/*", refuseWhenDown);
  app.use("/oauth2/*", refuseWhenDown);
  app.use("/api/*", limiter.middleware);
  app.route("/api", tokenApi(world, opts));
  app.route("/api/v10", tokenApi(world, opts));
  app.route("/api/v10", discordApi(world, opts.botToken));
  app.route("/", authorizePages(world, opts));
  app.get("/_sim", (c) => c.html(overviewPage()));
  app.get("/_sim/live", (c) => c.html(overviewFragment(world)));
  app.route("/_sim/api", controlApi(controls));

  // Local only: anyone who can reach the controls can do anything here.
  const server = createAdaptorServer({ fetch: app.fetch, overrideGlobalObjects: false });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  const url = opts.publicUrl?.replace(/\/+$/, "") ?? `http://127.0.0.1:${port}`;

  return {
    url,
    apiBase: `${url}/api`,
    authorizeUrl: `${url}/oauth2/authorize`,
    state: world,
    controls,
    onEvent: (listener) => world.onEvent(listener),
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        if ("closeAllConnections" in server) server.closeAllConnections();
      }),
  };
}

/** The controls as JSON, so a demo or a test in another process can use them. */
function controlApi(controls: DiscordControls): Hono {
  const api = new Hono();
  const actions: Record<string, (args: Args) => unknown> = {
    createUser: (a) =>
      controls.createUser({
        username: a.text("username"),
        displayName: a.optionalText("displayName") ?? a.text("username"),
        email: a.optionalText("email") ?? `${a.text("username")}@example.com`,
        emailVerified: a.flag("emailVerified", true),
        dmsClosed: a.flag("dmsClosed", false),
      }),
    createGuild: (a) =>
      controls.createGuild({
        name: a.text("name"),
        ownerId: a.text("ownerId"),
        members: a.number("members", 0),
        installBot: a.flag("installBot", false),
      }),
    installBot: (a) => {
      const permissions = a.optionalText("permissions");
      controls.installBot(a.text("guildId"), permissions === null ? undefined : BigInt(permissions));
    },
    addMember: (a) => {
      const username = a.optionalText("username");
      if (username !== null) return controls.addMemberByName(a.text("guildId"), username);
      controls.addMember(a.text("guildId"), a.text("userId"));
    },
    removeMember: (a) => ({ removed: controls.removeMember(a.text("guildId"), a.text("userId")) }),
    ban: (a) => controls.ban(a.text("guildId"), a.text("userId")),
    unban: (a) => controls.unban(a.text("guildId"), a.text("userId")),
    createInvite: (a) => controls.createInvite(a.text("guildId"), a.text("code")),
    setServerLimit: (a) => controls.setServerLimit(a.text("userId"), a.flag("atLimit", true)),
    setDmsClosed: (a) => controls.setDmsClosed(a.text("userId"), a.flag("closed", true)),
    setMembersIntent: (a) => controls.setMembersIntent(a.flag("on", true)),
    revokeToken: (a) => controls.revokeToken(a.text("userId")),
    setDown: (a) => controls.setDown(a.flag("down", true)),
    setRateLimit: (a) => {
      const limit = a.number("limit", 0);
      controls.setRateLimit(limit > 0 ? { limit, windowSeconds: a.number("windowSeconds", 1) } : null);
    },
    rateLimitNext: (a) =>
      controls.rateLimitNext(a.number("times", 1), a.number("retryAfterSeconds", 1), a.flag("global", false)),
  };

  api.onError((error, c) => {
    if (error instanceof SimulatorError) return c.json({ error: error.message }, 400);
    throw error;
  });
  api.get("/guilds", (c) => c.json(controls.listGuilds()));
  api.get("/members", (c) => c.json(controls.listMembers(c.req.query("guildId") ?? "")));
  api.get("/dmLog", (c) => c.json(controls.dmLog(c.req.query("userId"))));
  api.get("/events", (c) => c.json(controls.eventsAfter(Number(c.req.query("after")) || 0)));
  api.post("/:action", async (c) => {
    const name = c.req.param("action");
    const action = Object.hasOwn(actions, name) ? actions[name] : undefined;
    if (!action) throw new SimulatorError(`There is no control called ${name}`);
    return c.json(action(new Args(await c.req.json().catch(() => null))) ?? { ok: true });
  });
  return api;
}

/** Reads the fields of a control request, with a clear message when one is missing. */
class Args {
  readonly #fields: Map<string, unknown>;

  constructor(body: unknown) {
    this.#fields = new Map(Object.entries(body ?? {}));
  }

  text(name: string): string {
    const value = this.optionalText(name);
    if (value === null) throw new SimulatorError(`"${name}" is missing`);
    return value;
  }

  optionalText(name: string): string | null {
    const value = this.#fields.get(name);
    return typeof value === "string" && value !== "" ? value : null;
  }

  number(name: string, fallback: number): number {
    const value = this.#fields.get(name) ?? fallback;
    if (typeof value !== "number") throw new SimulatorError(`"${name}" must be a number`);
    return value;
  }

  flag(name: string, fallback: boolean): boolean {
    const value = this.#fields.get(name) ?? fallback;
    if (typeof value !== "boolean") throw new SimulatorError(`"${name}" must be true or false`);
    return value;
  }
}
