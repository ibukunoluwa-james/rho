import { PROVIDERS_BY_PLATFORM } from "@rho/core";
import { type CommunityRow, type Ctx, listPaymentAccounts } from "@rho/engine";
import {
  chooseAccountAction,
  connectPaystackAction,
  recheckAccountAction,
  startStripeAction,
} from "@/app/dashboard/actions.ts";
import { CopyLink } from "@/components/copy.tsx";
import { ActionForm, Submit } from "@/components/form.tsx";
import { Field, Light } from "@/components/ui.tsx";
import { COUNTRIES, countryName } from "@/lib/countries.ts";
import { PROVIDER_NAME } from "@/lib/history.ts";

/** Lists the creator's accounts and offers to connect more. On a setup page it also picks one. */
export async function PaymentAccounts({
  ctx,
  creatorId,
  community,
}: {
  ctx: Ctx;
  creatorId: string;
  community?: CommunityRow;
}) {
  const accounts = (await listPaymentAccounts(ctx, creatorId)).filter(
    (a) => !community || PROVIDERS_BY_PLATFORM[community.platform].includes(a.provider),
  );
  const values: Record<string, string> = community ? { community: community.id } : {};
  const stripe = accounts.find((a) => a.provider === "stripe");
  const webAccounts = community?.platform !== "telegram";
  const nothingToConnect = webAccounts && !ctx.stripe && !ctx.payments.paystack;
  const offerPaystack =
    webAccounts &&
    ctx.payments.paystack &&
    !accounts.some((a) => a.provider === "paystack" && a.status === "active");
  const paystackForm = (
    <ActionForm
      action={connectPaystackAction}
      values={values}
      className="max-w-md space-y-4"
      testId="paystack-form"
      clearOnOk
    >
      <p>
        <span className="font-bold">Paystack</span> works for businesses in Nigeria, Ghana, Kenya, South
        Africa, Côte d’Ivoire, Egypt and Rwanda.
      </p>
      <Field
        label="Secret key"
        name="secretKey"
        hint="In Paystack, open Settings, then API Keys & Webhooks. It starts with sk_live_. We try it out, then store it encrypted."
        scope="paystack"
      >
        {({ id, describedBy }) => (
          <input
            id={id}
            name="secretKey"
            type="password"
            autoComplete="off"
            required
            aria-describedby={describedBy}
            className="field"
            data-testid="paystack-key"
          />
        )}
      </Field>
      <Submit tone={ctx.stripe ? "plain" : "main"} busy="Trying the key…" testId="paystack-connect">
        Connect Paystack
      </Submit>
    </ActionForm>
  );
  return (
    <div className="space-y-6">
      {accounts.length > 0 && (
        <ul className="divide-y divide-line border-y border-line" data-testid="payment-accounts">
          {accounts.map((a) => {
            const used = community?.paymentAccountId === a.id;
            return (
              <li key={a.id} className="py-4" data-testid={`account-${a.provider}`} data-status={a.status}>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <p className="flex items-center gap-2 font-bold">
                      <Light state={a.status === "active" ? "on" : "warn"} />
                      {PROVIDER_NAME[a.provider]}
                    </p>
                    <p className="text-soft">
                      {a.status === "active" ? "Can take payments" : "Not ready yet"}
                      {a.country ? `, ${countryName(a.country)}` : ""}
                      {used ? ", used by this community" : ""}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {community && !used && a.status === "active" && (
                      <ActionForm action={chooseAccountAction} values={{ ...values, account: a.id }}>
                        <Submit small testId="account-use">
                          Use this one
                        </Submit>
                      </ActionForm>
                    )}
                    <ActionForm action={recheckAccountAction} values={{ account: a.id }}>
                      <Submit small tone="plain" testId="account-check">
                        Check again
                      </Submit>
                    </ActionForm>
                  </div>
                </div>
                {a.problems.length > 0 && (
                  <ul className={`mt-2 ${a.status === "active" ? "text-soft" : "list-disc pl-5 text-stop"}`}>
                    {a.problems.map((p) => (
                      <li key={p}>{a.status === "active" ? `Note: ${p}` : p}</li>
                    ))}
                  </ul>
                )}
                {a.provider === "paystack" && (
                  <div className="mt-3">
                    <p>
                      <span className="font-semibold">One more step at Paystack.</span> Open Settings, then
                      API Keys & Webhooks, and paste this address into Webhook URL. It tells us at once when
                      somebody pays.
                    </p>
                    <p className="mt-2 flex flex-wrap items-center gap-2">
                      <code className="break-all rounded-control bg-wall px-2 py-1 text-[0.9375rem]">{`${ctx.config.APP_URL}/api/webhooks/paystack/${a.id}`}</code>
                      <CopyLink
                        value={`${ctx.config.APP_URL}/api/webhooks/paystack/${a.id}`}
                        label="Copy address"
                      />
                    </p>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {webAccounts && ctx.stripe && stripe?.status !== "active" && (
        <ActionForm
          action={startStripeAction}
          values={values}
          className="max-w-md space-y-4"
          testId="stripe-form"
        >
          <p>
            <span className="font-bold">Stripe</span> takes cards and local payment methods. The account is
            yours, and so is the money. You fill in your details on Stripe’s own pages.
          </p>
          {!stripe && (
            <Field label="Country of your business" name="country" scope="stripe">
              {({ id }) => (
                <select
                  id={id}
                  name="country"
                  required
                  defaultValue=""
                  className="field"
                  data-testid="stripe-country"
                >
                  <option value="" disabled>
                    Choose a country
                  </option>
                  {COUNTRIES.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.name}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          )}
          <Submit busy="Opening Stripe…" testId="stripe-connect">
            {stripe ? "Finish at Stripe" : "Connect Stripe"}
          </Submit>
        </ActionForm>
      )}

      {offerPaystack &&
        (accounts.some((a) => a.status === "active") ? (
          <details>
            <summary className="link inline-flex min-h-11 items-center" data-testid="paystack-more">
              Connect Paystack as well
            </summary>
            <div className="mt-3">{paystackForm}</div>
          </details>
        ) : (
          paystackForm
        ))}
      {nothingToConnect && (
        <p className="text-soft">
          Taking payments is not set up on this server yet. Ask the person who runs it to add Stripe or
          Paystack.
        </p>
      )}
    </div>
  );
}
