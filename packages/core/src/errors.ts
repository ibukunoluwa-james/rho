/** The other side is down, slow or asking us to wait. Trying again later may work. */
export class TemporaryError extends Error {
  override name = "TemporaryError";
  readonly retryAfterSeconds?: number;
  constructor(message: string, opts: { retryAfterSeconds?: number; cause?: unknown } = {}) {
    super(message, { cause: opts.cause });
    this.retryAfterSeconds = opts.retryAfterSeconds;
  }
}

/** Trying again will not help until somebody changes something. `userMessage` is safe to show. */
export class PermanentError extends Error {
  override name = "PermanentError";
  readonly code: string;
  readonly userMessage: string;
  constructor(code: string, userMessage: string, opts: { cause?: unknown } = {}) {
    super(`${code}: ${userMessage}`, { cause: opts.cause });
    this.code = code;
    this.userMessage = userMessage;
  }
}

export class InvalidSignatureError extends PermanentError {
  override name = "InvalidSignatureError";
  constructor(provider: string) {
    super("invalid_signature", `The ${provider} message signature is not valid.`);
  }
}
