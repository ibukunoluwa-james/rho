import { newId, type StripeEngine } from "./stripe-engine.ts";
import {
  type AccountStore,
  invalid,
  list,
  meta,
  must,
  obj,
  type Params,
  type SimSession,
  StripeSimError,
  str,
} from "./stripe-objects.ts";

export interface ApiRequest {
  method: string;
  /** Without the leading `/v1`. */
  path: string;
  params: Params;
  store: AccountStore;
}
type Handler = (ctx: ApiRequest & { id: string }) => object;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The `/v1` addresses our adapters use, with Stripe's own checks on what may be sent. */
export function createApi(engine: StripeEngine, publicUrl: () => string): (req: ApiRequest) => object {
  const now = () => engine.clock.unix();
  const routes: [string, RegExp, Handler][] = [];
  const on = (method: string, pattern: string, handler: Handler) =>
    routes.push([method, new RegExp(`^${pattern.replace(":id", "([^/]+)")}$`), handler]);

  /* accounts */
  on("POST", "/accounts", ({ params }) => {
    const country = str(params, "country");
    if (country && !/^[A-Z]{2}$/.test(country))
      throw invalid(`Country '${country}' is unknown.`, { param: "country", code: "country_unsupported" });
    return engine.addAccount({
      email: str(params, "email") ?? null,
      country,
      enabled: false,
      metadata: meta(params),
    });
  });
  on("GET", "/accounts/:id", ({ id }) => {
    const account = engine.accounts.get(id);
    if (!account) throw noAccess(id);
    return account;
  });
  on("POST", "/account_links", ({ params }) => {
    const account = must(engine.accounts, str(params, "account") ?? "", "account", "account");
    if (!str(params, "return_url") || !str(params, "refresh_url"))
      throw invalid("Missing required param: return_url.", {
        param: "return_url",
        code: "parameter_missing",
      });
    const query = new URLSearchParams({ return_url: str(params, "return_url")! });
    return {
      object: "account_link",
      created: now(),
      expires_at: now() + 300,
      url: `${publicUrl()}/onboarding/${account.id}?${query}`,
    };
  });

  /* products and prices */
  on("POST", "/products", ({ params, store }) => {
    const name = str(params, "name");
    if (!name) throw missing("name");
    const id = newId("prod");
    const product = {
      id,
      object: "product" as const,
      name,
      description: str(params, "description") ?? null,
      active: true,
      created: now(),
      metadata: meta(params),
    };
    store.products.set(id, product);
    return product;
  });
  on("GET", "/products/:id", ({ id, store }) => must(store.products, id, "product"));
  on("POST", "/products/:id", ({ id, params, store }) => {
    const product = must(store.products, id, "product");
    if (str(params, "name")) product.name = str(params, "name")!;
    if ("description" in params) product.description = str(params, "description") ?? null;
    if ("active" in params) product.active = params.active === "true";
    return product;
  });
  on("POST", "/prices", ({ params, store }) => {
    const product = must(store.products, str(params, "product") ?? "", "product", "product");
    const currency = str(params, "currency");
    if (!currency) throw missing("currency");
    if (!/^[a-z]{3}$/.test(currency)) throw invalid(`Invalid currency: ${currency}.`, { param: "currency" });
    const amount = Number(str(params, "unit_amount"));
    if (!Number.isInteger(amount) || amount < 0)
      throw invalid("Invalid integer: unit_amount", {
        param: "unit_amount",
        code: "parameter_invalid_integer",
      });
    const recurring = obj(params, "recurring");
    const interval = str(recurring, "interval");
    if (interval && !["day", "week", "month", "year"].includes(interval))
      throw invalid("Invalid recurring[interval]", { param: "recurring[interval]" });
    const id = newId("price");
    const price = {
      id,
      object: "price" as const,
      active: true,
      created: now(),
      currency,
      product: product.id,
      type: interval ? ("recurring" as const) : ("one_time" as const),
      unit_amount: amount,
      recurring: interval
        ? {
            interval,
            interval_count: Number(str(recurring, "interval_count") ?? 1),
            usage_type: "licensed" as const,
          }
        : null,
      metadata: meta(params),
    };
    store.prices.set(id, price);
    return price;
  });
  on("GET", "/prices/:id", ({ id, store }) => must(store.prices, id, "price"));
  on("POST", "/prices/:id", ({ id, params, store }) => {
    const price = must(store.prices, id, "price");
    if ("active" in params) price.active = params.active === "true";
    return price;
  });

  /* checkout */
  on("POST", "/checkout/sessions", ({ params, store }) => {
    if ("payment_method_types" in params)
      throw invalid("Received unknown parameter: payment_method_types", {
        param: "payment_method_types",
        code: "parameter_unknown",
      });
    const mode = str(params, "mode");
    if (mode !== "payment" && mode !== "subscription") throw missing("mode");
    if (store.accountId && !engine.accounts.get(store.accountId)?.charges_enabled)
      throw invalid("Your account cannot currently make live charges.", { code: "account_not_ready" });
    if (mode === "payment" && "subscription_data" in params)
      throw invalid("You can not pass `subscription_data` in `payment` mode.", {
        param: "subscription_data",
      });
    if (mode === "subscription" && "payment_intent_data" in params)
      throw invalid("You can not pass `payment_intent_data` in `subscription` mode.", {
        param: "payment_intent_data",
      });
    if (mode === "subscription" && "customer_creation" in params)
      throw invalid("`customer_creation` can only be used in `payment` mode.", {
        param: "customer_creation",
      });
    const line = list(params, "line_items")[0];
    if (typeof line !== "object") throw missing("line_items");
    const price = must(store.prices, str(line, "price") ?? "", "price", "line_items[0][price]");
    if (!price.active)
      throw invalid("The price specified is inactive. This field only accepts active prices.", {
        param: "line_items[0][price]",
      });
    if ((mode === "subscription") !== (price.recurring !== null))
      throw invalid("The price does not fit the `mode`.", { param: "line_items[0][price]" });
    if (price.currency === "usd" && price.unit_amount < 50)
      throw invalid("The Checkout Session's total amount due must add up to at least $0.50 usd", {
        code: "amount_too_small",
      });
    const customer = str(params, "customer");
    const email = str(params, "customer_email");
    if (customer && email)
      throw invalid("You may only specify one of these parameters: customer, customer_email.", {
        param: "customer_email",
      });
    if (customer) must(store.customers, customer, "customer", "customer");
    if (email && !EMAIL.test(email))
      throw invalid(`Invalid email address: ${email}`, { param: "customer_email", code: "email_invalid" });
    const success = str(params, "success_url");
    if (!success) throw missing("success_url");
    const id = newId("cs_test");
    const session: SimSession = {
      id,
      object: "checkout.session",
      created: now(),
      expires_at: now() + 86_400,
      mode,
      status: "open",
      payment_status: "unpaid",
      amount_total: price.unit_amount * Number(str(line, "quantity") ?? 1),
      currency: price.currency,
      client_reference_id: str(params, "client_reference_id") ?? null,
      customer: customer ?? null,
      customer_creation: mode === "payment" ? (str(params, "customer_creation") ?? "if_required") : null,
      customer_email: email ?? null,
      customer_details: null,
      payment_intent: null,
      subscription: null,
      invoice: null,
      metadata: meta(params),
      success_url: success,
      cancel_url: str(params, "cancel_url") ?? null,
      url: `${publicUrl()}/pay/${id}`,
    };
    store.sessions.set(id, session);
    engine.rememberPlan(id, {
      price,
      subscriptionMetadata: meta(obj(params, "subscription_data")),
      intentMetadata: meta(obj(params, "payment_intent_data")),
    });
    return session;
  });
  on("GET", "/checkout/sessions", ({ params, store }) => {
    const customer = str(params, "customer");
    const email = str(obj(params, "customer_details"), "email");
    const status = str(params, "status");
    return page(
      "/v1/checkout/sessions",
      params,
      [...store.sessions.values()].filter(
        (s) =>
          (!customer || s.customer === customer) &&
          (!email || s.customer_details?.email === email) &&
          (!status || s.status === status),
      ),
    );
  });
  on("GET", "/checkout/sessions/:id", ({ id, store }) => must(store.sessions, id, "checkout.session"));
  on("POST", "/checkout/sessions/:id/expire", ({ id, store }) => {
    const session = must(store.sessions, id, "checkout.session");
    if (session.status !== "open")
      throw invalid('Only Checkout Sessions with a status in ["open"] can be expired.');
    session.status = "expired";
    session.url = null;
    engine.event(store, "checkout.session.expired", session);
    return session;
  });
  on("GET", "/customers/:id", ({ id, store }) => must(store.customers, id, "customer"));

  /* subscriptions */
  on("GET", "/subscriptions/:id", ({ id, store }) => must(store.subscriptions, id, "subscription"));
  on("GET", "/subscriptions", ({ params, store }) => {
    const customer = str(params, "customer");
    const status = str(params, "status");
    return page(
      "/v1/subscriptions",
      params,
      [...store.subscriptions.values()].filter(
        (s) =>
          (!customer || s.customer === customer) &&
          (status === "all" || (status ? s.status === status : s.status !== "canceled")),
      ),
    );
  });
  on("POST", "/subscriptions/:id", ({ id, params, store }) => {
    if ("cancel_at" in params && "cancel_at_period_end" in params)
      throw invalid("You may only specify one of these parameters: cancel_at, cancel_at_period_end.");
    return engine.updateSubscription(store, must(store.subscriptions, id, "subscription"), {
      ...(str(params, "trial_end") ? { trialEnd: Number(params.trial_end) } : {}),
      ...("cancel_at_period_end" in params
        ? { cancelAtPeriodEnd: params.cancel_at_period_end === "true" }
        : {}),
      ...("cancel_at" in params
        ? { cancelAt: str(params, "cancel_at") ? Number(params.cancel_at) : null }
        : {}),
      ...("metadata" in params ? { metadata: meta(params) } : {}),
    });
  });
  on("DELETE", "/subscriptions/:id", ({ id, store }) =>
    engine.cancel(store, must(store.subscriptions, id, "subscription")),
  );

  /* invoices */
  on("GET", "/invoices", ({ params, store }) => {
    const [subscription, customer, status] = [
      str(params, "subscription"),
      str(params, "customer"),
      str(params, "status"),
    ];
    return page(
      "/v1/invoices",
      params,
      [...store.invoices.values()].filter(
        (i) =>
          (!subscription || i.parent.subscription_details.subscription === subscription) &&
          (!customer || i.customer === customer) &&
          (!status || i.status === status),
      ),
    );
  });
  on("GET", "/invoices/:id", ({ id, store }) => must(store.invoices, id, "invoice"));
  on("POST", "/invoices/:id/pay", ({ id, store }) => engine.payInvoice(store, id));
  on("POST", "/invoices/:id/void", ({ id, store }) => engine.voidInvoice(store, id));
  on("POST", "/invoices/:id/mark_uncollectible", ({ id, store }) => engine.markUncollectible(store, id));

  /* payments */
  on("GET", "/payment_intents/:id", ({ id, store }) => must(store.paymentIntents, id, "payment_intent"));
  on("GET", "/charges/:id", ({ id, store }) => must(store.charges, id, "charge"));
  on("POST", "/refunds", ({ params, store }) =>
    engine.refund(store, {
      paymentIntent: str(params, "payment_intent"),
      charge: str(params, "charge"),
      amount: str(params, "amount") ? Number(params.amount) : undefined,
    }),
  );
  on("GET", "/refunds", ({ params, store }) => {
    const intent = str(params, "payment_intent");
    return page(
      "/v1/refunds",
      params,
      [...store.refunds.values()].filter((r) => !intent || r.payment_intent === intent),
    );
  });
  on("GET", "/disputes/:id", ({ id, store }) => must(store.disputes, id, "dispute"));
  on("GET", "/disputes", ({ params, store }) => {
    const intent = str(params, "payment_intent");
    return page(
      "/v1/disputes",
      params,
      [...store.disputes.values()].filter((d) => !intent || d.payment_intent === intent),
    );
  });

  /* events */
  on("GET", "/events", ({ params, store }) => {
    const types = list(params, "types");
    if (types.length > 20) throw invalid("You may only pass up to 20 types.", { param: "types" });
    const since = Math.max(Number(str(obj(params, "created"), "gte") ?? 0), now() - 30 * 86_400);
    return page(
      "/v1/events",
      params,
      [...store.events.values()].filter(
        (e) => e.created >= since && (types.length === 0 || types.includes(e.type)),
      ),
    );
  });
  on("GET", "/events/:id", ({ id, store }) => must(store.events, id, "event"));

  /* the page where creators manage what they pay us */
  on("POST", "/billing_portal/sessions", ({ params, store }) => {
    const customer = must(store.customers, str(params, "customer") ?? "", "customer", "customer");
    const back = str(params, "return_url") ?? "";
    return {
      id: newId("bps"),
      object: "billing_portal.session",
      created: now(),
      customer: customer.id,
      return_url: back,
      url: `${publicUrl()}/portal/${customer.id}?${new URLSearchParams({ return_url: back })}`,
    };
  });

  return (req) => {
    for (const [method, pattern, handler] of routes) {
      const match = method === req.method ? pattern.exec(req.path) : null;
      if (match)
        return render(
          engine,
          req.store,
          handler({ ...req, id: decodeURIComponent(match[1] ?? "") }),
          list(req.params, "expand"),
        );
    }
    throw invalid(`Unrecognized request URL (${req.method}: /v1${req.path}).`, {}, 404);
  };
}

