/** The picture on the front page: one month in a community, one line per kind of member. */

interface Row {
  who: string;
  what: string;
  /** Paid time, in days of the month. */
  lit: [number, number][];
  /** Extra time after a failed payment. */
  extra?: [number, number];
  /** The day they go out. */
  out?: number;
}

const ROWS: Row[] = [
  { who: "Renews every month", what: "Stays in", lit: [[1, 31]] },
  {
    who: "Card fails, then gets fixed",
    what: "Stays in",
    lit: [
      [1, 10],
      [11, 31],
    ],
    extra: [10, 11],
  },
  { who: "Card fails, stays unpaid", what: "Out a day later", lit: [[1, 10]], extra: [10, 11], out: 11 },
  { who: "Turns renewal off", what: "Out when the paid time ends", lit: [[1, 18]], out: 18 },
  { who: "Gets a refund", what: "Out at once", lit: [[1, 23]], out: 23 },
  { who: "Slips in without paying", what: "Found by the regular check", lit: [], out: 27 },
];
const x = (day: number) => ((day - 1) / 30) * 1000;

export function Month() {
  return (
    <figure className="mt-12 rounded-room bg-[#17233a] px-4 py-6 text-white sm:px-8 sm:py-8">
      <figcaption className="max-w-xl text-lg">
        <span className="font-bold">One month in a paid community.</span> The light is on while somebody has
        paid time.
      </figcaption>
      <ul className="mt-6 space-y-5 md:space-y-4">
        {ROWS.map((r) => (
          <li key={r.who} className="grid gap-x-6 gap-y-1 md:grid-cols-[15rem_1fr_14rem] md:items-center">
            <span className="font-semibold">{r.who}</span>
            <svg
              viewBox="0 0 1000 24"
              preserveAspectRatio="none"
              className="order-last h-6 w-full md:order-none"
              aria-hidden="true"
            >
              <line
                x1="0"
                x2="1000"
                y1="12"
                y2="12"
                stroke="#44546e"
                strokeWidth="2"
                vectorEffect="non-scaling-stroke"
              />
              {r.lit.map(([a, b]) => (
                <line
                  key={a}
                  x1={x(a)}
                  x2={x(b)}
                  y1="12"
                  y2="12"
                  pathLength="1"
                  className="span-line"
                  stroke="#ffd23f"
                  strokeWidth="14"
                />
              ))}
              {r.extra && (
                <line
                  x1={x(r.extra[0])}
                  x2={x(r.extra[1])}
                  y1="12"
                  y2="12"
                  className="span-end"
                  stroke="#ffd23f"
                  strokeWidth="5"
                />
              )}
              {r.out && (
                <line
                  x1={x(r.out)}
                  x2={x(r.out)}
                  y1="1"
                  y2="23"
                  className="span-end"
                  stroke="#ffffff"
                  strokeWidth="3"
                  vectorEffect="non-scaling-stroke"
                />
              )}
            </svg>
            <span className="text-[#c3cedd]">{r.what}</span>
          </li>
        ))}
      </ul>
      <div
        className="mt-3 grid gap-x-6 text-[0.9375rem] text-[#c3cedd] md:grid-cols-[15rem_1fr_14rem]"
        aria-hidden="true"
      >
        <span className="flex justify-between md:col-start-2">
          <span>Day 1</span>
          <span>Day 31</span>
        </span>
      </div>
    </figure>
  );
}
