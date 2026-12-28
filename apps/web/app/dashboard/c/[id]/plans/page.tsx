import { currencyExponent, formatMoney } from "@rho/core";
import { listPaymentAccounts, listPlans, planLabel } from "@rho/engine";
import { savePlanAction, setPlanActiveAction } from "@/app/dashboard/actions.ts";
import { Confirm } from "@/components/confirm.tsx";
import { ActionForm, Submit } from "@/components/form.tsx";
import { PlanForm } from "@/components/plan-form.tsx";
import { Empty, Light, PageTitle, Section } from "@/components/ui.tsx";
import { CURRENCIES, PAYSTACK_CURRENCIES } from "@/lib/countries.ts";
import { periodKey } from "@/lib/input.ts";
import { getCtx } from "@/lib/runtime.ts";
import { requireCommunity } from "@/lib/session.ts";

export const metadata = { title: "Plans" };

export default async function Plans({ params }: { params: Promise<{ id: string }> }) {
  const { creator, community: c } = await requireCommunity((await params).id, "/plans");
  const ctx = await getCtx();
  const [plans, accounts] = await Promise.all([listPlans(ctx, c.id), listPaymentAccounts(ctx, creator.id)]);
  const account = accounts.find((a) => a.id === c.paymentAccountId);
  const stars = c.platform === "telegram";
  const listed =
    account?.provider === "paystack" ? CURRENCIES.filter((x) => PAYSTACK_CURRENCIES.has(x.code)) : CURRENCIES;
  const own = account?.defaultCurrency;
  // The account's own currency is always offered, also when it is not on our short list.
  const currencies =
    own && !stars && !listed.some((x) => x.code === own) ? [{ code: own, name: own }, ...listed] : listed;
  const form = {
    action: savePlanAction,
    communityId: c.id,
    stars,
    currencies,
    defaultCurrency: own ?? "USD",
  };
  return (
    <>
      <PageTitle
        lead={
          stars
            ? "Members pay with Telegram Stars, inside your bot."
            : "Members choose one of these when they join."
        }
      >
        Plans
      </PageTitle>
      {plans.length === 0 ? (
        <Empty title="No plans yet">Add your first one below. You can change it later.</Empty>
      ) : (
        <ul className="room divide-y divide-line">
          {plans.map((p) => (
            <li key={p.id} className="p-4 sm:p-5" data-testid="plan">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="flex items-center gap-2 text-lg font-bold">
                    <Light state={p.active ? "on" : "off"} />
                    {p.name}
                  </p>
                  <p>
                    {formatMoney(p.amountMinor, p.currency)} {planLabel(p)}
                  </p>
                  {p.description && <p className="mt-1 max-w-xl text-soft">{p.description}</p>}
                  {!p.active && <p className="mt-1 text-soft">Not on sale</p>}
                </div>
                {p.active ? (
                  <Confirm
                    trigger="Stop selling"
                    title={`Stop selling ${p.name}?`}
                    confirm="Stop selling"
                    tone="main"
                    action={setPlanActiveAction}
                    values={{ community: c.id, plan: p.id, active: "false" }}
                    small
                    testId="plan-stop"
                  >
                    <p>
                      New members cannot choose it any more. People who already have it keep it, and it keeps
                      renewing for them.
                    </p>
                  </Confirm>
                ) : (
                  <ActionForm
                    action={setPlanActiveAction}
                    values={{ community: c.id, plan: p.id, active: "true" }}
                  >
                    <Submit tone="plain" small testId="plan-start">
                      Sell again
                    </Submit>
                  </ActionForm>
                )}
              </div>
              <details className="mt-3">
                <summary className="link inline-block min-h-6" data-testid="plan-edit">
                  Change this plan
                </summary>
                <p className="mb-4 mt-3 max-w-xl text-soft">
                  A new price only counts for people who join from now on. Everybody else keeps paying what
                  they agreed to.
                </p>
                <div className="max-w-xl">
                  <PlanForm
                    {...form}
                    plan={{
                      id: p.id,
                      name: p.name,
                      description: p.description ?? "",
                      kind: p.kind,
                      period: periodKey(p.periodUnit, p.periodCount),
                      days: p.periodCount,
                      price: (p.amountMinor / 10 ** currencyExponent(p.currency)).toFixed(
                        currencyExponent(p.currency),
                      ),
                      currency: p.currency,
                    }}
                  />
                </div>
              </details>
            </li>
          ))}
        </ul>
      )}
      <Section title="Add a plan">
        <div className="max-w-xl">
          <PlanForm {...form} />
        </div>
      </Section>
    </>
  );
}
