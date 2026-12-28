import "server-only";
import { headers } from "next/headers";
import { clientIp, Limiter } from "@/lib/limiter.ts";

const MINUTE = 60_000;
const RULES = {
  login: { limit: 10, windowMs: 15 * MINUTE },
  signin: { limit: 40, windowMs: 15 * MINUTE },
  phone: { limit: 10, windowMs: 15 * MINUTE },
  checkout: { limit: 20, windowMs: 15 * MINUTE },
  retry: { limit: 10, windowMs: 5 * MINUTE },
} as const;

const store = globalThis as typeof globalThis & { __rhoLimiter?: Limiter };

/** False when this visitor has tried too often. */
export async function allowed(rule: keyof typeof RULES): Promise<boolean> {
  store.__rhoLimiter ??= new Limiter();
  const { limit, windowMs } = RULES[rule];
  return store.__rhoLimiter.take(
    `${rule}:${clientIp(await headers(), process.env.CLIENT_IP_HEADER)}`,
    limit,
    windowMs,
  );
}

export const TOO_MANY = "That was a lot of tries. Please wait a few minutes, then try again.";
