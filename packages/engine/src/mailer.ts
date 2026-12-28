import nodemailer from "nodemailer";

export interface Mail {
  to: string;
  subject: string;
  text: string;
  html?: string;
}
export interface Mailer {
  readonly configured: boolean;
  send(mail: Mail): Promise<void>;
}

export class SmtpMailer implements Mailer {
  readonly configured = true;
  readonly #transport;
  constructor(
    url: string,
    private readonly from: string,
  ) {
    this.#transport = nodemailer.createTransport(url);
  }
  async send(mail: Mail): Promise<void> {
    await this.#transport.sendMail({ from: this.from, ...mail });
  }
}

/** Keeps messages in memory. Used by tests, and by development when no mail server is set. */
export class MemoryMailer implements Mailer {
  readonly configured = true;
  readonly sent: Mail[] = [];
  constructor(private readonly onSend?: (mail: Mail) => void) {}
  async send(mail: Mail): Promise<void> {
    this.sent.push(mail);
    if (this.sent.length > 500) this.sent.shift();
    this.onSend?.(mail);
  }
}
