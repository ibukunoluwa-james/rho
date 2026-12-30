/** The parts of Stripe's objects that the simulator keeps. Names and shapes follow API 2026-12-16. */

export type Metadata = Record<string, string>;
export type CardBehaviour = "succeeds" | "fails" | "requires_action" | "processing";

export interface SimAccount {
  id: string;
  object: "account";
  type: "standard";
  email: string | null;
  country: string;
  default_currency: string;
  charges_enabled: boolean;
  payouts_enabled: boolean;
  details_submitted: boolean;
  metadata: Metadata;
  requirements: {
    alternatives: [];
    current_deadline: number | null;
    currently_due: string[];
    disabled_reason: string | null;
    errors: [];
    eventually_due: string[];
    past_due: string[];
    pending_verification: string[];
  };
}
export interface SimCustomer {
  id: string;
  object: "customer";
  email: string | null;
  created: number;
  metadata: Metadata;
}
export interface SimProduct {
  id: string;
  object: "product";
  name: string;
  description: string | null;
  active: boolean;
  created: number;
  metadata: Metadata;
}
export interface SimPrice {
  id: string;
  object: "price";
  active: boolean;
  created: number;
  currency: string;
  product: string;
  type: "recurring" | "one_time";
  unit_amount: number;
  recurring: { interval: string; interval_count: number; usage_type: "licensed" } | null;
  metadata: Metadata;
}
export interface SimSession {
  id: string;
  object: "checkout.session";
  created: number;
  expires_at: number;
  mode: "payment" | "subscription";
  status: "open" | "complete" | "expired";
  payment_status: "paid" | "unpaid" | "no_payment_required";
  amount_total: number;
  currency: string;
  client_reference_id: string | null;
  customer: string | null;
  customer_creation: string | null;
  customer_email: string | null;
  customer_details: { email: string | null } | null;
  payment_intent: string | null;
  subscription: string | null;
  invoice: string | null;
  metadata: Metadata;
  success_url: string;
  cancel_url: string | null;
  url: string | null;
}
export interface SimSubscription {
  id: string;
  object: "subscription";
  status: "active" | "trialing" | "past_due" | "canceled" | "incomplete" | "incomplete_expired";
  trial_end: number | null;
  customer: string;
  currency: string;
  created: number;
  start_date: number;
  billing_cycle_anchor: number;
  cancel_at: number | null;
  cancel_at_period_end: boolean;
  canceled_at: number | null;
  ended_at: number | null;
  collection_method: "charge_automatically";
  latest_invoice: string | null;
  metadata: Metadata;
  items: {
    object: "list";
    has_more: false;
    url: string;
    data: {
      id: string;
      object: "subscription_item";
      current_period_start: number;
      current_period_end: number;
      price: SimPrice;
      quantity: number;
      subscription: string;
    }[];
  };
}
export interface SimInvoicePayment {
  id: string;
  object: "invoice_payment";
  invoice: string;
  is_default: boolean;
  status: "open" | "paid" | "canceled";
  amount_paid: number | null;
  amount_requested: number;
  created: number;
  currency: string;
  payment: { type: "payment_intent"; payment_intent: string };
}
export interface SimInvoice {
  id: string;
  object: "invoice";
  status: "draft" | "open" | "paid" | "void" | "uncollectible";
  billing_reason: string;
  amount_due: number;
  amount_paid: number;
  amount_remaining: number;
  attempt_count: number;
  attempted: boolean;
  auto_advance: boolean;
  created: number;
  currency: string;
  customer: string;
  hosted_invoice_url: string | null;
  lines: { object: "list"; has_more: false; url: string; data: Record<string, unknown>[] };
  metadata: Metadata;
  parent: {
    type: "subscription_details";
    quote_details: null;
    subscription_details: { metadata: Metadata; subscription: string };
  };
  status_transitions: {
    finalized_at: number | null;
    marked_uncollectible_at: number | null;
    paid_at: number | null;
    voided_at: number | null;
  };
}
export interface SimPaymentIntent {
  id: string;
  object: "payment_intent";
  amount: number;
  amount_received: number;
  created: number;
  currency: string;
  customer: string | null;
  last_payment_error: { type: "card_error"; code: string; decline_code?: string; message: string } | null;
  latest_charge: string | null;
  metadata: Metadata;
  status: "succeeded" | "processing" | "requires_payment_method" | "requires_action" | "canceled";
}
export interface SimCharge {
  id: string;
  object: "charge";
  amount: number;
  amount_captured: number;
  amount_refunded: number;
  created: number;
  currency: string;
  customer: string | null;
  disputed: boolean;
  metadata: Metadata;
  paid: boolean;
  payment_intent: string;
  refunded: boolean;
  status: "succeeded" | "failed" | "pending";
}
export interface SimRefund {
  id: string;
  object: "refund";
  amount: number;
  charge: string;
  created: number;
  currency: string;
  payment_intent: string;
  status: "succeeded";
}
export interface SimDispute {
  id: string;
  object: "dispute";
  amount: number;
  charge: string;
  created: number;
  currency: string;
  payment_intent: string;
  reason: string;
  status: "needs_response" | "warning_needs_response" | "warning_closed" | "won" | "lost";
}
export interface SimEvent {
  id: string;
  object: "event";
  account?: string;
  api_version: string;
  created: number;
  data: { object: Record<string, unknown> };
  livemode: false;
  pending_webhooks: number;
  request: null;
  type: string;
}

