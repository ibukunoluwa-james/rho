import { normalizePhone } from "./phone.ts";

const CODE = /^[A-Z0-9]{4,12}$/;

/**
 * Opens WhatsApp with a ready-made message to the business number. Sending it proves the member
 * owns the phone, because WhatsApp tells us which number it came from.
 */
export function buildVerifyLink(businessNumber: string, code: string): string {
  const phone = normalizePhone(businessNumber);
  if (!phone) throw new RangeError("The business number must be a full number starting with +");
  if (!CODE.test(code)) throw new RangeError("A code is 4 to 12 capital letters and digits");
  return `https://wa.me/${phone.slice(1)}?text=${encodeURIComponent(`Join code: ${code}`)}`;
}

/** Finds the code in the member's message, even when they retyped it. Returns capitals, or null. */
export function extractVerifyCode(text: string): string | null {
  const upper = text.normalize("NFKC").toUpperCase();
  const labelled = /\bJOIN CODE\s*[:-]?\s*([A-Z0-9]{4,12})\b/.exec(upper)?.[1];
  if (labelled) return labelled;
  // Without the label, only a message that is nothing but a code counts, so "HELLO" is not one.
  const alone = upper.trim();
  return CODE.test(alone) && /\d/.test(alone) ? alone : null;
}
