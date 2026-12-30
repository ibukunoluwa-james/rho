import { DAY, formatMoney } from "@rho/core";
import {
  countByFilter,
  formatDate,
  HEALTH_WARNINGS,
  importProgress,
  income,
  listActivity,
  listComingDays,
  listGapRuns,
  listTasks,
  listWindows,
} from "@rho/engine";
import Link from "next/link";
import { Building, Night } from "@/components/building.tsx";
import { ComingDays } from "@/components/coming-days.tsx";
import { Empty, Light, Notice, Section, When } from "@/components/ui.tsx";
import { byDay, groupActivity } from "@/lib/activity.ts";
import { newStrangers, openCheck, people, strangersInside, unknownInside } from "@/lib/checks.ts";
import { getCtx } from "@/lib/runtime.ts";
import { requireCommunity } from "@/lib/session.ts";

const RUN_TEXT: Record<string, string> = {
  running: "Running now.",
  clean: "Everybody inside should be inside.",
  applied: "The difference was put right.",
  report_only: "Found people without paid time. Nobody was removed.",
  needs_approval: "Stopped, and waiting for you to look at the list.",
  approved: "Your choices are being carried out.",
  dismissed: "Found people without paid time. You left them inside.",
  failed: "The check could not finish. We try again at the next one.",
};