/** Everything one Stripe account holds. Accounts cannot see each other's objects. */
export class AccountStore {
  readonly customers = new Map<string, SimCustomer>();
  readonly products = new Map<string, SimProduct>();
  readonly prices = new Map<string, SimPrice>();
  readonly sessions = new Map<string, SimSession>();
  readonly subscriptions = new Map<string, SimSubscription>();
  readonly invoices = new Map<string, SimInvoice>();
  readonly invoicePayments = new Map<string, SimInvoicePayment>();
  readonly paymentIntents = new Map<string, SimPaymentIntent>();
  readonly charges = new Map<string, SimCharge>();
  readonly refunds = new Map<string, SimRefund>();
  readonly disputes = new Map<string, SimDispute>();
  readonly events = new Map<string, SimEvent>();
  /** How each customer's saved card behaves. */
  readonly cards = new Map<string, CardBehaviour>();
  /** Null for our own platform account. */
  readonly accountId: string | null;
  constructor(accountId: string | null) {
    this.accountId = accountId;
  }
}

export class StripeSimError extends Error {
  readonly status: number;
  readonly body: Record<string, unknown>;
  constructor(
    status: number,
    body: { type: string; message: string; code?: string; param?: string; [k: string]: unknown },
  ) {
    super(body.message);
    this.status = status;
    this.body = body;
  }
}

export function invalid(
  message: string,
  extra: { code?: string; param?: string } = {},
  status = 400,
): StripeSimError {
  return new StripeSimError(status, { type: "invalid_request_error", message, ...extra });
}

export function must<T>(map: Map<string, T>, id: string, noun: string, param = "id"): T {
  const found = map.get(id);
  if (!found) throw invalid(`No such ${noun}: '${id}'`, { code: "resource_missing", param }, 404);
  return found;
}

/* --------------------------------------------------------------- parameters */

export type Params = { [key: string]: string | Params | (string | Params)[] | undefined };

/** Reads Stripe's `a[b][0][c]=d` form encoding. */
export function parseForm(text: string): Params {
  const root: Record<string, unknown> = {};
  for (const [key, value] of new URLSearchParams(text)) {
    const path = key.split(/\[|\]\[|\]/).filter((p, i) => i === 0 || p !== "");
    if (path.some((p) => p === "__proto__" || p === "constructor")) continue;
    if (key.endsWith("[]")) path.push(`${Object.keys(dig(root, path) ?? {}).length}`);
    let node = root;
    for (const part of path.slice(0, -1)) {
      if (typeof node[part] !== "object" || node[part] === null) node[part] = {};
      node = node[part] as Record<string, unknown>;
    }
    node[path.at(-1)!] = value;
  }
  return listify(root) as Params;
}

function dig(node: unknown, path: string[]): object | undefined {
  let at = node;
  for (const p of path)
    at = typeof at === "object" && at !== null ? (at as Record<string, unknown>)[p] : undefined;
  return typeof at === "object" && at !== null ? at : undefined;
}

function listify(node: unknown): unknown {
  if (typeof node !== "object" || node === null) return node;
  const entries = Object.entries(node).map(([k, v]) => [k, listify(v)] as const);
  if (entries.length > 0 && entries.every(([k]) => /^\d+$/.test(k))) return entries.map(([, v]) => v);
  return Object.fromEntries(entries);
}

export function str(p: Params, key: string): string | undefined {
  const v = p[key];
  return typeof v === "string" && v !== "" ? v : undefined;
}
export function obj(p: Params, key: string): Params {
  const v = p[key];
  return typeof v === "object" && !Array.isArray(v) ? v : {};
}
export function list(p: Params, key: string): (string | Params)[] {
  const v = p[key];
  return Array.isArray(v) ? v : [];
}
export function meta(p: Params, key = "metadata"): Metadata {
  return Object.fromEntries(
    Object.entries(obj(p, key)).filter((e): e is [string, string] => typeof e[1] === "string"),
  );
}
