import { type Context, Hono } from "hono";
import Stripe from "stripe";
import { createApi, noAccess } from "./stripe-api.ts";
import { DECLINED, newId, StripeEngine } from "./stripe-engine.ts";
import {
  type AccountStore,
  type CardBehaviour,
  invalid,
  must,
  parseForm,
  type SimAccount,
  type SimDispute,
  type SimEvent,
  type SimInvoice,
  type SimPrice,
  type SimRefund,
  type SimSession,
  type SimSubscription,
  StripeSimError,
} from "./stripe-objects.ts";
import {
  checkoutPage,
  type Delivery,
  messagePage,
  money,
  mountControls,
  SimClock,
  startServer,
  WebhookSender,
} from "./stripe-paystack-shared.ts";

export interface StripeSimulatorOptions {
  /** Leave out for any free port. */
  port?: number;
  now?: () => Date;
  /** Receives messages about connected accounts, like a Stripe Connect endpoint. */
  webhookUrl?: string;
  webhookSecret: string;
  /** Receives messages about our own account (the fee creators pay us). */
  platformWebhookUrl?: string;
  /** Leave out to use `webhookSecret`. */
  platformWebhookSecret?: string;
  /** Address people open in a browser, if it differs from the server's own. */
  publicUrl?: string;
  /** Leave out to accept every key that starts with `sk_test_`. */
  secretKey?: string;
}

export interface StripeSimulatorState {
  accounts: SimAccount[];
  stores: Record<
    string,
    {
      sessions: SimSession[];
      subscriptions: SimSubscription[];
      invoices: SimInvoice[];
      events: SimEvent[];
      cards: Record<string, CardBehaviour>;
    }
  >;
  deliveries: Delivery[];
  down: boolean;
  requests: { method: string; path: string; account: string | null; idempotencyKey: string | null }[];
}

export interface StripeSimulator {
  readonly url: string;
  readonly state: StripeSimulatorState;
  close(): Promise<void>;
  setWebhookUrls(urls: { connect?: string; platform?: string }): void;
  /** A connected account. Ready to take payments unless `enabled` is false. */
  createAccount(input?: {
    id?: string;
    email?: string;
    country?: string;
    currency?: string;
    enabled?: boolean;
  }): SimAccount;
  /** The access of a connected account is withdrawn, as when a creator disconnects us. */
  disconnectAccount(id: string): void;
  /** A price on our own account, for the fee creators pay. */
  createPlatformPrice(input: { id?: string; amount: number; currency?: string; interval?: string }): SimPrice;
  /** Takes a session id or the address of its page. `processing` is a slow bank payment. */
  completeCheckout(
    session: string,
    opts?: { outcome?: "paid" | "processing"; email?: string },
  ): Promise<SimSession>;
  settleCheckout(session: string, paid: boolean): Promise<SimSession>;
  setCard(customerId: string, card: CardBehaviour): void;
  /** Runs one renewal now. `outcome` also sets how the card behaves from here on. */
  renew(
    subscriptionId: string,
    opts?: { outcome?: CardBehaviour; leaveDraft?: boolean },
  ): Promise<SimInvoice | null>;
  /** Moves time forward and runs everything that was due, in order. Returns how many things happened. */
  advance(to: Date): Promise<number>;
  refund(paymentIntentId: string, amount?: number): Promise<SimRefund>;
  openDispute(paymentIntentId: string, opts?: { inquiry?: boolean }): Promise<SimDispute>;
  /** Takes the dispute's id or its payment intent. */
  closeDispute(id: string, outcome: "won" | "lost"): Promise<SimDispute>;
  cancel(subscriptionId: string, opts?: { atPeriodEnd?: boolean }): Promise<SimSubscription>;
  /** The next `count` messages are never sent. They still show up in the events list. */
  dropWebhooks(count: number): void;
  resendWebhook(eventId: string): Promise<void>;
  /** Every API call answers 503 until this is set back. */
  setDown(down: boolean, opts?: { retryAfterSeconds?: number }): void;
  /** The next `count` API calls answer 429. */
  rateLimit(count: number, retryAfterSeconds?: number): void;
  /** Waits until all messages so far have been sent. */
  flush(): Promise<void>;
}

