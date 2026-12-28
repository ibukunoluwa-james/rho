import { DAY } from "@rho/core";
import { type GapRunRow, listGapRuns } from "@rho/engine";
import Link from "next/link";
import {
  approveCheckAction,
  dismissCheckAction,
  runCheckAction,
  setModeAction,
} from "@/app/dashboard/actions.ts";
import { Confirm } from "@/components/confirm.tsx";
import { ActionForm, Submit } from "@/components/form.tsx";
import { RefreshEvery } from "@/components/live.tsx";
import { Empty, Notice, PageTitle, Section, When } from "@/components/ui.tsx";
import { getCtx } from "@/lib/runtime.ts";
import { requireCommunity } from "@/lib/session.ts";

export const metadata = { title: "Member checks" };

const people = (n: number) => (n === 1 ? "1 person" : `${n} people`);

function summary(r: GapRunRow): string {
  switch (r.status) {
    case "running":
      return "Running now";
    case "clean":
      return "Everybody inside should be inside";
    case "applied":
      return `Put right: ${people(r.removedCount)} removed, ${people(r.toAdd.length)} let back in`;
    case "report_only":
      return `Found ${people(r.toRemove.length)} without paid time. Nobody was removed`;
    case "needs_approval":
      return `Stopped. ${people(r.toRemove.length)} would be removed, so we ask you first`;
    case "approved":
      return `Approved. Removing ${people(r.toRemove.length)} now`;
    case "dismissed":
      return "Dismissed. Nobody was removed";
    case "failed":
      return `Could not finish.${r.error ? ` ${r.error}` : ""}`;
  }
}

export default async function Checks({ params }: { params: Promise<{ id: string }> }) {
  const { creator, community: c } = await requireCommunity((await params).id, "/checks");
  const ctx = await getCtx();
  const now = ctx.now();
  const runs = await listGapRuns(ctx, creator.id, c.id);
  // Only the newest finished list can be acted on. Older ones describe a community of the past.
  const newest = runs.find((r) => r.status !== "running" && r.status !== "failed");
  const open =
    newest &&
    (newest.status === "needs_approval" || newest.status === "report_only") &&
    newest.toRemove.length > 0
      ? newest
      : null;
  const tooOld = open ? open.startedAt.getTime() < now.getTime() - 3 * DAY : false;
  const busy = runs.some(
    (r) =>
      (r.status === "running" && r.startedAt.getTime() > now.getTime() - 3_600_000) ||
      r.status === "approved",
  );
  const on = c.mode === "enforcing";
  const unknown = newest?.unknownCount ?? 0;
  return (
    <>
      <PageTitle lead="Every 6 hours we compare who is inside with who has paid. This finds people who got in another way, and paying members who went missing.">
        Member checks
      </PageTitle>
      {busy && <RefreshEvery seconds={4} />}

      <div className="room flex flex-wrap items-center justify-between gap-4 p-5">
        <div className="max-w-xl">
          <h2 className="text-lg font-bold" data-testid="mode">
            Automatic removal is {on ? "on" : "off"}
          </h2>
          <p className="mt-1 text-soft">
            {on
              ? "People without paid time are removed when a check finds them."
              : "Checks only make a list. Members whose own paid time ends are still removed on time."}
          </p>
        </div>
        {on ? (
          <ActionForm action={setModeAction} values={{ community: c.id, on: "false" }}>
            <Submit tone="plain" testId="mode-off">
              Turn off
            </Submit>
          </ActionForm>
        ) : (
          <Confirm
            trigger="Turn on"
            title="Turn on automatic removal?"
            confirm="Turn on"
            tone="main"
            triggerTone="main"
            action={setModeAction}
            values={{ community: c.id, on: "true" }}
            testId="mode-on"
          >
            <p>
              From the next check, everybody without paid time is removed, except your staff, guests and the
              platform’s own admins.
            </p>
            <p>
              If a check would remove more than 20 people or 5% of the community, whichever is larger, it
              stops and asks you first.
            </p>
          </Confirm>
        )}
      </div>

      {unknown > 0 && (
        <div className="mt-6">
          <Notice title={`${people(unknown)} inside whom we do not know`} testId="unknown-people">
            Telegram does not show bots who is in a group. The group’s own count is higher than ours, so
            please compare the member list in Telegram with your Members page.
          </Notice>
        </div>
      )}

      {open && (
        <Section
          title={`${people(open.toRemove.length)} without paid time`}
          lead={
            <>
              Found on <When at={open.startedAt} />.{" "}
              {open.status === "needs_approval"
                ? "That is more than usual, so nobody was removed."
                : "Nobody was removed."}{" "}
              Tick everybody who should stay. They get a free place.
            </>
          }
        >
          {tooOld ? (
            <Notice>
              This list is more than 3 days old. Run a new check, so you decide about people who are inside
              today.
            </Notice>
          ) : (
            <ActionForm
              action={approveCheckAction}
              values={{ community: c.id, run: open.id }}
              testId="approve-form"
            >
              <fieldset className="room max-h-[60vh] divide-y divide-line overflow-y-auto">
                <legend className="sr-only">Who should stay?</legend>
                {open.toRemove.map((p) => (
                  <label
                    key={p.externalUserId}
                    className="flex items-center gap-3 px-4 py-2.5 has-checked:bg-glow"
                  >
                    <input
                      type="checkbox"
                      name="keep"
                      value={p.externalUserId}
                      className="choice mt-0"
                      data-testid="keep"
                    />
                    <span className="min-w-0 flex-1 break-words">
                      <span className="font-semibold">{p.displayName ?? "Unknown name"}</span>{" "}
                      <span className="text-soft">{p.externalUserId}</span>
                    </span>
                    {p.membershipId && (
                      <Link className="link" href={`/dashboard/c/${c.id}/members/${p.membershipId}`}>
                        Details
                      </Link>
                    )}
                  </label>
                ))}
              </fieldset>
              <p className="mt-4 max-w-2xl">
                Everybody you did not tick is removed now. Each person is checked once more right before that.
              </p>
              <div className="mt-4">
                <Submit tone="stop" busy="Removing…" testId="check-approve">
                  Remove everybody not ticked
                </Submit>
              </div>
            </ActionForm>
          )}
          <ActionForm action={dismissCheckAction} values={{ community: c.id, run: open.id }} className="mt-3">
            <Submit tone="plain" testId="check-dismiss">
              Dismiss this list
            </Submit>
          </ActionForm>
        </Section>
      )}

      <Section title="Past checks">
        <ActionForm action={runCheckAction} values={{ community: c.id }} className="mb-4">
          <Submit tone="plain" testId="check-run">
            Run a check now
          </Submit>
        </ActionForm>
        {runs.length === 0 ? (
          <Empty title="No checks yet">
            The first one runs when you open the community. It only makes a list.
          </Empty>
        ) : (
          <ul className="divide-y divide-line border-y border-line" data-testid="check-runs">
            {runs.map((r) => (
              <li key={r.id} className="py-3" data-status={r.status}>
                <p className="font-semibold">{summary(r)}.</p>
                <p className="text-[0.9375rem] text-soft">
                  <When at={r.startedAt} />
                  {r.finishedAt && r.status !== "failed" ? `, ${people(r.checkedCount)} looked at` : ""}
                </p>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </>
  );
}
