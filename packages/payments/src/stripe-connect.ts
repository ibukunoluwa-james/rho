import type { AccountCheck } from "@rho/core";
import type Stripe from "stripe";

/** What Stripe calls a missing detail, and what we call it. First match wins. */
const NEEDS: [RegExp, string][] = [
  [/external_account/, "Add the bank account Stripe should pay into."],
  [/tos_acceptance/, "Accept Stripe's terms of service."],
  [/verification\.(additional_)?document|documents/, "Upload an identity or business document."],
  [/business_profile/, "Finish describing your business."],
  [/business_type/, "Tell Stripe whether you are a person or a company."],
  [
    /representative|relationship|owners|directors|executives|person_/,
    "Add the people who own or run the business.",
  ],
  [/company/, "Finish your company details."],
  [/individual/, "Finish your personal details."],
];

export function describeAccount(account: Stripe.Account): AccountCheck {
  const problems = new Set<string>();
  const r = account.requirements;
  const reason = r?.disabled_reason;
  if (reason?.startsWith("rejected")) {
    problems.add("Stripe has closed this account. Contact Stripe support.");
  } else {
    if (!account.details_submitted) problems.add("Finish setting up your Stripe account.");
    for (const item of [...(r?.past_due ?? []), ...(r?.currently_due ?? [])]) {
      problems.add(
        NEEDS.find(([pattern]) => pattern.test(item))?.[1] ?? "Stripe needs a few more details from you.",
      );
    }
    if (!account.charges_enabled && problems.size === 0) {
      problems.add(
        (r?.pending_verification?.length ?? 0) > 0 || reason === "requirements.pending_verification"
          ? "Stripe is checking your details. This can take a few days."
          : "Stripe is not letting this account take payments yet. Open your Stripe dashboard to see why.",
      );
    }
  }
  return {
    ok: account.charges_enabled,
    country: account.country,
    defaultCurrency: account.default_currency?.toUpperCase(),
    problems: [...problems],
  };
}
