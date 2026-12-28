import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { type CommunityRef, InvalidSignatureError, PermanentError, TemporaryError } from "@rho/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildVerifyLink,
  extractVerifyCode,
  normalizePhone,
  WhatsAppCloud,
  WhatsAppPlatform,
} from "../src/whatsapp/index.ts";

const PHONE = "+2348031234567";
const community: CommunityRef = {
  id: "c1",
  platform: "whatsapp",
  name: "Chefs",
  externalId: "chefs",
  removalStyle: "kick",
  inviteLink: "https://chat.whatsapp.com/abc",
};
const message = {
  text: "Your time ends in 3 days.",
  buttons: [{ label: "Renew", url: "https://rho.test/r" }],
};

interface Sent {
  path: string;
  auth: string;
  body: Record<string, unknown>;
}
type Answer = { status: number; body?: unknown; headers?: Record<string, string> };

let server: Server;
let base: string;
let sent: Sent[];
let answers: Answer[];

const accepted: Answer = {
  status: 200,
  body: { messaging_product: "whatsapp", messages: [{ id: "wamid.1" }] },
};
const refused = (code: number, status = 400) => ({
  status,
  body: { error: { message: `(#${code})`, type: "OAuthException", code } },
});

beforeEach(async () => {
  sent = [];
  answers = [];
  server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    sent.push({ path: req.url ?? "", auth: req.headers.authorization ?? "", body: JSON.parse(raw) });
    const answer = answers.shift() ?? accepted;
    res.writeHead(answer.status, { "Content-Type": "application/json", ...answer.headers });
    res.end(JSON.stringify(answer.body ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v27.0`;
});

afterEach(() => new Promise((resolve) => server.close(resolve)));

function cloud(over: { templateName?: string } = {}): WhatsAppCloud {
  return new WhatsAppCloud({
    phoneNumberId: "555",
    accessToken: "wa-token",
    appSecret: "wa-secret",
    verifyToken: "wa-verify",
    apiBase: base,
    timeoutMs: 1_000,
    ...over,
  });
}

async function failure(call: Promise<unknown>): Promise<unknown> {
  return call.then(
    () => null,
    (e: unknown) => e,
  );
}

describe("sending", () => {
  it("sends one short link as a button", async () => {
    expect(await cloud().send(PHONE, message, { windowOpen: true })).toEqual({
      messageId: "wamid.1",
      via: "text",
    });
    expect(sent).toEqual([
      {
        path: "/v27.0/555/messages",
        auth: "Bearer wa-token",
        body: {
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: PHONE,
          type: "interactive",
          interactive: {
            type: "cta_url",
            body: { text: message.text },
            action: { name: "cta_url", parameters: { display_text: "Renew", url: "https://rho.test/r" } },
          },
        },
      },
    ]);
  });

  it("writes several links out, and never cuts one", async () => {
    const buttons = [...message.buttons, { label: "Help", url: "https://rho.test/help" }];
    await cloud().send(PHONE, { text: "x".repeat(5_000), buttons });
    const { body } = sent.at(0)!.body.text as { body: string };
    expect(body).toHaveLength(4_096);
    expect(body).toMatch(/…\nRenew: https:\/\/rho\.test\/r\nHelp: https:\/\/rho\.test\/help$/);
  });

  it("falls back to the template when the 24 hours are over", async () => {
    answers = [refused(131047)];
    const result = await cloud({ templateName: "news" }).send(PHONE, message, { windowOpen: true });
    expect(result?.via).toBe("template");
    expect(sent[1]?.body.template).toEqual({
      name: "news",
      language: { code: "en" },
      components: [
        {
          type: "body",
          parameters: [{ type: "text", text: "Your time ends in 3 days. Renew: https://rho.test/r" }],
        },
      ],
    });
  });

  it("goes straight to the template when the window is closed or unknown", async () => {
    await cloud({ templateName: "news" }).send(PHONE, message, { windowOpen: false });
    await cloud({ templateName: "news" }).send(PHONE, message);
    expect(sent.map((s) => s.body.type)).toEqual(["template", "template"]);
  });

  it("returns null when the person cannot be reached", async () => {
    expect(await cloud().send(PHONE, message, { windowOpen: false })).toBeNull();
    expect(sent).toHaveLength(0);
    answers = [refused(131047), refused(131026)];
    expect(await cloud().send(PHONE, message)).toBeNull();
    expect(await cloud().send(PHONE, message)).toBeNull();
  });

  it("tells waiting, outages and wrong settings apart, without leaking the token", async () => {
    answers = [
      { ...refused(130429, 429), headers: { "Retry-After": "40" } },
      refused(131056),
      { status: 502 },
      refused(190, 401),
      refused(132001, 404),
      refused(131009),
    ];
    const errors: unknown[] = [];
    for (let i = 0; i < 6; i++)
      errors.push(await failure(cloud({ templateName: "news" }).send(PHONE, message)));
    expect(errors[0]).toMatchObject({ name: "TemporaryError", retryAfterSeconds: 40 });
    expect(errors[1]).toBeInstanceOf(TemporaryError);
    expect(errors[2]).toBeInstanceOf(TemporaryError);
    expect(errors.slice(3)).toMatchObject([
      { code: "whatsapp_not_connected" },
      { code: "whatsapp_template" },
      { code: "whatsapp_refused" },
    ]);
    await new Promise((resolve) => server.close(resolve));
    errors.push(await failure(cloud().send(PHONE, message)));
    expect(errors[6]).toBeInstanceOf(TemporaryError);
    const everything = inspect(errors, { depth: 10, showHidden: true });
    expect(everything).not.toContain("wa-token");
    expect(everything).not.toContain(PHONE);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });
});

describe("the webhook", () => {
  const sign = (body: string, secret = "wa-secret") =>
    `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  const update = (value: object, phoneNumberId = "555") =>
    JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        {
          id: "1",
          changes: [{ field: "messages", value: { metadata: { phone_number_id: phoneNumberId }, ...value } }],
        },
      ],
    });
  const inbound = {
    contacts: [{ profile: { name: "Ada" }, wa_id: "2348031234567", user_id: "NG.1" }],
    messages: [
      {
        from: "2348031234567",
        from_user_id: "NG.1",
        id: "wamid.in",
        timestamp: "1749416383",
        type: "text",
        text: { body: "Join code: K7PQ2M" },
      },
      { from: "2348031234567", id: "wamid.img", timestamp: "1749416383", type: "image", image: {} },
    ],
  };

  it("answers Meta's address check only with our own token", () => {
    const query = (token: string) =>
      new URLSearchParams({ "hub.mode": "subscribe", "hub.verify_token": token, "hub.challenge": "42" });
    expect(cloud().verifyWebhook(query("wa-verify"))).toBe("42");
    expect(cloud().verifyWebhook(query("guess"))).toBeNull();
    expect(cloud().verifyWebhook(new URLSearchParams())).toBeNull();
  });

  it("reads text messages", () => {
    const body = update(inbound);
    const expected = {
      messages: [
        {
          messageId: "wamid.in",
          from: PHONE,
          userId: "NG.1",
          text: "Join code: K7PQ2M",
          profileName: "Ada",
          timestamp: new Date(1_749_416_383_000),
        },
      ],
      failures: [],
    };
    expect(cloud().readWebhook(body, sign(body))).toEqual(expected);
    expect(cloud().readWebhook(Buffer.from(body), sign(body))).toEqual(expected);
  });

  it("copes with people who hide their number", () => {
    const body = update({
      contacts: [{ profile: { name: "Ada", username: "ada" }, user_id: "NG.1" }],
      messages: [
        { from_user_id: "NG.1", id: "wamid.in", timestamp: "1", type: "text", text: { body: "Hi" } },
      ],
    });
    const { messages } = cloud().readWebhook(body, sign(body));
    expect(messages).toMatchObject([{ from: null, userId: "NG.1", profileName: "Ada" }]);
  });

  it("reports failed deliveries, and which of them a template could fix", () => {
    const status = { id: "wamid.1", recipient_id: "2348031234567", timestamp: "1749416383" };
    const body = update({
      statuses: [
        { ...status, status: "delivered" },
        { ...status, status: "failed", errors: [{ code: 131047, title: "Re-engagement message" }] },
        { ...status, status: "failed", errors: [{ code: 131026, title: "Message undeliverable" }] },
      ],
    });
    const { failures } = cloud().readWebhook(body, sign(body));
    expect(failures).toMatchObject([
      { messageId: "wamid.1", to: PHONE, code: 131047, needsTemplate: true },
      { code: 131026, needsTemplate: false },
    ]);
  });

  it("refuses anything that was changed or not signed by Meta", () => {
    const body = update(inbound);
    const attempts: [string, string | null][] = [
      [body.replace("Ada", "Eve"), sign(body)],
      [body, sign(body, "other-secret")],
      [body, sign(body).slice(0, -1)],
      [body, sign(body).replace("sha256=", "")],
      [body, ""],
      [body, null],
    ];
    for (const [raw, header] of attempts) {
      expect(cloud().isSignatureValid(raw, header)).toBe(false);
      expect(() => cloud().readWebhook(raw, header)).toThrow(InvalidSignatureError);
    }
  });

  it("ignores other numbers and unfamiliar shapes", () => {
    const nothing = { messages: [], failures: [] };
    for (const body of [update(inbound, "999"), "{}", "[]", "null", '{"entry":[{"changes":[null]}]}']) {
      expect(cloud().readWebhook(body, sign(body))).toEqual(nothing);
    }
    expect(() => cloud().readWebhook("{", sign("{"))).toThrow(PermanentError);
  });
});

