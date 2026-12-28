import Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type StripeSimulator, startStripeSimulator } from "../src/stripe.ts";

const START = new Date("2026-01-31T10:00:00Z");
let sim: StripeSimulator;
let sdk: Stripe;
const on = { stripeAccount: "acct_a" };

const client = (key = "sk_test_x") => {
  const url = new URL(sim.url);
  return new Stripe(key, {
    protocol: "http",
    host: url.hostname,
    port: url.port,
    maxNetworkRetries: 0,
    telemetry: false,
  });
};
const control = async (name: string, body: object = {}) => {
  const res = await fetch(`${sim.url}/_sim/${name}`, { method: "POST", body: JSON.stringify(body) });
  return {
    status: res.status,
    body: (await res.json()) as { ok: boolean; result?: unknown; error?: string },
  };
};
const failure = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e as Stripe.errors.StripeError,
  );

beforeEach(async () => {
  sim = await startStripeSimulator({ now: () => START, webhookSecret: "whsec_x" });
  sim.createAccount({ id: "acct_a" });
  sim.createAccount({ id: "acct_b" });
  sdk = client();
});
afterEach(() => sim.close());

async function checkout(mode: "payment" | "subscription" = "subscription"): Promise<Stripe.Checkout.Session> {
  const product = await sdk.products.create({ name: "Night Owls <b>" }, on);
  const price = await sdk.prices.create(
    {
      product: product.id,
      currency: "usd",
      unit_amount: 1500,
      ...(mode === "subscription" ? { recurring: { interval: "month" } } : {}),
    },
    on,
  );
  return sdk.checkout.sessions.create(
    {
      mode,
      line_items: [{ price: price.id, quantity: 1 }],
      success_url: "https://rho.test/ok?s={CHECKOUT_SESSION_ID}",
      cancel_url: "https://rho.test/no",
    },
    on,
  );
}
const press = (url: string, action: string, email = "ada@example.com") =>
  fetch(url, { method: "POST", body: new URLSearchParams({ action, email }), redirect: "manual" });

describe("api", () => {
  it("keeps accounts apart and checks keys", async () => {
    const product = await sdk.products.create({ name: "A" }, on);
    expect(await failure(sdk.products.retrieve(product.id, {}, { stripeAccount: "acct_b" }))).toMatchObject({
      code: "resource_missing",
      statusCode: 404,
    });
    expect(await failure(sdk.products.retrieve(product.id))).toMatchObject({ code: "resource_missing" });
    expect(await failure(sdk.products.retrieve(product.id, {}, { stripeAccount: "acct_zzz" }))).toMatchObject(
      { code: "account_invalid", statusCode: 403 },
    );
    expect(await failure(client("nonsense").products.retrieve(product.id, {}, on))).toBeInstanceOf(
      Stripe.errors.StripeAuthenticationError,
    );
  });

  it("repeats answers for the same idempotency key and refuses changed details", async () => {
    const key = { ...on, idempotencyKey: "k1" };
    const first = await sdk.products.create({ name: "A" }, key);
    const second = await sdk.products.create({ name: "A" }, key);
    expect(second.id).toBe(first.id);
    expect(second.lastResponse.headers["idempotent-replayed"]).toBe("true");
    expect(await failure(sdk.products.create({ name: "B" }, key))).toBeInstanceOf(
      Stripe.errors.StripeIdempotencyError,
    );
    expect(
      (await sdk.products.create({ name: "A" }, { stripeAccount: "acct_b", idempotencyKey: "k1" })).id,
    ).not.toBe(first.id);
  });

  it("pages through lists and expands only what Stripe would", async () => {
    const session = await checkout();
    await sim.completeCheckout(session.id);
    const sub = sim.state.stores.acct_a!.subscriptions[0]!;
    for (let i = 0; i < 4; i++) await sim.renew(sub.id);
    const all = await sdk.invoices
      .list({ subscription: sub.id, limit: 2 }, on)
      .autoPagingToArray({ limit: 100 });
    expect(all).toHaveLength(5);
    expect(new Set(all.map((i) => i.id)).size).toBe(5);
    expect(all[0]!.payments).toBeUndefined();
    const [newest] = (await sdk.invoices.list({ limit: 1, expand: ["data.payments"] }, on)).data;
    expect(newest!.payments!.data[0]!.payment.payment_intent).toMatch(/^pi_/);
    expect(
      await failure(sdk.invoices.retrieve(newest!.id, { expand: ["payment_intent"] }, on)),
    ).toMatchObject({ statusCode: 400 });
    expect(
      await failure(sdk.events.list({ types: Array.from({ length: 21 }, () => "invoice.paid") }, on)),
    ).toMatchObject({ statusCode: 400 });
  });

  it("renews in order and at the right times", async () => {
    await sim.completeCheckout((await checkout()).id);
    expect(await sim.advance(new Date("2026-04-30T10:00:00Z"))).toBe(3);
    const cycles = sim.state.stores.acct_a!.invoices.map((i) =>
      new Date(i.created * 1000).toISOString().slice(0, 10),
    );
    expect(cycles).toEqual(["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30"]);
  });
});

