import { listGapRuns, listMembers, type MemberListItem } from "@rho/engine";
import Link from "next/link";
import type { ReactNode } from "react";
import { extendMemberAction, removeMemberAction, retryMemberAction } from "@/app/dashboard/actions.ts";
import { Confirm } from "@/components/confirm.tsx";
import { CopyLink } from "@/components/copy.tsx";
import { ActionForm, Submit } from "@/components/form.tsx";
import { Day, Empty, PageTitle, Section } from "@/components/ui.tsx";
import { newStrangers, people } from "@/lib/checks.ts";
import { PLACE_NAME } from "@/lib/history.ts";
import { joinLink } from "@/lib/links.ts";
import { getCtx } from "@/lib/runtime.ts";
import { requireCommunity } from "@/lib/session.ts";

export const metadata = { title: "Needs attention" };

const nameOf = (m: MemberListItem) => m.name ?? m.username ?? m.externalUserId;

export default async function Attention({ params }: { params: Promise<{ id: string }> }) {
  const { creator, community: c } = await requireCommunity((await params).id, "/attention");
  const ctx = await getCtx();
  const [{ items, total }, left, runs, link] = await Promise.all([
    listMembers(ctx, creator.id, c.id, { filter: "attention", pageSize: 200 }),
    listMembers(ctx, creator.id, c.id, { filter: "left", pageSize: 50 }),
    c.platform === "whatsapp" ? [] : listGapRuns(ctx, creator.id, c.id),
    joinLink(ctx, c),
  ]);
  const strangers = newStrangers(runs);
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
      {items.length + strangers.length === 0 && (
        <Empty title="Nothing needs you right now">
          When somebody cannot be let in or removed, you find them here with the reason and what to do.
        </Empty>
      )}

      {strangers.length > 0 && (
        <Section
          title={`${people(strangers.length)} inside without paying`}
          lead="The last member check found them. Nobody is removed until you have looked."
        >
          <p className="break-words font-semibold" data-testid="attention-strangers">
            {strangers
              .slice(0, 5)
              .map((p) => p.displayName ?? p.externalUserId)
              .join(", ")}
            {strangers.length > 5 && ` and ${strangers.length - 5} more`}
          </p>
          <Link className="btn btn-main mt-4" href={`/dashboard/c/${c.id}/checks`}>
            Choose who stays
          </Link>
        </Section>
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
                m.accessError ??
                  (c.platform === "whatsapp"
                    ? "Waiting for you to let them in. See the To do page."
                    : c.platform === "telegram"
                      ? "Has not tapped the join button yet."
                      : "We are letting them in."),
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

      {left.total > 0 && (
        <Section
          title="Left, still paid"
          lead={`They went away on their own, so we do not pull them back in. There is nothing you must do. If you ask them, this link lets them back into the ${place} while their paid time lasts.`}
        >
          {link && (
            <div className="mb-4">
              <CopyLink value={link} label="Copy the link to come back" testId="copy-return-link" />
            </div>
          )}
          <ul className="room divide-y divide-line" data-testid="attention-left">
            {left.items.map((m) =>
              row(
                m,
                open(m, "Refund"),
                m.paidThrough ? (
                  <>
                    Paid until <Day at={m.paidThrough} /> (UTC).{" "}
                    {m.autoRenew ? "Their plan still renews on its own." : "It does not renew."}
                  </>
                ) : (
                  "Has a place without an end date."
                ),
              ),
            )}
          </ul>
          {left.total > left.items.length && (
            <Link
              className="link mt-4 inline-flex min-h-11 items-center"
              href={`/dashboard/c/${c.id}/members?filter=left`}
            >
              See all {left.total}
            </Link>
          )}
        </Section>
      )}
    </>
  );
}
