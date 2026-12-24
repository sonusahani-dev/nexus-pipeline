import { scrubString, stripControlChars } from '@nexus/shared';

/**
 * Notification message content (plan B3.3): ids and SHORT LABELS only. No stack traces, log text, secrets or URLs of the customer.
 * Free text (titles, names) passes the shared scrubber (tokens, JWTs, bearer values), has control and line-separator characters stripped
 * and is truncated. Webhook bodies are JSON (escaping by serialization); email is text/plain only: no HTML is generated anywhere.
 */
export const TITLE_MAX = 200;
export const LABEL_MAX = 80;

/** scrub, strip control characters (incl. U+2028/2029 that break headers), collapse whitespace, truncate on a code-point boundary. */
export function cleanText(input: unknown, max: number): string {
  if (typeof input !== 'string') return '';
  const scrubbed = scrubString(input.length > max * 8 ? input.slice(0, max * 8) : input).value;
  const flat = stripControlChars(scrubbed.replace(/[\r\n\t\v\f]+/g, ' ')).replace(/[\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim();
  const cps = Array.from(flat);
  return cps.length > max ? `${cps.slice(0, max - 1).join('')}…` : flat;
}

export type DeliveryEventType = 'incident.created' | 'incident.reopened' | 'incident.severity_raised' | 'incident.resolved' | 'rule.fired' | 'test';

export interface IncidentLabels { id: string; number: number; title: string; severity: string; status: string }
export interface WebhookBody {
  id: string;
  type: DeliveryEventType;
  created_at: string;
  test?: true;
  organization: { id: string };
  project?: { id: string; name: string };
  incident?: IncidentLabels & { url: string };
  rule?: { id: string; name: string };
}

export function webOrigin(env: NodeJS.ProcessEnv = process.env): string {
  return (env.NEXUS_WEB_ORIGIN ?? `http://localhost:${env.WEB_PORT ?? 3000}`).replace(/\/+$/, '');
}

export interface BodyInput {
  deliveryId: string;
  type: DeliveryEventType;
  createdAt: Date;
  organizationId: string;
  test?: boolean;
  project?: { id: string; name: string };
  incident?: IncidentLabels;
  rule?: { id: string; name: string };
  origin?: string;
}

export function buildWebhookBody(i: BodyInput): WebhookBody {
  const origin = i.origin ?? webOrigin();
  return {
    id: i.deliveryId,
    type: i.type,
    created_at: i.createdAt.toISOString(),
    ...(i.test ? { test: true as const } : {}),
    organization: { id: i.organizationId },
    ...(i.project ? { project: { id: i.project.id, name: cleanText(i.project.name, LABEL_MAX) } } : {}),
    ...(i.incident ? { incident: { id: i.incident.id, number: i.incident.number, title: cleanText(i.incident.title, TITLE_MAX), severity: i.incident.severity, status: i.incident.status, url: `${origin}/orgs/${i.organizationId}/incidents/${i.incident.id}` } } : {}),
    ...(i.rule ? { rule: { id: i.rule.id, name: cleanText(i.rule.name, LABEL_MAX) } } : {}),
  };
}

export const EMAIL_TEXT_MAX = 4000;

/** Plain-text email from a stored webhook body (the single source of message content). Never includes channel config or secrets. */
export function buildEmail(body: WebhookBody): { subject: string; text: string; link?: string } {
  const lines: string[] = [];
  let subject: string;
  if (body.type === 'test') {
    subject = '[NEXUS] Test notification';
    lines.push('This is a test notification from NEXUS. If you can read this, the channel works.');
  } else if (body.incident) {
    const verb = body.type === 'incident.created' ? 'opened' : body.type === 'incident.reopened' ? 'reopened' : body.type === 'incident.severity_raised' ? 'severity raised' : body.type === 'incident.resolved' ? 'resolved' : 'updated';
    subject = cleanText(`[NEXUS] ${body.incident.severity} incident #${body.incident.number} ${verb}: ${body.incident.title}`, 200);
    lines.push(`Incident #${body.incident.number} ${verb}`, `Title: ${body.incident.title}`, `Severity: ${body.incident.severity}`, `Status: ${body.incident.status}`);
  } else {
    subject = cleanText(`[NEXUS] Rule fired: ${body.rule?.name ?? 'rule'}`, 200);
    lines.push(`Rule fired: ${body.rule?.name ?? 'rule'}`);
  }
  if (body.project) lines.push(`Project: ${body.project.name}`);
  if (body.rule && body.incident) lines.push(`Rule: ${body.rule.name}`);
  if (body.incident) lines.push('', `Open the incident: ${body.incident.url}`);
  lines.push('', `Delivery id: ${body.id}`, 'You receive this because you are a member of the organization and a channel lists you as a recipient.');
  return { subject, text: lines.join('\n').slice(0, EMAIL_TEXT_MAX), ...(body.incident ? { link: body.incident.url } : {}) };
}
