import { createHmac, randomBytes } from "node:crypto";
import { type Context, Hono } from "hono";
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

/**
 * How a saved card answers `charge_authorization`. `paused` means the bank wants the card holder to
 * approve it on a page; `pending` and `send_otp` stay undecided until `settle` is called.
 */
export type PaystackCardBehaviour = "succeeds" | "fails" | "paused" | "pending" | "send_otp";

export interface PaystackSimTransaction {
  id: number;
  domain: "test" | "live";
  status: "success" | "failed" | "abandoned" | "reversed" | "pending" | "ongoing" | "send_otp";
  reference: string;
  amount: number;
  requested_amount: number;
  currency: string;
  channel: string;
  gateway_response: string;
  message: string | null;
  paid_at: string | null;
  created_at: string;
  metadata: unknown;
  customer: { id: number; customer_code: string; email: string };
  authorization: Record<string, unknown>;
}
export interface PaystackSimRefund {
  id: number;
  transaction: number;
  reference: string | null;
  amount: number;
  currency: string;
  status: "pending" | "processed" | "failed";
  createdAt: string;
  updatedAt: string;
}
export interface PaystackSimDispute {
  id: number;
  status: "awaiting-merchant-feedback" | "resolved";
  resolution: "declined" | "merchant-accepted" | "auto-accepted" | null;
  transaction: number;
  refund_amount: number;
  currency: string;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
}

interface Checkout {
  accessCode: string;
  tx: PaystackSimTransaction;
  channels: string[] | null;
  callbackUrl: string;
  cancelUrl: string;
}
interface SentEvent {
  id: string;
  event: string;
  body: string;
}

class Store {
  readonly secretKey: string;
  readonly transactions = new Map<string, PaystackSimTransaction>();
  readonly checkouts = new Map<string, Checkout>();
  readonly customers = new Map<string, { id: number; customer_code: string; email: string }>();
  /** Saved cards by authorisation code. */
  readonly cards = new Map<string, { email: string; behaviour: PaystackCardBehaviour; reusable: boolean }>();
  readonly refunds: PaystackSimRefund[] = [];
  readonly disputes: PaystackSimDispute[] = [];
  readonly events: SentEvent[] = [];
  constructor(secretKey: string) {
    this.secretKey = secretKey;
  }
}

export interface PaystackSimulatorOptions {
  /** Leave out for any free port. */
  port?: number;
  now?: () => Date;
  /** One address for every account. */
  webhookUrl?: string;
  /** Or one per account, because each creator has their own key and webhook address. */
  webhookUrlFor?: (secretKey: string) => string | undefined;
  /** Address people open in a browser, if it differs from the server's own. */
  publicUrl?: string;
  /** Leave out to accept every key that looks like `sk_test_…` or `sk_live_…`. */
  secretKeys?: string[];
  /** Currency each account settles in. */
  currency?: string;
}

export interface PaystackSimulatorState {
  /** In the order the keys were first used. Keys themselves are left out. */
  accounts: {
    transactions: PaystackSimTransaction[];
    refunds: PaystackSimRefund[];
    disputes: PaystackSimDispute[];
    events: { id: string; event: string }[];
    cards: { code: string; email: string; behaviour: PaystackCardBehaviour }[];
  }[];
  deliveries: Delivery[];
  down: boolean;
  requests: { method: string; path: string }[];
}

