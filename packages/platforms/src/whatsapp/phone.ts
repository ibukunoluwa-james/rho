interface NumberPlan {
  callingCode: string;
  /** Digit dialled before a number inside the country, dropped when dialling from abroad. */
  trunk?: string;
  /** Digits after the calling code. */
  min: number;
  max: number;
}

const plan = (callingCode: string, min: number, max = min, trunk?: string): NumberPlan => ({
  callingCode,
  min,
  max,
  trunk,
});

/** Countries whose local numbers we accept without a calling code. Others must type "+". */
const PLANS: Record<string, NumberPlan> = {
  AE: plan("971", 8, 9, "0"),
  AR: plan("54", 10, 11, "0"),
  AU: plan("61", 9, 9, "0"),
  BD: plan("880", 10, 10, "0"),
  BR: plan("55", 10, 11, "0"),
  CA: plan("1", 10, 10, "1"),
  CI: plan("225", 10),
  CM: plan("237", 9),
  DE: plan("49", 10, 11, "0"),
  EG: plan("20", 9, 10, "0"),
  ES: plan("34", 9),
  ET: plan("251", 9, 9, "0"),
  FR: plan("33", 9, 9, "0"),
  GB: plan("44", 10, 10, "0"),
  GH: plan("233", 9, 9, "0"),
  ID: plan("62", 9, 12, "0"),
  IE: plan("353", 9, 9, "0"),
  IN: plan("91", 10, 10, "0"),
  IT: plan("39", 9, 10),
  KE: plan("254", 9, 9, "0"),
  MA: plan("212", 9, 9, "0"),
  MX: plan("52", 10),
  MY: plan("60", 9, 10, "0"),
  NG: plan("234", 10, 10, "0"),
  NL: plan("31", 9, 9, "0"),
  PH: plan("63", 10, 10, "0"),
  PK: plan("92", 10, 10, "0"),
  PL: plan("48", 9),
  PT: plan("351", 9),
  RW: plan("250", 9, 9, "0"),
  SA: plan("966", 9, 9, "0"),
  SN: plan("221", 9),
  TR: plan("90", 10, 10, "0"),
  TZ: plan("255", 9, 9, "0"),
  UG: plan("256", 9, 9, "0"),
  US: plan("1", 10, 10, "1"),
  ZA: plan("27", 9, 9, "0"),
  ZM: plan("260", 9, 9, "0"),
};

const E164 = /^\+[1-9]\d{7,14}$/;

/**
 * Turns what a person typed into E.164 ("+2348031234567"), or null when it is not clearly a phone
 * number. Without a leading "+" or "00" it needs `defaultCountry`, a two-letter code such as "NG".
 */
export function normalizePhone(input: string, defaultCountry?: string): string | null {
  const typed = toAsciiDigits(input.normalize("NFKC"))
    // Invisible direction marks come along when a number is copied from a contact card.
    .replace(/\p{Cf}/gu, "")
    .trim()
    .replace(/^00/, "+");
  // "+44 (0)20 ..." shows a digit that is only dialled inside the country.
  const compact = (typed.startsWith("+") ? typed.replace("(0)", "") : typed).replace(
    /[\s().\-\u2010-\u2015]/g,
    "",
  );
  if (!/^\+?\d+$/.test(compact)) return null;

  if (compact.startsWith("+")) {
    const number = dropTrunk(compact);
    return E164.test(number) ? number : null;
  }
  const country = PLANS[defaultCountry?.toUpperCase() ?? ""];
  if (!country) return null;
  const national =
    country.trunk && compact.startsWith(country.trunk) ? compact.slice(country.trunk.length) : compact;
  if (fits(country, national)) return `+${country.callingCode}${national}`;
  // The calling code was typed, only without its "+".
  const rest = compact.startsWith(country.callingCode) ? compact.slice(country.callingCode.length) : "";
  return fits(country, rest) ? `+${compact}` : null;
}

/** "+2340803..." is a common slip: the local 0 was kept after the calling code. */
function dropTrunk(number: string): string {
  for (const { callingCode, trunk, min, max } of Object.values(PLANS)) {
    const prefix = `+${callingCode}${trunk}`;
    if (trunk !== "0" || !number.startsWith(prefix)) continue;
    const rest = number.slice(prefix.length);
    if (rest.length >= min && rest.length <= max) return `+${callingCode}${rest}`;
  }
  return number;
}

function fits({ min, max, trunk }: NumberPlan, national: string): boolean {
  const keepsTrunk = trunk !== undefined && national.startsWith(trunk);
  return national.length >= min && national.length <= max && !keepsTrunk;
}

/** Phones set to Arabic, Persian or Urdu may type these digits. */
function toAsciiDigits(text: string): string {
  return text
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x660))
    .replace(/[\u06f0-\u06f9]/g, (d) => String(d.charCodeAt(0) - 0x6f0));
}
