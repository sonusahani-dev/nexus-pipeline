// Outbound mail PORT (task 3.1). The port lives in platform so that every module that must send mail (identity for verification and
// reset, tenancy for invitations, later notifications for email channels) depends on `platform` only, never on identity's
// adapters. Adapters stay in identity: DevMailer (development/tests, in-memory outbox) and SmtpMailer (real delivery,
// docs/EMAIL-DELIVERY.md); identity selects the transport and provides the MAILER token.

export type MailKind = 'verify_email' | 'account_exists' | 'password_reset' | 'password_changed' | 'invitation' | 'incident_notification' | 'channel_test';

export interface MailMessage {
  to: string;
  kind: MailKind;
  subject: string;
  text: string;
  /** Action link (verification / reset). Absent for informational mails. */
  link?: string;
  /** Raw one-time token embedded in `link`. Convenience for the development outbox only; real transports ignore it and never log it. */
  token?: string;
}

/** Outbound mail port. Implementations must never log message bodies, links or tokens outside development. */
export interface Mailer { send(message: MailMessage): Promise<void> }
export const MAILER = Symbol('MAILER');