describe("pages", () => {
  it("lets a person pay, be declined, or cancel", async () => {
    const session = await checkout();
    const html = await (await fetch(session.url!)).text();
    for (const id of ["pay", "decline", "cancel", "email"]) expect(html).toContain(`data-testid="${id}"`);
    expect(html).toContain("Stripe simulator. No real money moves.");
    expect(html).toContain("Night Owls &lt;b&gt;");
    expect((await press(session.url!, "cancel")).headers.get("location")).toBe("https://rho.test/no");
    expect(await (await press(session.url!, "decline")).text()).toContain("Your card was declined.");
    expect(await (await press(session.url!, "pay", "")).text()).toContain("Enter your email address.");
    const paid = await press(session.url!, "pay");
    expect(paid.status).toBe(303);
    expect(paid.headers.get("location")).toBe(`https://rho.test/ok?s=${session.id}`);
    expect((await press(session.url!, "pay")).status).toBe(410);
    expect((await sdk.checkout.sessions.retrieve(session.id, {}, on)).payment_status).toBe("paid");
  });

  it("lets a person fix a failed renewal on the invoice page", async () => {
    await sim.completeCheckout((await checkout()).id);
    const sub = sim.state.stores.acct_a!.subscriptions[0]!;
    const invoice = await sim.renew(sub.id, { outcome: "fails" });
    expect(await (await press(invoice!.hosted_invoice_url!, "decline")).text()).toContain("declined");
    expect(await (await press(invoice!.hosted_invoice_url!, "pay")).text()).toContain("Paid");
    expect((await sdk.subscriptions.retrieve(sub.id, {}, on)).status).toBe("active");
  });
});

describe("controls over http", () => {
  it("offers every action as json", async () => {
    const session = await checkout();
    expect((await control("complete-checkout", { session: session.id })).body.ok).toBe(true);
    const { subscriptions, sessions } = sim.state.stores.acct_a!;
    const customer = sessions[0]!.customer!;
    const subscription = subscriptions[0]!.id;
    const paid = await sdk.invoices.list({ subscription, expand: ["data.payments"] }, on);
    const paymentIntent = paid.data[0]!.payments!.data[0]!.payment.payment_intent as string;
    for (const [name, body] of [
      ["card", { customer, card: "fails" }],
      ["renew", { subscription, outcome: "succeeds" }],
      ["advance", { to: "2026-06-01T00:00:00Z" }],
      ["refund", { paymentIntent, amount: 100 }],
      ["open-dispute", { paymentIntent }],
      ["close-dispute", { id: paymentIntent, outcome: "won" }],
      ["cancel", { subscription }],
      ["drop-webhooks", { count: 1 }],
      ["flush", {}],
    ] as const)
      expect([name, (await control(name, body)).body]).toEqual([name, expect.objectContaining({ ok: true })]);
    expect((await control("renew", { subscription })).status).toBe(400);
    expect((await control("card", { customer, card: "maybe" })).body.error).toContain("succeeds");
    const state = (await (await fetch(`${sim.url}/_sim/state`)).json()) as {
      stores: Record<string, unknown>;
    };
    expect(Object.keys(state.stores)).toEqual(["platform", "acct_a", "acct_b"]);
  });

  it("can be down, and keeps its own controls working", async () => {
    await control("down", { down: true, retryAfterSeconds: 5 });
    expect(await failure(sdk.accounts.retrieve("acct_a"))).toMatchObject({ statusCode: 503 });
    await control("down", { down: false });
    expect((await sdk.accounts.retrieve("acct_a")).id).toBe("acct_a");
  });
});

describe("webhooks", () => {
  it("survives an address that does not answer, and can send again", async () => {
    sim.setWebhookUrls({ connect: "http://127.0.0.1:9/none" });
    await sim.completeCheckout((await checkout()).id);
    const failed = sim.state.deliveries;
    expect(failed.length).toBeGreaterThan(3);
    expect(failed.every((d) => d.outcome === "failed")).toBe(true);
    sim.dropWebhooks(1);
    await sim.resendWebhook(failed[0]!.eventId);
    expect(sim.state.deliveries.at(-1)).toMatchObject({ eventId: failed[0]!.eventId, outcome: "failed" });
    expect((await sdk.events.list({ limit: 100 }, on)).data.length).toBe(failed.length);
  });
});
