// Task 3.13: webhook signature (X-Nexus-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, t + "." + body)>), reference verifier, secret generation, payload hygiene.
import { describe, expect, it } from 'vitest';
import { SIGNATURE_TOLERANCE_SECONDS, computeSignature, generateSigningSecret, signatureHeader, verifySignature } from '../src/modules/notifications/signer.js';
import { LABEL_MAX, TITLE_MAX, buildEmail, buildWebhookBody, cleanText } from '../src/modules/notifications/payload.js';

const SECRET = 'whsec_test_secret';
const BODY = '{"id":"abc","type":"test"}';

describe('signature vector', () => {
  it('matches the documented construction HMAC-SHA256(secret, t + "." + rawBody), hex', () => {
    expect(computeSignature(SECRET, 1700000000, BODY)).toBe('a4dc51e1cd255b9dc4d665e963f50439dbe5c9895a9e7b14f90e626620f5e71d');
    expect(signatureHeader(SECRET, BODY, 1700000000)).toBe('t=1700000000,v1=a4dc51e1cd255b9dc4d665e963f50439dbe5c9895a9e7b14f90e626620f5e71d');
    expect(computeSignature(SECRET, 1700000000, Buffer.from(BODY))).toBe(computeSignature(SECRET, 1700000000, BODY)); // Buffer and string agree
  });

  it('the header embeds the CURRENT unix time by default', () => {
    const before = Math.floor(Date.now() / 1000);
    const h = signatureHeader(SECRET, BODY);
    const t = Number(/^t=(\d+),/.exec(h)![1]);
    expect(t).toBeGreaterThanOrEqual(before);
    expect(t).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
  });
});

describe('verifier', () => {
  const now = 1700000000;
  const header = signatureHeader(SECRET, BODY, now);

  it('accepts an untouched body inside the 5 minute window (both directions of skew)', () => {
    expect(verifySignature(SECRET, header, BODY, now)).toEqual({ ok: true });
    expect(verifySignature(SECRET, header, BODY, now + SIGNATURE_TOLERANCE_SECONDS)).toEqual({ ok: true });
    expect(verifySignature(SECRET, header, BODY, now - SIGNATURE_TOLERANCE_SECONDS)).toEqual({ ok: true });
  });
  it('rejects skew over 5 minutes (replay), a tampered body, a wrong secret and a tampered timestamp', () => {
    expect(verifySignature(SECRET, header, BODY, now + SIGNATURE_TOLERANCE_SECONDS + 1)).toEqual({ ok: false, reason: 'stale' });
    expect(verifySignature(SECRET, header, `${BODY} `, now)).toEqual({ ok: false, reason: 'mismatch' });
    expect(verifySignature('whsec_other', header, BODY, now)).toEqual({ ok: false, reason: 'mismatch' });
    expect(verifySignature(SECRET, header.replace('t=1700000000', 't=1700000001'), BODY, now)).toEqual({ ok: false, reason: 'mismatch' });
  });
  it('rejects malformed headers without throwing', () => {
    for (const h of ['', 'garbage', 't=1,v1=zz', `t=${now}`, `v1=${'a'.repeat(64)}`, `t=${now},v1=${'a'.repeat(63)}`, `t=abc,v1=${'a'.repeat(64)}`]) {
      expect(verifySignature(SECRET, h, BODY, now), h).toEqual({ ok: false, reason: 'malformed' });
    }
  });
});

describe('secret generation', () => {
  it('is 32 random bytes, unique, prefixed and never a constant', () => {
    const a = generateSigningSecret(); const b = generateSigningSecret();
    expect(a).toMatch(/^whsec_[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });
});

describe('message content (escaping, truncation, scrubbing)', () => {
  const incident = { id: '11111111-1111-4111-8111-111111111111', number: 7, title: 'Database\r\nBcc: attacker@evil.test\u2028 timeout', severity: 'critical', status: 'triggered' };

  it('strips control characters and line separators from titles (no header injection, no log forging) and truncates on a code point boundary', () => {
    const t = cleanText(incident.title, TITLE_MAX);
    expect(t).toBe('Database Bcc: attacker@evil.test timeout');
    const long = cleanText('\u{1F600}'.repeat(500), TITLE_MAX);
    expect(Array.from(long)).toHaveLength(TITLE_MAX);
    expect(long.endsWith('…')).toBe(true);
    expect(cleanText('x'.repeat(500), LABEL_MAX)).toHaveLength(LABEL_MAX);
  });

  it('scrubs tokens in titles with the shared scrubber', () => {
    const jwt = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from('{"sub":"1"}').toString('base64url')}.${'a'.repeat(43)}`;
    const t = cleanText(`auth failed with Bearer abcdefghijklmnop and ${jwt}`, TITLE_MAX);
    expect(t).not.toContain('abcdefghijklmnop');
    expect(t).not.toContain(jwt);
    expect(t).toContain('[REDACTED]');
  });

  it('the webhook body carries ids and short labels only, escapes by JSON serialisation, and marks tests', () => {
    const body = buildWebhookBody({ deliveryId: 'd1', type: 'incident.created', createdAt: new Date('2026-01-01T00:00:00Z'), organizationId: 'o1', project: { id: 'p1', name: 'Pay<script>' }, incident, rule: { id: 'r1', name: 'rule' }, origin: 'https://app.example.test' });
    expect(Object.keys(body).sort()).toEqual(['created_at', 'id', 'incident', 'organization', 'project', 'rule', 'type']);
    expect(body.incident!.url).toBe('https://app.example.test/orgs/o1/incidents/11111111-1111-4111-8111-111111111111');
    expect(JSON.parse(JSON.stringify(body)).project.name).toBe('Pay<script>'); // data, not markup; the channel is JSON
    expect(buildWebhookBody({ deliveryId: 'd2', type: 'test', createdAt: new Date(), organizationId: 'o1', test: true }).test).toBe(true);
  });

  it('email is plain text with a safe single-line subject and no channel configuration', () => {
    const body = buildWebhookBody({ deliveryId: 'd1', type: 'incident.created', createdAt: new Date(), organizationId: 'o1', incident, origin: 'https://app.example.test' });
    const mail = buildEmail(body);
    expect(mail.subject).not.toMatch(/[\r\n\u2028]/);
    expect(mail.subject).toContain('critical incident #7 opened');
    expect(mail.text).toContain('https://app.example.test/orgs/o1/incidents/');
    expect(mail.text).not.toMatch(/<[a-z]+/i);
    expect(buildEmail(buildWebhookBody({ deliveryId: 'd', type: 'test', createdAt: new Date(), organizationId: 'o', test: true })).subject).toBe('[NEXUS] Test notification');
  });
});
