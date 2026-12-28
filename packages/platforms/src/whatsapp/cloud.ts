import { createHmac, timingSafeEqual } from "node:crypto";
import { InvalidSignatureError, type OutgoingMessage, PermanentError, TemporaryError } from "@rho/core";

export interface WhatsAppCloudOptions {
  phoneNumberId: string;
  accessToken: string;
  appSecret: string;
  verifyToken: string;
  /** With the version, for example "https://graph.facebook.com/v27.0". */
  apiBase?: string;
  /**
   * An approved template whose body has exactly one variable, {{1}}, which receives the message.
   * Meta wants words before and after it: "News about your membership: {{1}} Reply for help."
   */
  templateName?: string;
  templateLanguage?: string;
  timeoutMs?: number;
}

export interface SendOptions {
  /**
   * Whether the person wrote to us in the last 24 hours, when free text is allowed. When unknown,
   * the template is used if there is one, because WhatsApp may report a closed window only later.
   */
  windowOpen?: boolean;
}

export interface SentMessage {
  messageId: string;
  via: "text" | "template";
}

export interface InboundMessage {
  messageId: string;
  /** E.164. Null when the person hides their number behind a WhatsApp username. */
  from: string | null;
  /** WhatsApp's own id for this person and this business. */
  userId: string | null;
  text: string;
  profileName: string | null;
  timestamp: Date;
}

export interface WhatsAppFailure {
  messageId: string;
  /** E.164, or null when WhatsApp leaves it out. */
  to: string | null;
  code: number | null;
  title: string | null;
  timestamp: Date;
  /** The 24-hour window was closed. Sending the same text with `sendTemplate` can still work. */
  needsTemplate: boolean;
}

export interface WhatsAppUpdate {
  messages: InboundMessage[];
  failures: WhatsAppFailure[];
}

const WINDOW_CLOSED = 131047;
/** This person cannot get this message. Trying again soon would not change that. */
const UNREACHABLE = new Set([130472, 131021, 131026, 131030, 131049, 131050]);
const TRY_LATER = new Set([1, 2, 4, 80007, 130429, 131000, 131016, 131048, 131056, 131057, 133004]);
const TEMPLATE_PROBLEMS = { from: 132000, to: 132999 };

const MAX_TEXT = 4_096;
const MAX_BUTTON_BODY = 1_024;
const MAX_BUTTON_LABEL = 20;

/** The official WhatsApp Business Cloud API: sending, and reading what arrives at our webhook. */
export class WhatsAppCloud {
  readonly #opts: WhatsAppCloudOptions;
  readonly #url: string;

  constructor(opts: WhatsAppCloudOptions) {
    this.#opts = opts;
    const base = (opts.apiBase ?? "https://graph.facebook.com/v27.0").replace(/\/+$/, "");
    this.#url = `${base}/${opts.phoneNumberId}/messages`;
  }

  get hasTemplate(): boolean {
    return !!this.#opts.templateName;
  }

  /** Null when WhatsApp says this person cannot be reached. */
  async send(to: string, message: OutgoingMessage, opts: SendOptions = {}): Promise<SentMessage | null> {
    const useText = opts.windowOpen ?? !this.hasTemplate;
    if (!useText) return this.hasTemplate ? this.sendTemplate(to, message) : null;
    try {
      return await this.#post(to, "text", freeForm(message));
    } catch (error) {
      if (!(error instanceof WindowClosedError)) throw error;
      return this.hasTemplate ? this.sendTemplate(to, message) : null;
    }
  }

