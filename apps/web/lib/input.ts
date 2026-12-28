import { parseMoney } from "@rho/core";
import { z } from "zod";
import { isCountryCode } from "./countries.ts";

/** Reads forms. Every message is shown to the person who filled it in. */

export const text = (form: FormData, name: string): string => {
  const v = form.get(name);
  return typeof v === "string" ? v : "";
};
export const checked = (form: FormData, name: string): boolean =>
  form.get(name) === "on" || form.get(name) === "true";
export const texts = (form: FormData, name: string): string[] =>
  form.getAll(name).filter((v) => typeof v === "string");

const uuid = z.uuid("This item does not exist any more. Reload the page.");
export const id = (form: FormData, name: string): string => uuid.parse(text(form, name));
export const isId = (value: string): boolean => uuid.safeParse(value).success;

const email = z
  .string()
  .trim()
  .toLowerCase()
  .max(254, "Please check the email address.")
  .regex(/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>".]{2,}$/, "Please enter an email address, like name@example.com.");
const country = z.string().trim().toUpperCase().refine(isCountryCode, "Please choose your country.");

const checkoutForm = z.object({
  planId: z.uuid("Please choose a plan."),
  name: z.string().trim().min(1, "Please enter your name.").max(80, "Please use a shorter name."),
  email,
  country,
  agreed: z.literal(true, "Please agree to the terms to continue."),
});
export type CheckoutForm = z.infer<typeof checkoutForm>;

export function readCheckoutForm(form: FormData): CheckoutForm {
  return checkoutForm.parse({
    planId: text(form, "plan"),
    name: text(form, "name"),
    email: text(form, "email"),
    country: text(form, "country"),
    agreed: checked(form, "agreed"),
  });
}

export const readCountry = (form: FormData): string => country.parse(text(form, "country"));

const PERIODS = {
  "1-week": { periodUnit: "week", periodCount: 1 },
  "1-month": { periodUnit: "month", periodCount: 1 },
  "3-month": { periodUnit: "month", periodCount: 3 },
  "6-month": { periodUnit: "month", periodCount: 6 },
  "1-year": { periodUnit: "year", periodCount: 1 },
  "30-day": { periodUnit: "day", periodCount: 30 },
  "90-day": { periodUnit: "day", periodCount: 90 },
  "365-day": { periodUnit: "day", periodCount: 365 },
} as const;
export type PeriodKey = keyof typeof PERIODS;

export interface PlanForm {
  name: string;
  description: string | null;
  kind: "renewing" | "fixed";
  periodUnit: "day" | "week" | "month" | "year";
  periodCount: number;
  amountMinor: number;
  currency: string;
}

const planForm = z.object({
  name: z.string().trim().min(1, "Please give the plan a name.").max(60, "Please use a shorter plan name."),
  description: z.string().trim().max(500, "Please keep the description under 500 characters."),
  kind: z.enum(["renewing", "fixed"], "Please choose how the plan is paid."),
  period: z.string(),
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{3}$/, "Please choose a currency."),
});

/** `stars` plans are priced in whole Telegram Stars. */
export function readPlanForm(form: FormData, stars: boolean): PlanForm {
  const p = planForm.parse({
    name: text(form, "name"),
    description: text(form, "description"),
    kind: text(form, "kind"),
    period: text(form, "period"),
    currency: stars ? "XTR" : text(form, "currency"),
  });
  let period: { periodUnit: PlanForm["periodUnit"]; periodCount: number } | undefined;
  // Telegram renews every 30 days and nothing else, so its form does not ask.
  if (stars && p.kind === "renewing") period = PERIODS["30-day"];
  else if (p.period === "custom") {
    const days = Number(text(form, "days"));
    if (!Number.isInteger(days) || days < 1 || days > 730)
      throw new z.ZodError([
        { code: "custom", path: ["days"], message: "Please enter between 1 and 730 days.", input: days },
      ]);
    period = { periodUnit: "day", periodCount: days };
  } else if (Object.hasOwn(PERIODS, p.period)) period = PERIODS[p.period as PeriodKey];
  if (!period)
    throw new z.ZodError([
      {
        code: "custom",
        path: ["period"],
        message: "Please choose how long the plan lasts.",
        input: p.period,
      },
    ]);
  const amountMinor = parseMoney(text(form, "price"), p.currency);
  if (!amountMinor)
    throw new z.ZodError([
      {
        code: "custom",
        path: ["price"],
        message: stars
          ? "Please enter the price in whole Stars, for example 500."
          : "Please enter a price, for example 12 or 12.50.",
        input: null,
      },
    ]);
  return {
    name: p.name,
    description: p.description || null,
    kind: p.kind,
    ...period,
    amountMinor,
    currency: p.currency,
  };
}

/** Which preset a saved plan matches, to fill in the form again. */
export function periodKey(unit: string, count: number): PeriodKey | "custom" {
  const found = Object.entries(PERIODS).find(([, p]) => p.periodUnit === unit && p.periodCount === count);
  return (found?.[0] as PeriodKey | undefined) ?? "custom";
}

/** "2027-01-31" means until the end of that day, UTC. Empty means no end. */
export function readEndDate(value: string, now: Date): Date | null {
  if (!value) return null;
  const date = z.iso
    .date("Please choose a date.")
    .transform((d) => new Date(`${d}T23:59:59Z`))
    .parse(value);
  if (date <= now)
    throw new z.ZodError([
      { code: "custom", path: ["endsAt"], message: "Please choose a date in the future.", input: value },
    ]);
  return date;
}

export function pageNumber(value: string | string[] | undefined): number {
  const n = Number(Array.isArray(value) ? value[0] : value);
  return Number.isInteger(n) && n > 0 && n < 100_000 ? n : 1;
}

export const first = (value: string | string[] | undefined): string =>
  (Array.isArray(value) ? value[0] : value) ?? "";
