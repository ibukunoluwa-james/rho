"use client";
import { useState } from "react";

interface Row {
  who: string;
  /** Paid time, in days of the month. */
  lit: [number, number][];
  /** Extra time after a failed payment. */
  extra?: [number, number];
  /** Inside without having paid. */
  unpaid?: [number, number];
  /** The day they go out. */
  out?: number;
  /** What is true from a day on. */
  says: { from: number; text: string; in: boolean; unpaid?: boolean }[];
}

const FAILS = { from: 10, text: "Card failed, still in", in: true };
const ROWS: Row[] = [
  { who: "Renews every month", lit: [[1, 31]], says: [{ from: 1, text: "In", in: true }] },
  {
    who: "Card fails, then gets fixed",
    lit: [
      [1, 10],
      [11, 31],
    ],
    extra: [10, 11],
    says: [
      { from: 1, text: "In", in: true },
      FAILS,
      { from: 11, text: "Paid after all, stays in", in: true },
    ],
  },
  {
    who: "Card fails, stays unpaid",
    lit: [[1, 10]],
    extra: [10, 11],
    out: 11,
    says: [
      { from: 1, text: "In", in: true },
      FAILS,
      { from: 11, text: "Out, a day after failing", in: false },
    ],
  },
  {
    who: "Turns renewal off",
    lit: [[1, 18]],
    out: 18,
    says: [
      { from: 1, text: "In", in: true },
      { from: 18, text: "Out, the paid time is over", in: false },
    ],
  },
  {
    who: "Gets a refund",
    lit: [[1, 23]],
    out: 23,
    says: [
      { from: 1, text: "In", in: true },
      { from: 23, text: "Out at once", in: false },
    ],
  },
  {
    who: "Slips in without paying",
    lit: [],
    unpaid: [25, 31],
    says: [
      { from: 1, text: "Not a member", in: false },
      { from: 25, text: "Found by a check, you decide", in: true, unpaid: true },
    ],
  },
];
const LAST = 31;
const x = (day: number) => ((day - 1) / (LAST - 1)) * 1000;

/** One month in a community, one line for each kind of member. The slider moves through the days. */
export function Month() {
  const [day, setDay] = useState(LAST);
  const now = ROWS.map((r) => r.says.findLast((s) => s.from <= day) ?? r.says[0]);
  const unpaid = now.filter((s) => s?.unpaid).length;
  const inside = now.filter((s) => s?.in).length - unpaid;
  const total = `${inside} paid and in, ${unpaid ? `${unpaid} in without paying, ` : ""}${ROWS.length - inside - unpaid} out`;
  return (
    <figure className="room px-4 py-6 sm:px-8 sm:py-8">
      <figcaption className="flex flex-wrap items-baseline justify-between gap-x-8 gap-y-2">
        <h2 className="text-title font-bold">One month, six kinds of member</h2>
        <output htmlFor="month-day" className="text-lg" data-testid="month-inside">
          <strong>Day {day}:</strong> {total}
        </output>
      </figcaption>
      <div className="mt-6 grid gap-x-6 md:grid-cols-[15rem_1fr_15rem] md:items-center">
        <label htmlFor="month-day" className="font-semibold">
          Move through the month
        </label>
        <input
          id="month-day"
          type="range"
          min={1}
          max={LAST}
          value={day}
          onChange={(e) => setDay(Number(e.target.value))}
          aria-valuetext={`Day ${day}: ${total}`}
          className="slider"
          data-testid="month-day"
        />
      </div>
      <ul className="mt-4 space-y-5 md:space-y-3">
        {ROWS.map((r, i) => (
          <li key={r.who} className="grid gap-x-6 gap-y-1 md:grid-cols-[15rem_1fr_15rem] md:items-center">
            <span className="font-semibold">{r.who}</span>
            {/* The slider's knob keeps half its width away from both ends, so the lines do too. */}
            <svg
              viewBox="0 0 1000 24"
              preserveAspectRatio="none"
              className="order-last h-6 w-full px-3 md:order-none"
              aria-hidden="true"
            >
              <Line a={1} b={LAST} className="stroke-line" width={2} />
              {r.lit
                .filter(([a]) => a < day)
                .map(([a, b]) => (
                  <rect
                    key={a}
                    x={x(a)}
                    y="5"
                    width={x(Math.min(b, day)) - x(a)}
                    height="14"
                    className="fill-lamp stroke-ink"
                    strokeWidth="1.5"
                    vectorEffect="non-scaling-stroke"
                  />
                ))}
              {r.unpaid && day > r.unpaid[0] && (
                <rect
                  x={x(r.unpaid[0])}
                  y="5"
                  width={x(Math.min(r.unpaid[1], day)) - x(r.unpaid[0])}
                  height="14"
                  className="fill-stop-wash stroke-stop"
                  strokeWidth="1.5"
                  vectorEffect="non-scaling-stroke"
                />
              )}
              {r.extra && day > r.extra[0] && (
                <Line a={r.extra[0]} b={Math.min(r.extra[1], day)} className="stroke-ink" width={3} />
              )}
              {r.out && day >= r.out && (
                <line
                  x1={x(r.out)}
                  x2={x(r.out)}
                  y1="1"
                  y2="23"
                  className="stroke-ink"
                  strokeWidth="3"
                  vectorEffect="non-scaling-stroke"
                />
              )}
            </svg>
            <span className="flex items-center gap-2">
              <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" className="flex-none">
                <rect
                  x="1"
                  y="1"
                  width="12"
                  height="12"
                  strokeWidth="1.5"
                  className={
                    now[i]?.unpaid
                      ? "fill-stop stroke-stop"
                      : `stroke-ink ${now[i]?.in ? "fill-lamp" : "fill-transparent"}`
                  }
                />
              </svg>
              {now[i]?.text}
            </span>
          </li>
        ))}
      </ul>
    </figure>
  );
}

function Line({ a, b, className, width }: { a: number; b: number; className: string; width: number }) {
  return (
    <line
      x1={x(a)}
      x2={x(b)}
      y1="12"
      y2="12"
      className={className}
      strokeWidth={width}
      vectorEffect="non-scaling-stroke"
    />
  );
}
