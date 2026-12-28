import { DAY, formatMoney } from "@rho/core";
import { countByFilter, HEALTH_WARNINGS, income, latestGapRun, listActivity } from "@rho/engine";
import Link from "next/link";
import { Empty, Light, Notice, Section, When } from "@/components/ui.tsx";
import { describeHistory } from "@/lib/history.ts";
import { getCtx } from "@/lib/runtime.ts";
import { requireCommunity } from "@/lib/session.ts";

const RUN_TEXT: Record<string, string> = {
  running: "Running now.",
  clean: "Everybody inside should be inside.",
  applied: "The difference was put right.",
  report_only: "Found people without paid time. Nobody was removed.",
  needs_approval: "Stopped, and waiting for you to look at the list.",
  approved: "You approved the list. It is being worked through.",
  dismissed: "You dismissed the list.",
  failed: "The check could not finish. We try again at the next one.",
};

export default async function Overview({ params }: { params: Promise<{ id: string }> }) {
  const { creator, community: c } = await requireCommunity((await params).id);
  const ctx = await getCtx();
  const now = ctx.now();
  const [n, money, run, activity] = await Promise.all([
    countByFilter(ctx, creator.id, c.id),
    income(ctx, creator.id, c.id, new Date(now.getTime() - 30 * DAY)),
    latestGapRun(ctx, c.id),
    listActivity(ctx, creator.id, c.id),
  ]);
  const base = `/dashboard/c/${c.id}`;
  const problems = c.healthProblems.filter((p) => !HEALTH_WARNINGS.has(p.code));
  const others = [
    { label: "Ending in the next 7 days", count: n.ending, filter: "ending", light: "half" },
    { label: "Payment failed", count: n.payment_failed, filter: "payment_failed", light: "half" },
    { label: "Paid but not in", count: n.not_in, filter: "not_in", light: "warn" },
    { label: "Removed", count: n.removed, filter: "removed", light: "off" },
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

      {/* The lit side is inside, the other side needs a look. */}
      <div className="grid overflow-hidden rounded-room border border-line md:grid-cols-[2fr_3fr]">
        <Link
          href={`${base}/members?filter=active`}
          className="flex flex-col justify-between gap-6 bg-lamp p-6 text-lamp-ink hover:underline"
          data-testid="count-active"
        >
          <span className="text-lg font-semibold">Active members</span>
          <span className="text-display font-extrabold leading-none">{n.active}</span>
        </Link>
        <ul className="divide-y divide-line bg-room">
          {others.map((o) => (
            <li key={o.filter}>
              <Link
                href={`${base}/members?filter=${o.filter}`}
                className="flex min-h-14 items-center gap-3 px-5 py-3 hover:bg-glow"
                data-testid={`count-${o.filter}`}
              >
                <Light state={o.count > 0 ? o.light : "off"} />
                <span className="flex-1">{o.label}</span>
                <span className="text-xl font-bold tabular-nums">{o.count}</span>
              </Link>
            </li>
          ))}
        </ul>
      </div>

      <div className="mt-10 grid gap-10 lg:grid-cols-[3fr_2fr]">
        <Section title="Recent activity">
          {activity.length === 0 ? (
            <Empty title="Nothing has happened yet">Joins, payments and removals show up here.</Empty>
          ) : (
            <ul className="divide-y divide-line border-y border-line" data-testid="activity">
              {activity.map((a) => (
                <li key={a.id} className="py-3">
                  <p>
                    {a.membershipId && (
                      <Link className="link font-semibold" href={`${base}/members/${a.membershipId}`}>
                        {a.memberName ?? "A member"}
                      </Link>
                    )}
                    {a.membershipId ? ": " : ""}
                    {describeHistory(a)}
                  </p>
                  <p className="text-[0.9375rem] text-soft">
                    <When at={a.at} />
                  </p>
                </li>
              ))}
            </ul>
          )}
        </Section>
        <div>
          <Section title="Income in the last 30 days">
            {money.length === 0 ? (
              <p className="text-soft">No payments yet.</p>
            ) : (
              <ul className="space-y-1">
                {money.map((m) => (
                  <li key={m.currency} className="text-2xl font-bold tabular-nums">
                    {formatMoney(m.amountMinor, m.currency)}
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-2 text-soft">After refunds, before your payment provider’s fees.</p>
          </Section>
          {c.platform !== "whatsapp" && (
            <Section title="Last member check">
              {run ? (
                <>
                  <p>{RUN_TEXT[run.status]}</p>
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
