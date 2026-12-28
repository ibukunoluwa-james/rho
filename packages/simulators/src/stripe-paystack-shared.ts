import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import type { Hono } from "hono";
import { html, raw } from "hono/html";

/** Pieces the two payment simulators have in common. */

export interface RunningServer {
  url: string;
  close(): Promise<void>;
}

export function startServer(app: Hono, port = 0): Promise<RunningServer> {
  return new Promise((resolve, reject) => {
    const server = serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, (info: AddressInfo) => {
      resolve({
        url: `http://127.0.0.1:${info.port}`,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            if ("closeAllConnections" in server) server.closeAllConnections();
          }),
      });
    });
    server.once("error", reject);
  });
}

export interface Delivery {
  eventId: string;
  type: string;
  url: string;
  outcome: "delivered" | "failed" | "dropped";
  status?: number;
}

/** Sends webhooks one at a time and in order. A failure is written down and never thrown. */
export class WebhookSender {
  readonly deliveries: Delivery[] = [];
  #dropNext = 0;
  #queue: Promise<void> = Promise.resolve();

  dropNext(count: number): void {
    this.#dropNext = Math.max(0, count);
  }

  /** `prepare` runs when it is this message's turn, so signatures carry the time of sending. */
  send(
    message: { eventId: string; type: string; force?: boolean },
    prepare: () => { url: string; body: string; headers: Record<string, string> } | null,
  ): void {
    if (!message.force && this.#dropNext > 0) {
      this.#dropNext--;
      this.deliveries.push({ eventId: message.eventId, type: message.type, url: "", outcome: "dropped" });
      return;
    }
    this.#queue = this.#queue.then(async () => {
      let url = "";
      try {
        const request = prepare();
        if (!request) return;
        url = request.url;
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", ...request.headers },
          body: request.body,
          signal: AbortSignal.timeout(10_000),
        });
        await res.arrayBuffer();
        this.deliveries.push({
          eventId: message.eventId,
          type: message.type,
          url,
          outcome: res.ok ? "delivered" : "failed",
          status: res.status,
        });
      } catch {
        this.deliveries.push({ eventId: message.eventId, type: message.type, url, outcome: "failed" });
      }
    });
  }

  /** Resolves once everything queued so far has been sent. */
  async flush(): Promise<void> {
    let seen: Promise<void>;
    do {
      seen = this.#queue;
      await seen;
    } while (seen !== this.#queue);
  }
}

