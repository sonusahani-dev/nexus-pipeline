// Public surface of the identity module. Other modules use the platform ports (SESSION_RESOLVER), not this module directly.
export { IdentityModule } from './identity.module.js';
export { DbSessionResolver, sessionCookieName, SESSION_IDLE_MS, SESSION_ABSOLUTE_MS } from './session.resolver.js';
export { hashPassword, verifyPassword, needsRehash, passwordPolicyViolation, PASSWORD_MIN, PASSWORD_MAX } from './password.js';
export { AuthService, VERIFY_TOKEN_TTL_MS, RESET_TOKEN_TTL_MS, type ReqMeta, type IssuedSession, type SessionSummary } from './auth.service.js';
export { ThrottleService, accountKey, ipKey, LOGIN_ACCOUNT_LIMIT, LOGIN_IP_LIMIT, THROTTLE_WINDOW_MS } from './throttle.service.js';
export { MAILER, DevMailer, type Mailer, type MailMessage, type MailKind } from './mailer.js';
export { SmtpMailer, MailDeliveryError, mailProviders, type MailDeliveryErrorCode, type SmtpMailerOptions } from './smtp-mailer.js';
export { loadMailConfig, MailConfigError, MAIL_CONFIG, type MailConfig, type SmtpConfig } from './mail-config.js';
export { purgeExpiredIdentityData, type PurgeResult } from './purge.js';
export { dummyVerify } from './password.js';
