import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type PaystackSimulator, startPaystackSimulator } from "../src/paystack.ts";

const KEY = "sk_test_one";
let sim: PaystackSimulator;
beforeEach(async () => {
  sim = await startPaystackSimulator({ now: () => new Date("2026-01-01T00:00:00Z") });
});
afterEach(() => sim.close());

interface Answer {
  status: boolean;
  message: string;
  data: Record<string, unknown> & { reference: string; authorization_url: string };
  meta?: Record<string, unknown>;
}
async function call(
  method: string,
  path: string,
  body?: object,
  key = KEY,
): Promise<{ status: number; body: Answer }> {
  const res = await fetch(`${sim.url}${path}`, {
    method,
    headers: { authorization: `Bearer ${key}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json()) as Answer };
}
const start = (over: object = {}) =>
  call("POST", "/transaction/initialize", {
    email: "a@example.com",
    amount: 5000,
    callback_url: "https://rho.test/ok?x=1",
    metadata: { cancel_action: "https://rho.test/no", custom_fields: [{ value: "Owls <i>" }] },
    ...over,
  });
const press = (url: string, action: string) =>
  fetch(url, { method: "POST", body: new URLSearchParams({ action }), redirect: "manual" });
const control = async (name: string, body: object = {}) =>
  (await (await fetch(`${sim.url}/_sim/${name}`, { method: "POST", body: JSON.stringify(body) })).json()) as {
    ok: boolean;
    error?: string;
  };

it("refuses bad keys, bad details and used references", async () => {
  expect((await call("GET", "/balance", undefined, "nope")).status).toBe(401);
  expect((await start({ amount: 1.5 })).status).toBe(400);
  expect((await start({ email: "" })).body.message).toBe("Email Address is required");
  expect((await start({ reference: "r-1" })).status).toBe(200);
  expect(await start({ reference: "r-1" })).toMatchObject({
    status: 400,
    body: { status: false, message: "Duplicate Transaction Reference" },
  });
  expect((await call("GET", "/transaction/verify/r-1", undefined, "sk_test_two")).status).toBe(400);
});

it("lets a person pay, be declined, or cancel", async () => {
  const { data } = (await start({ channels: ["card"] })).body;
  const html = await (await fetch(data.authorization_url)).text();
  for (const id of ["pay", "decline", "cancel"]) expect(html).toContain(`data-testid="${id}"`);
  expect(html).toContain("Paystack simulator. No real money moves.");
  expect(html).toContain("Owls &lt;i&gt;");
  expect((await press(data.authorization_url, "cancel")).headers.get("location")).toBe("https://rho.test/no");
  expect(await (await press(data.authorization_url, "decline")).text()).toContain("declined");
  const paid = await press(data.authorization_url, "pay");
  expect(paid.headers.get("location")).toBe(
    `https://rho.test/ok?x=1&trxref=${data.reference}&reference=${data.reference}`,
  );
  expect((await press(data.authorization_url, "pay")).status).toBe(410);
});

it("signs messages with each account's own key, and survives an address that fails", async () => {
  const seen: { path: string; body: string; signature: string }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => {
      body += c.toString();
    });
    req.on("end", () => {
      seen.push({ path: req.url ?? "", body, signature: String(req.headers["x-paystack-signature"]) });
      res.statusCode = req.url === "/sk_test_two" ? 500 : 200;
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await sim.close();
  sim = await startPaystackSimulator({ webhookUrlFor: (key) => `${base}/${key}` });
  for (const key of [KEY, "sk_test_two"]) {
    const { data } = (
      await call("POST", "/transaction/initialize", { email: "a@example.com", amount: 5000 }, key)
    ).body;
    await sim.completeCheckout(data.reference);
  }
  expect(seen.map((s) => s.path)).toEqual([`/${KEY}`, "/sk_test_two"]);
  expect(seen[0]!.signature).toBe(createHmac("sha512", KEY).update(seen[0]!.body).digest("hex"));
  expect(sim.state.deliveries.map((d) => d.outcome)).toEqual(["delivered", "failed"]);
  await sim.resendWebhook(sim.state.accounts[0]!.events[0]!.id);
  expect(seen).toHaveLength(3);
  expect(JSON.stringify(sim.state.accounts)).not.toContain(KEY);
  await new Promise<void>((r) => {
    server.close(() => r());
    server.closeAllConnections();
  });
});

it("supports both kinds of paging", async () => {
  for (let i = 0; i < 5; i++) await start({ reference: `r-${i}` });
  const numbered = await call("GET", "/transaction?perPage=2&page=3");
  expect(numbered.body.meta).toMatchObject({ total: 5, page: 3, pageCount: 3 });
  expect(numbered.body.data).toHaveLength(1);
  const first = await call("GET", "/transaction?use_cursor=true&perPage=3");
  const second = await call(
    "GET",
    `/transaction?use_cursor=true&perPage=3&next=${encodeURIComponent(String(first.body.meta!.next))}`,
  );
  expect(second.body.data).toHaveLength(2);
  expect(second.body.meta!.next).toBeNull();
});

it("offers every action as json", async () => {
  const { data } = (await start()).body;
  const reference = data.reference;
  for (const [name, body] of [
    ["complete-checkout", { reference }],
    ["card", { customer: "a@example.com", card: "fails" }],
    ["refund", { reference, amount: 100 }],
    ["open-dispute", { reference }],
    ["close-dispute", { reference, outcome: "won" }],
    ["process-refunds", {}],
    ["advance", { to: "2027-01-01T00:00:00Z" }],
    ["drop-webhooks", { count: 1 }],
    ["rate-limit", { count: 1 }],
    ["flush", {}],
  ] as const)
    expect([name, await control(name, body)]).toEqual([name, expect.objectContaining({ ok: true })]);
  expect((await call("GET", "/balance")).status).toBe(429);
  expect((await call("GET", "/balance")).status).toBe(200);
  expect(await control("card", { customer: "a@example.com", card: "maybe" })).toMatchObject({ ok: false });
  await control("down", { down: true });
  expect((await call("GET", "/balance")).status).toBe(503);
  expect((await fetch(`${sim.url}/_sim/state`)).status).toBe(200);
});
