import { TemporaryError } from "@rho/core";

/** Seconds from a Retry-After header, which is either a number or a date. */
export function parseRetryAfter(
  value: string | null | undefined,
  now: () => Date = () => new Date(),
): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds >= 0 ? Math.ceil(seconds) : undefined;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - now().getTime()) / 1000));
}

/** Removes keys and email addresses from text that may end up in a log. */
export function redact(text: string): string {
  return text
    .replace(/\b(?:sk|rk|pk|whsec)_[A-Za-z0-9_*]+/g, "[key]")
    .replace(/\bAUTH_[A-Za-z0-9]+/g, "[authorisation]")
    .replace(/[^\s"'<>]*@[^\s"'<>]*/g, "[email]");
}

export interface JsonResponse {
  status: number;
  /** Null when the body was empty or not JSON. */
  body: unknown;
}

export interface JsonRequest {
  /** Name used in error messages. */
  service: string;
  method: "GET" | "POST" | "PUT";
  url: string;
  headers: Record<string, string>;
  json?: unknown;
  timeoutMs: number;
  now?: () => Date;
}

/**
 * One HTTP call. Anything that may work later (no connection, timeout, 429, 5xx) becomes a
 * TemporaryError. Other statuses are returned for the caller to judge.
 */
export async function requestJson(req: JsonRequest): Promise<JsonResponse> {
  let res: Response;
  let text: string;
  try {
    res = await fetch(req.url, {
      method: req.method,
      headers: {
        accept: "application/json",
        ...(req.json === undefined ? {} : { "content-type": "application/json" }),
        ...req.headers,
      },
      body: req.json === undefined ? undefined : JSON.stringify(req.json),
      signal: AbortSignal.timeout(req.timeoutMs),
      redirect: "error",
    });
    text = await res.text();
  } catch (err) {
    const timedOut = err instanceof Error && err.name === "TimeoutError";
    throw new TemporaryError(
      `${req.service} ${timedOut ? "took too long to answer" : "could not be reached"}`,
    );
  }
  if (res.status === 429 || res.status >= 500) {
    throw new TemporaryError(`${req.service} did not answer properly (${res.status})`, {
      retryAfterSeconds: parseRetryAfter(res.headers.get("retry-after"), req.now),
    });
  }
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    if (res.ok) throw new TemporaryError(`${req.service} sent an answer we could not read`);
  }
  return { status: res.status, body };
}
