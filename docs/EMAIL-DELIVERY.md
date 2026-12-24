# Email delivery (Phase 2 security remediation, item 5)

Status: implemented. Resolves open decision U-9 (mail provider) with a vendor-neutral choice. Related: `PHASE2-SECURITY-REMEDIATION.md` item 5, `adr/ADR-008-authentication.md`, `SECURITY.md`.

## Decision

Real email goes out over **SMTP**, behind the existing `Mailer` port (`identity/mailer.ts`), using **nodemailer** as the client.

- SMTP is vendor-neutral: SES, Postmark, Mailgun, SendGrid, Google/Microsoft relays or a self-hosted relay all speak it. No provider SDK, no lock-in, switching providers is an environment change.
- A hand-written SMTP/STARTTLS/AUTH client would be a worse security tradeoff than one pinned, widely reviewed dependency (TLS upgrade handling, AUTH mechanisms, dot-stuffing, header encoding and injection defense are exactly where homemade clients fail).
- Footprint: `nodemailer` is added **only to `apps/api` dependencies**, pinned to the exact version `10.3.1` (released 2026-10-29, older than the two-week quarantine; zero runtime dependencies, Node >= 20, needs no build script). `@types/nodemailer` 8.0.2 is a dev dependency (types only). Newer 10.4.x-10.6.x releases were younger than two weeks when this was chosen; bump deliberately.

## Architecture

```
AuthService ──► MAILER (port) ──► SmtpMailer (production / staging)   ──► nodemailer ──► relay (TLS)
                                └► DevMailer  (development / tests: log + in-memory outbox)
InvitationsService ► INVITATION_NOTIFIER ► MailInvitationNotifier ► MAILER (identity public surface)
```

- `identity/mail-config.ts`: strict env parsing and validation (`loadMailConfig`).
- `identity/smtp-mailer.ts`: `SmtpMailer`, `MailDeliveryError`, `mailProviders` (the Nest provider factory).
- `tenancy/notifier.ts`: `MailInvitationNotifier` (also exported as `LoggingInvitationNotifier` for existing imports). It builds the invitation mail and sends it through `MAILER`; tenancy imports identity only through `identity/index.ts`.
- `MailMessage` gained one additive kind, `'invitation'`. Other kinds and fields are unchanged.

## Configuration

| Variable | Meaning |
|---|---|
| `NEXUS_MAIL_TRANSPORT` | `dev` or `smtp`. Default `dev` outside production. **Must be `smtp` when `NODE_ENV=production`.** |
| `NEXUS_SMTP_HOST` | Relay hostname or IP (no scheme, no port). |
| `NEXUS_SMTP_PORT` | 1-65535. Default 587 (STARTTLS) or 465 when `NEXUS_SMTP_SECURE=true`. |
| `NEXUS_SMTP_SECURE` | `true` = implicit TLS. Default `false` = **STARTTLS required**: if the relay does not offer it the session fails; it never continues in plaintext. |
| `NEXUS_SMTP_USER`, `NEXUS_SMTP_PASSWORD` | Both or neither; both mandatory in production. Never logged or put in errors. |
| `NEXUS_MAIL_FROM` | `user@host` or `Display Name <user@host>`. Validated; CR/LF, lists and odd characters are refused. |
| `NEXUS_SMTP_DEV_INSECURE` | `true` allows plaintext SMTP to a **loopback** relay (Mailpit, MailHog, the test stub). Startup error in production and for any non-loopback host. |

Any invalid value is a startup error (`MailConfigError`), not a silent default. TLS is verified (`minVersion` TLSv1.2, default certificate validation); there is no `rejectUnauthorized=false` anywhere.

### Production start-up refusal

`mailProviders` resolves `MAIL_CONFIG` through a Nest factory when the identity module initializes. In production anything other than a complete, valid `smtp` configuration with TLS throws, so the API process does not start (the check lives in the identity module, not in `platform/config.ts`). Because it reads `process.env` at module init, any test that boots the app with `NODE_ENV=production` must also set a valid smtp configuration (the transport connects lazily, nothing is sent at boot).

## Delivery model: fire-and-forget with a bounded queue (chosen)

`SmtpMailer.send()` validates the message synchronously, enqueues it and returns. A background pump (concurrency 2, at most 200 pending) delivers, retries transient failures (connection errors, timeouts, 4xx) at most twice (after 1 s and 5 s; 5xx and auth failures are not retried) and logs the outcome.

