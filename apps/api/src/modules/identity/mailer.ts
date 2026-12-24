import { Inject, Injectable, Logger } from '@nestjs/common';
import { CONFIG, type AppConfig, type Mailer, type MailKind, type MailMessage } from '../platform/index.js';

// The Mailer port (MAILER, Mailer, MailMessage, MailKind) moved to platform/mail.ts in task 3.1. Re-exported here so existing imports keep working.
export { MAILER, type Mailer, type MailMessage, type MailKind } from '../platform/index.js';

/** Development mailer: logs the message and keeps an in-memory outbox that tests read. Not a production transport. */
@Injectable()
export class DevMailer implements Mailer {
  private readonly log = new Logger('DevMailer');
  readonly outbox: MailMessage[] = [];
  constructor(@Inject(CONFIG) private readonly cfg: AppConfig) {}

  async send(message: MailMessage): Promise<void> {
    this.outbox.push(message);
    if (this.outbox.length > 500) this.outbox.shift();
    // In production-like config the link (a credential) is NOT logged.
    this.log.log(`mail to=${message.to} kind=${message.kind}${message.link && !this.cfg.secureCookies ? ` link=${message.link}` : ''}`);
  }

  /** Most recent message of `kind` sent to `to` (test helper). */
  last(to: string, kind?: MailKind): MailMessage | undefined {
    for (let i = this.outbox.length - 1; i >= 0; i--) {
      const m = this.outbox[i]!;
      if (m.to === to && (!kind || m.kind === kind)) return m;
    }
    return undefined;
  }
  clear(): void { this.outbox.length = 0; }
}
