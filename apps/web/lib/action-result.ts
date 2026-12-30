export interface ActionResult {
  ok: boolean;
  message?: string;
  /** The form field the message is about. */
  field?: string;
  /** A link the person should open next, for example the Telegram bot. */
  link?: string;
}
