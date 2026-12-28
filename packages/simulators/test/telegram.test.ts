import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startTelegramSimulator, type TelegramSimulator } from "../src/telegram.ts";

const TOKEN = "42:MANAGER_token_1234567890";
let sim: TelegramSimulator;
let hook: Server;
let hookUrl: string;
let got: { headers: IncomingHttpHeaders; update: Record<string, unknown> }[];
let answers: number[];

beforeEach(async () => {
  got = [];
  answers = [];
  sim = await startTelegramSimulator({ managerToken: TOKEN, retryDelayMs: 2, preCheckoutTimeoutMs: 200 });
  hook = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      got.push({ headers: req.headers, update: JSON.parse(body) });
      res.writeHead(answers.shift() ?? 200).end();
    });
  });
  await new Promise<void>((resolve) => hook.listen(0, "127.0.0.1", resolve));
  hookUrl = `http://127.0.0.1:${(hook.address() as AddressInfo).port}/hook`;
});
afterEach(async () => {
  await sim.close();
  hook.closeAllConnections();
  await new Promise((resolve) => hook.close(resolve));
});

async function api(method: string, params: Record<string, unknown> = {}, token = TOKEN) {
  const res = await fetch(`${sim.url}/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
async function control(name: string, body: Record<string, unknown> = {}) {
  const res = await fetch(`${sim.url}/_sim/api/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    body: (await res.json()) as { result?: Record<string, unknown>; error?: string },
  };
}

describe("Bot API answers", () => {
  it("uses Telegram's own error shapes", async () => {
    expect(await api("getMe")).toMatchObject({
      body: { ok: true, result: { id: 42, can_manage_bots: true } },
    });
    expect(await api("getMe", {}, "42:wrong_token")).toEqual({
      status: 401,
      body: { ok: false, error_code: 401, description: "Unauthorized" },
    });
    expect((await api("getMe", {}, "nonsense")).status).toBe(404);
    expect((await api("noSuchThing")).status).toBe(404);
    expect((await api("sendMessage", { chat_id: 5, text: "x" })).body.description).toBe(
      "Bad Request: chat not found",
    );
    sim.controls.setRateLimit({ retryAfter: 3 });
    expect(await api("getMe")).toMatchObject({ status: 429, body: { parameters: { retry_after: 3 } } });
    expect((await api("getMe")).status).toBe(200);
  });

  it("refuses broken HTML and bad buttons", async () => {
    const user = sim.controls.createUser({});
    sim.controls.sendMessage({ userId: user.id, bot: 42, text: "/start" });
    const send = async (text: string, reply_markup?: unknown) =>
      (await api("sendMessage", { chat_id: user.id, text, parse_mode: "HTML", reply_markup })).status;
    expect(await send("<b>fine</b> &lt;")).toBe(200);
    for (const bad of ["a < b", "<b>open", "<script>x</script>", "<b>x</i>", "", "x".repeat(4097)])
      expect(await send(bad)).toBe(400);
    expect(await send("x", { inline_keyboard: [[{ text: "a", callback_data: "d".repeat(65) }]] })).toBe(400);
    expect(await send("x", { inline_keyboard: [[{ text: "a", url: "nope" }]] })).toBe(400);
  });
});

describe("delivering updates", () => {
  it("sends the secret, counts up, retries failures and keeps the order", async () => {
    const user = sim.controls.createUser({});
    sim.controls.sendMessage({ userId: user.id, bot: 42, text: "before the webhook" });
    await api("setWebhook", { url: hookUrl, secret_token: "abc", allowed_updates: ["message"] });
    answers = [200, 500, 502, 200];
    sim.controls.sendMessage({ userId: user.id, bot: 42, text: "one" });
    sim.controls.sendMessage({ userId: user.id, bot: 42, text: "two" });
    await sim.controls.settled();
    const texts = got.map((g) => (g.update.message as { text: string }).text);
    expect(texts).toEqual(["before the webhook", "one", "one", "one", "two"]);
    expect(got[0]?.headers["x-telegram-bot-api-secret-token"]).toBe("abc");
    const ids = got.map((g) => Number(g.update.update_id));
    expect(ids[4]).toBe((ids[0] ?? 0) + 2);
    expect((await api("getWebhookInfo")).body.result).toMatchObject({
      url: hookUrl,
      pending_update_count: 0,
      last_error_message: expect.stringContaining("502"),
    });
  });

  it("leaves out chat_member unless asked, and can lose updates", async () => {
    const owner = sim.controls.createUser({});
    const group = sim.controls.createGroup({ userId: owner.id, title: "G" });
    await api("setWebhook", { url: hookUrl });
    sim.controls.addBotAsAdmin({ chatId: group.id, bot: 42 });
    sim.controls.addMember({ chatId: group.id, userId: sim.controls.createUser({}).id });
    await sim.controls.settled();
    expect(got.some((g) => "my_chat_member" in g.update)).toBe(true);
    expect(got.some((g) => "chat_member" in g.update)).toBe(false);
    await api("setWebhook", { url: hookUrl, allowed_updates: ["chat_member"] });
    got.length = 0;
    sim.controls.dropUpdates({ count: 1 });
    for (let i = 0; i < 2; i++)
      sim.controls.addMember({ chatId: group.id, userId: sim.controls.createUser({}).id });
    await sim.controls.settled();
    expect(got).toHaveLength(1);
  });
});