export default async function Overview({ params }: { params: Promise<{ id: string }> }) {
  const { creator, community: c } = await requireCommunity((await params).id);
  const ctx = await getCtx();
  const now = ctx.now();
  const month = new Date(now.getTime() - 30 * DAY);
  const [n, money, earlier, runs, activity, windows, coming, tasks, listed] = await Promise.all([
    countByFilter(ctx, creator.id, c.id),
    income(ctx, creator.id, c.id, month),
    income(ctx, creator.id, c.id, new Date(now.getTime() - 60 * DAY), month),
    listGapRuns(ctx, creator.id, c.id),
    listActivity(ctx, creator.id, c.id, 60),
    listWindows(ctx, creator.id, c.id),
    listComingDays(ctx, creator.id, c.id),
    c.platform === "whatsapp" ? listTasks(ctx, creator.id, c.id) : [],
    importProgress(ctx, c.id),
  ]);
  const claiming = listed.total > listed.claimed && c.claimEndsAt !== null && c.claimEndsAt > now;
  const [run] = runs;
  const strangers = strangersInside(runs);
  const unknown = unknownInside(runs);
  const fresh = newStrangers(runs).length;
  const toDo = (["approve", "remove"] as const).map((kind) => tasks.filter((t) => t.kind === kind).length);
  const [letIn = 0, takeOut = 0] = toDo;
  const days = byDay(groupActivity(activity, 10), now);
  const base = `/dashboard/c/${c.id}`;
  const problems = c.healthProblems.filter((p) => !HEALTH_WARNINGS.has(p.code));
  const rows = [
    {
      label: "Ending in the next 7 days",
      count: n.ending,
      to: "members?filter=ending",
      id: "ending",
      light: "half",
    },
    {
      label: "Payment failed",
      count: n.payment_failed,
      to: "members?filter=payment_failed",
      id: "payment_failed",
      light: "fail",
    },
    ...(n.left > 0
      ? ([
          { label: "Left, still paid", count: n.left, to: "members?filter=left", id: "left", light: "left" },
        ] as const)
      : []),
    { label: "Paid but not in", count: n.not_in, to: "members?filter=not_in", id: "not_in", light: "warn" },
    ...(c.platform === "whatsapp"
      ? []
      : ([
          { label: "In without paying", count: strangers, to: "checks", id: "strangers", light: "stranger" },
        ] as const)),
    ...(unknown > 0
      ? ([
          {
            label: "Inside, but we cannot see who",
            count: unknown,
            to: "checks",
            id: "unknown",
            light: "unknown",
          },
        ] as const)
      : []),
    { label: "Removed", count: n.removed, to: "members?filter=removed", id: "removed", light: "off" },
  ] as const;
  return (
    <>
      <h1 className="sr-only">Overview</h1>
      {c.status === "setup" && (
        <div className="mb-8">
          <Notice title="Not open yet">
            Finish the steps on the{" "}
            <Link className="link" href={`${base}/setup`}>
              Setup page
            </Link>{" "}
            to let people join.
          </Notice>
        </div>
      )}
      {problems.length > 0 && c.status !== "setup" && (
        <div className="mb-8">
          <Notice tone="stop" title="The bot needs your help" testId="health-notice">
            {problems[0]?.message}{" "}
            <Link className="link" href={`${base}/setup`}>
              See how to fix it
            </Link>
          </Notice>
        </div>
      )}

      {claiming && c.claimEndsAt && (
        <div className="mb-8">
          <Notice
            title={`${listed.claimed} of ${listed.total} on your list claimed their place`}
            testId="claim-notice"
          >
            They have until <When at={c.claimEndsAt} />.{" "}
            <Link className="link" href={`${base}/import#unclaimed`}>
              See who is missing
            </Link>
          </Notice>
        </div>
      )}

      {letIn + takeOut > 0 && (
        <div className="mb-8">
          <Notice
            tone="stop"
            title={[letIn > 0 && `${people(letIn)} to let in`, takeOut > 0 && `${people(takeOut)} to remove`]
              .filter(Boolean)
              .join(", ")}
            testId="tasks-notice"
          >
            <Link className="link" href={`${base}/tasks`}>
              Open the list
            </Link>
          </Notice>
        </div>
      )}

      {fresh > 0 && (
        <div className="mb-8">
          <Notice tone="stop" title={`${people(fresh)} inside without paying`} testId="strangers-notice">
            {claiming
              ? "Some of them may be people from your list who did not claim yet. "
              : openCheck(runs)?.status === "needs_approval"
                ? "That is more than usual, so nobody was removed yet. "
                : ""}
            <Link className="link" href={`${base}/checks`}>
              Choose who stays and who goes
            </Link>
          </Notice>
        </div>
      )}

      <Night className="grid gap-x-10 gap-y-8 p-5 sm:p-8 lg:grid-cols-[19rem_1fr]">
        <div>
          <Link
            href={`${base}/members?filter=active`}
            className="group inline-flex items-baseline gap-3"
            data-testid="count-active"
          >
            <span className="text-display font-extrabold leading-none">{n.active}</span>
            <span className="text-lg font-semibold group-hover:underline">
              {n.active === 1 ? "member inside" : "members inside"}
            </span>
          </Link>
          <ul className="mt-6 divide-y divide-line border-y border-line">
            {rows.map((o) => (
              <li key={o.id}>
                <Link
                  href={`${base}/${o.to}`}
                  className={`flex min-h-11 items-center gap-3 py-2 hover:underline ${o.count === 0 ? "text-soft" : ""}`}
                  data-testid={`count-${o.id}`}
                >
                  <Light state={o.light} />
                  <span className="flex-1">{o.label}</span>
                  <span className={`text-lg tabular-nums ${o.count === 0 ? "" : "font-bold"}`}>
                    {o.count}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </div>
        {windows.length + strangers > 0 ? (
          <div>
            <Building windows={windows} strangers={strangers} base={base} />
            <p className="mt-4 text-[0.9375rem] text-soft">
              One window for each person, also for those removed in the last 30 days.
            </p>
          </div>
        ) : (
          <p className="self-center text-lg text-soft">
            Every member gets a window here. The first one lights up when somebody pays.
          </p>
        )}
      </Night>

      <div className="mt-12">
        <Section title="The next 30 days">
          <ComingDays days={coming} now={now} />
        </Section>
      </div>

      <div className="mt-12 grid gap-10 lg:grid-cols-[3fr_2fr]">
        <Section title="Recent activity">
          {activity.length === 0 ? (
            <Empty title="Nothing has happened yet">Joins, payments and removals show up here.</Empty>
          ) : (
            <div className="space-y-6" data-testid="activity">
              {days.map((d) => (
                <section key={d.day} aria-label={d.day}>
                  <h3 className="font-semibold text-soft">{d.day}</h3>
                  <ul className="mt-1 divide-y divide-line border-y border-line">
                    {d.moments.map((a) => (
                      <li key={a.id} className="flex gap-4 py-2.5">
                        <time
                          dateTime={a.at.toISOString()}
                          title={formatDate(a.at)}
                          className="flex-none tabular-nums text-soft"
                        >
                          {a.at.toISOString().slice(11, 16)}
                        </time>
                        <p className="min-w-0 break-words">
                          {a.membershipId && (
                            <>
                              <Link className="link font-semibold" href={`${base}/members/${a.membershipId}`}>
                                {a.memberName ?? "A member"}
                              </Link>
                              {": "}
                            </>
                          )}
                          {a.text}
                        </p>
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
              <p className="text-[0.9375rem] text-soft">Times are in UTC.</p>
            </div>
          )}
        </Section>
        <div>
          <Section title="Income in the last 30 days">
            {money.length === 0 ? (
              <p className="text-soft">No payments yet.</p>
            ) : (
              <ul className="space-y-1">
                {money.map((m) => {
                  const before = earlier.find((e) => e.currency === m.currency)?.amountMinor ?? 0;
                  return (
                    <li key={m.currency}>
                      <span className="text-title font-bold">{formatMoney(m.amountMinor, m.currency)}</span>
                      {before > 0 && (
                        <span className="block text-soft">
                          {formatMoney(before, m.currency)} in the 30 days before
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            <p className="mt-2 text-soft">After refunds, before your payment provider’s fees.</p>
          </Section>
          {c.platform !== "whatsapp" && (
            <Section title="Last member check">
              {run ? (
                <>
                  <p>
                    {run.status === "clean" && unknown > 0
                      ? `Everybody we can see should be inside. Telegram does not tell us who ${people(unknown)} ${unknown === 1 ? "is" : "are"}.`
                      : RUN_TEXT[run.status]}
                  </p>
                  <p className="mt-1 text-soft">
                    <When at={run.startedAt} />
                  </p>
                </>
              ) : (
                <p className="text-soft">None yet. The first one runs when you open the community.</p>
              )}
              <p className="mt-3">
                <Link className="link" href={`${base}/checks`}>
                  See all checks
                </Link>
              </p>
            </Section>
          )}
        </div>
      </div>
    </>
  );
}
