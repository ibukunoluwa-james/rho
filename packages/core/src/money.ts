/** Amounts are always whole numbers in the currency's smallest unit. */
const ZERO_DECIMAL = new Set([
  "BIF",
  "CLP",
  "DJF",
  "GNF",
  "JPY",
  "KMF",
  "KRW",
  "MGA",
  "PYG",
  "RWF",
  "UGX",
  "VND",
  "VUV",
  "XAF",
  "XOF",
  "XPF",
  "XTR",
]);
const THREE_DECIMAL = new Set(["BHD", "JOD", "KWD", "OMR", "TND"]);

export function currencyExponent(currency: string): number {
  const c = currency.toUpperCase();
  return ZERO_DECIMAL.has(c) ? 0 : THREE_DECIMAL.has(c) ? 3 : 2;
}

export function formatMoney(amountMinor: number, currency: string, locale = "en"): string {
  const c = currency.toUpperCase();
  if (c === "XTR") return `${amountMinor.toLocaleString(locale)} Stars`;
  const exponent = currencyExponent(c);
  const value = amountMinor / 10 ** exponent;
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: c,
      minimumFractionDigits: Number.isInteger(value) ? 0 : exponent,
      maximumFractionDigits: exponent,
    }).format(value);
  } catch {
    return `${value.toFixed(exponent)} ${c}`;
  }
}

/** What one Star is worth when a bot owner withdraws it: https://telegram.org/tos/bot-developers, 6.2.4. */
export const STAR_IN_USD = 0.013;

/** Thousands in groups of three: "1,200", "1 200,50", "1.200.000". */
const GROUPED = /^([1-9]\d{0,2}(?:([,.\s'’])\d{3})(?:\2\d{3})*)(?:([.,])(\d+))?$/;
const PLAIN = /^(\d{1,12})(?:[.,](\d+))?$/;

/**
 * Reads what a person typed, without floating point errors. Half the world writes 12,50 and the other
 * half 12.50. What could mean two amounts, like "1.200", is refused: a wrong guess is a wrong price.
 */
export function parseMoney(input: string, currency: string): number | null {
  const exponent = currencyExponent(currency);
  const text = input.trim();
  const g = GROUPED.exec(text);
  const groups = g?.[1]?.split(g[2] ?? "").length ?? 0;
  // One point before three digits is a decimal point to some. So is one comma where money has three decimals.
  const unclear = groups === 2 && !g?.[4] && (g?.[2] === "." || (g?.[2] === "," && exponent === 3));
  const [, whole, fraction = ""] =
    g && !unclear && g[2] !== g[3] ? [text, (g[1] ?? "").replace(/\D/g, ""), g[4]] : (PLAIN.exec(text) ?? []);
  if (!whole || (unclear && exponent === 3) || fraction.length > exponent) return null;
  const minor = Number(`${whole}${fraction.padEnd(exponent, "0")}`);
  return Number.isSafeInteger(minor) ? minor : null;
}
