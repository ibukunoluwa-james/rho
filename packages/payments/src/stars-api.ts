import { PermanentError, TemporaryError } from "@rho/core";

/** Telegram refused a payment call. `description` is Telegram's own text, without any token in it. */
export class StarsRefusal extends PermanentError {
  override name = "StarsRefusal";
  readonly status: number;
  readonly description: string;
  constructor(code: string, userMessage: string, status: number, description: string) {
    super(code, userMessage);
    this.status = status;
    this.description = description;
  }
}

/* The few Bot API types used here. Fields we do not read are left out. */

export interface TgUser {
  id: number;
  is_bot: boolean;
  username?: string;
}

export interface TgStarTransaction {
  /** Same as `telegram_payment_charge_id`. A refund has the id of the payment it refunds. */
  id: string;
  amount: number;
  date: number;
  /** Set for money coming in. */
  source?: TgPartner;
  /** Set for money going out, such as a refund. */
  receiver?: TgPartner;
}

export interface TgPartner {
  type: string;
  transaction_type?: string;
  user?: TgUser;
  invoice_payload?: string;
  subscription_period?: number;
}

export interface TgSuccessfulPayment {
  currency: string;
  total_amount: number;
  invoice_payload: string;
  subscription_expiration_date?: number;
  is_recurring?: true;
  is_first_recurring?: true;
  telegram_payment_charge_id: string;
}

export interface TgRefundedPayment {
  currency: string;
  total_amount: number;
  invoice_payload: string;
  telegram_payment_charge_id: string;
}

export interface TgSubscriptionUpdated {
  user: TgUser;
  invoice_payload: string;
  state: string;
}

export interface TgPaymentUpdate {
  update_id: number;
  message?: {
    date: number;
    from?: TgUser;
    chat: { id: number };
    successful_payment?: TgSuccessfulPayment;
    refunded_payment?: TgRefundedPayment;
  };
  subscription?: TgSubscriptionUpdated;
}

export interface TgMethods {
  getMe: { params: Record<string, never>; result: TgUser };
  createInvoiceLink: {
    params: {
      title: string;
      description: string;
      payload: string;
      provider_token: "";
      currency: "XTR";
      prices: { label: string; amount: number }[];
      subscription_period?: number;
    };
    result: string;
  };
  getStarTransactions: {
    params: { offset: number; limit: number };
    result: { transactions: TgStarTransaction[] };
  };
  editUserStarSubscription: {
    params: { user_id: number; telegram_payment_charge_id: string; is_canceled: boolean };
    result: true;
  };
  refundStarPayment: { params: { user_id: number; telegram_payment_charge_id: string }; result: true };
}

type Reply<T> =
  | { ok: true; result: T }
  | { ok: false; error_code: number; description?: string; parameters?: { retry_after?: number } };

export class StarsApi {
  readonly #apiRoot: string;
  readonly #timeoutMs: number;

  constructor(opts: { apiRoot?: string; timeoutMs?: number }) {
    this.#apiRoot = (opts.apiRoot ?? "https://api.telegram.org").replace(/\/+$/, "");
    this.#timeoutMs = opts.timeoutMs ?? 10_000;
  }

  async call<M extends keyof TgMethods>(
    token: string | undefined,
    method: M,
    params: TgMethods[M]["params"],
  ): Promise<TgMethods[M]["result"]> {
    if (!token)
      throw new PermanentError("bot_token_missing", "No Telegram bot is connected to this community yet.");
    let reply: Reply<TgMethods[M]["result"]>;
    let status = 0;
    try {
      const res = await fetch(`${this.#apiRoot}/bot${token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      status = res.status;
      reply = (await res.json()) as Reply<TgMethods[M]["result"]>;
    } catch {
      // The address holds the bot token, so the original error is deliberately not attached.
      throw new TemporaryError(
        status >= 500
          ? `Telegram had a problem (${status}).`
          : "Telegram could not be reached or did not answer in time.",
      );
    }
    if (reply.ok) return reply.result;
    throw toError(reply.error_code, reply.description ?? "", reply.parameters?.retry_after);
  }
}

function toError(status: number, rawDescription: string, retryAfter: number | undefined): Error {
  const description = rawDescription.replace(/\d{3,}(?::|%3A)[A-Za-z0-9_-]{10,}/gi, "[bot token]");
  if (status === 429)
    return new TemporaryError("Telegram asked us to slow down.", { retryAfterSeconds: retryAfter ?? 5 });
  if (status >= 500) return new TemporaryError(`Telegram had a problem (${status}).`);
  // A token of the wrong shape gets 404 "Not Found" instead of 401.
  if (status === 401 || (status === 404 && /^not found$/i.test(description)))
    return new StarsRefusal(
      "bot_token_invalid",
      "Telegram no longer accepts this bot's token. Connect the bot again.",
      status,
      description,
    );
  return new StarsRefusal(
    "telegram_refused",
    `Telegram did not accept this request: ${description}`,
    status,
    description,
  );
}
