import { creatorMayAddMembers, platformFee } from "@rho/engine";
import { dailySummaryAction, startBillingAction } from "@/app/dashboard/actions.ts";
import { signOutCreator } from "@/app/login/actions.ts";
import { ActionForm, Submit } from "@/components/form.tsx";
import { PaymentAccounts } from "@/components/payment-accounts.tsx";
import { Notice, PageTitle, Section, When } from "@/components/ui.tsx";
import { first } from "@/lib/input.ts";
import { getCtx } from "@/lib/runtime.ts";
import { requireCreator } from "@/lib/session.ts";

export const metadata = { title: "Account" };

export default async function Account({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const creator = await requireCreator("/dashboard/account");
  const ctx = await getCtx();
  const q = await searchParams;
  const now = ctx.now();
  const fee = await platformFee(ctx);
  const trialLeft = creator.trialEndsAt !== null && creator.trialEndsAt > now;
  const subscribed = creator.billingStatus === "active" || creator.billingStatus === "past_due";
  return (
    <>
      <PageTitle lead={`Signed in as ${creator.email}`}>Account</PageTitle>
      {first(q.stripe) === "failed" && (
        <div className="mb-6">
          <Notice tone="stop">Stripe did not answer as expected. Please try again below.</Notice>
        </div>
      )}

      {ctx.platformBilling && creator.billingStatus !== "exempt" && (
        <Section title="Our fee">
          <div className="max-w-2xl" data-testid="our-fee" data-status={creator.billingStatus}>
            {first(q.paid) === "1" && creator.billingStatus !== "active" && (
              <p className="mb-3 font-semibold">
                Thank you. Your payment is being confirmed, which takes a moment.
              </p>
            )}
            <p>
              {creator.billingStatus === "active" && "Your subscription is active."}
              {creator.billingStatus === "past_due" &&
                "Your last payment to us did not go through. Please update your card."}
              {creator.billingStatus === "canceled" && "Your subscription has ended."}
              {creator.billingStatus === "trialing" &&
                (trialLeft && creator.trialEndsAt ? (
                  <>
                    You are using the free trial until <When at={creator.trialEndsAt} />.
                  </>
                ) : (
                  "Your free trial is over."
                ))}
            </p>
            {fee && (
              <p className="mt-2" data-testid="fee-price">
                {subscribed ? "It costs" : "After the trial it costs"} <strong>{fee} a month</strong>, however
                many members you have. The fees of Stripe or Paystack for each payment are separate.
              </p>
            )}
            {!creatorMayAddMembers(ctx, creator) && (
              <p className="mt-2 font-semibold text-stop">
                New people cannot join until you subscribe. Your members keep their access, and removals keep
                running.
              </p>
            )}
            <ActionForm action={startBillingAction} className="mt-4">
              <Submit
                tone={subscribed ? "plain" : "main"}
                busy="Opening the payment page…"
                testId="our-fee-button"
              >
                {subscribed ? "Change card or cancel" : "Subscribe"}
              </Submit>
            </ActionForm>
          </div>
        </Section>
      )}

      <Section
        title="Where your members’ money goes"
        lead="Payments go straight to your own account. We never hold them."
      >
        <div className="max-w-2xl">
          <PaymentAccounts ctx={ctx} creatorId={creator.id} />
        </div>
      </Section>

      <Section title="Emails to you">
        <ActionForm action={dailySummaryAction} className="max-w-2xl space-y-4" testId="summary-form">
          <label className="flex gap-3">
            <input
              type="checkbox"
              name="on"
              defaultChecked={creator.dailySummary}
              className="choice"
              data-testid="daily-summary"
            />
            <span>
              <span className="block font-semibold">Send me a daily summary</span>
              <span className="text-soft">
                Who joined, renewed and left, and what needs you. We always write when something is wrong.
              </span>
            </span>
          </label>
          <Submit tone="plain" testId="summary-save">
            Save
          </Submit>
        </ActionForm>
      </Section>

      <form action={signOutCreator} className="mt-10 border-t border-line pt-6">
        <button type="submit" className="btn btn-plain" data-testid="account-sign-out">
          Sign out
        </button>
      </form>
    </>
  );
}
