import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type {
  AccountCheck,
  CheckoutRequest,
  CheckoutResult,
  DomainEvent,
  MembershipBillingRef,
  PaymentAccountRef,
  PaymentProvider,
  RenewalRequest,
  RenewalResult,
  SubscriptionSnapshot,
  VerifiedWebhook,
} from "@rho/core";
import { DAY, InvalidSignatureError, PermanentError } from "@rho/core";
import { redact } from "./http.ts";
import {
  firstDate,
  fromPaystackAmount,
  PaystackApi,
  type PaystackDispute,
  type PaystackRefund,
  PaystackRefusal,
  type PaystackTransaction,
  readMetadata,
  toPaystackAmount,
} from "./paystack-api.ts";

export interface PaystackProviderOptions {
  apiBase?: string;
  now?: () => Date;
  timeoutMs?: number;
}

type Payment = Extract<DomainEvent, { type: "payment.succeeded" }>;

const COUNTRY: Record<string, string> = {
  NGN: "NG",
  GHS: "GH",
  ZAR: "ZA",
  KES: "KE",
  XOF: "CI",
  EGP: "EG",
  RWF: "RW",
};

/** Still moving: the final answer comes by webhook or from asking again. */
const IN_PROGRESS = new Set([
  "pending",
  "processing",
  "ongoing",
  "queued",
  "send_otp",
  "send_pin",
  "send_phone",
  "send_birthday",
  "send_address",
  "open_url",
  "pay_offline",
]);

/** Names a creator's Paystack account without revealing the key. */
export function paystackAccountId(secretKey: string): string {
  return `ps_${createHash("sha256").update(secretKey.trim()).digest("hex").slice(0, 32)}`;
}

export class PaystackProvider implements PaymentProvider {
  readonly id = "paystack" as const;
  /** Paystack only saves the card. Our worker charges it at every renewal. */
  readonly selfManagedRenewals = true;
  readonly #api: PaystackApi;
  readonly #now: () => Date;

  constructor(opts: PaystackProviderOptions = {}) {
    this.#api = new PaystackApi(opts);
    this.#now = opts.now ?? (() => new Date());
  }

  async checkAccount(account: PaymentAccountRef): Promise<AccountCheck> {
    const key = account.secret?.trim() ?? "";
    if (key.startsWith("pk_"))
      return {
        ok: false,
        problems: ["That is the public key. Paste the secret key, which starts with sk_."],
      };
    if (!/^sk_(test|live)_\w+$/.test(key))
      return {
        ok: false,
        problems: ["That does not look like a Paystack secret key. It starts with sk_live_."],
      };
    try {
      const balances = await this.#api.get<{ currency?: string }[]>(key, "/balance");
      const currency = Array.isArray(balances) ? balances[0]?.currency?.toUpperCase() : undefined;
      return {
        ok: true,
        defaultCurrency: currency,
        country: currency ? COUNTRY[currency] : undefined,
        problems: key.startsWith("sk_test_") ? ["This is a test key, so no real money will move."] : [],
      };
    } catch (err) {
      if (err instanceof PermanentError) return { ok: false, problems: [err.userMessage] };
      throw err;
    }
  }

