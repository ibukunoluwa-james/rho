import "server-only";
import { PermanentError, type VerifiedWebhook } from "@rho/core";
import { type Ctx, errorText, isEventProcessed, processEvent, saveEvent } from "@rho/engine";
import { isTelegramSecret, parseUpdate } from "@rho/platforms";
import { getCtx } from "@/lib/runtime.ts";

const MAX_BYTES = 2_000_000;

export const answer = (status: number): Response => new Response(null, { status });

/**
 * Shared by all addresses that other services call. A refused message gets no explanation, a fault
 * on our side gets 500, so the sender tries again.
 */
export async function receive(
  source: string,
  request: Request,
  work: (ctx: Ctx, rawBody: string) => Promise<Response>,
): Promise<Response> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BYTES) return answer(413);
  const ctx = await getCtx();
  try {
    const body = await readUpTo(request, MAX_BYTES);
    return body === null ? answer(413) : await work(ctx, body);
  } catch (err) {
    if (err instanceof PermanentError) return answer(400);
    ctx.log.error({ source, err: errorText(err) }, "Could not take in a message");
    return answer(500);
  }
}

/** Null when it is too long. The size a sender states can be missing or wrong, so the bytes are counted. */
async function readUpTo(request: Request, limit: number): Promise<string | null> {
  if (!request.body) return "";
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of request.body) {
    size += part.byteLength;
    if (size > limit) return null;
    parts.push(part);
  }
  return Buffer.concat(parts).toString("utf8");
}

/** A message we already have is answered like a new one. */
export async function save(
  ctx: Ctx,
  source: string,
  accountKey: string,
  webhook: VerifiedWebhook,
): Promise<Response> {
  await saveEvent(ctx, source, accountKey, webhook);
  return answer(200);
}

/**
 * Telegram waits only 10 seconds for the answer to a checkout question, so its messages are handled
 * right here. Whatever fails goes to the queue.
 */
export async function takeTelegram(
  ctx: Ctx,
  headers: Headers,
  body: string,
  accountKey: string,
  secret: string,
): Promise<Response> {
  if (!isTelegramSecret(headers, secret)) return answer(400);
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return answer(400);
  }
  const update = parseUpdate(raw);
  const eventType = Object.keys(update).find((key) => key !== "update_id") ?? "unknown";
  const id = await saveEvent(
    ctx,
    "telegram",
    accountKey,
    { eventId: String(update.update_id), eventType, payload: update },
    { wake: false },
  );
  if (!id) return answer(200);
  await processEvent(ctx, id);
  if (!(await isEventProcessed(ctx, id)))
    await ctx.queue
      .send("event", { eventId: id }, { delaySeconds: 10 })
      .catch((err: unknown) => ctx.log.warn({ err: errorText(err) }, "Could not wake the worker"));
  return answer(200);
}
