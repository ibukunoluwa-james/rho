import { DAY } from "@rho/core";
import { type GapRunRow, listGapRuns, unknownFromList } from "@rho/engine";
import Link from "next/link";
import {
  approveCheckAction,
  dismissCheckAction,
  runCheckAction,
  setModeAction,
} from "@/app/dashboard/actions.ts";
import { CheckList } from "@/components/check-list.tsx";
import { Confirm } from "@/components/confirm.tsx";
import { ActionForm, Submit } from "@/components/form.tsx";
import { RefreshEvery } from "@/components/live.tsx";
import { Empty, Notice, PageTitle, Section, When } from "@/components/ui.tsx";
import { claimingUntil, newStrangers, openCheck, people } from "@/lib/checks.ts";
import { PLACE_NAME } from "@/lib/history.ts";
import { getCtx } from "@/lib/runtime.ts";
import { requireCommunity } from "@/lib/session.ts";

export const metadata = { title: "Member checks" };

function summary(r: GapRunRow): string {
  switch (r.status) {
    case "running":
      return "Running now";
    case "clean":
      return r.unknownCount > 0
        ? `Everybody we can see should be inside. We cannot see who ${people(r.unknownCount)} ${r.unknownCount === 1 ? "is" : "are"}`
        : "Everybody inside should be inside";
    case "applied":
      return `Put right: ${people(r.removedCount)} removed, ${people(r.toAdd.length)} let back in`;
    case "report_only":
      return `Found ${people(r.toRemove.length)} without paid time. Nobody was removed`;
    case "needs_approval":
      return `Stopped. ${people(r.toRemove.length)} would be removed, so we ask you first`;
    case "approved":
      return r.toRemove.length > 0 ? `Removing ${people(r.toRemove.length)} now` : "Saved. Nobody is removed";
    case "dismissed":
      return `Found ${people(r.toRemove.length)} without paid time. You left them inside${r.removedCount > 0 ? `. ${people(r.removedCount)} removed` : ""}`;
    case "failed":
      return `Could not finish.${r.error ? ` ${r.error}` : ""}`;
  }
}

export default async function Checks({ params }: { params: Promise<{ id: string }> }) {
  const { creator, community: c } = await requireCommunity((await params).id, "/checks");
  const ctx = await getCtx();
  const now = ctx.now();
  const runs = await listGapRuns(ctx, creator.id, c.id);
  const newest = runs.find((r) => r.status !== "running" && r.status !== "failed");
  const open = openCheck(runs);
  const tooOld = open ? open.startedAt.getTime() < now.getTime() - 3 * DAY : false;
  const busy = runs.some(
    (r) =>
      (r.status === "running" && r.startedAt.getTime() > now.getTime() - 3_600_000) ||
      r.status === "approved",
  );
  const on = c.mode === "enforcing";
  const unknown = newest?.unknownCount ?? 0;
  const waitUntil = claimingUntil(c, now);
  const list = await unknownFromList(ctx, c.id, open?.toRemove ?? []);
  return (
    <>
      <PageTitle lead="Every 6 hours we compare who is inside with who has paid. This finds people who got in another way, and paying members who went missing.">
        Member checks
      </PageTitle>
      {busy && <RefreshEvery seconds={4} />}

      <div className="room flex flex-wrap items-center justify-between gap-4 p-5">
        <div className="max-w-xl">
          <h2 className="text-lg font-bold" data-testid="mode">
            Automatic removal is {on ? (waitUntil ? "on, but waiting" : "on") : "off"}
          </h2>
          <p className="mt-1 text-soft" data-testid="mode-text">
            {!on ? (
              "Checks only make a list. Members whose own paid time ends are still removed on time."
            ) : waitUntil ? (
              <>
                People on your list can claim their place until <When at={waitUntil} />. Until then, checks
                only make a list.
              </>
            ) : (
              "People without paid time are removed when a check finds them."
            )}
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
              {waitUntil ? (
                <>
                  It starts on <When at={waitUntil} />, when the time to claim is over. From then on,
                  everybody
                </>
              ) : (
                "From the next check, everybody"
              )}{" "}
              without paid time is removed, except your staff, guests, the platform’s own admins, and people
              you left inside on this page.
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
          title={`${people(open.toRemove.length)} inside without paying`}
          lead={
            <>
              Found on <When at={open.startedAt} />.{" "}
              {open.status === "needs_approval"
                ? "That is more than usual, so nobody was removed."
                : open.status === "dismissed"
                  ? "You left them inside for now."
                  : "Nobody was removed."}{" "}
              Some may be friends, staff or other bots, so look at the names first.
            </>
          }
        >
          {list.waiting > 0 && (
            <div className="mb-4">
              <Notice title={`Some of these may be people from your list`} testId="maybe-from-list">
                {people(list.waiting)} on it {list.waiting === 1 ? "has" : "have"} paid time, but did not
                claim a place yet. Until they do, we cannot tell which account is theirs.{" "}
                <Link className="link" href={`/dashboard/c/${c.id}/import#unclaimed`}>
                  See who is missing
                </Link>
              </Notice>
            </div>
          )}
          {tooOld ? (
            <Notice>
              This list is more than 3 days old. Run a new check, so you decide about people who are inside
              today.
            </Notice>
          ) : (
            <CheckList
              strangers={open.toRemove}
              place={PLACE_NAME[c.platform]}
              members={`/dashboard/c/${c.id}/members`}
              action={approveCheckAction}
              values={{ community: c.id, run: open.id }}
              fromList={{ ...list, claiming: waitUntil !== null }}
            />
          )}
          {newStrangers(runs).length > 0 && (
            <ActionForm
              action={dismissCheckAction}
              values={{ community: c.id, run: open.id }}
              className="mt-3"
            >
              <Submit tone="plain" testId="check-dismiss">
                Leave them all for now
              </Submit>
              <p className="mt-2 max-w-xl text-[0.9375rem] text-soft">
                They stay on this list, and no check removes them. You hear about new people only.
              </p>
            </ActionForm>
          )}
        </Section>
      )}

      <Section title="Past checks">
        {c.status === "active" && (
          <ActionForm action={runCheckAction} values={{ community: c.id }} className="mb-4">
            <Submit tone="plain" testId="check-run">
              Run a check now
            </Submit>
          </ActionForm>
        )}
        {c.status === "paused" && (
          <p className="mb-4">Your community is paused, so nothing is checked until you open it again.</p>
        )}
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