describe("the platform", () => {
  it("leaves adding and removing to the creator", async () => {
    const platform = new WhatsAppPlatform();
    expect(platform.canListMembers).toBe(false);
    expect(await platform.admit(community)).toEqual({
      status: "action_needed",
      by: "creator",
      joinUrl: community.inviteLink,
    });
    expect(await platform.remove()).toEqual({ status: "action_needed", by: "creator" });
    expect(await platform.getPresence()).toBe("unknown");
    expect(await platform.countMembers()).toBeNull();
    expect(() => platform.listMembers()).toThrow(PermanentError);
  });

  it("works without a WhatsApp Business account", async () => {
    const platform = new WhatsAppPlatform();
    expect(await platform.sendMessage(community, { externalUserId: PHONE }, message)).toBe(false);
    expect(await platform.checkHealth(community)).toMatchObject({
      ok: true,
      problems: [{ code: "messages_off" }],
    });
  });

  it("uses free text only for people who wrote in the last 24 hours", async () => {
    const written: Record<string, Date> = {
      "+15550000001": new Date("2026-05-01T11:00:00Z"),
      "+15550000002": new Date("2026-04-30T11:59:59Z"),
    };
    const platform = new WhatsAppPlatform({
      cloud: cloud({ templateName: "news" }),
      lastInboundAt: async (phone) => written[phone] ?? null,
      now: () => new Date("2026-05-01T12:00:00Z"),
    });
    for (const externalUserId of ["+15550000001", "+15550000002", "+15550000003"]) {
      expect(await platform.sendMessage(community, { externalUserId }, message)).toBe(true);
    }
    expect(sent.map((s) => s.body.type)).toEqual(["interactive", "template", "template"]);
    expect((await platform.checkHealth(community)).problems).toEqual([]);
  });

  it("says so when somebody cannot be reached", async () => {
    answers = [refused(131026)];
    const platform = new WhatsAppPlatform({ cloud: cloud() });
    expect(await platform.sendMessage(community, { externalUserId: PHONE }, message)).toBe(false);
    expect((await platform.checkHealth(community)).problems[0]?.code).toBe("no_template");
  });
});