  async sendTemplate(to: string, message: OutgoingMessage): Promise<SentMessage | null> {
    const { templateName, templateLanguage } = this.#opts;
    if (!templateName) {
      throw new PermanentError("whatsapp_template", "No approved WhatsApp message template is set up.");
    }
    return this.#post(to, "template", {
      type: "template",
      template: {
        name: templateName,
        language: { code: templateLanguage ?? "en" },
        // WhatsApp refuses line breaks and long runs of spaces inside a template variable.
        components: [
          {
            type: "body",
            parameters: [{ type: "text", text: withLinks(message).replace(/\s+/g, " ").trim() }],
          },
        ],
      },
    });
  }

  async #post(to: string, via: SentMessage["via"], content: object): Promise<SentMessage | null> {
    let status: number;
    let retryAfter: number;
    let body: unknown;
    try {
      const res = await fetch(this.#url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.#opts.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to, ...content }),
        signal: AbortSignal.timeout(this.#opts.timeoutMs ?? 10_000),
      });
      status = res.status;
      retryAfter = Math.ceil(Number(res.headers.get("Retry-After")));
      const isJson = res.headers.get("Content-Type")?.includes("json");
      body = isJson ? await res.json() : null;
    } catch {
      throw new TemporaryError("Could not reach WhatsApp to send a message");
    }
    if (status >= 200 && status < 300) {
      const messageId = text(first(field(body, "messages")), "id");
      if (messageId) return { messageId, via };
      throw new TemporaryError("WhatsApp accepted a message without giving its id");
    }
    const code = numberAt(field(body, "error"), "code");
    if (code !== null && UNREACHABLE.has(code)) return null;
    throw sendError(status, code, retryAfter || undefined);
  }

  /** For the webhook's GET check. Returns the text to answer with, or null to refuse. */
  verifyWebhook(query: URLSearchParams): string | null {
    const isOurs =
      query.get("hub.mode") === "subscribe" &&
      isSame(query.get("hub.verify_token") ?? "", this.#opts.verifyToken);
    return isOurs ? query.get("hub.challenge") : null;
  }

  /** `rawBody` must be the exact bytes received, before any JSON parsing. */
  isSignatureValid(rawBody: string | Uint8Array, signatureHeader: string | null | undefined): boolean {
    const expected = createHmac("sha256", this.#opts.appSecret).update(rawBody).digest("hex");
    return isSame(signatureHeader ?? "", `sha256=${expected}`);
  }

  /** Checks the signature, then returns the text messages and failed deliveries in the update. */
  readWebhook(rawBody: string | Uint8Array, signatureHeader: string | null | undefined): WhatsAppUpdate {
    if (!this.isSignatureValid(rawBody, signatureHeader)) throw new InvalidSignatureError("WhatsApp");
    const update: WhatsAppUpdate = { messages: [], failures: [] };
    for (const entry of list(parseJson(rawBody), "entry")) {
      for (const change of list(entry, "changes")) {
        const value = field(change, "value");
        const phoneNumberId = text(field(value, "metadata"), "phone_number_id");
        // One Meta app can serve several numbers. The others are not ours to answer.
        if (text(change, "field") !== "messages" || phoneNumberId !== this.#opts.phoneNumberId) continue;
        update.messages.push(...inboundMessages(value));
        update.failures.push(...failures(value));
      }
    }
    return update;
  }
}

/** Kept inside this file: callers see either a template message or null. */
class WindowClosedError extends Error {
  override name = "WindowClosedError";
}

function sendError(status: number, code: number | null, retryAfterSeconds?: number): Error {
  const summary = `WhatsApp answered ${status} (code ${code ?? "none"})`;
  if (code === WINDOW_CLOSED) return new WindowClosedError(summary);
  if (status === 429 || status >= 500 || (code !== null && TRY_LATER.has(code))) {
    return new TemporaryError(summary, { retryAfterSeconds });
  }
  const cause = new Error(summary);
  const isAccessProblem =
    status === 401 ||
    code === 0 ||
    code === 3 ||
    code === 10 ||
    code === 190 ||
    (code !== null && code >= 200 && code < 300);
  if (isAccessProblem) {
    return new PermanentError(
      "whatsapp_not_connected",
      "WhatsApp does not accept our access. Connect the WhatsApp Business account again.",
      { cause },
    );
  }
  if (code !== null && code >= TEMPLATE_PROBLEMS.from && code <= TEMPLATE_PROBLEMS.to) {
    return new PermanentError(
      "whatsapp_template",
      "WhatsApp does not accept the message template. Check in WhatsApp Manager that it is approved and has one variable.",
      { cause },
    );
  }
  return new PermanentError("whatsapp_refused", "WhatsApp did not accept the message.", { cause });
}

/** One link fits WhatsApp's own button. Anything else becomes plain links under the text. */
function freeForm(message: OutgoingMessage): object {
  const [button, ...others] = message.buttons ?? [];
  const fitsButton =
    button &&
    others.length === 0 &&
    message.text.length <= MAX_BUTTON_BODY &&
    button.label.length <= MAX_BUTTON_LABEL;
  if (!fitsButton) {
    return { type: "text", text: { body: withLinks(message), preview_url: false } };
  }
  return {
    type: "interactive",
    interactive: {
      type: "cta_url",
      body: { text: message.text },
      action: { name: "cta_url", parameters: { display_text: button.label, url: button.url } },
    },
  };
}

/** Shortens the words, never the links. */
function withLinks(message: OutgoingMessage): string {
  const links = (message.buttons ?? []).map((b) => `\n${b.label}: ${b.url}`).join("");
  const room = Math.max(0, MAX_TEXT - links.length);
  const words =
    message.text.length <= room ? message.text : `${message.text.slice(0, Math.max(0, room - 1))}…`;
  return words + links;
}

function inboundMessages(value: unknown): InboundMessage[] {
  const contacts = list(value, "contacts");
  return list(value, "messages").flatMap((message) => {
    const messageId = text(message, "id");
    const body = text(field(message, "text"), "body");
    if (!messageId || body === null || text(message, "type") !== "text") return [];
    const from = text(message, "from");
    const userId = text(message, "from_user_id");
    const contact = contacts.find(
      (c) =>
        (from !== null && text(c, "wa_id") === from) || (userId !== null && text(c, "user_id") === userId),
    );
    return {
      messageId,
      from: toE164(from),
      userId,
      text: body,
      profileName: text(field(contact, "profile"), "name"),
      timestamp: unixTime(text(message, "timestamp")),
    };
  });
}

function failures(value: unknown): WhatsAppFailure[] {
  return list(value, "statuses").flatMap((status) => {
    const messageId = text(status, "id");
    if (!messageId || text(status, "status") !== "failed") return [];
    const error = first(field(status, "errors"));
    const code = numberAt(error, "code");
    return {
      messageId,
      to: toE164(text(status, "recipient_id")),
      code,
      title: text(error, "title"),
      timestamp: unixTime(text(status, "timestamp")),
      needsTemplate: code === WINDOW_CLOSED,
    };
  });
}

/** WhatsApp leaves out the "+". Anything that is not a phone number, such as a group id, is null. */
function toE164(digits: string | null): string | null {
  return digits !== null && /^[1-9]\d{7,14}$/.test(digits) ? `+${digits}` : null;
}

function unixTime(seconds: string | null): Date {
  return new Date(Number(seconds ?? 0) * 1_000);
}

function isSame(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function parseJson(rawBody: string | Uint8Array): unknown {
  try {
    return JSON.parse(typeof rawBody === "string" ? rawBody : Buffer.from(rawBody).toString("utf8"));
  } catch {
    throw new PermanentError("invalid_message", "The WhatsApp update could not be read.");
  }
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

function text(value: unknown, key: string): string | null {
  const found = field(value, key);
  return typeof found === "string" ? found : null;
}

function numberAt(value: unknown, key: string): number | null {
  const found = field(value, key);
  return typeof found === "number" ? found : null;
}

function list(value: unknown, key: string): unknown[] {
  const found = field(value, key);
  return Array.isArray(found) ? found : [];
}

function first(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : undefined;
}