Why not await the relay in the request: the auth endpoints answer a uniform 202 so that they reveal nothing about whether an account exists. Registering an existing verified address sends a different mail than a new one, and a down or slow relay would turn delivery time or failure into an oracle (and would hold the request open for up to 10 s connect + 20 s send). With the queue, response time and shape do not depend on the relay, the address, or the mail kind. Tested: with the relay down, register (new vs existing address) and forgot-password (known vs unknown) all return 202 with identical bodies in well under 3 s.

Bounds: connection and greeting timeout 10 s, socket idle timeout 20 s, hard send timeout 20 s. Queue overflow drops the message and logs `queue_full`; `send()` never throws for delivery problems.

Trade-offs: a message still queued when the process dies is lost (tokens stay valid; the user re-requests, invitations are re-sent by inviting again). Failures are visible only in logs. A durable outbox on pg-boss is the upgrade path if delivery guarantees are needed; the port does not change.

**KNOWN RELIABILITY RISK (owner decision FD-7, 18 November 2026).** The queue is in memory and is **not durable**: queued messages are lost on a crash or restart, there is no bounce or complaint handling and there is no delivery status. **No durable queue is introduced by this task**; durable delivery (for example an outbox table plus a pg-boss job) is a future decision with a trigger defined in the external-user readiness checklist of `PHASE2-SECURITY-REMEDIATION.md`.

## Safe headers and secrets

- Header injection: the recipient must be a plain single address (no display name, comma, space, angle brackets); the subject may not contain CR, LF, NUL or other control characters; the link must be `http(s)`. Violations throw `MailDeliveryError('invalid_message')` before anything is queued or sent. The invitation adapter first collapses control characters in the organization and inviter names (user-controlled) so a hostile name cannot make an invitation fail or inject anything. nodemailer builds the headers; only `From`, `To`, `Subject`, `Auto-Submitted` are set. The raw token is never a header or a separate field.
- Plain text only, body contains the link (verification, reset, invitation).
- `MailDeliveryError` messages come from a fixed vocabulary (`auth`, `connection`, `timeout`, `tls`, `rejected`, `temporary`, `invalid_message`, `queue_full`, `unknown`) plus an error or status code. Relay response text, addresses, credentials and bodies are never copied into errors.
- Logs contain only kind, a random job id, attempt number and error code: no recipient, no body, no link, no token, in any environment. (`DevMailer` still logs links outside production, as before.) The invitation notifier keeps its token-bearing test outbox only when `NODE_ENV` is not production.

## Operations checklist (deployment task)

SPF, DKIM and DMARC on the sending domain; a dedicated sending address; relay credentials in the secret store; monitor the log lines `mail delivery failed` and `mail dropped`. The full list of requirements before external users (resend, retry bounds, crash recovery minimum, bounce plan, alert thresholds, runbook, durable-queue trigger) is the **External-user readiness checklist** in `PHASE2-SECURITY-REMEDIATION.md`.

## Residual risk

- In-memory queue (known reliability risk, see above): loss on crash, no persistence, per-instance bounds.
- No bounce/complaint handling and no delivery receipts.
- Relay credentials sit in process environment like the other secrets.
- The account-exists and "password changed" mails are sent without per-user rate limiting beyond the existing auth throttles.

## Email notification channels (task 3.13)

Email channels (`notification_channels.type = 'email'`) send incident and rule notifications to **verified members of the organization** (at most 10, resolved at send time, so a removed member stops receiving). They use the `Mailer` port only (`MailKind` `incident_notification` and `channel_test`), plain text, one message per recipient per delivery.

- **No real mailer, no email channel:** creating, enabling or testing an email channel returns 409 `email_provider_not_configured` when `requireRealMailer` is true (production-like configuration) and only the development mailer is bound, or when no mailer is bound at all. Production cannot start without SMTP (`NEXUS_MAIL_TRANSPORT=smtp`), so in production this 409 is a defense in depth; in development and tests the `DevMailer` outbox is the assertion surface.
- **The worker needs a `MAILER`:** the delivery handler injects the port optionally. The worker composition must bind a mailer (the same SMTP configuration as the API) for email deliveries to leave the process; without one, email deliveries fail permanently with `email_provider_not_configured` (never silently "sent").
- `delivered` means the transport accepted the message (the SMTP adapter is fire-and-forget with its own in-memory retries, see the known reliability risk above); bounces and receipts are out of scope.
