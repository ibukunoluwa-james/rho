import { InvalidSignatureError, TemporaryError } from "@rho/core";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type StripeSimulator, startStripeSimulator } from "../../simulators/src/stripe.ts";
import { StripePlatformBilling } from "../src/stripe-platform.ts";
import { openInbox } from "./stripe-inbox.ts";

const START = new Date("2026-03-10T09:00:00Z");
let clock: Date;
let sim: StripeSimulator;
let inbox: Awaited<ReturnType<typeof openInbox>>;
let billing: StripePlatformBilling;

beforeEach(async () => {
  clock = START;
  inbox = await openInbox();
  sim = await startStripeSimulator({
    now: () => clock,
    platformWebhookUrl: inbox.url,
    webhookSecret: "whsec_c",
    platformWebhookSecret: "whsec_p",
  });
  const price = sim.createPlatformPrice({ id: "price_fee", amount: 2900 });
  billing = new StripePlatformBilling({
    secretKey: "sk_test_p",
    webhookSecret: "whsec_p",
    priceId: price.id,
    apiBase: sim.url,
    now: () => clock,
  });
});
afterEach(async () => {
  await sim.close();
  await inbox.close();
});

const open = (customerId?: string) =>
  billing.createCheckout({
    creatorId: "c-1",
    email: "creator@example.com",
    customerId,
    successUrl: "https://rho.test/ok",
    cancelUrl: "https://rho.test/no",
  });
const updateFor = async (type: string) => {
  const m = inbox.last(type);
  return billing.resolveUpdate(billing.parseWebhook(m.body, m.headers));
};

it("follows a creator from sign-up through a failed payment to the end", async () => {
  const checkout = await open();
  expect((await open()).reference).toBe(checkout.reference);
  const session = await sim.completeCheckout(checkout.reference);
  const active = await updateFor("checkout.session.completed");
  expect(active).toEqual({
    creatorId: "c-1",
    status: "active",
    customerId: session.customer,
    subscriptionId: session.subscription,
    occurredAt: START,
  });
  expect(await updateFor("customer.subscription.created")).toEqual(active);
  expect(await updateFor("invoice.paid")).toEqual(active);
  expect((await open(session.customer!)).reference).not.toBe(checkout.reference);

  await sim.renew(session.subscription!, { outcome: "fails" });
  expect(await updateFor("invoice.payment_failed")).toMatchObject({ status: "past_due" });
  await sim.cancel(session.subscription!);
  expect(await updateFor("customer.subscription.deleted")).toMatchObject({ status: "canceled" });
});

it("opens Stripe's page for managing the plan", async () => {
  const session = await sim.completeCheckout((await open()).reference);
  const url = await billing.createPortalUrl({
    customerId: session.customer!,
    returnUrl: "https://rho.test/settings",
  });
  const res = await fetch(url, {
    method: "POST",
    body: new URLSearchParams({ action: "cancel" }),
    redirect: "manual",
  });
  expect(res.headers.get("location")).toBe("https://rho.test/settings");
  await sim.flush();
  expect(sim.state.stores.platform!.subscriptions[0]!.cancel_at_period_end).toBe(true);
});

it("refuses forged messages, ignores others, and passes on outages", async () => {
  const session = await sim.completeCheckout((await open()).reference);
  const m = inbox.last("invoice.paid");
  expect(() => billing.parseWebhook(m.body.replace("c-1", "c-2"), m.headers)).toThrow(InvalidSignatureError);
  expect(await updateFor("charge.succeeded")).toBeNull();
  expect(session.payment_status).toBe("paid");
  sim.setDown(true);
  await expect(updateFor("invoice.paid")).rejects.toBeInstanceOf(TemporaryError);
  await expect(open()).rejects.toBeInstanceOf(TemporaryError);
});
