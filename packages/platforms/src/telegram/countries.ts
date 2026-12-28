const names = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });

/** Codes that Intl knows but that are not countries or territories. */
const NOT_COUNTRIES = new Set(["EU", "EZ", "UN", "QO", "XA", "XB", "ZZ"]);
/** Old codes that Intl shows under the name of the current country. */
const RETIRED = new Set([
  "AN",
  "BU",
  "CS",
  "DD",
  "DY",
  "FX",
  "HV",
  "NH",
  "RH",
  "SU",
  "TP",
  "UK",
  "VD",
  "YD",
  "YU",
  "ZR",
]);

const EXTRA_NAMES: Record<string, string> = {
  usa: "US",
  us: "US",
  "united states of america": "US",
  america: "US",
  uk: "GB",
  england: "GB",
  scotland: "GB",
  wales: "GB",
  "great britain": "GB",
  britain: "GB",
  uae: "AE",
  "ivory coast": "CI",
  turkey: "TR",
  "south korea": "KR",
  korea: "KR",
  russia: "RU",
  holland: "NL",
  "czech republic": "CZ",
  drc: "CD",
  "dr congo": "CD",
  "hong kong": "HK",
  macau: "MO",
};

/** Offered as buttons. Everyone else types their country. */
export const COMMON_COUNTRIES = [
  "NG",
  "US",
  "GB",
  "IN",
  "BR",
  "ID",
  "GH",
  "KE",
  "ZA",
  "PH",
  "DE",
  "CA",
] as const;

const byName = new Map<string, string>();
const codes = new Set<string>();
for (let a = 65; a <= 90; a++)
  for (let b = 65; b <= 90; b++) {
    const code = String.fromCharCode(a, b);
    if (NOT_COUNTRIES.has(code) || RETIRED.has(code)) continue;
    const name = names.of(code);
    if (!name || name === code) continue;
    codes.add(code);
    byName.set(simplify(name), code);
  }

export function countryName(code: string): string {
  return (codes.has(code) && names.of(code)) || code;
}

export function isCountryCode(code: string): boolean {
  return codes.has(code);
}

/** Reads what a person typed: a name in English, a common short form, or a two-letter code. */
export function findCountry(input: string): string | null {
  const text = simplify(input);
  const known = EXTRA_NAMES[text] ?? byName.get(text);
  if (known) return known;
  const code = input.trim().toUpperCase();
  if (codes.has(code)) return code;
  if (text.length < 5) return null;
  const starts = [...byName].filter(([name]) => name.startsWith(text));
  return starts.length === 1 ? (starts[0]?.[1] ?? null) : null;
}

function simplify(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replaceAll("&", "and")
    .replace(/[^a-z ]/g, " ")
    .replace(/\bthe\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
