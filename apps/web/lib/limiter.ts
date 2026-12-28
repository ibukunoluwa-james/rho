/**
 * Counts tries in memory, per process. With several web servers the real limit is this number times
 * the number of servers, which is fine for slowing down guessing and spam. The engine has its own
 * limit for sign-in emails, kept in the database.
 */
export class Limiter {
  readonly #hits = new Map<string, { count: number; resetAt: number }>();
  constructor(private readonly maxKeys = 20_000) {}

  /** True when this try is allowed. */
  take(key: string, limit: number, windowMs: number, now = Date.now()): boolean {
    const hit = this.#hits.get(key);
    if (!hit || hit.resetAt <= now) {
      if (this.#hits.size >= this.maxKeys) this.#clean(now);
      this.#hits.delete(key);
      this.#hits.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    hit.count++;
    return hit.count <= limit;
  }

  #clean(now: number): void {
    for (const [key, hit] of this.#hits) if (hit.resetAt <= now) this.#hits.delete(key);
    // Still full: forget the oldest, so memory stays bounded during an attack.
    for (const key of this.#hits.keys()) {
      if (this.#hits.size < this.maxKeys) break;
      this.#hits.delete(key);
    }
  }
}

/**
 * The visitor's address. The last entry of X-Forwarded-For was added by the proxy in front of us;
 * earlier ones can be made up by the visitor. `trustedHeader` is for services that send the address
 * in a header of their own, such as cf-connecting-ip.
 */
export function clientIp(headers: Pick<Headers, "get">, trustedHeader?: string): string {
  const direct = trustedHeader ? headers.get(trustedHeader)?.trim() : undefined;
  if (direct) return direct.slice(0, 64);
  const last = headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
  return last ? last.slice(0, 64) : "unknown";
}
