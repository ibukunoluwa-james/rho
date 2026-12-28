import { createHash } from "node:crypto";
import { currencyExponent, PermanentError, TemporaryError } from "@rho/core";
import Stripe from "stripe";
import { parseRetryAfter, redact } from "./http.ts";

export interface StripeClientOptions {
  secretKey: string;
  /** Only for the simulator. Leave out to use the real Stripe. */
  apiBase?: string;
  timeoutMs?: number;
}

/**
 * Retries are left to our own queue, which waits longer than the library would and does not hold up
 * a web request.
 */
export function createStripeClient(opts: StripeClientOptions): Stripe {
  const common = { timeout: opts.timeoutMs ?? 10_000, maxNetworkRetries: 0, telemetry: false };
  if (!opts.apiBase) return new Stripe(opts.secretKey, common);
  const base = new URL(opts.apiBase);
  const protocol = base.protocol === "http:" ? "http" : "https";
  return new Stripe(opts.secretKey, {
    ...common,
    protocol,
    host: base.hostname,
    port: base.port || (protocol === "http" ? 80 : 443),
  });
}

const FRIENDLY: Record<string, string> = {
  account_invalid: "This Stripe account is no longer connected. Connect it again in Settings.",
  amount_too_large: "This price is above the highest amount Stripe accepts.",
  amount_too_small: "This price is below the lowest amount Stripe accepts in this currency.",
  charge_disputed: "This payment is being disputed, so it cannot be refunded.",
  email_invalid: "That email address does not look right. Check it and try again.",
  resource_missing: "Stripe could not find this record. It may have been deleted there.",
};

/** Stripe's own wording, without the request number the library puts in front. */
export function messageOf(err: Error): string {
  return err.message.replace(/^\[req_\w+\]\s*/, "").trim();
}

/** Turns a Stripe library error into ours. Never passes on headers, keys or email addresses. */
export function toRhoError(err: unknown): unknown {
  if (!(err instanceof Stripe.errors.StripeError)) return err;
  const status = err.statusCode;
  const facts = [err.type, err.code, status, err.requestId].filter(Boolean).join(", ");
  if (
    err instanceof Stripe.errors.StripeConnectionError ||
    err instanceof Stripe.errors.StripeRateLimitError ||
    err instanceof Stripe.errors.StripeAPIError ||
    status === 409 ||
    status === 429 ||
    (status !== undefined && status >= 500)
  ) {
    return new TemporaryError(`Stripe did not answer properly (${facts})`, {
      retryAfterSeconds: parseRetryAfter(err.headers?.["retry-after"]),
    });
  }
  const cause = new Error(redact(`${facts}: ${messageOf(err)}`));
  if (err instanceof Stripe.errors.StripeAuthenticationError)
    return new PermanentError("stripe_key_invalid", "Stripe did not accept our key.", { cause });
  if (err.code === "account_invalid" || err instanceof Stripe.errors.StripePermissionError)
    return new PermanentError("stripe_account_disconnected", FRIENDLY.account_invalid!, { cause });
  const code = err.code ?? "invalid_request";
  const message =
    FRIENDLY[code] ??
    (err instanceof Stripe.errors.StripeCardError
      ? messageOf(err)
      : `Stripe did not accept this request${err.param ? ` (${err.param})` : ""}.`);
  return new PermanentError(`stripe_${code}`, redact(message), { cause });
}

/** Runs a Stripe call and converts whatever it throws. */
export async function guard<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    throw toRhoError(err);
  }
}

export function isMissing(err: unknown): boolean {
  return err instanceof Stripe.errors.StripeError && err.code === "resource_missing";
}

/** Like `guard`, but gives null when the object does not exist. */
export async function guardOrNull<T>(call: () => Promise<T>): Promise<T | null> {
  try {
    return await call();
  } catch (err) {
    if (isMissing(err)) return null;
    throw toRhoError(err);
  }
}

/** Stripe still wants Ugandan shillings times 100, although the currency has no smaller unit. */
function stripeFactor(currency: string): number {
  return currency.toUpperCase() === "UGX" ? 100 : 1;
}

export function toStripeAmount(amountMinor: number, currency: string): number {
  const amount = amountMinor * stripeFactor(currency);
  if (!Number.isSafeInteger(amount) || amount <= 0)
    throw new PermanentError("invalid_amount", "The price has to be more than zero.");
  if (currencyExponent(currency) === 3 && amount % 10 !== 0)
    throw new PermanentError(
      "invalid_amount",
      `Stripe needs prices in ${currency.toUpperCase()} to end in 0, for example 1.250.`,
    );
  return amount;
}

export function fromStripeAmount(amount: number, currency: string): number {
  return Math.round(amount / stripeFactor(currency));
}

export function idOf(ref: string | { id: string } | null | undefined): string | undefined {
  return typeof ref === "string" ? ref : (ref?.id ?? undefined);
}

export function fromUnix(seconds: number): Date {
  return new Date(seconds * 1000);
}

export function shortHash(...parts: (string | number | null | undefined)[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);
}

/** The parts of a stored Stripe message we use. Everything else is read again from Stripe. */
export interface StripeEventRef {
  id: string;
  type: string;
  created: number;
  objectId: string;
}

export function readEventRef(payload: unknown): StripeEventRef | null {
  if (typeof payload !== "object" || payload === null) return null;
  const e = payload as {
    id?: unknown;
    type?: unknown;
    created?: unknown;
    data?: { object?: { id?: unknown } };
  };
  const objectId = e.data?.object?.id;
  if (typeof e.id !== "string" || typeof e.type !== "string" || typeof e.created !== "number") return null;
  return typeof objectId === "string" ? { id: e.id, type: e.type, created: e.created, objectId } : null;
}
