import { currencyExponent, PermanentError, TemporaryError } from "@rho/core";
import { type JsonResponse, redact, requestJson } from "./http.ts";

/** The parts of Paystack's answers we rely on. Fields it sometimes leaves out are optional. */
export interface PaystackTransaction {
  id: number;
  /** `success`, `failed`, `abandoned`, `reversed`, `pending`, `ongoing`, `processing`, `queued`, `send_otp`… */
  status: string;
  reference: string;
  amount: number;
  currency: string;
  gateway_response?: string | null;
  message?: string | null;
  paid_at?: string | null;
  paidAt?: string | null;
  created_at?: string | null;
  createdAt?: string | null;
  transaction_date?: string | null;
  metadata?: unknown;
  customer?: { customer_code?: string | null; email?: string | null } | null;
  authorization?: { authorization_code?: string | null; reusable?: boolean | null } | null;
  /** Set when the bank wants the card holder to approve the charge. */
  paused?: boolean;
  authorization_url?: string | null;
}

export interface PaystackRefund {
  id: number;
  transaction: number | { id?: number; reference?: string };
  amount: number | string;
  currency?: string;
  status: string;
  refunded_at?: string | null;
  createdAt?: string | null;
  created_at?: string | null;
  updatedAt?: string | null;
  updated_at?: string | null;
}

export interface PaystackDispute {
  id: number;
  status: string;
  resolution?: string | null;
  transaction?: { id?: number; reference?: string; status?: string } | null;
  createdAt?: string | null;
  created_at?: string | null;
  updatedAt?: string | null;
  updated_at?: string | null;
  resolvedAt?: string | null;
}

/** Paystack said no. `message` is Paystack's own text and has been cleaned of keys and emails. */
export class PaystackRefusal extends PermanentError {
  override name = "PaystackRefusal";
  readonly status: number;
  readonly paystackMessage: string;
  constructor(status: number, message: string, code?: string) {
    const clean = redact(message).slice(0, 200) || "no reason given";
    super(
      `paystack_${code ?? "refused"}`,
      /currency not supported/i.test(clean)
        ? "This Paystack account cannot take payments in this currency."
        : `Paystack did not accept this request: ${clean}`,
    );
    this.status = status;
    this.paystackMessage = clean;
  }
}

export class PaystackApi {
  readonly #base: string;
  readonly #timeoutMs: number;
  readonly #now: () => Date;

  constructor(opts: { apiBase?: string; timeoutMs?: number; now?: () => Date }) {
    this.#base = (opts.apiBase ?? "https://api.paystack.co").replace(/\/+$/, "");
    this.#timeoutMs = opts.timeoutMs ?? 10_000;
    this.#now = opts.now ?? (() => new Date());
  }

  async get<T>(secret: string, path: string, query: Record<string, string> = {}): Promise<T> {
    return (await this.#call(secret, "GET", path, query)).data as T;
  }

  /** Null when Paystack does not know the record. It answers 400 for some unknown references. */
  async getOrNull<T>(secret: string, path: string): Promise<T | null> {
    try {
      return await this.get<T>(secret, path);
    } catch (err) {
      if (err instanceof PaystackRefusal && (err.status === 404 || /not found/i.test(err.paystackMessage)))
        return null;
      throw err;
    }
  }

  async post<T>(secret: string, path: string, json: Record<string, unknown>): Promise<T> {
    return (await this.#call(secret, "POST", path, {}, json)).data as T;
  }

  /** Every row, page by page. Understands both of Paystack's paging styles. */
  async *list<T>(
    secret: string,
    path: string,
    query: Record<string, string>,
    maxPages = 1000,
  ): AsyncGenerator<T> {
    const perPage = 100;
    let position: Record<string, string> = { page: "1" };
    for (let page = 1; page <= maxPages; page++) {
      const answer = await this.#call(secret, "GET", path, {
        ...query,
        perPage: String(perPage),
        ...position,
      });
      const rows = Array.isArray(answer.data) ? (answer.data as T[]) : [];
      yield* rows;
      const meta = answer.meta ?? {};
      if (rows.length === 0) return;
      if (typeof meta.next === "string" && meta.next && meta.next !== "null") position = { next: meta.next };
      else if (query.use_cursor && "next" in meta) return;
      else if (typeof meta.pageCount === "number" ? page < meta.pageCount : rows.length >= perPage)
        position = { page: String(page + 1) };
      else return;
    }
  }

  async #call(
    secret: string,
    method: "GET" | "POST",
    path: string,
    query: Record<string, string>,
    json?: Record<string, unknown>,
  ): Promise<{ data: unknown; meta?: Record<string, unknown> }> {
    const search = new URLSearchParams(query).toString();
    const res = await requestJson({
      service: "Paystack",
      method,
      url: `${this.#base}${path}${search ? `?${search}` : ""}`,
      headers: { authorization: `Bearer ${secret}` },
      json,
      timeoutMs: this.#timeoutMs,
      now: this.#now,
    });
    return readAnswer(res);
  }
}

function readAnswer(res: JsonResponse): { data: unknown; meta?: Record<string, unknown> } {
  const body = (typeof res.body === "object" && res.body !== null ? res.body : {}) as {
    status?: unknown;
    message?: unknown;
    code?: unknown;
    data?: unknown;
    meta?: Record<string, unknown>;
  };
  if (res.status === 401)
    throw new PermanentError(
      "paystack_key_invalid",
      "Paystack did not accept the secret key. Copy it again from your Paystack dashboard.",
    );
  if (res.status >= 400 || body.status !== true) {
    if (res.status < 400 && body.status === undefined)
      throw new TemporaryError("Paystack sent an answer we could not read");
    throw new PaystackRefusal(
      res.status,
      typeof body.message === "string" ? body.message : "",
      typeof body.code === "string" && /^[a-z_]{1,40}$/i.test(body.code) ? body.code : undefined,
    );
  }
  return { data: body.data, meta: body.meta };
}

/**
 * Paystack counts every currency in hundredths, including those without a smaller unit (it documents
 * this for XOF). We keep those as whole units.
 */
function paystackFactor(currency: string): number {
  return 10 ** Math.max(0, 2 - currencyExponent(currency));
}

export function toPaystackAmount(amountMinor: number, currency: string): number {
  const amount = amountMinor * paystackFactor(currency);
  if (!Number.isSafeInteger(amount) || amount <= 0)
    throw new PermanentError("invalid_amount", "The price has to be more than zero.");
  return amount;
}

export function fromPaystackAmount(amount: number | string, currency: string): number {
  return Math.floor(Number(amount) / paystackFactor(currency));
}

/** Paystack returns metadata as an object, as JSON text, or as an empty value. */
export function readMetadata(value: unknown): Record<string, unknown> {
  let v = value;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return {};
    }
  }
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export function firstDate(...values: (string | null | undefined)[]): Date | undefined {
  for (const v of values) {
    const at = v ? Date.parse(v) : Number.NaN;
    if (!Number.isNaN(at)) return new Date(at);
  }
  return undefined;
}