export interface PaystackSimulator {
  readonly url: string;
  readonly state: PaystackSimulatorState;
  close(): Promise<void>;
  setWebhookUrl(url: string | undefined): void;
  /** Takes a reference or the address of the payment page. */
  completeCheckout(
    reference: string,
    opts?: { reusable?: boolean; channel?: string },
  ): Promise<PaystackSimTransaction>;
  /** Takes an authorisation code or the customer's email. */
  setCard(codeOrEmail: string, behaviour: PaystackCardBehaviour): void;
  /** Decides a payment that is `pending`, `send_otp` or paused. */
  settle(reference: string, paid: boolean): Promise<PaystackSimTransaction>;
  refund(reference: string, amount?: number): Promise<PaystackSimRefund>;
  /** Finishes refunds that are still `pending`. Refunds asked for through the API start that way. */
  processRefunds(outcome?: "processed" | "failed"): Promise<number>;
  openDispute(reference: string): Promise<PaystackSimDispute>;
  closeDispute(reference: string, outcome: "won" | "lost"): Promise<PaystackSimDispute>;
  /** Moves time forward. Paystack schedules nothing for us, so nothing else happens. */
  advance(to: Date): void;
  dropWebhooks(count: number): void;
  resendWebhook(eventId: string): Promise<void>;
  setDown(down: boolean, opts?: { retryAfterSeconds?: number }): void;
  rateLimit(count: number, retryAfterSeconds?: number): void;
  flush(): Promise<void>;
}

class Refused extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, message: string, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const CURRENCIES = new Set(["NGN", "GHS", "ZAR", "KES", "USD", "XOF"]);
const REFERENCE = /^[A-Za-z0-9.=-]+$/;

