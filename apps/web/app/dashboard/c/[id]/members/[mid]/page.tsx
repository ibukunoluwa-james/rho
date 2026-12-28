import { formatMoney, PermanentError } from "@rho/core";
import { findMoveTargets, getMember } from "@rho/engine";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import {
  extendMemberAction,
  giftMemberAction,
  moveMemberAction,
  refundPaymentAction,
  removeExemptionAction,
  removeMemberAction,
  retryMemberAction,
  unblockMemberAction,
} from "@/app/dashboard/actions.ts";
import { Confirm } from "@/components/confirm.tsx";
import { ActionForm, Submit } from "@/components/form.tsx";
import { RefreshEvery } from "@/components/live.tsx";
import { Day, Empty, Field, Notice, PaidTimeLine, Section, Status, When } from "@/components/ui.tsx";
import { countryName } from "@/lib/countries.ts";
import { describeHistory, PAYMENT_KIND, PAYMENT_STATUS, PLACE_NAME, PROVIDER_NAME } from "@/lib/history.ts";
import { first } from "@/lib/input.ts";
import { getCtx } from "@/lib/runtime.ts";
import { requireCommunity } from "@/lib/session.ts";

export const metadata = { title: "Member" };
type Props = {
  params: Promise<{ id: string; mid: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

async function load(creatorId: string, communityId: string, membershipId: string) {
  try {
    return await getMember(await getCtx(), creatorId, communityId, membershipId);
  } catch (err) {
    if (err instanceof PermanentError && err.code === "not_found") notFound();
    throw err;
  }
}

export default async function Member({ params, searchParams }: Props) {
  const { id, mid } = await params;
  const { creator, community: c } = await requireCommunity(id, `/members/${mid}`);
  const {
    membership: m,
    status,
    member,
    identity,
    plan,
    payments,
    history,
    exemption,
  } = await load(creator.id, c.id, mid);
  const ctx = await getCtx();
  const now = ctx.now();
  const moveSearch = first((await searchParams).move).slice(0, 100);
  const targets = moveSearch ? await findMoveTargets(ctx, creator.id, c.id, m.id, moveSearch) : [];
  const name = member?.name ?? identity?.username ?? identity?.externalUserId ?? "This member";
  const place = PLACE_NAME[c.platform];
  const values = { community: c.id, member: m.id };
  const inside = m.desired === "in";
  const currentStart =
    payments.filter((p) => p.status === "succeeded" && p.periodEnd > now).at(-1)?.periodStart ??
    m.accessGrantedAt;
  // We charge Paystack cards ourselves, so there the next charge moves along with the extra days.
  const biller = payments.find((p) => p.provider !== "manual")?.provider;
  const renewsAt = m.autoRenew && biller && biller !== "paystack" ? PROVIDER_NAME[biller] : null;
  const charged = m.autoRenew ? " They are not charged again." : "";

  const facts: [string, ReactNode][] = [
    ["Email", member?.email ?? "Not given"],
    ["Country", member?.country ? countryName(member.country) : "Not given"],
    [
      c.platform === "whatsapp" ? "Phone number" : "Account",
      identity
        ? `${identity.username ? `@${identity.username}, ` : ""}${identity.externalUserId}`
        : "Deleted",
    ],
    [
      "Plan",
      plan
        ? `${plan.name}${m.priceMinor && m.priceCurrency ? `, ${formatMoney(m.priceMinor, m.priceCurrency)}` : ""}`
        : "No plan",
    ],
    ["Renews on its own", m.autoRenew ? "Yes" : "No"],
    ["Paid until", m.paidThrough ? <When key="p" at={m.paidThrough} /> : "No paid time"],
    [
      "Access ends",
      m.removeAt ? <When key="r" at={m.removeAt} /> : exemption && inside ? "No end date" : "No access",
    ],
  ];

  return (
    <>
      {status === "removing" && <RefreshEvery seconds={3} />}
      <p>
        <Link className="link" href={`/dashboard/c/${c.id}/members`}>
          All members
        </Link>
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-2">
        <h1 className="text-title break-words font-bold" data-testid="member-name">
          {name}
        </h1>
        <span data-testid="member-status">
          <Status value={status} left={m.waitingFor === "member" && m.joinedAt !== null} />
        </span>
      </div>

      {inside && currentStart && (
        <div className="mt-4">
          <PaidTimeLine from={currentStart} until={m.removeAt} now={now} />
        </div>
      )}
      {m.lastRenewalError && inside && (
        <div className="mt-4">
          <Notice tone="stop" title="The last renewal was not paid">
            {name} was sent a link to fix it. Without a payment, access ends{" "}
            {m.removeAt ? (
              <>
                on <When at={m.removeAt} />
              </>
            ) : (
              "soon"
            )}
            .
          </Notice>
        </div>
      )}
      {m.accessError && (
        <div className="mt-4">
          <Notice
            tone="stop"
            title={
              inside
                ? `Paid, but could not be let into the ${place}`
                : `Could not be removed from the ${place}`
            }
            testId="access-error"
          >
            <p>{m.accessError}</p>
            <ActionForm action={retryMemberAction} values={values} className="mt-3">
              <Submit small tone="plain" testId="retry">
                Try again now
              </Submit>
            </ActionForm>
          </Notice>
        </div>
      )}
      {m.needsDecision && (
        <div className="mt-4">
          <Notice tone="stop" title="Please decide">
            The paid time is over, but the payment provider has not confirmed it. Add days if you know they
            paid, or remove them.
          </Notice>
        </div>
      )}

      <div className="mt-8 grid gap-x-12 gap-y-10 lg:grid-cols-[3fr_2fr]">
        <div>
          <Section title="Details">
            <dl className="divide-y divide-line border-y border-line">
              {facts.map(([label, value]) => (
                <div key={label} className="grid gap-x-4 py-2.5 sm:grid-cols-[11rem_1fr]">
                  <dt className="text-soft">{label}</dt>
                  <dd className="break-words font-medium">{value}</dd>
                </div>
              ))}
            </dl>
          </Section>

          <Section title="Payments">
            {payments.length === 0 ? (
              <Empty title="No payments yet" />
            ) : (
              <ul className="divide-y divide-line border-y border-line" data-testid="payments">
                {payments.map((p) => (
                  <li key={p.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3">
                    <div>
                      <p className="font-semibold">
                        {p.provider === "manual"
                          ? PAYMENT_KIND[p.kind]
                          : `${formatMoney(p.amountMinor, p.currency)}, ${(PAYMENT_KIND[p.kind] ?? p.kind).toLowerCase()}`}
                      </p>
                      <p className="text-[0.9375rem] text-soft">
                        <Day at={p.periodStart} /> to <Day at={p.periodEnd} /> (UTC)
                        {p.provider === "manual" ? "" : `, ${PROVIDER_NAME[p.provider]}`}
                      </p>
                      {p.note && <p className="text-[0.9375rem]">{p.note}</p>}
                    </div>
                    {p.provider !== "manual" && (
                      <div className="flex items-center gap-3">
                        <span className={p.status === "succeeded" ? "" : "font-semibold text-stop"}>
                          {PAYMENT_STATUS[p.status]}
                          {p.status === "succeeded" &&
                            p.amountRefundedMinor > 0 &&
                            `, ${formatMoney(p.amountRefundedMinor, p.currency)} given back`}
                        </span>
                        {p.status === "succeeded" && (
                          <Confirm
                            trigger="Refund"
                            title={`Refund ${formatMoney(p.amountMinor - p.amountRefundedMinor, p.currency)} to ${name}?`}
                            confirm="Refund now"
                            action={refundPaymentAction}
                            values={{ ...values, payment: p.id }}
                            small
                            testId="refund"
                          >
                            <p>
                              The money goes back to {name}. This cannot be undone. The time this payment
                              bought ends at once, so they lose access unless another payment still covers
                              them.
                            </p>
                          </Confirm>
                        )}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Section>

          <Section title="History">
            {history.length === 0 ? (
              <p className="text-soft">Nothing yet.</p>
            ) : (
              <ol className="space-y-3" data-testid="history">
                {history.map((h) => (
                  <li key={h.id}>
                    <p>{describeHistory(h)}</p>
                    <p className="text-[0.9375rem] text-soft">
                      <When at={h.at} />
                    </p>
                  </li>
                ))}
              </ol>
            )}
          </Section>
        </div>

        <div>
          <Section title="Give more time">
            <ActionForm
              action={extendMemberAction}
              values={values}
              className="space-y-4"
              testId="extend-form"
              clearOnOk
            >
              <Field
                label="Days to add"
                name="days"
                hint={
                  inside && m.paidThrough && m.paidThrough > now
                    ? `Added after the time that is already paid.${renewsAt ? ` ${renewsAt} still charges on the usual date.` : ""}`
                    : "Counts from now, and lets them back in."
                }
              >
                {({ id: fieldId, describedBy }) => (
                  <input
                    id={fieldId}
                    name="days"
                    type="number"
                    min={1}
                    max={3650}
                    defaultValue={7}
                    required
                    aria-describedby={describedBy}
                    className="field max-w-32"
                    data-testid="extend-days"
                  />
                )}
              </Field>
              <Field label="Note for yourself (optional)" name="note">
                {({ id: fieldId }) => (
                  <input
                    id={fieldId}
                    name="note"
                    maxLength={300}
                    className="field"
                    data-testid="extend-note"
                  />
                )}
              </Field>
              <Submit tone="plain" testId="extend-submit">
                Add days
              </Submit>
            </ActionForm>
          </Section>

          <Section title="Free place">
            {exemption ? (
              <>
                <p>
                  {name} can stay without paying
                  {exemption.endsAt ? (
                    <>
                      {" "}
                      until <When at={exemption.endsAt} />
                    </>
                  ) : (
                    ", with no end date"
                  )}
                  .
                </p>
                <div className="mt-3">
                  <Confirm
                    trigger="End free place"
                    title={`End the free place of ${name}?`}
                    confirm="End it"
                    action={removeExemptionAction}
                    values={{ community: c.id, account: exemption.externalUserId }}
                    testId="exemption-end"
                  >
                    <p>If they have no paid time left, they are removed from the {place} now.</p>
                  </Confirm>
                </div>
              </>
            ) : (
              <ActionForm action={giftMemberAction} values={values} className="space-y-4" testId="gift-form">
                <Field
                  label="Until (optional)"
                  name="endsAt"
                  hint="End of that day, UTC. Leave empty for no end date."
                >
                  {({ id: fieldId, describedBy }) => (
                    <input
                      id={fieldId}
                      name="endsAt"
                      type="date"
                      aria-describedby={describedBy}
                      className="field max-w-48"
                      data-testid="gift-until"
                    />
                  )}
                </Field>
                <Submit tone="plain" testId="gift-submit">
                  Give a free place
                </Submit>
              </ActionForm>
            )}
          </Section>

          <Section
            title="Move to another account"
            lead="For somebody who lost their account, or paid with the wrong one. They sign in with the other account first, so it shows up here."
          >
            <search>
              <form className="flex gap-2">
                <label htmlFor="move" className="sr-only">
                  Find the other account
                </label>
                <input
                  id="move"
                  name="move"
                  type="search"
                  defaultValue={moveSearch}
                  placeholder="Name, email or username"
                  className="field"
                  data-testid="move-search"
                />
                <button type="submit" className="btn btn-plain" data-testid="move-search-go">
                  Find
                </button>
              </form>
            </search>
            {moveSearch && targets.length === 0 && (
              <p className="mt-3 text-soft">No account without a membership matches “{moveSearch}”.</p>
            )}
            <ul className="mt-3 divide-y divide-line">
              {targets.map((t) => {
                const other = t.name ?? t.username ?? t.externalUserId;
                return (
                  <li key={t.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                    <span className="min-w-0 break-words">
                      <span className="font-semibold">{other}</span>{" "}
                      <span className="text-soft">{t.username ? `@${t.username}` : t.externalUserId}</span>
                    </span>
                    <Confirm
                      trigger="Move here"
                      title={`Move the membership to ${other}?`}
                      confirm="Move it"
                      tone="main"
                      action={moveMemberAction}
                      values={{ ...values, to: t.id }}
                      small
                      testId="move"
                    >
                      <p>
                        {other} gets the paid time and the payment history. {name} loses access.
                      </p>
                    </Confirm>
                  </li>
                );
              })}
            </ul>
          </Section>

          <Section title={m.banned ? "Blocked" : "End the membership"}>
            {m.banned ? (
              <>
                <p>This account cannot get in or buy a plan.</p>
                <ActionForm action={unblockMemberAction} values={values} className="mt-3">
                  <Submit tone="plain" testId="unblock">
                    Unblock
                  </Submit>
                </ActionForm>
              </>
            ) : (
              <div className="flex flex-wrap gap-3">
                {(inside || m.actual !== "out") && (
                  <Confirm
                    trigger="Remove"
                    title={`Remove ${name}?`}
                    confirm="Remove now"
                    action={removeMemberAction}
                    values={values}
                    testId="remove"
                  >
                    <p>
                      {name} loses access to the {place} now, even if there is paid time left.{charged} No
                      money is given back. Use Refund for that. They can buy a plan again later.
                    </p>
                    <Field label="Note for yourself (optional)" name="note" scope="remove">
                      {({ id: fieldId }) => (
                        <input id={fieldId} name="note" maxLength={300} className="field" />
                      )}
                    </Field>
                  </Confirm>
                )}
                <Confirm
                  trigger="Block"
                  title={`Block ${name}?`}
                  confirm="Block now"
                  action={removeMemberAction}
                  values={{ ...values, block: "true" }}
                  testId="block"
                >
                  <p>
                    {name} loses access to the {place} now and cannot buy a plan again until you unblock them.
                    {charged} No money is given back.
                  </p>
                  <Field label="Note for yourself (optional)" name="note" scope="block">
                    {({ id: fieldId }) => (
                      <input id={fieldId} name="note" maxLength={300} className="field" />
                    )}
                  </Field>
                </Confirm>
              </div>
            )}
          </Section>
        </div>
      </div>
    </>
  );
}
