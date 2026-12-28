/** ISO 3166-1, plus Kosovo, which payment providers write as XK. */
const CODES =
  "AF AX AL DZ AS AD AO AI AG AR AM AW AU AT AZ BS BH BD BB BY BE BZ BJ BM BT BO BQ BA BW BR IO BN BG BF BI KH CM CA CV KY CF TD CL CN CX CC CO KM CG CD CK CR CI HR CU CW CY CZ DK DJ DM DO EC EG SV GQ ER EE SZ ET FK FO FJ FI FR GF PF GA GM GE DE GH GI GR GL GD GP GU GT GG GN GW GY HT HN HK HU IS IN ID IR IQ IE IM IL IT JM JP JE JO KZ KE KI KP KR KW KG LA LV LB LS LR LY LI LT LU MO MG MW MY MV ML MT MH MQ MR MU YT MX FM MD MC MN ME MS MA MZ MM NA NR NP NL NC NZ NI NE NG NU NF MK MP NO OM PK PW PS PA PG PY PE PH PN PL PT PR QA RE RO RU RW BL SH KN LC MF PM VC WS SM ST SA SN RS SC SL SG SX SK SI SB SO ZA SS ES LK SD SR SJ SE CH SY TW TJ TZ TH TL TG TK TO TT TN TR TM TC TV UG UA AE GB US UY UZ VU VA VE VN VG VI WF EH YE ZM ZW XK".split(
    " ",
  );
const known = new Set(CODES);
const names = new Intl.DisplayNames(["en"], { type: "region" });

export const COUNTRIES: readonly { code: string; name: string }[] = CODES.map((code) => ({
  code,
  name: names.of(code) ?? code,
})).sort((a, b) => a.name.localeCompare(b.name, "en"));

export const isCountryCode = (code: string): boolean => known.has(code);
export const countryName = (code: string | null): string =>
  code && known.has(code) ? (names.of(code) ?? code) : (code ?? "");

/** Most used for plans. Any other three-letter currency the payment account accepts can be typed. */
const CURRENCY_CODES =
  "USD EUR GBP NGN GHS KES ZAR XOF EGP RWF UGX TZS CAD AUD NZD INR PKR BDT IDR PHP VND THB MYR SGD HKD JPY KRW BRL MXN COP ARS CLP PEN AED SAR ILS TRY PLN CZK HUF RON SEK NOK DKK CHF".split(
    " ",
  );
const currencyNames = new Intl.DisplayNames(["en"], { type: "currency" });
export const CURRENCIES: readonly { code: string; name: string }[] = CURRENCY_CODES.map((code) => ({
  code,
  name: `${code}, ${currencyNames.of(code) ?? code}`,
}));
/** Paystack only takes these. */
export const PAYSTACK_CURRENCIES = new Set(["NGN", "GHS", "KES", "ZAR", "USD", "XOF", "EGP", "RWF"]);
