import { listLeftByThemselves, listMembers, type MemberListItem } from "@rho/engine";
import Link from "next/link";
import type { ReactNode } from "react";
import { extendMemberAction, removeMemberAction, retryMemberAction } from "@/app/dashboard/actions.ts";
import { Confirm } from "@/components/confirm.tsx";
import { ActionForm, Submit } from "@/components/form.tsx";
import { Day, Empty, PageTitle, Section } from "@/components/ui.tsx";
import { PLACE_NAME } from "@/lib/history.ts";
import { getCtx } from "@/lib/runtime.ts";
import { requireCommunity } from "@/lib/session.ts";

export const metadata = { title: "Needs attention" };

const nameOf = (m: MemberListItem) => m.name ?? m.username ?? m.externalUserId;

export default async function Attention({ params }: { params: Promise<{ id: string }> }) {
  const { creator, community: c } = await requireCommunity((await params).id, "/attention");
  const ctx = await getCtx();
  const [{ items, total }, left] = await Promise.all([
    listMembers(ctx, creator.id, c.id, { filter: "attention", pageSize: 200 }),
    listLeftByThemselves(ctx, creator.id, c.id),
  ]);
  const decide = items.filter((m) => m.needsDecision);
  const rest = items.filter((m) => !m.needsDecision);
  const stillInside = rest.filter((m) => m.status === "removing" || m.status === "blocked");
  const outside = rest.filter((m) => !stillInside.includes(m));
  const place = PLACE_NAME[c.platform];
  const row = (m: MemberListItem, actions: ReactNode, text: ReactNode) => (
    <li
      key={m.id}
      className="grid gap-3 p-4 sm:grid-cols-[1fr_auto] sm:items-center"
      data-testid="attention-row"
    >
      <div>
        <Link className="link text-lg font-bold" href={`/dashboard/c/${c.id}/members/${m.id}`}>
          {nameOf(m)}
        </Link>
        <p className="mt-1 max-w-xl">{text}</p>
      </div>
      <div className="flex flex-wrap items-start gap-2">{actions}</div>
    </li>
  );
  const values = (m: MemberListItem) => ({ community: c.id, member: m.id });
  const retry = (m: MemberListItem) => (
    <ActionForm action={retryMemberAction} values={values(m)}>
      <Submit small tone="plain" testId="attention-retry">
        Try again
      </Submit>
    </ActionForm>
  );
  const open = (m: MemberListItem, label: string) => (
    <Link
      className="btn btn-plain btn-small"
      href={`/dashboard/c/${c.id}/members/${m.id}`}
      data-testid="attention-open"
    >
      {label}
    </Link>
  );
  return (
    <>
      <PageTitle>Needs attention</PageTitle>
      {items.length === 0 && (
        <Empty title="Nothing needs you right now">
          When somebody cannot be let in or removed, you find them here with the reason and what to do.
        </Empty>
      )}

      {decide.length > 0 && (
        <Section
          title="Please decide"
          lead="Their paid time is over, but the payment provider did not answer when we asked one last time. They are still inside, in case they did pay."
        >
          <ul className="room divide-y divide-line" data-testid="attention-decide">
            {decide.map((m) =>
              row(
                m,
                <>
                  <Confirm
                    trigger="Give 7 days"
                    title={`Give ${nameOf(m)} 7 more days?`}
                    confirm="Add 7 days"
                    tone="main"
                    action={extendMemberAction}
                    values={{ ...values(m), days: "7" }}
                    small
                    testId="decide-keep"
                  >
                    <p>
                      They stay in for free for 7 days. That gives you time to check the payment yourself.
                    </p>
                  </Confirm>
                  <Confirm
                    trigger="Remove"
                    title={`Remove ${nameOf(m)}?`}
                    confirm="Remove now"
                    action={removeMemberAction}
                    values={values(m)}
                    small
                    testId="decide-remove"
                  >
                    <p>They lose access to the {place} now and are not charged again.</p>
                  </Confirm>
                </>,
                <>
                  Paid until <Day at={m.paidThrough} /> (UTC).
                </>,
              ),
            )}
          </ul>
        </Section>
      )}

      {outside.length > 0 && (
        <Section
          title="Paid but not in"
          lead={
            c.platform === "telegram"
              ? "They still have to tap the join button. We remind them after 10 minutes, 1 day and 3 days."
              : "They paid, but are not in yet."
          }
        >
          <ul className="room divide-y divide-line" data-testid="attention-outside">
            {outside.map((m) =>
              row(
                m,
                <>
                  {retry(m)}
                  {open(m, "Refund")}
                </>,
                left.has(m.id) ? (
                  <span data-testid="left-by-themselves">
                    <span className="font-semibold">Left by themselves.</span> We do not pull them back in.
                    They can come back with one tap until <Day at={m.paidThrough} /> (UTC).
                  </span>
                ) : (
                  (m.accessError ??
                    (c.platform === "whatsapp"
                      ? "Waiting for you to let them in. See the To do page."
                      : c.platform === "telegram"
                        ? "Has not tapped the join button yet."
                        : "We are letting them in."))
                ),
              ),
            )}
          </ul>
        </Section>
      )}

      {stillInside.length > 0 && (
        <Section title="Could not be removed" lead="Their access is over, but they are still inside.">
          <ul className="room divide-y divide-line" data-testid="attention-inside">
            {stillInside.map((m) =>
              row(
                m,
                <>
                  {retry(m)}
                  {open(m, "Details")}
                </>,
                m.accessError ?? "We are still trying.",
              ),
            )}
          </ul>
        </Section>
      )}
      {total > items.length && (
        <p className="mt-6 text-soft">
          Showing {items.length} of {total}. The rest appear when these are handled.
        </p>
      )}
    </>
  );
}