export function noAccess(account: string): StripeSimError {
  return new StripeSimError(403, {
    type: "invalid_request_error",
    code: "account_invalid",
    message: `The provided key does not have access to account '${account}' (or that account does not exist). Application access may have been revoked.`,
  });
}

function missing(param: string): StripeSimError {
  return invalid(`Missing required param: ${param}.`, { param, code: "parameter_missing" });
}

/** Newest first, with Stripe's cursor paging. */
function page<T extends { id: string }>(url: string, params: Params, oldestFirst: T[]) {
  const all = oldestFirst.reverse();
  const limit = Math.min(100, Math.max(1, Number(str(params, "limit") ?? 10)));
  const after = str(params, "starting_after");
  const start = after ? all.findIndex((x) => x.id === after) + 1 : 0;
  return {
    object: "list" as const,
    url,
    has_more: start + limit < all.length,
    data: all.slice(start, start + limit),
  };
}

/** A copy for the reply, with `expand` applied. Like Stripe, it refuses unknown and too deep paths. */
function render(
  engine: StripeEngine,
  store: AccountStore,
  value: object,
  expand: (string | Params)[],
): object {
  const copy = structuredClone(value) as Record<string, unknown>;
  for (const path of expand) {
    if (typeof path !== "string") continue;
    const parts = path.split(".");
    if (parts.length > 4)
      throw invalid("You cannot expand more than 4 levels of a property.", { param: "expand" });
    apply(copy, parts);
  }
  return copy;

  function apply(node: Record<string, unknown>, [head, ...rest]: string[]): void {
    if (!head) return;
    if (head === "payments" && node.object === "invoice" && !node.payments)
      node.payments = {
        object: "list",
        has_more: false,
        url: "/v1/invoice_payments",
        data: structuredClone(engine.paymentsOf(store, String(node.id))),
      };
    if (!(head in node)) throw invalid(`This property cannot be expanded (${head}).`, { param: "expand" });
    const at = node[head];
    if (typeof at === "string") node[head] = find(at) ?? at;
    const next = node[head];
    if (Array.isArray(next)) for (const item of next) apply(item as Record<string, unknown>, rest);
    else if (typeof next === "object" && next !== null) apply(next as Record<string, unknown>, rest);
  }
  function find(id: string): object | undefined {
    for (const map of [
      store.charges,
      store.paymentIntents,
      store.customers,
      store.subscriptions,
      store.invoices,
      store.sessions,
    ]) {
      const found = map.get(id);
      if (found) return structuredClone(found);
    }
    return undefined;
  }
}
