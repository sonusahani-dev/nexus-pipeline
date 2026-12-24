import { Inject, Injectable } from '@nestjs/common';
import { CONFIG, type AppConfig } from '../platform/index.js';
import { MAILER, type Mailer } from '../platform/index.js';

export interface InvitationNotice {
  email: string;
  /** Raw one-time token. Delivered to the invitee only; never stored (only its hash is) and never returned by the API. */
  token: string;
  acceptUrl: string;
  organizationName: string;
  role: string;
  invitedByName: string;
  expiresAt: Date;
}

/** Port: delivery of invitation links. */
export interface InvitationNotifier {
  send(notice: InvitationNotice): Promise<void>;
}
export const INVITATION_NOTIFIER = Symbol('INVITATION_NOTIFIER');

/** User-controlled text destined for a mail header or one-line body field: control characters become spaces, length is bounded. */
const oneLine = (s: string, max = 80): string => s.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim().slice(0, max);

/**
 * Sends invitations through the identity Mailer port (SMTP in production, DevMailer in development). The accept link is the only place the
 * token appears; this class never logs it. A bounded in-memory outbox exists ONLY outside production so tests can read the token
 * (`lastFor`); in production nothing token-bearing is retained. Exported under its historical name too.
 */
@Injectable()
export class MailInvitationNotifier implements InvitationNotifier {
  readonly outbox: InvitationNotice[] = [];
  constructor(@Inject(CONFIG) private readonly config: AppConfig, @Inject(MAILER) private readonly mailer: Mailer) {}

  async send(notice: InvitationNotice): Promise<void> {
    if (this.config.nodeEnv !== 'production') {
      this.outbox.push(notice);
      if (this.outbox.length > 200) this.outbox.shift();
    }
    const org = oneLine(notice.organizationName);
    const inviter = oneLine(notice.invitedByName);
    const hours = Math.max(1, Math.round((notice.expiresAt.getTime() - Date.now()) / 3_600_000));
    await this.mailer.send({
      to: notice.email,
      kind: 'invitation',
      subject: `You are invited to join ${org} on NEXUS`,
      text: `${inviter} invited you to join "${org}" on NEXUS as ${oneLine(notice.role, 32)}.\n\nAccept the invitation: ${notice.acceptUrl}\n\nThe link expires in about ${hours} hours and can be used once. If you were not expecting this, ignore this message.`,
      link: notice.acceptUrl,
      token: notice.token,
    });
  }

  lastFor(email: string): InvitationNotice | undefined {
    for (let i = this.outbox.length - 1; i >= 0; i--) if (this.outbox[i]!.email === email.toLowerCase()) return this.outbox[i];
    return undefined;
  }
}
export { MailInvitationNotifier as LoggingInvitationNotifier };
