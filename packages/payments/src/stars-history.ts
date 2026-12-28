import type { StarsApi, TgStarTransaction } from "./stars-api.ts";

const PAGE = 100;
const OVERLAP = 20;
/** Kept per bot between reads. Older rows are read again in the rare case they are needed. */
const MAX_KEPT = 5_000;
const MAX_BOTS = 500;

/** A run of rows without gaps, ending at the newest one we have seen. */
interface Kept {
  /** Position of `rows[0]` in the bot's whole history. */
  start: number;
  rows: TgStarTransaction[];
}

/**
 * Reads a bot's Star transactions.
 *
 * Telegram returns them "in chronological order", oldest first, and only takes an offset, with no
 * total and no date filter. The newest rows, the ones that matter, are therefore on the last page.
 * The end is found by doubling the offset and then halving the gap (about 12 calls for 5,000 rows).
 *
 * Rows are only ever added at the end, so the ones already read are kept and the next read normally
 * takes a single call. That matters when 200 memberships end on the same day and each is checked.
 */
export class StarsHistory {
  readonly #api: StarsApi;
  readonly #kept = new Map<string, Kept>();
  /** One read at a time per bot, so parallel checks share the result instead of repeating the calls. */
  readonly #busy = new Map<string, Promise<unknown>>();

  constructor(api: StarsApi) {
    this.#api = api;
  }

  /** Everything since a date, oldest first. Always asks Telegram for the newest rows. */
  async since(botId: string, token: string | undefined, since: Date): Promise<TgStarTransaction[]> {
    const before = this.#busy.get(botId) ?? Promise.resolve();
    const read = before.then(
      () => this.#read(botId, token, since),
      () => this.#read(botId, token, since),
    );
    this.#busy.set(botId, read);
    try {
      return await read;
    } finally {
      if (this.#busy.get(botId) === read) this.#busy.delete(botId);
    }
  }

  async #read(botId: string, token: string | undefined, since: Date): Promise<TgStarTransaction[]> {
    const from = Math.floor(since.getTime() / 1000);
    const page = async (offset: number) =>
      (await this.#api.call(token, "getStarTransactions", { offset, limit: PAGE })).transactions;

    const known = this.#kept.get(botId);
    const history = known ? { start: known.start, rows: [...known.rows] } : await findEnd(page);
    if (history === "newest_first") return readNewestFirst(page, from);

    // Newer rows, until a page is not full.
    for (let full = known !== undefined; full; ) {
      // The last few are read again in case Telegram adds a row slightly out of order.
      const keep = Math.max(0, history.rows.length - OVERLAP);
      const next = await page(history.start + keep);
      if (next.length === 0 && keep > 0) break;
      history.rows.splice(keep, OVERLAP, ...next);
      full = next.length === PAGE;
    }
    // Older rows, until the date is covered.
    while (history.start > 0 && (history.rows[0]?.date ?? Number.POSITIVE_INFINITY) >= from) {
      const start = Math.max(0, history.start - PAGE);
      const older = (await page(start)).slice(0, history.start - start);
      if (older.length === 0) break;
      history.rows.unshift(...older);
      history.start = start;
    }

    const extra = Math.max(0, history.rows.length - MAX_KEPT);
    this.#kept.delete(botId);
    if (this.#kept.size >= MAX_BOTS) {
      const oldest = this.#kept.keys().next().value;
      if (oldest !== undefined) this.#kept.delete(oldest);
    }
    this.#kept.set(botId, { start: history.start + extra, rows: history.rows.slice(extra) });
    return history.rows.filter((t) => t.date >= from);
  }
}

type ReadPage = (offset: number) => Promise<TgStarTransaction[]>;

async function findEnd(page: ReadPage): Promise<Kept | "newest_first"> {
  const first = await page(0);
  // Should Telegram ever turn the order around, reading from the wrong end would hide new payments.
  if ((first[0]?.date ?? 0) > (first.at(-1)?.date ?? 0)) return "newest_first";
  if (first.length < PAGE) return { start: 0, rows: first };

  let low = 0; // a page number that has rows
  let rows = first;
  let high = 1; // a page number that may be past the end
  for (;;) {
    const next = await page(high * PAGE);
    if (next.length === 0) break;
    low = high;
    rows = next;
    if (next.length < PAGE) return { start: low * PAGE, rows };
    high *= 2;
  }
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    const next = await page(middle * PAGE);
    if (next.length === 0) {
      high = middle;
      continue;
    }
    low = middle;
    rows = next;
    if (next.length < PAGE) break;
  }
  return { start: low * PAGE, rows };
}

async function readNewestFirst(page: ReadPage, from: number): Promise<TgStarTransaction[]> {
  // New rows push older ones down between two calls, so the same row can appear twice.
  const seen = new Map<string, TgStarTransaction>();
  for (let offset = 0; ; offset += PAGE) {
    const rows = await page(offset);
    for (const t of rows) seen.set(`${t.id}:${t.receiver ? "out" : "in"}`, t);
    if (rows.length < PAGE || (rows.at(-1)?.date ?? 0) < from) break;
  }
  return sortOldestFirst([...seen.values()].filter((t) => t.date >= from));
}

function sortOldestFirst(rows: TgStarTransaction[]): TgStarTransaction[] {
  return [...rows].sort((a, b) => a.date - b.date);
}
