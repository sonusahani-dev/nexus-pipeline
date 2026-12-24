// Pure logic of the channel pages (validation that mirrors the API, request bodies, error mapping, presentation helpers). No server imports: unit-testable.

export type ChannelType = 'webhook' | 'email';
export const SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export const EVENT_KINDS = ['created', 'reopened', 'severity_raised', 'resolved'] as const;
export const EVENT_KIND_LABELS: Record<string, string> = { created: 'Incident opened', reopened: 'Incident reopened', severity_raised: 'Severity raised', resolved: 'Incident resolved' };
export const MAX_RECIPIENTS = 10;

export interface FieldError { path: string; message: string }

export interface ChannelFormValues {
  type: ChannelType;
  name: string;
  /** Webhook destination. On edit an empty value means "keep the current destination" (the API never sends it back). */
  url: string;
  recipientUserIds: string[];
  /** '' = organization-wide. */
  projectId: string;
  minSeverity: string;
  eventKinds: string[];
}

export const emptyChannelForm = (): ChannelFormValues => ({ type: 'webhook', name: '', url: '', recipientUserIds: [], projectId: '', minSeverity: 'high', eventKinds: ['created', 'reopened', 'severity_raised'] });

/** Client-side validation: same rules as the API (the API stays the authority). `editing` makes the URL and recipient list optional. */
export function validateChannelForm(v: ChannelFormValues, editing: boolean): FieldError[] {
  const e: FieldError[] = [];
  const name = v.name.trim();
  if (name.length < 1 || name.length > 80) e.push({ path: 'name', message: 'Name must be 1 to 80 characters.' });
  if (v.type === 'webhook') {
    const url = v.url.trim();
    if (!editing || url !== '') {
      if (url === '') e.push({ path: 'url', message: 'Enter the https URL that should receive the notifications.' });
      else if (!/^https:\/\//i.test(url)) e.push({ path: 'url', message: 'The URL must start with https://.' });
      else if (url.length > 2048) e.push({ path: 'url', message: 'The URL is too long.' });
    }
  } else if (!editing || v.recipientUserIds.length > 0) {
    if (v.recipientUserIds.length < 1) e.push({ path: 'recipient_user_ids', message: 'Choose at least one organization member.' });
    if (v.recipientUserIds.length > MAX_RECIPIENTS) e.push({ path: 'recipient_user_ids', message: `Choose at most ${MAX_RECIPIENTS} recipients.` });
  }
  if (!(SEVERITIES as readonly string[]).includes(v.minSeverity)) e.push({ path: 'min_severity', message: 'Choose a severity.' });
  if (v.eventKinds.length < 1) e.push({ path: 'event_kinds', message: 'Choose at least one event.' });
  return e;
}

export const errorsByField = (errors: ReadonlyArray<FieldError> | undefined): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const x of errors ?? []) if (!(x.path in out)) out[x.path] = x.message;
  return out;
};

export function buildCreateBody(v: ChannelFormValues): Record<string, unknown> {
  const common = { name: v.name.trim(), project_id: v.projectId || null, min_severity: v.minSeverity, event_kinds: v.eventKinds };
  return v.type === 'webhook' ? { type: 'webhook', url: v.url.trim(), ...common } : { type: 'email', recipient_user_ids: v.recipientUserIds, ...common };
}

/** PATCH body: the type is immutable; an empty URL / empty recipient selection keeps the stored value. */
export function buildUpdateBody(v: ChannelFormValues): Record<string, unknown> {
  return {
    name: v.name.trim(), project_id: v.projectId || null, min_severity: v.minSeverity, event_kinds: v.eventKinds,
    ...(v.type === 'webhook' && v.url.trim() ? { url: v.url.trim() } : {}),
    ...(v.type === 'email' && v.recipientUserIds.length ? { recipient_user_ids: v.recipientUserIds } : {}),
  };
}

