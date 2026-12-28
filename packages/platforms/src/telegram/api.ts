import { PermanentError, TemporaryError } from "@rho/core";
import { Api, GrammyError } from "grammy";

export const TELEGRAM_API_ROOT = "https://api.telegram.org";
export const TELEGRAM_LINK_ROOT = "https://t.me";

/** Telegram said no and saying it again will not help. `description` is Telegram's own text. */
export class TelegramRefusal extends PermanentError {
  override name = "TelegramRefusal";
  readonly status: number;
  readonly description: string;
  constructor(code: string, userMessage: string, status: number, description: string) {
    super(code, userMessage);
    this.status = status;
    this.description = description;
  }
}

/** Every request address contains the bot token, so anything that came from outside is cleaned first. */
export function hideTokens(text: string): string {
  return text.replace(/\d{3,}(?::|%3A)[A-Za-z0-9_-]{10,}/gi, "[bot token]");
}

/** Checked in order. The first match wins. */
const REFUSALS: { test: RegExp; code: string; message: string }[] = [
  {
    test: /upgraded to a supergroup/i,
    code: "chat_migrated",
    message: "Telegram gave this group a new id when it became a supergroup. Add the bot to the group again.",
  },
  {
    test: /available for supergroup|available only for supergroup|supergroup and channel chats only/i,
    code: "needs_supergroup",
    message:
      "This is a basic Telegram group, and bots cannot remove people from it properly. In the group settings, set chat history for new members to visible. Telegram then upgrades the group.",
  },
  {
    test: /bot was blocked|can't initiate conversation|user is deactivated|bots can't send messages to bots|PEER_ID_INVALID/i,
    code: "cannot_message",
    message: "This person has not started the bot, or has blocked it.",
  },
  {
    test: /bot was kicked|bot is not a member|CHANNEL_PRIVATE/i,
    code: "bot_not_in_chat",
    message: "The bot is not in the group any more. Add it again as an admin.",
  },
  {
    test: /administrator of the chat|remove chat owner|USER_ADMIN_INVALID|CHAT_OWNER/i,
    code: "protected_member",
    message: "This person is an owner or admin of the group, so the bot is not able to remove them.",
  },
  {
    test: /not enough rights|need administrator rights|CHAT_ADMIN_REQUIRED|have no rights/i,
    code: "bot_needs_rights",
    message: 'The bot is missing a right. Make it an admin with "Invite users" and "Ban users" turned on.',
  },
  {
    test: /user not found|member not found|PARTICIPANT_ID_INVALID|USER_ID_INVALID|USER_NOT_PARTICIPANT/i,
    code: "user_not_found",
    message: "Telegram does not know this person in the group.",
  },
  {
    test: /chat not found/i,
    code: "chat_not_found",
    message: "Telegram cannot find this group. The bot may have been removed from it.",
  },
];

export function toRhoError(err: unknown): Error {
  if (err instanceof TemporaryError || err instanceof PermanentError) return err;
  if (!(err instanceof GrammyError)) {
    // Network trouble, a timeout, or a reply that was not JSON (a gateway error page). The original
    // error holds the address with the token in it, so it is deliberately not attached.
    return new TemporaryError("Telegram could not be reached or did not answer in time.");
  }
  const status = err.error_code;
  const description = hideTokens(err.description);
  if (status === 429)
    return new TemporaryError("Telegram asked us to slow down.", {
      retryAfterSeconds: err.parameters.retry_after ?? 5,
    });
  if (status >= 500) return new TemporaryError(`Telegram had a problem (${status}).`);
  // A token of the wrong shape gets 404 "Not Found" instead of 401.
  if (status === 401 || (status === 404 && /^not found$/i.test(description)))
    return new TelegramRefusal(
      "bot_token_invalid",
      "Telegram no longer accepts this bot's token. Connect the bot again.",
      status,
      description,
    );
  const known = REFUSALS.find((r) => r.test.test(description));
  if (known) return new TelegramRefusal(known.code, known.message, status, description);
  return new TelegramRefusal(
    "telegram_refused",
    `Telegram did not accept this request: ${description}`,
    status,
    description,
  );
}

const MAX_CLIENTS = 500;

/** Calls the Bot API for many bots. Keeps one client per token so connections are reused. */
export class TelegramCaller {
  readonly #clients = new Map<string, Api>();
  readonly #apiRoot: string;
  readonly #timeoutMs: number;

  constructor(opts: { apiRoot?: string; timeoutMs?: number } = {}) {
    this.#apiRoot = (opts.apiRoot ?? TELEGRAM_API_ROOT).replace(/\/+$/, "");
    this.#timeoutMs = opts.timeoutMs ?? 10_000;
  }

  /** Runs one or more calls and turns every failure into a TemporaryError or PermanentError. */
  async run<T>(token: string | undefined, work: (api: Api) => Promise<T>): Promise<T> {
    if (!token)
      throw new PermanentError("bot_token_missing", "No Telegram bot is connected to this community yet.");
    try {
      return await work(this.#client(token));
    } catch (err) {
      throw toRhoError(err);
    }
  }

  #client(token: string): Api {
    const found = this.#clients.get(token);
    if (found) return found;
    if (this.#clients.size >= MAX_CLIENTS) {
      const oldest = this.#clients.keys().next().value;
      if (oldest !== undefined) this.#clients.delete(oldest);
    }
    const api = new Api(token, {
      apiRoot: this.#apiRoot,
      timeoutSeconds: this.#timeoutMs / 1000,
      sensitiveLogs: false,
    });
    this.#clients.set(token, api);
    return api;
  }
}