export async function startPaystackSimulator(
  opts: PaystackSimulatorOptions = {},
): Promise<PaystackSimulator> {
  const clock = new SimClock(opts.now);
  const sender = new WebhookSender();
  const stores = new Map<string, Store>();
  const requests: PaystackSimulatorState["requests"] = [];
  let webhookUrl = opts.webhookUrl;
  let down: { retryAfterSeconds?: number } | null = null;
  let limited = { left: 0, retryAfterSeconds: 1 };
  let ownUrl = "";
  let nextId = 4_099_260_000;
  const id = () => ++nextId;
  const code = (prefix: string) => `${prefix}_${randomBytes(6).toString("hex")}`;
  const iso = () => new Date(clock.ms()).toISOString();
  const publicUrl = () => (opts.publicUrl ?? ownUrl).replace(/\/+$/, "");

  /* --------------------------------------------------------------- messages */

  const deliver = (store: Store, event: SentEvent, force = false) =>
    sender.send({ eventId: event.id, type: event.event, force }, () => {
      const url = opts.webhookUrlFor?.(store.secretKey) ?? webhookUrl;
      if (!url) return null;
      const signature = createHmac("sha512", store.secretKey).update(event.body).digest("hex");
      return { url, body: event.body, headers: { "x-paystack-signature": signature } };
    });
  const emit = (store: Store, event: string, data: object) => {
    const message = { id: code("sim"), event, body: JSON.stringify({ event, data }) };
    store.events.push(message);
    if (opts.webhookUrlFor?.(store.secretKey) ?? webhookUrl) deliver(store, message);
  };

  /* ------------------------------------------------------------------ money */

  const customerOf = (store: Store, email: string) => {
    const known = store.customers.get(email.toLowerCase());
    if (known) return known;
    const made = { id: id(), customer_code: code("CUS"), email };
    store.customers.set(email.toLowerCase(), made);
    return made;
  };
  const newTransaction = (
    store: Store,
    input: {
      email: string;
      amount: number;
      currency: string;
      reference?: string;
      metadata: unknown;
      channel: string;
    },
  ) => {
    const reference = input.reference ?? randomBytes(8).toString("hex");
    if (!REFERENCE.test(reference))
      throw new Refused(
        400,
        "Invalid reference. Only -, ., = and alphanumeric characters allowed",
        "invalid_reference",
      );
    if (store.transactions.has(reference))
      throw new Refused(400, "Duplicate Transaction Reference", "duplicate_reference");
    const tx: PaystackSimTransaction = {
      id: id(),
      domain: store.secretKey.startsWith("sk_live_") ? "live" : "test",
      status: "abandoned",
      reference,
      amount: input.amount,
      requested_amount: input.amount,
      currency: input.currency,
      channel: input.channel,
      gateway_response: "The transaction was not completed",
      message: null,
      paid_at: null,
      created_at: iso(),
      metadata: input.metadata ?? "",
      customer: customerOf(store, input.email),
      authorization: {},
    };
    store.transactions.set(reference, tx);
    return tx;
  };
  const authorizationOf = (authorizationCode: string, reusable: boolean, channel: string) => ({
    authorization_code: authorizationCode,
    bin: "408408",
    last4: "4081",
    exp_month: "12",
    exp_year: "2030",
    channel,
    card_type: "visa ",
    bank: "TEST BANK",
    country_code: "NG",
    brand: "visa",
    reusable,
    signature: "SIG_simulator",
    account_name: null,
  });
  const succeed = (store: Store, tx: PaystackSimTransaction) => {
    Object.assign(tx, { status: "success", gateway_response: "Approved", paid_at: iso() });
    emit(store, "charge.success", view(tx));
  };
  const pay = (store: Store, tx: PaystackSimTransaction, reusable = true, channel = "card") => {
    if (tx.status !== "abandoned")
      throw new Refused(400, `This payment is already ${tx.status}.`, "invalid_state");
    const authorizationCode = code("AUTH");
    const canRepeat = reusable && channel === "card";
    store.cards.set(authorizationCode, {
      email: tx.customer.email,
      behaviour: "succeeds",
      reusable: canRepeat,
    });
    tx.channel = channel;
    tx.authorization = authorizationOf(authorizationCode, canRepeat, channel);
    succeed(store, tx);
  };
  const byReference = (store: Store, reference: string) => {
    const tx = store.transactions.get(reference);
    if (!tx) throw new Refused(400, "Transaction reference not found.", "transaction_not_found");
    return tx;
  };
  const byId = (store: Store, wanted: number) => {
    const tx = [...store.transactions.values()].find((t) => t.id === wanted);
    if (!tx) throw new Refused(404, "Transaction not found", "transaction_not_found");
    return tx;
  };
  const makeRefund = (
    store: Store,
    tx: PaystackSimTransaction,
    amount: number | undefined,
    reference: string | null,
  ) => {
    const given = store.refunds
      .filter((r) => r.transaction === tx.id && r.status !== "failed")
      .reduce((sum, r) => sum + r.amount, 0);
    if (tx.status === "reversed" || given >= tx.amount)
      throw new Refused(400, "Transaction has been fully reversed", "transaction_reversed");
    if (tx.status !== "success")
      throw new Refused(400, "Transaction was not successful", "invalid_transaction");
    const value = amount ?? tx.amount - given;
    if (!Number.isInteger(value) || value <= 0 || value > tx.amount - given)
      throw new Refused(400, "Refund amount cannot be more than transaction amount", "invalid_amount");
    const refund: PaystackSimRefund = {
      id: id(),
      transaction: tx.id,
      reference,
      amount: value,
      currency: tx.currency,
      status: "pending",
      createdAt: iso(),
      updatedAt: iso(),
    };
    store.refunds.push(refund);
    return refund;
  };
  const finishRefund = (store: Store, refund: PaystackSimRefund, outcome: "processed" | "failed") => {
    const tx = byId(store, refund.transaction);
    refund.status = outcome;
    refund.updatedAt = iso();
    const total = store.refunds
      .filter((r) => r.transaction === tx.id && r.status === "processed")
      .reduce((sum, r) => sum + r.amount, 0);
    if (total >= tx.amount) tx.status = "reversed";
    // The real message carries the amount as text.
    emit(store, `refund.${outcome}`, {
      status: outcome,
      transaction_reference: tx.reference,
      refund_reference: String(refund.id),
      amount: String(refund.amount),
      currency: refund.currency,
      processor: "simulator",
      customer: { first_name: null, last_name: null, email: tx.customer.email },
      domain: tx.domain,
    });
  };

  /* ------------------------------------------------------------------ views */

  const view = (tx: PaystackSimTransaction) => ({
    ...tx,
    paidAt: tx.paid_at,
    createdAt: tx.created_at,
    log: null,
    fees: 0,
    plan: null,
    split: {},
    subaccount: {},
  });
  const viewDispute = (store: Store, d: PaystackSimDispute) => ({
    ...d,
    domain: "test",
    category: "chargeback",
    created_at: d.createdAt,
    updated_at: d.updatedAt,
    transaction: view(byId(store, d.transaction)),
    transaction_reference: null,
  });

  /* --------------------------------------------------------------- controls */

  const findTransaction = (referenceOrUrl: string) => {
    const key = referenceOrUrl.split("?")[0]!.split("/").pop()!;
    for (const store of stores.values()) {
      const checkout = store.checkouts.get(key);
      const tx = checkout?.tx ?? store.transactions.get(key);
      if (tx) return { store, tx };
    }
    throw new Error(`The simulator has no payment called ${key}`);
  };
  const after = async <T>(result: T): Promise<T> => {
    await sender.flush();
    return structuredClone(result);
  };
  const controls: Omit<PaystackSimulator, "url" | "state" | "close"> = {
    setWebhookUrl: (url) => {
      webhookUrl = url;
    },
    completeCheckout: async (reference, { reusable = true, channel = "card" } = {}) => {
      const { store, tx } = findTransaction(reference);
      pay(store, tx, reusable, channel);
      return after(tx);
    },
    setCard: (codeOrEmail, behaviour) => {
      let found = false;
      for (const store of stores.values())
        for (const [authorizationCode, card] of store.cards)
          if (authorizationCode === codeOrEmail || card.email.toLowerCase() === codeOrEmail.toLowerCase()) {
            card.behaviour = behaviour;
            found = true;
          }
      if (!found) throw new Error("The simulator has no such card");
    },
    settle: async (reference, paid) => {
      const { store, tx } = findTransaction(reference);
      if (tx.status === "success" || tx.status === "failed" || tx.status === "reversed")
        throw new Error(`This payment is already ${tx.status}`);
      if (paid) succeed(store, tx);
      else Object.assign(tx, { status: "failed", gateway_response: "Declined" });
      return after(tx);
    },
    refund: async (reference, amount) => {
      const { store, tx } = findTransaction(reference);
      const refund = makeRefund(store, tx, amount, null);
      finishRefund(store, refund, "processed");
      return after(refund);
    },
    processRefunds: async (outcome = "processed") => {
      let done = 0;
      for (const store of stores.values())
        for (const refund of store.refunds)
          if (refund.status === "pending") {
            finishRefund(store, refund, outcome);
            done++;
          }
      return after(done);
    },
    openDispute: async (reference) => {
      const { store, tx } = findTransaction(reference);
      if (tx.status !== "success") throw new Error("Only a successful payment can be disputed");
      const dispute: PaystackSimDispute = {
        id: id(),
        status: "awaiting-merchant-feedback",
        resolution: null,
        transaction: tx.id,
        refund_amount: tx.amount,
        currency: tx.currency,
        createdAt: iso(),
        updatedAt: iso(),
        resolvedAt: null,
      };
      store.disputes.push(dispute);
      emit(store, "charge.dispute.create", viewDispute(store, dispute));
      return after(dispute);
    },
    closeDispute: async (reference, outcome) => {
      const { store, tx } = findTransaction(reference);
      const dispute = store.disputes.findLast((d) => d.transaction === tx.id && d.status !== "resolved");
      if (!dispute) throw new Error("This payment has no open dispute");
      Object.assign(dispute, {
        status: "resolved",
        resolution: outcome === "won" ? "declined" : "merchant-accepted",
        resolvedAt: iso(),
        updatedAt: iso(),
      });
      if (outcome === "lost") tx.status = "reversed";
      emit(store, "charge.dispute.resolve", viewDispute(store, dispute));
      return after(dispute);
    },
    advance: (to) => {
      if (Number.isNaN(to.getTime())) throw new Error("advance needs a valid date");
      clock.moveTo(to);
    },
    dropWebhooks: (count) => sender.dropNext(count),
    resendWebhook: async (eventId) => {
      for (const store of stores.values()) {
        const event = store.events.find((e) => e.id === eventId);
        if (!event) continue;
        deliver(store, event, true);
        return sender.flush();
      }
      throw new Error(`The simulator sent no message called ${eventId}`);
    },
    setDown: (isDown, extra = {}) => {
      down = isDown ? extra : null;
    },
    rateLimit: (count, retryAfterSeconds = 1) => {
      limited = { left: count, retryAfterSeconds };
    },
    flush: () => sender.flush(),
  };
  const readState = (): PaystackSimulatorState => ({
    accounts: [...stores.values()].map((s) => ({
      transactions: [...s.transactions.values()],
      refunds: s.refunds,
      disputes: s.disputes,
      events: s.events.map(({ id, event }) => ({ id, event })),
      cards: [...s.cards].map(([c, card]) => ({ code: c, email: card.email, behaviour: card.behaviour })),
    })),
    deliveries: sender.deliveries,
    down: down !== null,
    requests,
  });

  /* -------------------------------------------------------------------- api */

  const app = new Hono();
  const ok = (c: Context, message: string, data: unknown, extra: object = {}) =>
    c.json({ status: true, message, data, ...extra });

  type Input = Record<string, unknown>;
  const api = (
    path: string,
    run: (c: Context, store: Store, input: Input) => Response,
    method: "get" | "post" = "get",
  ) =>
    app[method](path, async (c) => {
      requests.push({ method: c.req.method, path: c.req.path });
      if (requests.length > 5000) requests.shift();
      if (down) {
        if (down.retryAfterSeconds !== undefined) c.header("retry-after", String(down.retryAfterSeconds));
        return c.json({ status: false, message: "Service temporarily unavailable" }, 503);
      }
      if (limited.left > 0) {
        limited.left--;
        c.header("retry-after", String(limited.retryAfterSeconds));
        return c.json({ status: false, message: "Too many requests" }, 429);
      }
      const key = /^Bearer (\S+)$/.exec(c.req.header("authorization") ?? "")?.[1] ?? "";
      if (opts.secretKeys ? !opts.secretKeys.includes(key) : !/^sk_(test|live)_\w+$/.test(key))
        return c.json(
          {
            status: false,
            message: "Invalid key",
            meta: { nextStep: "Ensure that you provide the correct authorization key for the request" },
            type: "validation_error",
            code: "invalid_Key",
          },
          401,
        );
      let store = stores.get(key);
      if (!store) {
        store = new Store(key);
        stores.set(key, store);
      }
      try {
        const input = method === "post" ? ((await c.req.json().catch(() => ({}))) as Input) : {};
        return run(c, store, input);
      } catch (err) {
        if (err instanceof Refused)
          return c.json(
            { status: false, message: err.message, type: "validation_error", code: err.code },
            err.status as 400,
          );
        return c.json({ status: false, message: "The simulator broke" }, 500);
      }
    });

  const amountOf = (input: Input) => {
    const amount = Number(input.amount);
    if (!Number.isInteger(amount) || amount <= 0)
      throw new Refused(400, "Invalid Amount Sent", "invalid_amount");
    return amount;
  };
  const emailOf = (input: Input) => {
    if (typeof input.email !== "string" || !input.email)
      throw new Refused(400, "Email Address is required", "missing_params");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email))
      throw new Refused(400, "Invalid Email Address Passed", "invalid_email_address");
    return input.email;
  };
  const currencyOf = (input: Input) => {
    const currency = typeof input.currency === "string" ? input.currency : (opts.currency ?? "NGN");
    if (!CURRENCIES.has(currency))
      throw new Refused(403, "Currency not supported by merchant", "unsupported_currency");
    return currency;
  };
  const textOf = (v: unknown) => (typeof v === "string" ? v : undefined);

  /** Newest first. `use_cursor` gives `next`; otherwise pages are numbered. */
  const listed = <T extends { id: number }>(
    c: Context,
    message: string,
    oldestFirst: T[],
    show: (row: T) => unknown,
  ) => {
    const rows = [...oldestFirst].reverse();
    const perPage = Math.min(100, Math.max(1, Number(c.req.query("perPage") ?? 50)));
    if (c.req.query("use_cursor") === "true") {
      const after = Number(Buffer.from(c.req.query("next") ?? "", "base64").toString() || 0);
      const start = after ? rows.findIndex((r) => r.id === after) + 1 : 0;
      const data = rows.slice(start, start + perPage);
      const more = start + perPage < rows.length;
      return ok(c, message, data.map(show), {
        meta: {
          next: more ? Buffer.from(String(data.at(-1)!.id)).toString("base64") : null,
          previous: null,
          perPage,
        },
      });
    }
    const page = Math.max(1, Number(c.req.query("page") ?? 1));
    return ok(c, message, rows.slice((page - 1) * perPage, page * perPage).map(show), {
      meta: {
        total: rows.length,
        skipped: (page - 1) * perPage,
        perPage,
        page,
        pageCount: Math.ceil(rows.length / perPage),
      },
    });
  };
  const since = (c: Context) => {
    const from = c.req.query("from");
    return (createdAt: string) => !from || Date.parse(createdAt) >= Date.parse(from);
  };

  api("/balance", (c) => ok(c, "Balances retrieved", [{ currency: opts.currency ?? "NGN", balance: 0 }]));
  api(
    "/transaction/initialize",
    (c, store, input) => {
      const channels = Array.isArray(input.channels)
        ? input.channels.filter((x): x is string => typeof x === "string")
        : null;
      const tx = newTransaction(store, {
        email: emailOf(input),
        amount: amountOf(input),
        currency: currencyOf(input),
        reference: textOf(input.reference),
        metadata: input.metadata,
        channel: "card",
      });
      const cancel = (input.metadata as { cancel_action?: unknown } | undefined)?.cancel_action;
      const accessCode = randomBytes(8).toString("hex");
      store.checkouts.set(accessCode, {
        accessCode,
        tx,
        channels,
        callbackUrl: textOf(input.callback_url) ?? "",
        cancelUrl: textOf(cancel) ?? "",
      });
      return ok(c, "Authorization URL created", {
        authorization_url: `${publicUrl()}/pay/${accessCode}`,
        access_code: accessCode,
        reference: tx.reference,
      });
    },
    "post",
  );
  api("/transaction/verify/:reference", (c, store) =>
    ok(c, "Verification successful", view(byReference(store, c.req.param("reference") ?? ""))),
  );
  api(
    "/transaction/charge_authorization",
    (c, store, input) => {
      const [email, amount, currency] = [emailOf(input), amountOf(input), currencyOf(input)];
      const authorizationCode = textOf(input.authorization_code) ?? "";
      const card = store.cards.get(authorizationCode);
      if (!card) throw new Refused(400, "Invalid authorization code", "invalid_authorization_code");
      if (!card.reusable)
        throw new Refused(400, "Authorization code is not reusable", "authorization_not_reusable");
      if (card.email.toLowerCase() !== email.toLowerCase())
        throw new Refused(400, "Email does not match Authorization code. Please confirm.", "email_mismatch");
      const tx = newTransaction(store, {
        email,
        amount,
        currency,
        reference: textOf(input.reference),
        metadata: input.metadata,
        channel: "card",
      });
      tx.authorization = authorizationOf(authorizationCode, true, "card");
      if (card.behaviour === "paused") {
        const accessCode = randomBytes(8).toString("hex");
        store.checkouts.set(accessCode, {
          accessCode,
          tx,
          channels: ["card"],
          callbackUrl: "",
          cancelUrl: "",
        });
        return ok(c, "Please, redirect your customer to the authorization url provided", {
          authorization_url: `${publicUrl()}/pay/${accessCode}`,
          reference: tx.reference,
          access_code: accessCode,
          paused: true,
        });
      }
      if (card.behaviour === "succeeds") succeed(store, tx);
      else if (card.behaviour === "fails")
        Object.assign(tx, { status: "failed", gateway_response: "Insufficient Funds" });
      else Object.assign(tx, { status: card.behaviour, gateway_response: "" });
      return ok(c, "Charge attempted", view(tx));
    },
    "post",
  );
  api("/transaction", (c, store) => {
    const [status, customer, fresh] = [c.req.query("status"), c.req.query("customer_code"), since(c)];
    return listed(
      c,
      "Transactions retrieved",
      [...store.transactions.values()].filter(
        (t) =>
          (!status || t.status === status) &&
          (!customer || t.customer.customer_code === customer) &&
          fresh(t.created_at),
      ),
      view,
    );
  });
  api("/transaction/:id", (c, store) =>
    ok(c, "Transaction retrieved", view(byId(store, Number(c.req.param("id"))))),
  );
  api("/customer/:code", (c, store) => {
    const wanted = (c.req.param("code") ?? "").toLowerCase();
    const customer = [...store.customers.values()].find(
      (x) => x.customer_code.toLowerCase() === wanted || x.email.toLowerCase() === wanted,
    );
    if (!customer) throw new Refused(404, "Customer not found", "customer_not_found");
    return ok(c, "Customer retrieved", customer);
  });
  api(
    "/refund",
    (c, store, input) => {
      const wanted = String(input.transaction ?? "");
      const tx = store.transactions.get(wanted) ?? byId(store, Number(wanted));
      const reference = textOf(input.reference) ?? null;
      if (reference && !/^[\w-]{8,64}$/.test(reference))
        throw new Refused(400, "Invalid refund reference", "invalid_reference");
      if (reference && store.refunds.some((r) => r.reference === reference))
        throw new Refused(409, `A refund with reference ${reference} already exists`, "duplicate_refund");
      const refund = makeRefund(
        store,
        tx,
        input.amount === undefined ? undefined : amountOf(input),
        reference,
      );
      return ok(c, "Refund has been queued for processing", { ...refund, transaction: view(tx) });
    },
    "post",
  );
  api("/refund", (c, store) => {
    const [reference, fresh] = [c.req.query("reference"), since(c)];
    return listed(
      c,
      "Refunds retrieved",
      store.refunds.filter((r) => (!reference || r.reference === reference) && fresh(r.createdAt)),
      (r) => r,
    );
  });
  api("/dispute", (c, store) => {
    const fresh = since(c);
    return listed(
      c,
      "Disputes retrieved",
      store.disputes.filter((d) => fresh(d.createdAt)),
      (d) => viewDispute(store, d),
    );
  });
  api("/dispute/:id", (c, store) => {
    const dispute = store.disputes.find((d) => d.id === Number(c.req.param("id")));
    if (!dispute) throw new Refused(404, "Dispute not found", "dispute_not_found");
    return ok(c, "Dispute retrieved", viewDispute(store, dispute));
  });

  /* ------------------------------------------------------------------ pages */

  const checkoutOf = (accessCode: string) => {
    for (const store of stores.values()) {
      const checkout = store.checkouts.get(accessCode);
      if (checkout) return { store, checkout };
    }
    return null;
  };
  const show = ({ tx, accessCode, channels }: Checkout, error?: string) => {
    const paused = Object.keys(tx.authorization).length > 0;
    const fields = (tx.metadata as { custom_fields?: { value?: unknown }[] } | null)?.custom_fields;
    const label = textOf(fields?.[0]?.value);
    return checkoutPage({
      service: "Paystack",
      title: paused ? "Your bank wants you to approve this payment" : (label ?? "Payment"),
      amount: money(tx.amount, tx.currency),
      detail: tx.customer.email,
      email: null,
      error,
      action: `/pay/${accessCode}`,
      buttons: [
        { value: "pay", label: paused ? "Approve and pay" : "Pay", testId: "pay" },
        ...(channels && !channels.includes("bank_transfer")
          ? []
          : [{ value: "transfer", label: "Pay by bank transfer", testId: "pay-transfer", quiet: true }]),
        { value: "decline", label: "Card declined", testId: "decline", quiet: true },
        { value: "cancel", label: "Cancel", testId: "cancel", quiet: true },
      ],
    });
  };
  const gone = (c: Context, text: string, status: 404 | 410 | 503) =>
    c.html(messagePage("Paystack", "Not available", text), status);

  app.get("/pay/:code", (c) => {
    if (down) return gone(c, "Paystack is down right now. Try again later.", 503);
    const found = checkoutOf(c.req.param("code"));
    if (!found) return gone(c, "There is no such payment.", 404);
    return found.checkout.tx.status === "abandoned"
      ? c.html(show(found.checkout))
      : gone(c, "This payment is already finished.", 410);
  });
  app.post("/pay/:code", async (c) => {
    if (down) return gone(c, "Paystack is down right now. Try again later.", 503);
    const found = checkoutOf(c.req.param("code"));
    if (!found) return gone(c, "There is no such payment.", 404);
    const { store, checkout } = found;
    const action = (await c.req.parseBody()).action;
    if (action === "cancel")
      return checkout.cancelUrl
        ? c.redirect(checkout.cancelUrl, 303)
        : c.html(messagePage("Paystack", "Cancelled", "You can close this page."));
    if (checkout.tx.status !== "abandoned") return gone(c, "This payment is already finished.", 410);
    if (action !== "pay" && action !== "transfer") return c.html(show(checkout, "Your card was declined."));
    if (Object.keys(checkout.tx.authorization).length > 0) succeed(store, checkout.tx);
    else pay(store, checkout.tx, true, action === "pay" ? "card" : "bank_transfer");
    if (!checkout.callbackUrl)
      return c.html(messagePage("Paystack", "Paid", "Thank you. You can close this page."));
    const back = new URL(checkout.callbackUrl);
    back.searchParams.set("trxref", checkout.tx.reference);
    back.searchParams.set("reference", checkout.tx.reference);
    return c.redirect(back.toString(), 303);
  });

  /* ---------------------------------------------------------- json controls */

  const need = (b: Input, k: string) => {
    const v = textOf(b[k]);
    if (!v) throw new Error(`"${k}" is needed`);
    return v;
  };
  const number = (b: Input, k: string) => (typeof b[k] === "number" ? b[k] : undefined);
  mountControls(
    app,
    {
      "webhook-url": (b) => controls.setWebhookUrl(textOf(b.url)),
      "complete-checkout": (b) =>
        controls.completeCheckout(need(b, "reference"), {
          reusable: b.reusable !== false,
          channel: textOf(b.channel),
        }),
      card: (b) => {
        const card = b.card;
        if (
          card !== "succeeds" &&
          card !== "fails" &&
          card !== "paused" &&
          card !== "pending" &&
          card !== "send_otp"
        )
          throw new Error('A card is "succeeds", "fails", "paused", "pending" or "send_otp"');
        controls.setCard(need(b, "customer"), card);
      },
      settle: (b) => controls.settle(need(b, "reference"), b.paid !== false),
      refund: (b) => controls.refund(need(b, "reference"), number(b, "amount")),
      "process-refunds": (b) => controls.processRefunds(b.outcome === "failed" ? "failed" : "processed"),
      "open-dispute": (b) => controls.openDispute(need(b, "reference")),
      "close-dispute": (b) =>
        controls.closeDispute(need(b, "reference"), b.outcome === "lost" ? "lost" : "won"),
      advance: (b) => controls.advance(new Date(need(b, "to"))),
      "drop-webhooks": (b) => controls.dropWebhooks(number(b, "count") ?? 1),
      "resend-webhook": (b) => controls.resendWebhook(need(b, "event")),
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
