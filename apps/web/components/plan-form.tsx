"use client";
import { formatMoney, parseMoney, STAR_IN_USD } from "@rho/core";
import { useCallback, useId, useState } from "react";
import { ActionForm, type FormAction, Submit, Wrong } from "@/components/form.tsx";
import type { ActionResult } from "@/lib/action-result.ts";

export interface PlanDefaults {
  id: string;
  name: string;
  description: string;
  kind: "renewing" | "fixed";
  period: string;
  days: number;
  price: string;
  currency: string;
}

interface Props {
  action: FormAction;
  communityId: string;
  /** Telegram: priced in Stars, renewing plans are always 30 days. */
  stars: boolean;
  currencies: readonly { code: string; name: string }[];
  defaultCurrency: string;
  plan?: PlanDefaults;
}

const PERIODS = {
  renewing: [
    ["1-week", "Every week"],
    ["1-month", "Every month"],
    ["3-month", "Every 3 months"],
    ["6-month", "Every 6 months"],
    ["1-year", "Every year"],
  ],
  fixed: [
    ["30-day", "30 days"],
    ["90-day", "90 days"],
    ["365-day", "365 days"],
    ["custom", "Another number of days"],
  ],
} as const;

export function PlanForm({ action, communityId, stars, currencies, defaultCurrency, plan }: Props) {
  const uid = useId();
  const [kind, setKind] = useState<"renewing" | "fixed">(plan?.kind ?? "renewing");
  const options = PERIODS[kind];
  const known = options.some(([key]) => key === plan?.period);
  const [period, setPeriod] = useState<string>(
    plan && known ? plan.period : kind === "renewing" ? "1-month" : plan ? "custom" : "30-day",
  );
  const choose = (next: "renewing" | "fixed") => {
    setKind(next);
    setPeriod(next === "renewing" ? "1-month" : "30-day");
  };
  // Clearing the form empties the fields, but these two choices live here.
  const startOver = useCallback(
    (result: ActionResult) => {
      if (!result.ok || plan) return;
      setKind("renewing");
      setPeriod("1-month");
      setPrice("");
      setDays("");
      setCurrency(defaultCurrency);
    },
    [plan, defaultCurrency],
  );
  const fixedByTelegram = stars && kind === "renewing";
  const [price, setPrice] = useState(plan?.price ?? "");
  const [currency, setCurrency] = useState(plan?.currency ?? defaultCurrency);
  const [days, setDays] = useState(String(plan?.days ?? ""));
  const amount = parseMoney(price, stars ? "XTR" : currency);
  return (
    <ActionForm
      action={action}
      values={{ community: communityId, ...(plan ? { plan: plan.id } : {}) }}
      className="space-y-5"
      testId={plan ? "plan-edit-form" : "plan-form"}
      clearOnOk={!plan}
      onDone={startOver}
    >
      <div>
        <label htmlFor={`${uid}-name`} className="mb-1 block font-semibold">
          Name
        </label>
        <input
          id={`${uid}-name`}
          name="name"
          required
          maxLength={60}
          defaultValue={plan?.name}
          placeholder="Monthly member"
          className="field"
          data-testid="plan-name"
        />
        <Wrong name="name" />
      </div>
      <fieldset>
        <legend className="mb-1 font-semibold">How is it paid?</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {(
            [
              ["renewing", "Renews on its own", "Until the member turns it off"],
              ["fixed", "One-time pass", "Paid once, ends by itself"],
            ] as const
          ).map(([value, label, hint]) => (
            <label
              key={value}
              className="flex gap-3 rounded-control border border-edge bg-room p-3 has-checked:border-ink has-checked:bg-glow"
            >
              <input
                type="radio"
                name="kind"
                value={value}
                checked={kind === value}
                onChange={() => choose(value)}
                className="choice"
                data-testid={`plan-kind-${value}`}
              />
              <span>
                <span className="block font-semibold">{label}</span>
                <span className="text-[0.9375rem] text-soft">{hint}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="grid gap-5 sm:grid-cols-2">
        {fixedByTelegram ? (
          <p className="self-end text-soft">
            Telegram renews every 30 days. Other lengths are possible as a one-time pass.
          </p>
        ) : (
          <div>
            <label htmlFor={`${uid}-period`} className="mb-1 block font-semibold">
              Length
            </label>
            <select
              id={`${uid}-period`}
              name="period"
              value={period}
              onChange={(e) => setPeriod(e.target.value)}
              className="field"
              data-testid="plan-period"
            >
              {options.map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </div>
        )}
        {period === "custom" && !fixedByTelegram && (
          <div>
            <label htmlFor={`${uid}-days`} className="mb-1 block font-semibold">
              Number of days
            </label>
            <input
              id={`${uid}-days`}
              name="days"
              type="number"
              min={1}
              max={730}
              required
              value={days}
              onChange={(e) => setDays(e.target.value)}
              className="field"
              data-testid="plan-days"
            />
            <Wrong name="days" />
          </div>
        )}
      </div>
      <div className="grid gap-5 sm:grid-cols-2">
        <div>
          <label htmlFor={`${uid}-price`} className="mb-1 block font-semibold">
            {stars ? "Price in Stars" : "Price"}
          </label>
          <input
            id={`${uid}-price`}
            name="price"
            inputMode={stars ? "numeric" : "decimal"}
            required
            value={price}
            onChange={(e) => setPrice(e.target.value)}
            aria-describedby={`${uid}-pays`}
            placeholder={stars ? "500" : "12.50"}
            className="field"
            data-testid="plan-price"
            autoComplete="off"
          />
          <Wrong name="price" />
        </div>
        {!stars && (
          <div>
            <label htmlFor={`${uid}-currency`} className="mb-1 block font-semibold">
              Currency
            </label>
            <select
              id={`${uid}-currency`}
              name="currency"
              value={currency}
              onChange={(e) => setCurrency(e.target.value)}
              className="field"
              data-testid="plan-currency"
            >
              {currencies.map((c) => (
                <option key={c.code} value={c.code}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
        )}
        {/* What they typed, read back. A comma or a zero too many shows here, before anybody pays it. */}
        <p id={`${uid}-pays`} className="-mt-2 sm:col-span-2" data-testid="plan-preview">
          {!price.trim() ? (
            <span className="text-soft">You see here what members pay.</span>
          ) : amount ? (
            <>
              Members pay <strong>{formatMoney(amount, stars ? "XTR" : currency)}</strong>{" "}
              {fixedByTelegram
                ? "every 30 days"
                : period === "custom"
                  ? `once, for ${days || "…"} days`
                  : kind === "renewing"
                    ? options.find(([key]) => key === period)?.[1].toLowerCase()
                    : `once, for ${options.find(([key]) => key === period)?.[1]}`}
              .
              {stars &&
                ` That is worth about ${formatMoney(Math.round(amount * STAR_IN_USD * 100), "USD")} to you.`}
            </>
          ) : (
            <span className="text-soft">
              {stars ? "Write a whole number, like 500." : "Write it like 12 or 12.50."}
            </span>
          )}
        </p>
      </div>
      <div>
        <label htmlFor={`${uid}-description`} className="mb-1 block font-semibold">
          What members get (optional)
        </label>
        <textarea
          id={`${uid}-description`}
          name="description"
          rows={2}
          maxLength={500}
          defaultValue={plan?.description}
          className="field"
          data-testid="plan-description"
        />
      </div>
      <Submit testId="plan-save">{plan ? "Save plan" : "Add plan"}</Submit>
    </ActionForm>
  );
}