describe("Stars", () => {
  it("cancels a payment the bot does not answer, and moves time through several renewals", async () => {
    const user = sim.controls.createUser({});
    const invoice = {
      title: "Monthly",
      description: "d",
      payload: "p",
      currency: "XTR",
      prices: [{ label: "x", amount: 100 }],
      subscription_period: 2_592_000,
    };
    expect((await api("createInvoiceLink", { ...invoice, subscription_period: 60 })).status).toBe(400);
    const link = String((await api("createInvoiceLink", invoice)).body.result);
    expect(link.startsWith(`${sim.linkRoot}/$`)).toBe(true);
    expect((await sim.controls.payInvoice({ userId: user.id, link })).status).toBe("timeout");

    const paying = sim.controls.payInvoice({ userId: user.id, link });
    const [query] = [...sim.state.checkouts.keys()].slice(-1);
    expect((await api("answerPreCheckoutQuery", { pre_checkout_query_id: query, ok: true })).status).toBe(
      200,
    );
    expect((await paying).status).toBe("paid");
    expect(sim.controls.advance({ days: 95 })).toEqual({ renewed: 3, failed: 0, ended: 0 });
    const { transactions } = (await api("getStarTransactions")).body.result as {
      transactions: { date: number }[];
    };
    const [a, b, c, d] = transactions.map((t) => t.date);
    expect([(b ?? 0) - (a ?? 0), (c ?? 0) - (b ?? 0), (d ?? 0) - (c ?? 0)]).toEqual([
      2_592_000, 2_592_000, 2_592_000,
    ]);
    sim.controls.setFailRenewals({ userId: user.id, fail: true });
    expect(sim.controls.advance({ days: 30 })).toMatchObject({ renewed: 0, failed: 1 });
    expect(sim.controls.advance({ days: 1 })).toMatchObject({ renewed: 0, failed: 0 });
    sim.controls.setFailRenewals({ userId: user.id, fail: false });
    expect(sim.controls.advance({ days: 1 })).toMatchObject({ renewed: 1 });
  });
});

describe("the page and its addresses", () => {
  it("offers every action as JSON", async () => {
    const user = (await control("createUser", { firstName: "Zoe" })).body.result;
    const group = (await control("createGroup", { userId: user?.id, title: "Zoe's" })).body.result;
    expect((await control("addBotAsAdmin", { chatId: group?.id, bot: "RhoDemoBot" })).status).toBe(200);
    expect(
      (await control("sendMessage", { userId: user?.id, bot: "RhoDemoBot", text: "<i>hi" })).status,
    ).toBe(200);
    const bot = await control("createManagedBot", { userId: user?.id, name: "Z", username: "zoe_bot" });
    expect(bot.body.result?.username).toBe("zoe_bot");
    expect(await control("createManagedBot", { userId: user?.id, name: "Z", username: "zoe" })).toMatchObject(
      {
        status: 400,
        body: { error: expect.stringContaining("username") },
      },
    );
    expect((await control("noSuchThing")).status).toBe(404);
    expect((await control("toString")).status).toBe(404);
    const state = await (await fetch(`${sim.url}/_sim/api/state?user=${user?.id}`)).json();
    expect(state).toMatchObject({
      groups: [{ title: "Zoe's", members: [{ name: "Zoe" }, { isBot: true }] }],
      bots: [{ messages: [{ html: "&lt;i&gt;hi" }, {}] }, { username: "zoe_bot" }],
    });
    // Tokens never reach the page.
    expect(JSON.stringify(state)).not.toContain(TOKEN);
  });

  it("explains links the way the Telegram app opens them", async () => {
    const open = async (path: string) => {
      const link = `${sim.linkRoot}/${path}`;
      const res = await fetch(link, { redirect: "manual" });
      expect(res.headers.get("location")).toBe(`/_sim?open=${encodeURIComponent(link)}`);
      const body = JSON.stringify({ link });
      const headers = { "content-type": "application/json" };
      return (await fetch(`${sim.url}/_sim/api/openLink`, { method: "POST", headers, body })).json();
    };
    expect(await open("RhoDemoBot?start=abc")).toMatchObject({ kind: "bot", start: "abc" });
    expect(await open("RhoDemoBot?startgroup&admin=invite_users+restrict_members")).toMatchObject({
      kind: "add_bot",
      type: "supergroup",
      canInviteUsers: true,
      canRestrictMembers: true,
    });
    expect(await open("RhoDemoBot?startchannel&admin=invite_users")).toMatchObject({
      type: "channel",
      canRestrictMembers: false,
    });
    expect(await open("+nothing")).toEqual({ kind: "unknown" });
    expect(await open("$nothing")).toEqual({ kind: "unknown" });
  });

  it("serves a page whose script is valid", async () => {
    const html = await (await fetch(`${sim.url}/_sim`)).text();
    expect(html).toContain("Not the real Telegram");
    const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
    expect(() => new Function(script)).not.toThrow();
  });
});
