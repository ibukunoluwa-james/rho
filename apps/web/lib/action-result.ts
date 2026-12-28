export interface ActionResult {
  ok: boolean;
  message?: string;
  /** A link the person should open next, for example the Telegram bot. */
  link?: string;
}
