// Phase 5 End-to-End Verification against isolated nexus_lab_<hex> database.
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_WORKSPACE_ROOT, LAB_DB_DEFAULTS } from '../runner/db-provision.mjs';
import { startLabStack } from '../runner/online.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, label, ms = 45_000) {
  const end = Date.now() + ms;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() > end) throw new Error(`Timeout waiting for: ${label}`);
    await sleep(300);
  }
}

const receiptPath = path.join(DEFAULT_WORKSPACE_ROOT, 'apps', 'failure-lab', 'artifacts', 'provisioning-receipt.json');
const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
if (receipt.status !== 'READY' || !receipt.database) throw new Error('Provisioning receipt not READY');

const stack = await startLabStack({
  dbName: receipt.database,
  host: LAB_DB_DEFAULTS.host,
  port: Number(process.env.POSTGRES_LAB_PORT ?? LAB_DB_DEFAULTS.port),
});

try {
  const runId = randomBytes(4).toString('hex');
  const email = `p5-${runId}@nexus.example.test`;
  const password = `P5Pass-${randomBytes(8).toString('hex')}!`;

  const api = async (who, method, p, body) => {
    const headers = { accept: 'application/json', origin: stack.apiUrl };
    if (who?.cookie) headers.cookie = who.cookie;
    if (who?.csrf && method !== 'GET') headers['x-nexus-csrf'] = who.csrf;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${stack.apiUrl}/api/v1${p}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: res.status, json, headers: res.headers };
  };

  await api(null, 'POST', '/auth/register', { email, password, name: 'Phase 5 E2E' });
  const verMail = await waitFor(() => stack.smtp.messages.find((m) => m.to.includes(email)), 'verify email');
  const tok = verMail.text.match(/token=([A-Za-z0-9_.-]+)/)?.[1];
  await api(null, 'POST', '/auth/verify-email', { token: tok, password });
  const login = await api(null, 'POST', '/auth/login', { email, password });
  const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith('nexus_session='));
  const who = { cookie, csrf: login.json.csrfToken, userId: login.json.user.id };

  const org = (await api(who, 'POST', '/orgs', { name: `lab-p5-${runId}` })).json;
  const proj = (await api(who, 'POST', `/orgs/${org.id}/projects`, { name: 'p5-proj' })).json;
  const apiKey = (await api(who, 'POST', `/orgs/${org.id}/projects/${proj.id}/api-keys`, { name: 'p5-key', environment: 'production' })).json.key;

  await api(who, 'POST', `/orgs/${org.id}/rules`, {
    project_id: proj.id,
    name: 'p5-new-error',
    condition_type: 'new_error_group',
    params: { min_severity: 'error' },
    severity: 'high',
    correlation_scope: 'service',
    cooldown_seconds: 300,
    actions: { open_incident: true },
  });

  // Ingest exception with planted secret to verify live redaction in evidence pack
  const ingRes = await fetch(`${stack.apiUrl}/api/v1/ingest/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}`, 'idempotency-key': `p5-${runId}` },
    body: JSON.stringify({
      schema_version: 1,
      events: [{
        schema_version: 1,
        event_id: randomUUID(),
        occurred_at: new Date().toISOString(),
        event_type: 'exception',
        severity: 'error',
        service: { name: 'checkout-api', version: 'v1.0.0', instance_id: 'checkout-1' },
        release: 'v1.0.0',
        sdk: { name: 'phase5-e2e', version: '1.0.0' },
        payload: {
          type: 'TypeError',
          message: 'Failed call with Bearer phase5_secret_token_xyz on /checkout',
          handled: false,
          stacktrace: { frames: [{ filename: 'src/checkout.ts', function: 'charge', lineno: 42, colno: 5, in_app: true }] },
        },
      }],
    }),
  });
  if (ingRes.status !== 202) throw new Error(`Ingest failed: ${ingRes.status}`);

  const inc = await waitFor(async () => {
    const r = await api(who, 'GET', `/orgs/${org.id}/incidents`);
    return r.json?.items?.[0] ?? null;
  }, 'incident opened');

  // Trigger AI Investigation
  const startRes = await api(who, 'POST', `/orgs/${org.id}/incidents/${inc.id}/investigate`);
  if (startRes.status !== 202) throw new Error(`Start investigation failed (${startRes.status}): ${JSON.stringify(startRes.json)}`);
  const invId = startRes.json.id;

  const detail = await waitFor(async () => {
    const r = await api(who, 'GET', `/orgs/${org.id}/investigations/${invId}`);
    const st = r.json?.investigation?.status;
    if (st === 'failed' || st === 'failed_validation' || st === 'cancelled') {
      console.error('Investigation ended with non-completed status:', JSON.stringify(r.json.investigation, null, 2));
      return r.json;
    }
    return st === 'completed' ? r.json : null;
  }, 'investigation completed');
  if (detail.investigation.status !== 'completed') {
    throw new Error(`Investigation status=${detail.investigation.status}: ${detail.investigation.failure_reason}`);
  }

  const packStr = JSON.stringify(detail.investigation.pack);
  if (packStr.includes('phase5_secret_token_xyz')) {
    throw new Error('SECURITY VIOLATION: planted secret leaked into persisted AI evidence pack!');
  }
  if (!detail.findings.some((f) => f.kind === 'fact') || !detail.findings.some((f) => f.kind === 'hypothesis')) {
    throw new Error('Missing expected fact or hypothesis findings');
  }
  const rec = detail.recommendations[0];
  if (!rec || rec.status !== 'proposed') throw new Error('Expected proposed recommendation');

  const approveRes = await api(who, 'POST', `/orgs/${org.id}/recommendations/${rec.id}/approve`, { note: 'Verified in Phase 5 E2E' });
  if (approveRes.status !== 200 || approveRes.json?.status !== 'approved') {
    throw new Error(`Approve failed: ${approveRes.status} ${JSON.stringify(approveRes.json)}`);
  }

  const timeline = (await api(who, 'GET', `/orgs/${org.id}/incidents/${inc.id}/timeline`)).json.items;
  const kinds = new Set(timeline.map((e) => e.kind));
  if (!kinds.has('investigation_started') || !kinds.has('recommendation_decision')) {
    throw new Error(`Missing timeline events: ${[...kinds].join(', ')}`);
  }

  console.log(JSON.stringify({
    status: 'PASS',
    database: receipt.database,
    incident_id: inc.id,
    investigation_id: invId,
    provider: detail.investigation.provider,
    model: detail.investigation.model,
    pack_items: detail.investigation.pack.items.length,
    redaction_verified: true,
    findings_count: detail.findings.length,
    recommendation_status: approveRes.json.status,
    timeline_kinds: [...kinds],
  }, null, 2));
} finally {
  await stack.stop();
}
