import { type InternalRequest, parseResponse, REST, RequestMethod } from "@discordjs/rest";
import { cleanError } from "./errors.ts";

type Method = "GET" | "PUT" | "POST" | "DELETE";

export interface CallOptions {
  body?: unknown;
  query?: Record<string, string>;
  /** Shown in the server's audit log. */
  reason?: string;
}

export interface CallResult<T> {
  status: number;
  body: T;
}

const METHODS: Record<Method, RequestMethod> = {
  GET: RequestMethod.Get,
  PUT: RequestMethod.Put,
  POST: RequestMethod.Post,
  DELETE: RequestMethod.Delete,
};

/** Discord's limit for the encoded reason header. */
const MAX_REASON_LENGTH = 512;

/** One bot's connection to Discord's web API. Throws TemporaryError or DiscordRefusal. */
export class DiscordClient {
  readonly #rest: REST;
  readonly #headers: Record<string, string>;
  readonly #deadlineMs: number;

  constructor(opts: { botToken: string; apiBase: string; timeoutMs: number; maxWaitMs: number }) {
    this.#rest = new REST({
      version: "10",
      api: opts.apiBase.replace(/\/+$/, ""),
      timeout: opts.timeoutMs,
      // One quick retry covers a dropped connection. Longer outages are the job queue's business.
      retries: 1,
      // The library would otherwise sleep through any wait, holding the job for minutes.
      rejectOnRateLimit: (limit) => Math.max(limit.retryAfter, limit.sublimitTimeout) > opts.maxWaitMs,
    });
    // Sent by hand because the library forgets its token for good after a single 401.
    this.#headers = { Authorization: `Bot ${opts.botToken}` };
    this.#deadlineMs = 2 * opts.timeoutMs + 2 * opts.maxWaitMs;
  }

  async call<T>(method: Method, path: `/${string}`, opts: CallOptions = {}): Promise<CallResult<T>> {
    const request: InternalRequest = {
      method: METHODS[method],
      fullRoute: path,
      auth: false,
      headers: this.#headers,
      body: opts.body,
      query: opts.query && new URLSearchParams(opts.query),
      reason: opts.reason && fitReason(opts.reason),
      // Covers the time spent queueing behind other calls to the same address.
      signal: AbortSignal.timeout(this.#deadlineMs),
    };
    try {
      const res = await this.#rest.queueRequest(request);
      return { status: res.status, body: (await parseResponse(res)) as T };
    } catch (error) {
      throw cleanError(error, method, path);
    }
  }
}

function fitReason(reason: string): string {
  // Half a character pair cannot be encoded, and names may contain one.
  const text = Buffer.from(reason, "utf8").toString("utf8");
  let fitted = "";
  let length = 0;
  for (const char of text) {
    length += encodeURIComponent(char).length;
    if (length > MAX_REASON_LENGTH) break;
    fitted += char;
  }
  return fitted;
}