describe("proving a phone number", () => {
  it("round-trips a code through the link", () => {
    const link = new URL(buildVerifyLink("+234 803 123 4567", "K7PQ2M"));
    expect(link.origin + link.pathname).toBe("https://wa.me/2348031234567");
    expect(extractVerifyCode(link.searchParams.get("text") ?? "")).toBe("K7PQ2M");
    expect(() => buildVerifyLink("0803", "K7PQ2M")).toThrow(RangeError);
    expect(() => buildVerifyLink(PHONE, "a b")).toThrow(RangeError);
  });

  it.each([
    ["join code k7pq2m", "K7PQ2M"],
    ["Hi! Join code: K7PQ2M thanks", "K7PQ2M"],
    ["  k7pq2m ", "K7PQ2M"],
    ["hello", null],
    ["is this the club 2024?", null],
    ["Join code: ", null],
    ["", null],
  ])("finds the code in %j", (typed, code) => {
    expect(extractVerifyCode(typed)).toBe(code);
  });

  it.each([
    ["+234 803 123 4567", undefined, PHONE],
    ["+234-0803-123-4567", undefined, PHONE],
    ["00234 803 123 4567", undefined, PHONE],
    ["0803 123 4567", "NG", PHONE],
    ["803 123 4567", "ng", PHONE],
    ["2348031234567", "NG", PHONE],
    ["\u202a+234 803 123 4567\u202c", undefined, PHONE],
    ["+٢٣٤٨٠٣١٢٣٤٥٦٧", undefined, PHONE],
    ["+44 (0)20 7946 0958", undefined, "+442079460958"],
    ["(415) 555-2671", "US", "+14155552671"],
    ["1 415 555 2671", "US", "+14155552671"],
    ["07 01 23 45 67", "CI", "+2250701234567"],
    ["0803 123 4567", undefined, null],
    ["0803 123 4567", "XX", null],
    ["0803 123", "NG", null],
    ["+0803 123 4567", undefined, null],
    ["+1234567890123456", undefined, null],
    ["+234 803 CALL ME", undefined, null],
    ["", "NG", null],
  ])("reads %j from %s as %s", (typed, country, expected) => {
    expect(normalizePhone(typed, country)).toBe(expected);
  });
});