/** Real time or the caller's clock, moved forward by `advance`. It never goes back. */
export class SimClock {
  #floor = 0;
  #pinned: number | null = null;
  readonly #now: () => Date;
  constructor(now: () => Date = () => new Date()) {
    this.#now = now;
  }
  ms(): number {
    return this.#pinned ?? this.present();
  }
  /** The latest time reached, ignoring `pin`. Webhooks are signed with this. */
  present(): number {
    return Math.max(this.#floor, this.#now().getTime());
  }
  unix(): number {
    return Math.floor(this.ms() / 1000);
  }
  moveTo(at: Date): void {
    this.#floor = Math.max(this.#floor, at.getTime());
  }
  /** Runs `work` as if it were `at`, for example a renewal that was due last week. */
  pin<T>(at: number, work: () => T): T {
    this.#pinned = at;
    try {
      return work();
    } finally {
      this.#pinned = null;
    }
  }
}

export interface Button {
  value: string;
  label: string;
  testId: string;
  quiet?: boolean;
}

export function checkoutPage(input: {
  service: string;
  title: string;
  amount: string;
  detail?: string;
  /** Null hides the field. */
  email: string | null;
  error?: string;
  action: string;
  buttons: Button[];
}) {
  return html`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${input.service} simulator: ${input.title}</title>
    <style>
      body { margin: 0; font: 16px/1.5 system-ui, sans-serif; background: #f4f4f5; color: #18181b; }
      .notice { background: #fde68a; padding: 12px 16px; text-align: center; font-weight: 600; }
      main { max-width: 400px; margin: 40px auto; padding: 24px; background: #fff; border: 1px solid #d4d4d8; border-radius: 12px; }
      h1 { font-size: 18px; margin: 0; }
      .amount { font-size: 32px; font-weight: 700; margin: 4px 0 0; }
      .detail { color: #52525b; margin: 0; }
      .error { margin: 16px 0 0; padding: 10px 12px; background: #fee2e2; color: #991b1b; border-radius: 8px; }
      form { display: grid; gap: 10px; margin-top: 24px; }
      label { display: grid; gap: 4px; font-weight: 600; }
      input { font: inherit; padding: 10px; border: 1px solid #71717a; border-radius: 8px; }
      button { font: inherit; font-weight: 600; min-height: 44px; border-radius: 8px; border: 1px solid #18181b; background: #18181b; color: #fff; cursor: pointer; }
      button.quiet { background: #fff; color: #18181b; border-color: #a1a1aa; }
      :focus-visible { outline: 3px solid #2563eb; outline-offset: 2px; }
    </style>
  </head>
  <body>
    <div class="notice" data-testid="simulator-notice">${input.service} simulator. No real money moves.</div>
    <main>
      <h1>${input.title}</h1>
      <p class="amount">${input.amount}</p>
      ${input.detail ? html`<p class="detail">${input.detail}</p>` : ""}
      ${input.error ? html`<p class="error" role="alert" data-testid="error">${input.error}</p>` : ""}
      <form method="post" action="${input.action}">
        ${input.email === null ? "" : html`<label>Email <input type="email" name="email" value="${input.email}" data-testid="email" /></label>`}
        ${input.buttons.map(
          (b) =>
            html`<button name="action" value="${b.value}" data-testid="${b.testId}" class="${b.quiet ? "quiet" : ""}" ${raw(b.quiet ? "formnovalidate" : "")}>${b.label}</button>`,
        )}
      </form>
    </main>
  </body>
</html>`;
}

export function messagePage(service: string, title: string, text: string) {
  return html`<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>${service} simulator</title></head>
  <body style="font: 16px/1.5 system-ui, sans-serif; max-width: 400px; margin: 40px auto">
    <h1 style="font-size: 18px">${title}</h1>
    <p>${text}</p>
  </body>
</html>`;
}

/** Adds the period to the anchor `times` times, keeping the anchor's day where the month has it. */
export function addInterval(anchorUnix: number, unit: string, count: number, times: number): number {
  const d = new Date(anchorUnix * 1000);
  const n = count * times;
  if (unit === "day" || unit === "week") return anchorUnix + n * (unit === "day" ? 86_400 : 604_800);
  const months = unit === "year" ? n * 12 : n;
  const first = new Date(d);
  first.setUTCDate(1);
  first.setUTCMonth(first.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(d.getUTCDate(), lastDay));
  return Math.floor(first.getTime() / 1000);
}

export function money(amount: number, currency: string, exponent = 2): string {
  return `${(amount / 10 ** exponent).toFixed(exponent)} ${currency.toUpperCase()}`;
}

export type ControlHandler = (body: Record<string, unknown>) => unknown | Promise<unknown>;

/** Every control method is also a `POST /_sim/<name>` that takes and returns JSON. */
export function mountControls(
  app: Hono,
  controls: Record<string, ControlHandler>,
  state: () => unknown,
): void {
  app.get("/_sim/state", (c) => c.json(state() as object));
  for (const [name, run] of Object.entries(controls)) {
    app.post(`/_sim/${name}`, async (c) => {
      const text = await c.req.text();
      try {
        const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
        return c.json({ ok: true, result: (await run(body)) ?? null });
      } catch (err) {
        return c.json({ ok: false, error: err instanceof Error ? err.message : "failed" }, 400);
      }
    });
  }
}
