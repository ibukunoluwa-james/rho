import { PermanentError } from "@rho/core";

/** Telegram allows 1 to 128 bytes. */
export const MAX_PAYLOAD_BYTES = 128;

export interface InvoicePayload {
  membershipId: string;
  planId: string;
  issuedAt: Date;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Written on every Stars invoice, and sent back by Telegram with each payment and renewal of it:
 * `rho1.<membership>.<plan>.<issued at>`. Ids that are UUIDs are shortened to 22 characters.
 */
export function encodeInvoicePayload(p: InvoicePayload): string {
  const seconds = Math.floor(p.issuedAt.getTime() / 1000).toString(36);
  const payload = ["rho1", packId(p.membershipId), packId(p.planId), seconds].join(".");
  if (Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES)
    throw new PermanentError("invoice_payload_too_long", "The payment could not be prepared.");
  return payload;
}

/** Null for invoices that were not made by us. */
export function decodeInvoicePayload(payload: string): InvoicePayload | null {
  const parts = payload.split(".");
  const [version, membership, plan, issued] = parts;
  if (parts.length !== 4 || version !== "rho1" || !membership || !plan || !issued) return null;
  const membershipId = unpackId(membership);
  const planId = unpackId(plan);
  const seconds = /^[0-9a-z]{1,8}$/.test(issued) ? Number.parseInt(issued, 36) : Number.NaN;
  const issuedAt = new Date(seconds * 1000);
  if (!membershipId || !planId || Number.isNaN(issuedAt.getTime())) return null;
  return { membershipId, planId, issuedAt };
}

function packId(id: string): string {
  if (UUID.test(id)) return Buffer.from(id.replaceAll("-", ""), "hex").toString("base64url");
  return `~${Buffer.from(id).toString("base64url")}`;
}

function unpackId(packed: string): string | null {
  if (packed.startsWith("~")) return Buffer.from(packed.slice(1), "base64url").toString("utf8") || null;
  const hex = Buffer.from(packed, "base64url").toString("hex");
  if (hex.length !== 32) return null;
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}