export function describeChannelError(status: number, code: string | undefined, message: string, errors?: FieldError[]): { message: string; fields: Record<string, string> } {
  if (status === 409 && code === 'channel_name_taken') return { message: 'A channel with this name already exists.', fields: { name: 'Name already used.' } };
  if (status === 409 && code === 'email_provider_not_configured') return { message: 'Email channels are unavailable: no mail provider is configured for this environment.', fields: {} };
  if (status === 409 && code === 'channel_disabled') return { message: 'Enable the channel before sending a test.', fields: {} };
  if (status === 409) return { message: message || 'The channel cannot be changed right now.', fields: {} };
  if (status === 429 && code === 'test_rate_limited') return { message: 'Too many test sends for this channel. Try again in a few minutes.', fields: {} };
  if (status === 403) return { message: 'You do not have permission to manage channels.', fields: {} };
  if (status === 404) return { message: 'The channel, project or recipient was not found.', fields: {} };
  const fields = errorsByField(errors);
  if (status === 422 && code === 'invalid_webhook_url') return { message: 'The webhook URL is not allowed.', fields: { url: fields.url ?? 'The URL must be a public https address.' } };
  if (status === 422 && code === 'invalid_recipients') return { message: 'Every recipient must be a verified member of this organization.', fields: { recipient_user_ids: 'One or more recipients are not verified members.' } };
  return { message: Object.keys(fields).length ? 'Fix the highlighted fields.' : message, fields };
}

export const HEALTH_LABEL: Record<string, string> = { healthy: 'healthy', failing: 'failing', disabled: 'disabled' };
export const DISABLED_REASON_LABEL: Record<string, string> = {
  too_many_failures: 'disabled after repeated failures', organization_deleted: 'organization deleted', channel_deleted: 'deleted', manual: 'disabled by an admin',
};
export const STATE_LABEL: Record<string, string> = { queued: 'queued', sending: 'sending', retrying: 'retrying', delivered: 'delivered', failed: 'failed', suppressed: 'skipped' };

/** Human wording for the generic error codes recorded on a delivery (never a response body). */
export const ERROR_LABEL: Record<string, string> = {
  ssrf_blocked: 'destination not allowed', invalid_url: 'invalid URL', dns_failed: 'DNS lookup failed', tls_error: 'TLS error', timeout: 'timed out', connect_error: 'connection failed',
  redirect_blocked: 'redirect (not followed)', http_4xx: 'rejected (4xx)', http_5xx: 'server error (5xx)', http_408: 'timeout (408)', http_425: 'too early (425)', http_429: 'rate limited (429)',
  payload_too_large: 'payload too large', rate_limited: 'channel rate limit', key_unavailable: 'encryption key unavailable', decrypt_failed: 'secret unreadable', secret_missing: 'secret missing',
  no_recipients: 'no eligible recipients', email_provider_not_configured: 'no mail provider', mail_rejected: 'mail rejected',
};
export const SKIP_LABEL: Record<string, string> = { suppressed: 'incident suppressed', channel_disabled: 'channel disabled', channel_deleted: 'channel deleted', channel_unusable: 'channel unusable' };

export function routingSummary(c: { min_severity: string; event_kinds: string[]; project_id: string | null }, projectNames: Record<string, string> = {}): string {
  const kinds = c.event_kinds.map((k) => EVENT_KIND_LABELS[k] ?? k).join(', ');
  const scope = c.project_id ? (projectNames[c.project_id] ?? 'one project') : 'all projects';
  return `${c.min_severity}+ in ${scope}: ${kinds}`;
}

/** Text of the verification snippets shown on the channel page (Node and curl). Contains NO secret: the placeholder stays a placeholder. */
export const VERIFY_NODE_SNIPPET = `import { createHmac, timingSafeEqual } from 'node:crypto';

// rawBody: the request body EXACTLY as received (a Buffer or string, before JSON.parse)
export function verify(rawBody, header, secret, toleranceSeconds = 300) {
  const m = /^t=(\\d+),v1=([0-9a-f]{64})$/.exec(header ?? '');
  if (!m) return false;
  if (Math.abs(Date.now() / 1000 - Number(m[1])) > toleranceSeconds) return false; // replay protection
  const expected = createHmac('sha256', secret).update(m[1] + '.').update(rawBody).digest();
  return timingSafeEqual(Buffer.from(m[2], 'hex'), expected);
}`;
export const VERIFY_CURL_SNIPPET = `# t and v1 come from the X-Nexus-Signature header: t=<unix seconds>,v1=<hex>
printf '%s.%s' "$t" "$(cat body.json)" | openssl dgst -sha256 -hmac "$SIGNING_SECRET" -hex
# compare the digest with v1 in constant time, reject timestamps older than 5 minutes,
# and de-duplicate on the X-Nexus-Delivery-Id header (delivery is at-least-once)`;
