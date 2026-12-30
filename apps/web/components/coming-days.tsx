import { DAY } from "@rho/core";
import type { ComingDay } from "@rho/engine";

const DAYS = 31;
const short = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const STEP = 1000 / DAYS;
const TOP = 100;

const words = (d: ComingDay) =>
  [d.renewing > 0 && `${d.renewing} renew`, d.ending > 0 && `${d.ending} end`].filter(Boolean).join(", ");

/** What the coming month brings: who pays again, and who goes out. One column for each day, in UTC. */
export function ComingDays({ days, now }: { days: readonly ComingDay[]; now: Date }) {
  const dateOf = (day: number) => short.format(new Date(now.getTime() + day * DAY));
  const renewing = days.reduce((n, d) => n + d.renewing, 0);
  const ending = days.reduce((n, d) => n + d.ending, 0);
  if (renewing + ending === 0) return <p className="text-soft">Nobody renews or ends in the next 30 days.</p>;
  const most = Math.max(...days.map((d) => d.renewing + d.ending));
  const h = (n: number) => (n / most) * TOP;
  return (
    <div data-testid="coming-days">
      <p className="flex flex-wrap gap-x-6 gap-y-1">
        <span className="inline-flex items-center gap-2">
          <Key kind="renewing" />
          <span>
            <strong>{renewing}</strong> {renewing === 1 ? "renews" : "renew"}
          </span>
        </span>
        <span className="inline-flex items-center gap-2">
          <Key kind="ending" />
          <span>
            <strong>{ending}</strong> {ending === 1 ? "ends" : "end"}
          </span>
        </span>
      </p>
      <p className="mt-4 border-b border-dashed border-line text-[0.9375rem] text-soft" aria-hidden="true">
        {most} on one day
      </p>
      <svg
        viewBox={`0 0 1000 ${TOP + 1}`}
        preserveAspectRatio="none"
        className="h-32 w-full"
        aria-hidden="true"
      >
        <line x1="0" x2="1000" y1={TOP} y2={TOP} className="stroke-edge" vectorEffect="non-scaling-stroke" />
        {days.map((d) => {
          const x = d.day * STEP + STEP * 0.16;
          const width = STEP * 0.68;
          return (
            <g key={d.day} className="day-column">
              <title>{`${dateOf(d.day)}: ${words(d)}`}</title>
              <rect x={d.day * STEP} y="0" width={STEP} height={TOP} className="fill-transparent" />
              {d.renewing > 0 && (
                <rect
                  x={x}
                  y={TOP - h(d.renewing)}
                  width={width}
                  height={h(d.renewing)}
                  className="fill-lamp stroke-ink"
                  vectorEffect="non-scaling-stroke"
                />
              )}
              {d.ending > 0 && (
                <rect
                  x={x}
                  y={TOP - h(d.renewing) - h(d.ending)}
                  width={width}
                  height={h(d.ending)}
                  className="fill-room stroke-ink"
                  vectorEffect="non-scaling-stroke"
                />
              )}
            </g>
          );
        })}
      </svg>
      <div className="mt-1 flex justify-between text-[0.9375rem] text-soft" aria-hidden="true">
        <span>Today</span>
        <span>{dateOf(10)}</span>
        <span>{dateOf(20)}</span>
        <span>{dateOf(30)}</span>
      </div>
      <details className="mt-3">
        <summary className="link inline-block">Day by day</summary>
        <ul className="mt-2 columns-2 gap-8 sm:columns-3">
          {days.map((d) => (
            <li key={d.day} className="break-inside-avoid py-1">
              <span className="font-semibold">{dateOf(d.day)}</span>{" "}
              <span className="text-soft">{words(d)}</span>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}

function Key({ kind }: { kind: "renewing" | "ending" }) {
  return (
    <svg width="12" height="16" viewBox="0 0 12 16" aria-hidden="true">
      <rect
        x="1"
        y="1"
        width="10"
        height="14"
        className={`${kind === "renewing" ? "fill-lamp" : "fill-room"} stroke-ink`}
      />
    </svg>
  );
}