export async function startStripeSimulator(opts: StripeSimulatorOptions): Promise<StripeSimulator> {
  const clock = new SimClock(opts.now);
  const sender = new WebhookSender();
  const signer = new Stripe("sk_test_simulator");
  const urls = { connect: opts.webhookUrl, platform: opts.platformWebhookUrl };
  const requests: StripeSimulatorState["requests"] = [];
  const replays = new Map<string, { fingerprint: string; status: number; body: string }>();
  let down: { retryAfterSeconds?: number } | null = null;
  let limited = { left: 0, retryAfterSeconds: 1 };
  let ownUrl = "";
  const publicUrl = () => (opts.publicUrl ?? ownUrl).replace(/\/+$/, "");

  const deliver = (event: SimEvent, force = false) =>
    sender.send({ eventId: event.id, type: event.type, force }, () => {
      const url = event.account ? urls.connect : urls.platform;
      if (!url) return null;
      const body = JSON.stringify(event, null, 2);
      const secret = event.account ? opts.webhookSecret : (opts.platformWebhookSecret ?? opts.webhookSecret);
      const timestamp = Math.floor(clock.present() / 1000);
      return {
        url,
        body,
        headers: {
          "stripe-signature": signer.webhooks.generateTestHeaderString({ payload: body, secret, timestamp }),
        },
      };
    });
  const engine = new StripeEngine({
    clock,
    publicUrl,
    emit: (store, event) => {
      if (store.accountId ? urls.connect : urls.platform) deliver(event);
    },
  });
  const api = createApi(engine, publicUrl);

  /* --------------------------------------------------------------- controls */

  const sessionOf = (idOrUrl: string) => {
    const id = idOrUrl.split("?")[0]!.split("/").pop()!;
    const store = engine.storeOf((s) => s.sessions, id);
    return { store, session: must(store.sessions, id, "checkout.session") };
  };
  const subscriptionOf = (id: string) => {
    const store = engine.storeOf((s) => s.subscriptions, id);
    return { store, sub: must(store.subscriptions, id, "subscription") };
  };
  const after = async <T>(result: T): Promise<T> => {
    await sender.flush();
    return structuredClone(result);
  };

  const controls: Omit<StripeSimulator, "url" | "state" | "close"> = {
    setWebhookUrls: (next) => void Object.assign(urls, next),
    createAccount: (input = {}) => structuredClone(engine.addAccount(input)),
    disconnectAccount: (id) => {
      must(engine.accounts, id, "account");
      engine.accounts.delete(id);
    },
    createPlatformPrice: ({ id = newId("price"), amount, currency = "usd", interval = "month" }) => {
      const product = newId("prod");
      engine.platform.products.set(product, {
        id: product,
        object: "product",
        name: "Creator plan",
        description: null,
        active: true,
        created: clock.unix(),
        metadata: {},
      });
      const price: SimPrice = {
        id,
        object: "price",
        active: true,
        created: clock.unix(),
        currency: currency.toLowerCase(),
        product,
        type: "recurring",
        unit_amount: amount,
        recurring: { interval, interval_count: 1, usage_type: "licensed" },
        metadata: {},
      };
      engine.platform.prices.set(id, price);
      return structuredClone(price);
    },
    completeCheckout: async (id, { outcome = "paid", email } = {}) => {
      const { store, session } = sessionOf(id);
      engine.completeCheckout(store, session, outcome, email);
      return after(session);
    },
    settleCheckout: async (id, paid) => {
      const { store, session } = sessionOf(id);
      engine.settleCheckout(store, session, paid);
      return after(session);
    },
    setCard: (customerId, card) =>
      void engine.storeOf((s) => s.customers, customerId).cards.set(customerId, card),
    renew: async (id, { outcome, leaveDraft } = {}) => {
      const { store, sub } = subscriptionOf(id);
      if (outcome) store.cards.set(sub.customer, outcome);
      return after(engine.renew(store, sub, { leaveDraft }));
    },
    advance: async (to) => {
      if (Number.isNaN(to.getTime())) throw new Error("advance needs a valid date");
      return after(engine.advance(to));
    },
    refund: async (paymentIntent, amount) =>
      after(
        engine.refund(
          engine.storeOf((s) => s.paymentIntents, paymentIntent),
          { paymentIntent, amount },
        ),
      ),
    openDispute: async (id, { inquiry = false } = {}) =>
      after(
        engine.openDispute(
          engine.storeOf((s) => s.paymentIntents, id),
          id,
          inquiry,
        ),
      ),
    closeDispute: async (id, outcome) => {
      const matches = (d: SimDispute) => d.id === id || d.payment_intent === id;
      const store = engine.allStores().find((s) => [...s.disputes.values()].some(matches));
      const dispute = store && [...store.disputes.values()].findLast(matches);
      if (!store || !dispute) throw invalid(`The simulator has no dispute for ${id}`, {}, 404);
      return after(engine.closeDispute(store, dispute, outcome));
    },
    cancel: async (id, { atPeriodEnd = false } = {}) => {
      const { store, sub } = subscriptionOf(id);
      return after(
        atPeriodEnd
          ? engine.updateSubscription(store, sub, { cancelAtPeriodEnd: true })
          : engine.cancel(store, sub),
      );
    },
    dropWebhooks: (count) => sender.dropNext(count),
    resendWebhook: async (eventId) => {
      const store = engine.storeOf((s) => s.events, eventId);
      deliver(must(store.events, eventId, "event"), true);
      await sender.flush();
    },
    setDown: (isDown, extra = {}) => {
      down = isDown ? extra : null;
    },
    rateLimit: (count, retryAfterSeconds = 1) => {
      limited = { left: count, retryAfterSeconds };
    },
    flush: () => sender.flush(),
  };

  const readState = (): StripeSimulatorState => ({
    accounts: [...engine.accounts.values()],
    stores: Object.fromEntries(
      engine.allStores().map((s) => [
        s.accountId ?? "platform",
        {
          sessions: [...s.sessions.values()],
          subscriptions: [...s.subscriptions.values()],
          invoices: [...s.invoices.values()],
          events: [...s.events.values()],
          cards: Object.fromEntries(s.cards),
        },
      ]),
    ),
    deliveries: sender.deliveries,
    down: down !== null,
    requests,
  });

  /* -------------------------------------------------------------------- api */

  const app = new Hono();
  const fail = (
    c: Context,
    status: number,
    error: Record<string, unknown>,
    headers: Record<string, string> = {},
  ) => reply(c, status, JSON.stringify({ error }), headers);
  const reply = (c: Context, status: number, body: string, headers: Record<string, string> = {}) =>
    c.newResponse(body, status as 200, {
      "content-type": "application/json",
      "request-id": newId("req"),
      "stripe-version": "2026-12-16.endive",
      ...headers,
    });

  app.all("/v1/*", async (c) => {
    const url = new URL(c.req.url);
    const path = url.pathname.slice(3);
    const accountHeader = c.req.header("stripe-account") ?? null;
    const idempotencyKey = c.req.method === "POST" ? (c.req.header("idempotency-key") ?? null) : null;
    requests.push({ method: c.req.method, path, account: accountHeader, idempotencyKey });
    if (requests.length > 5000) requests.shift();

    if (down) {
      const headers: Record<string, string> =
        down.retryAfterSeconds === undefined ? {} : { "retry-after": String(down.retryAfterSeconds) };
      return fail(c, 503, { type: "api_error", message: "Stripe is temporarily unavailable." }, headers);
    }
    if (limited.left > 0) {
      limited.left--;
      return fail(
        c,
        429,
        {
          type: "invalid_request_error",
          code: "rate_limit",
          message: "Too many requests hit the API too quickly.",
        },
        { "retry-after": String(limited.retryAfterSeconds) },
      );
    }
    const key = /^Bearer (\S+)$/.exec(c.req.header("authorization") ?? "")?.[1] ?? "";
    if (opts.secretKey ? key !== opts.secretKey : !key.startsWith("sk_test_"))
      return fail(c, 401, {
        type: "invalid_request_error",
        message: key
          ? `Invalid API Key provided: ${key.slice(0, 8)}****${key.slice(-4)}`
          : "You did not provide an API key.",
      });

    let store: AccountStore = engine.platform;
    if (accountHeader) {
      const own = engine.accounts.has(accountHeader) ? engine.stores.get(accountHeader) : undefined;
      if (!own) {
        const e = noAccess(accountHeader);
        return fail(c, e.status, e.body);
      }
      store = own;
    }

    const body = await c.req.text();
    const fingerprint = `${c.req.method} ${path} ${body}`;
    const slot = idempotencyKey ? `${accountHeader ?? ""}|${idempotencyKey}` : null;
    const earlier = slot ? replays.get(slot) : undefined;
    if (earlier) {
      if (earlier.fingerprint !== fingerprint)
        return fail(c, 400, {
          type: "idempotency_error",
          message:
            "Keys for idempotent requests can only be used with the same parameters they were first used with.",
        });
      return reply(c, earlier.status, earlier.body, {
        "idempotent-replayed": "true",
        "idempotency-key": idempotencyKey!,
      });
    }
    const params = { ...parseForm(url.search.slice(1)), ...parseForm(body) };
    try {
      const text = JSON.stringify(api({ method: c.req.method, path, params, store }));
      if (slot) replays.set(slot, { fingerprint, status: 200, body: text });
      return reply(c, 200, text, idempotencyKey ? { "idempotency-key": idempotencyKey } : {});
    } catch (err) {
      if (!(err instanceof StripeSimError))
        return fail(c, 500, { type: "api_error", message: "The simulator broke." });
      // Stripe also repeats a declined card for the same key. Requests it rejected outright are not saved.
      if (slot && err.status === 402)
        replays.set(slot, { fingerprint, status: 402, body: JSON.stringify({ error: err.body }) });
      return fail(c, err.status, err.body);
    }
  });

  /* ------------------------------------------------------------------ pages */

  const showCheckout = (session: SimSession, error?: string) => {
    const price = engine.priceOf(session.id);
    const product = price
      ? engine
          .allStores()
          .map((s) => s.products.get(price.product))
          .find(Boolean)
      : undefined;
    const every = price?.recurring
      ? `Every ${price.recurring.interval_count > 1 ? `${price.recurring.interval_count} ${price.recurring.interval}s` : price.recurring.interval}`
      : "One payment";
    return checkoutPage({
      service: "Stripe",
      title: product?.name ?? "Payment",
      amount: moneyFor(session.amount_total, session.currency),
      detail: every,
      email: session.customer_email ?? "",
      error,
      action: `/pay/${session.id}`,
      buttons: [
        { value: "pay", label: "Pay", testId: "pay" },
        { value: "decline", label: "Card declined", testId: "decline", quiet: true },
        { value: "bank", label: "Pay by slow bank transfer", testId: "pay-later", quiet: true },
        { value: "cancel", label: "Cancel", testId: "cancel", quiet: true },
      ],
    });
  };
  const page = async (c: Context, show: () => Response | Promise<Response>) => {
    if (down)
      return c.html(
        messagePage("Stripe", "Not available", "Stripe is down right now. Try again later."),
        503,
      );
    try {
      return await show();
    } catch (err) {
      if (err instanceof StripeSimError)
        return c.html(messagePage("Stripe", "Not available", err.message), err.status === 404 ? 404 : 400);
      throw err;
    }
  };
  const field = async (c: Context, name: string) => {
    const value = (await c.req.parseBody())[name];
    return typeof value === "string" ? value.trim() : "";
  };

  app.get("/pay/:id", (c) =>
    page(c, () => {
      const { session } = sessionOf(c.req.param("id"));
      return session.status === "open"
        ? c.html(showCheckout(session))
        : c.html(messagePage("Stripe", "This page is closed", `The checkout is ${session.status}.`), 410);
    }),
  );
  app.post("/pay/:id", (c) =>
    page(c, async () => {
      const { store, session } = sessionOf(c.req.param("id"));
      const action = await field(c, "action");
      if (action === "cancel") return c.redirect(session.cancel_url ?? "/", 303);
      if (session.status !== "open")
        return c.html(
          messagePage("Stripe", "This page is closed", `The checkout is ${session.status}.`),
          410,
        );
      if (action !== "pay" && action !== "bank") return c.html(showCheckout(session, DECLINED));
      const email =
        (await field(c, "email")) ||
        session.customer_email ||
        (session.customer ? store.customers.get(session.customer)?.email : "");
      if (!email) return c.html(showCheckout(session, "Enter your email address."));
      engine.completeCheckout(store, session, action === "pay" ? "paid" : "processing", email);
      return c.redirect(session.success_url.replaceAll("{CHECKOUT_SESSION_ID}", session.id), 303);
    }),
  );

  const showInvoice = (invoice: SimInvoice, error?: string) =>
    checkoutPage({
      service: "Stripe",
      title: "Pay your invoice",
      amount: moneyFor(invoice.amount_due, invoice.currency),
      email: null,
      error,
      action: `/invoice/${invoice.id}`,
      buttons: [
        { value: "pay", label: "Pay with a new card", testId: "pay" },
        { value: "decline", label: "Card declined", testId: "decline", quiet: true },
      ],
    });
  const invoiceOf = (id: string) => {
    const store = engine.storeOf((s) => s.invoices, id);
    return { store, invoice: must(store.invoices, id, "invoice") };
  };
  app.get("/invoice/:id", (c) =>
    page(c, () => {
      const { invoice } = invoiceOf(c.req.param("id"));
      return c.html(
        invoice.status === "open"
          ? showInvoice(invoice)
          : messagePage("Stripe", `This invoice is ${invoice.status}`, "There is nothing to pay here."),
      );
    }),
  );
  app.post("/invoice/:id", (c) =>
    page(c, async () => {
      const { store, invoice } = invoiceOf(c.req.param("id"));
      if ((await field(c, "action")) !== "pay") return c.html(showInvoice(invoice, DECLINED));
      store.cards.set(invoice.customer, "succeeds");
      engine.payInvoice(store, invoice.id);
      return c.html(messagePage("Stripe", "Paid", "Thank you. Your new card is saved for next time."));
    }),
  );

  app.get("/onboarding/:id", (c) =>
    page(c, () => {
      const account = must(engine.accounts, c.req.param("id"), "account");
      const query = new URLSearchParams({ return_url: c.req.query("return_url") ?? "" });
      return c.html(
        checkoutPage({
          service: "Stripe",
          title: "Set up your Stripe account",
          amount: account.country,
          detail: "The real page asks for your business and bank details.",
          email: null,
          action: `/onboarding/${account.id}?${query}`,
          buttons: [
            { value: "finish", label: "Finish setup", testId: "finish-setup" },
            { value: "later", label: "Finish later", testId: "cancel", quiet: true },
          ],
        }),
      );
    }),
  );
  app.post("/onboarding/:id", (c) =>
    page(c, async () => {
      if ((await field(c, "action")) === "finish") engine.finishOnboarding(c.req.param("id"));
      return c.redirect(c.req.query("return_url") || "/", 303);
    }),
  );

  const portalSubs = (customer: string) => {
    const store = engine.storeOf((s) => s.customers, customer);
    return {
      store,
      subs: [...store.subscriptions.values()].filter(
        (s) => s.customer === customer && (s.status === "active" || s.status === "past_due"),
      ),
    };
  };
  app.get("/portal/:id", (c) =>
    page(c, () => {
      const id = c.req.param("id");
      const sub = portalSubs(id).subs[0];
      const query = new URLSearchParams({ return_url: c.req.query("return_url") ?? "" });
      const ends = sub?.cancel_at_period_end;
      return c.html(
        checkoutPage({
          service: "Stripe",
          title: "Your plan",
          amount: sub ? moneyFor(sub.items.data[0]!.price.unit_amount, sub.currency) : "No plan",
          detail: sub
            ? ends
              ? "Ends after this period"
              : `Status: ${sub.status.replace("_", " ")}`
            : undefined,
          email: null,
          action: `/portal/${id}?${query}`,
          buttons: [
            { value: "back", label: "Back", testId: "back" },
            ...(sub && !ends
              ? [{ value: "cancel", label: "Cancel plan", testId: "cancel-plan", quiet: true }]
              : []),
          ],
        }),
      );
    }),
  );
  app.post("/portal/:id", (c) =>
    page(c, async () => {
      if ((await field(c, "action")) === "cancel") {
        const { store, subs } = portalSubs(c.req.param("id"));
        for (const sub of subs) engine.updateSubscription(store, sub, { cancelAtPeriodEnd: true });
      }
      return c.redirect(c.req.query("return_url") || "/", 303);
    }),
  );

  /* ---------------------------------------------------------- json controls */

  const text = (b: Record<string, unknown>, k: string) => {
    if (typeof b[k] !== "string" || !b[k]) throw new Error(`"${k}" is needed`);
    return b[k];
  };
  const maybe = (b: Record<string, unknown>, k: string) => (typeof b[k] === "string" ? b[k] : undefined);
  const number = (b: Record<string, unknown>, k: string) => (typeof b[k] === "number" ? b[k] : undefined);
  mountControls(
    app,
    {
      account: (b) =>
        controls.createAccount({
          id: maybe(b, "id"),
          email: maybe(b, "email"),
          country: maybe(b, "country"),
          currency: maybe(b, "currency"),
          enabled: b.enabled !== false,
        }),
      "disconnect-account": (b) => controls.disconnectAccount(text(b, "account")),
      "platform-price": (b) =>
        controls.createPlatformPrice({
          id: maybe(b, "id"),
          amount: number(b, "amount") ?? 1900,
          currency: maybe(b, "currency"),
          interval: maybe(b, "interval"),
        }),
      "webhook-urls": (b) =>
        controls.setWebhookUrls({
          ...(maybe(b, "connect") ? { connect: text(b, "connect") } : {}),
          ...(maybe(b, "platform") ? { platform: text(b, "platform") } : {}),
        }),
      "complete-checkout": (b) =>
        controls.completeCheckout(text(b, "session"), {
          outcome: b.outcome === "processing" ? "processing" : "paid",
          email: maybe(b, "email"),
        }),
      "settle-checkout": (b) => controls.settleCheckout(text(b, "session"), b.paid !== false),
      card: (b) => controls.setCard(text(b, "customer"), cardOf(b.card) ?? "succeeds"),
      renew: (b) =>
        controls.renew(text(b, "subscription"), {
          outcome: cardOf(b.outcome),
          leaveDraft: b.leaveDraft === true,
        }),
      advance: (b) => controls.advance(new Date(text(b, "to"))),
      refund: (b) => controls.refund(text(b, "paymentIntent"), number(b, "amount")),
      "open-dispute": (b) => controls.openDispute(text(b, "paymentIntent"), { inquiry: b.inquiry === true }),
      "close-dispute": (b) => controls.closeDispute(text(b, "id"), b.outcome === "lost" ? "lost" : "won"),
      cancel: (b) => controls.cancel(text(b, "subscription"), { atPeriodEnd: b.atPeriodEnd === true }),
      "drop-webhooks": (b) => controls.dropWebhooks(number(b, "count") ?? 1),
      "resend-webhook": (b) => controls.resendWebhook(text(b, "event")),
      down: (b) => controls.setDown(b.down !== false, { retryAfterSeconds: number(b, "retryAfterSeconds") }),
      "rate-limit": (b) => controls.rateLimit(number(b, "count") ?? 1, number(b, "retryAfterSeconds")),
      flush: () => controls.flush(),
    },
    readState,
  );

  const server = await startServer(app, opts.port);
  ownUrl = server.url;
  return {
    ...controls,
    url: server.url,
    get state() {
      return structuredClone(readState());
    },
    close: server.close,
  };
}

function cardOf(value: unknown): CardBehaviour | undefined {
  if (value === undefined) return undefined;
  if (value === "succeeds" || value === "fails" || value === "requires_action" || value === "processing")
    return value;
  throw new Error('A card is "succeeds", "fails", "requires_action" or "processing"');
}

const WHOLE = new Set([
  "bif",
  "clp",
  "djf",
  "gnf",
  "jpy",
  "kmf",
  "krw",
  "mga",
  "pyg",
  "rwf",
  "vnd",
  "vuv",
  "xaf",
  "xof",
  "xpf",
]);
function moneyFor(amount: number, currency: string): string {
  return money(amount, currency, WHOLE.has(currency) ? 0 : 2);
}