  async createCheckout(req: CheckoutRequest): Promise<CheckoutResult> {
    const { plan } = req;
    const email = req.customer.email?.trim();
    if (!email)
      throw new PermanentError(
        "email_required",
        "Enter your email address. Paystack needs it for the receipt.",
      );
    const renewing = plan.kind === "renewing";
    const session = await this.#api.post<{ authorization_url: string; reference: string }>(
      secretOf(req.account),
      "/transaction/initialize",
      {
        email,
        amount: toPaystackAmount(plan.amountMinor, plan.currency),
        currency: plan.currency.toUpperCase(),
        reference: `rho-${createHash("sha256").update(req.membershipId).digest("hex").slice(0, 12)}-${randomBytes(10).toString("hex")}`,
        callback_url: req.successUrl,
        // Only a card can be saved and charged again.
        ...(renewing ? { channels: ["card"] } : {}),
        metadata: {
          membership_id: req.membershipId,
          kind: renewing ? "first" : "fixed",
          plan_id: plan.id,
          cancel_action: req.cancelUrl,
          custom_fields: [
            {
              display_name: "Community",
              variable_name: "community",
              value: `${req.communityName}: ${plan.name}`,
            },
          ],
        },
      },
    );
    return { url: session.authorization_url, reference: session.reference };
  }

  /* ----------------------------------------------------------------- webhooks */

  async verifyWebhook(
    rawBody: string,
    headers: Headers,
    account?: PaymentAccountRef,
  ): Promise<VerifiedWebhook> {
    const signature = headers.get("x-paystack-signature") ?? "";
    // Without the creator's key there is nothing to check against, so the message is refused.
    if (!account?.secret) throw new InvalidSignatureError("Paystack");
    const expected = createHmac("sha512", account.secret.trim()).update(rawBody, "utf8").digest();
    const given = /^[0-9a-f]{128}$/i.test(signature)
      ? Buffer.from(signature, "hex")
      : Buffer.alloc(expected.length);
    if (!timingSafeEqual(expected, given)) throw new InvalidSignatureError("Paystack");

    const message = readMessage(rawBody);
    if (!message)
      throw new PermanentError("unreadable_message", "Paystack sent a message we could not read.");
    // Paystack gives messages no id. A payment succeeds once; other messages are told apart by content.
    const unique =
      message.event === "charge.success" && message.data.id !== undefined
        ? String(message.data.id)
        : createHash("sha256").update(rawBody).digest("hex").slice(0, 32);
    return {
      eventId: `${message.event}:${unique}`,
      eventType: message.event,
      accountExternalId: paystackAccountId(account.secret),
      payload: message,
    };
  }

  async toDomainEvents(webhook: VerifiedWebhook, account: PaymentAccountRef): Promise<DomainEvent[]> {
    const secret = secretOf(account);
    const data = (webhook.payload as { data?: Record<string, unknown> } | null)?.data ?? {};
    switch (webhook.eventType) {
      case "charge.success": {
        const tx = typeof data.reference === "string" ? await this.#verify(secret, data.reference) : null;
        return tx ? this.#transactionEvents(tx) : [];
      }
      case "refund.processed": {
        if (typeof data.transaction_reference !== "string") return [];
        const tx = await this.#verify(secret, data.transaction_reference);
        if (!tx) return [];
        const listed = await this.#refundedSoFar(secret, tx);
        const inMessage = Number(data.amount);
        const at = firstDate(
          ...(["refunded_at", "updated_at", "created_at"] as const).map((k) => data[k] as string | undefined),
        );
        return refundEvents(
          tx,
          Math.max(listed, Number.isFinite(inMessage) ? inMessage : 0),
          at ?? this.#now(),
        );
      }
      case "charge.dispute.create":
      case "charge.dispute.remind":
      case "charge.dispute.resolve": {
        const id = Number(data.id);
        const dispute = Number.isSafeInteger(id)
          ? await this.#api.getOrNull<PaystackDispute>(secret, `/dispute/${id}`)
          : null;
        return dispute ? this.#disputeEvents(secret, dispute) : [];
      }
      default:
        return [];
    }
  }

  #verify(secret: string, reference: string): Promise<PaystackTransaction | null> {
    return this.#api.getOrNull<PaystackTransaction>(
      secret,
      `/transaction/verify/${encodeURIComponent(reference)}`,
    );
  }

  #transactionEvents(tx: PaystackTransaction): DomainEvent[] {
    // Paid, then sent back in full before we handled the message.
    if (tx.status === "reversed") return refundEvents(tx, Number(tx.amount), this.#now());
    const payment = toPayment(tx, this.#now());
    return payment ? [payment] : [];
  }

  /** Paystack's refund list has no documented filter by payment, so we also filter it here. */
  async #refundedSoFar(secret: string, tx: PaystackTransaction): Promise<number> {
    const query: Record<string, string> = { transaction: String(tx.id) };
    const from = firstDate(tx.created_at, tx.createdAt, tx.transaction_date);
    if (from) query.from = from.toISOString();
    let total = 0;
    for await (const r of this.#api.list<PaystackRefund>(secret, "/refund", query, 10)) {
      const id = typeof r.transaction === "object" ? r.transaction?.id : r.transaction;
      if (id === tx.id && r.status === "processed") total += Number(r.amount);
    }
    return total;
  }

  async #disputeEvents(secret: string, dispute: PaystackDispute): Promise<DomainEvent[]> {
    let tx = dispute.transaction;
    if (!tx?.reference && tx?.id)
      tx = await this.#api.getOrNull<PaystackTransaction>(secret, `/transaction/${tx.id}`);
    if (!tx?.reference) return [];
    const state = disputeState(dispute, tx.status);
    const opened = firstDate(dispute.createdAt, dispute.created_at);
    const settled = firstDate(dispute.resolvedAt, dispute.updatedAt, dispute.updated_at);
    const occurredAt = (state === "open" ? opened : settled) ?? this.#now();
    return [
      { type: "dispute.changed", provider: "paystack", providerPaymentId: tx.reference, state, occurredAt },
    ];
  }

  /* ---------------------------------------------------------------- renewing */

  /**
   * The payment reference is worked out from `idempotencyKey`, and Paystack accepts each reference
   * once. A repeat is refused as a duplicate, and we then look up how the first try went.
   */
  async collectRenewal(req: RenewalRequest): Promise<RenewalResult> {
    const secret = secretOf(req.account);
    if (!req.authorization) return { ok: false, pending: false, reason: "There is no saved card to charge." };
    if (!req.email)
      return { ok: false, pending: false, reason: "There is no email address to charge the card with." };
    const reference = `rho-r-${createHash("sha256").update(req.idempotencyKey).digest("hex").slice(0, 40)}`;
    let tx: PaystackTransaction | null;
    try {
      tx = await this.#api.post<PaystackTransaction>(secret, "/transaction/charge_authorization", {
        email: req.email,
        amount: toPaystackAmount(req.amountMinor, req.currency),
        currency: req.currency.toUpperCase(),
        authorization_code: req.authorization,
        reference,
        metadata: JSON.stringify({ membership_id: req.membershipId, kind: "renewal" }),
      });
    } catch (err) {
      if (!(err instanceof PaystackRefusal)) throw err;
      if (!isDuplicate(err))
        return { ok: false, pending: false, reason: "The saved card could not be charged." };
      tx = await this.#verify(secret, reference);
      if (!tx) return { ok: false, pending: true, reason: "The payment is still being processed." };
    }
    return this.#renewalOutcome({ ...tx, reference: tx.reference ?? reference }, req);
  }

  #renewalOutcome(tx: PaystackTransaction, req: RenewalRequest): RenewalResult {
    if (tx.paused || tx.authorization_url)
      return {
        ok: false,
        pending: false,
        reason: "The bank wants the member to approve this payment.",
        updateUrl: tx.authorization_url ?? undefined,
      };
    if (tx.status === "success") {
      const event = toPayment(tx, this.#now(), { membershipId: req.membershipId, kind: "renewal" });
      if (event) return { ok: true, event };
    }
    if (IN_PROGRESS.has(tx.status))
      return { ok: false, pending: true, reason: "The payment is still being processed." };
    return { ok: false, pending: false, reason: declineReason(tx) };
  }

  /**
   * Paystack keeps no subscription for us, so `state` is always `unknown` and `autoRenew` false.
   * What counts here is `payments`: successful ones for this membership that we may have missed.
   */
  async getSnapshot(ref: MembershipBillingRef): Promise<SubscriptionSnapshot> {
    const secret = secretOf(ref.account);
    let customer = ref.customerId;
    if (!customer && ref.email) {
      const found = await this.#api.getOrNull<{ customer_code?: string }>(
        secret,
        `/customer/${encodeURIComponent(ref.email)}`,
      );
      customer = found?.customer_code;
    }
    const payments: Payment[] = [];
    if (customer) {
      const query = {
        use_cursor: "true",
        status: "success",
        customer_code: customer,
        from: new Date(this.#now().getTime() - 400 * DAY).toISOString(),
      };
      for await (const tx of this.#api.list<PaystackTransaction>(secret, "/transaction", query, 5)) {
        const payment = toPayment(tx, this.#now());
        if (payment?.membershipId === ref.membershipId) payments.push(payment);
      }
      payments.sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
    }
    return { state: "unknown", autoRenew: false, payments };
  }

  /** Nothing is scheduled at Paystack. Our worker simply stops (or keeps) charging the saved card. */
  async setAutoRenew(): Promise<void> {}

  /** Nothing to stop at Paystack, for the same reason. */
  async endSubscription(): Promise<void> {}

  async refund(ref: MembershipBillingRef, providerPaymentId: string): Promise<void> {
    const secret = secretOf(ref.account);
    const tx = await this.#verify(secret, providerPaymentId);
    if (!tx) throw new PermanentError("payment_not_found", "Paystack does not know this payment.");
    if (tx.status === "reversed") return;
    if (tx.status !== "success")
      throw new PermanentError(
        "payment_not_paid",
        "This payment did not go through, so there is nothing to refund.",
      );
    const reference = `rho-refund-${createHash("sha256").update(providerPaymentId).digest("hex").slice(0, 40)}`;
    try {
      await this.#api.post(secret, "/refund", { transaction: providerPaymentId, reference });
    } catch (err) {
      if (!(err instanceof PaystackRefusal)) throw err;
      if (/fully (refunded|reversed)|already (been )?(fully )?(refunded|reversed)/i.test(err.paystackMessage))
        return;
      if (err.status !== 409 && !/refund with reference .* already exists/i.test(err.paystackMessage))
        throw err;
      // Our own earlier request. It counts unless Paystack could not carry it out.
      const [earlier] = await this.#api.get<PaystackRefund[]>(secret, "/refund", { reference });
      if (earlier?.status === "failed" || earlier?.status === "needs-attention")
        throw new PermanentError(
          "refund_failed",
          "Paystack could not send this refund. Finish it in your Paystack dashboard.",
        );
    }
  }

  /**
   * Asks for a little more than `since`, because Paystack filters by when a payment was started, and
   * refunds and disputes finish days after they start.
   */
  async *listRecentEvents(account: PaymentAccountRef, since: Date): AsyncIterable<DomainEvent> {
    const secret = secretOf(account);
    const events: DomainEvent[] = [];
    const from = (days: number) => new Date(since.getTime() - days * DAY).toISOString();

    for await (const tx of this.#api.list<PaystackTransaction>(secret, "/transaction", {
      use_cursor: "true",
      status: "success",
      from: from(2),
    })) {
      const payment = toPayment(tx, this.#now());
      if (payment && payment.occurredAt >= since) events.push(payment);
    }
    const refunded = new Set<number>();
    for await (const r of this.#api.list<PaystackRefund>(secret, "/refund", { from: from(30) })) {
      const changed = firstDate(r.updatedAt, r.updated_at, r.refunded_at);
      const id = typeof r.transaction === "object" ? r.transaction?.id : r.transaction;
      if (r.status !== "processed" || !id || refunded.has(id) || (changed && changed < since)) continue;
      refunded.add(id);
      const tx = await this.#api.getOrNull<PaystackTransaction>(secret, `/transaction/${id}`);
      if (tx) events.push(...refundEvents(tx, await this.#refundedSoFar(secret, tx), changed ?? this.#now()));
    }
    for await (const d of this.#api.list<PaystackDispute>(secret, "/dispute", { from: from(90) })) {
      const changed = firstDate(d.resolvedAt, d.updatedAt, d.updated_at);
      if (changed && changed < since) continue;
      events.push(...(await this.#disputeEvents(secret, d)));
    }
    events.sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
    yield* events;
  }
}

/* ------------------------------------------------------------------- helpers */

function secretOf(account: PaymentAccountRef): string {
  const secret = account.secret?.trim();
  if (!secret) throw new PermanentError("paystack_key_missing", "Add your Paystack secret key in Settings.");
  return secret;
}

function readMessage(rawBody: string): { event: string; data: Record<string, unknown> } | null {
  try {
    const m = JSON.parse(rawBody) as { event?: unknown; data?: unknown } | null;
    if (typeof m?.event !== "string" || typeof m.data !== "object" || m.data === null) return null;
    return { event: m.event, data: m.data as Record<string, unknown> };
  } catch {
    return null;
  }
}

/**
 * Null unless the money arrived and the payment names a membership. Anybody can start a payment with
 * a creator's public key and any details they like, so the engine still checks the amount.
 */
function toPayment(
  tx: PaystackTransaction,
  now: Date,
  known?: { membershipId: string; kind: "renewal" },
): Payment | null {
  const meta = readMetadata(tx.metadata);
  const membershipId = known?.membershipId ?? meta.membership_id;
  const amount = Number(tx.amount);
  if (tx.status !== "success" || typeof membershipId !== "string" || !membershipId) return null;
  if (!Number.isFinite(amount) || amount <= 0 || !tx.currency) return null;
  const kind = known?.kind ?? (meta.kind === "renewal" || meta.kind === "fixed" ? meta.kind : "first");
  const code = tx.authorization?.reusable === true ? tx.authorization.authorization_code : undefined;
  return {
    type: "payment.succeeded",
    provider: "paystack",
    providerPaymentId: tx.reference,
    membershipId,
    ...(typeof meta.plan_id === "string" ? { planId: meta.plan_id } : {}),
    amountMinor: fromPaystackAmount(amount, tx.currency),
    currency: tx.currency.toUpperCase(),
    kind,
    customerId: tx.customer?.customer_code ?? undefined,
    ...(code && kind !== "fixed" ? { authorization: code } : {}),
    occurredAt: firstDate(tx.paid_at, tx.paidAt, tx.transaction_date, tx.created_at, tx.createdAt) ?? now,
  };
}

function refundEvents(tx: PaystackTransaction, refunded: number, occurredAt: Date): DomainEvent[] {
  const total = Number(tx.amount);
  const full = tx.status === "reversed" || refunded >= total;
  const amount = full ? total : refunded;
  if (amount <= 0) return [];
  return [
    {
      type: "payment.refunded",
      provider: "paystack",
      providerPaymentId: tx.reference,
      amountRefundedMinor: fromPaystackAmount(amount, tx.currency),
      full,
      occurredAt,
    },
  ];
}

/** `declined` means the creator's evidence was accepted. `merchant-accepted` and `auto-accepted` are losses. */
function disputeState(dispute: PaystackDispute, transactionStatus?: string): "open" | "won" | "lost" {
  if (dispute.status !== "resolved" && dispute.status !== "archived") return "open";
  if (/accepted/i.test(dispute.resolution ?? "") || transactionStatus === "reversed") return "lost";
  return "won";
}

function isDuplicate(err: PaystackRefusal): boolean {
  return err.code === "paystack_duplicate_reference" || /duplicate.*reference/i.test(err.paystackMessage);
}

function declineReason(tx: PaystackTransaction): string {
  if (tx.status === "abandoned") return "The payment was not completed.";
  const said = (tx.gateway_response ?? tx.message ?? "").trim();
  if (/insufficient/i.test(said)) return "There was not enough money on the card.";
  if (/expired/i.test(said)) return "The card has expired.";
  return said ? `The bank declined the card: ${redact(said).slice(0, 120)}` : "The bank declined the card.";
}
