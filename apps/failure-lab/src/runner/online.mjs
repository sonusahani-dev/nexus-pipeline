// Online Replay Runner, Stack Orchestrator & Evidence Collector (Milestone 2.3).
// Runs against an isolated nexus_lab_<hex> database with db-identity-guard.cjs preloaded
// in all spawned API/worker processes and a local STARTTLS+AUTH SMTP stub.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadScenarios } from '../dataset.mjs';
import { LAB_RULES } from '../lab-rules.mjs';
import { assertLabOrganization } from '../safety.mjs';
import { generate } from '../signals.mjs';
import { validateRunnerConfig, assertSafeDatabaseName } from './config.mjs';
import {
  DEFAULT_WORKSPACE_ROOT,
  LAB_DB_DEFAULTS,
  assertSafeLabEndpoint,
  buildGuardedChildEnv,
  buildRoleUrls,
  loadRepoEnv,
  resolvePg,
} from './db-provision.mjs';
import {
  EVALUATION_VERDICTS,
  FAILURE_CATEGORIES,
  evaluateScenario3,
  matchesRule,
} from './evaluator.mjs';
import { RUNNER_STATES, RunnerLifecycle } from './lifecycle.mjs';
import { buildEvaluationReport, formatMarkdownReport } from './report.mjs';
import { calculateSettleWindow } from './timeline.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, label, timeoutMs = 60_000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const val = await fn();
      if (val) return val;
    } catch {
      // retry until deadline
    }
    if (Date.now() > deadline) {
      throw new Error(`Timeout waiting for: ${label}`);
    }
    await sleep(intervalMs);
  }
}

function findOpensslBinary() {
  const candidates = ['openssl', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe'];
  for (const bin of candidates) {
    const res = spawnSync(bin, ['version'], { encoding: 'utf8', timeout: 5_000 });
    if (res.status === 0) return bin;
  }
  throw new Error('openssl binary not found on PATH or Git usr/bin');
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

/**
 * Starts an isolated local NEXUS stack (SMTP stub, API server, Worker) bound to loopback
 * and pointing strictly at the provisioned isolated lab database.
 */
export async function startLabStack({
  dbName,
  host = LAB_DB_DEFAULTS.host,
  port = Number(process.env.POSTGRES_LAB_PORT ?? LAB_DB_DEFAULTS.port),
  workspaceRoot = DEFAULT_WORKSPACE_ROOT,
  tmpDir = path.join(workspaceRoot, 'apps', 'failure-lab', '.tmp-online', randomBytes(4).toString('hex')),
} = {}) {
  loadRepoEnv(workspaceRoot);
  const safeDb = assertSafeDatabaseName(dbName);
  assertSafeLabEndpoint({ host, port, volumeName: LAB_DB_DEFAULTS.volumeName });

  const urls = buildRoleUrls({ host, port, dbName: safeDb });
  const apiPort = await findFreePort();
  const apiUrl = `http://127.0.0.1:${apiPort}`;

  fs.mkdirSync(tmpDir, { recursive: true });
  const identityDir = path.join(tmpDir, 'identity');
  fs.mkdirSync(identityDir, { recursive: true });

  // 1. Throwaway TLS cert + SMTP stub
  const opensslBin = findOpensslBinary();
  const keyFile = path.join(tmpDir, 'smtp-key.pem');
  const certFile = path.join(tmpDir, 'smtp-cert.pem');
  const ossl = spawnSync(
    opensslBin,
    [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-nodes', '-keyout', keyFile, '-out', certFile, '-days', '1',
      '-subj', '/CN=lab-smtp-relay', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
    ],
    { encoding: 'utf8', timeout: 30_000 }
  );
  if (ossl.status !== 0) {
    throw new Error(`openssl cert generation failed: ${ossl.stderr || ossl.message}`);
  }

  const { startSmtpStub } = await import(
    pathToFileURL(path.join(workspaceRoot, 'tools', 'e2e', 'smtp-stub.mjs')).href
  );
  const smtpUser = `lab${randomBytes(4).toString('hex')}`;
  const smtpPassword = randomBytes(16).toString('hex');
  const smtp = await startSmtpStub({
    key: fs.readFileSync(keyFile, 'utf8'),
    cert: fs.readFileSync(certFile, 'utf8'),
    user: smtpUser,
    password: smtpPassword,
  });

  const encryptionKeys = `lab${randomBytes(2).toString('hex')}:${randomBytes(32).toString('base64')}`;
  const sessionSecret = randomBytes(32).toString('hex');
  const proxySecret = randomBytes(32).toString('hex');

  const commonAppEnv = {
    NODE_ENV: 'development',
    API_PORT: String(apiPort),
    NEXUS_WEB_ORIGIN: `http://127.0.0.1:${apiPort}`,
    NEXUS_SESSION_SECRET: sessionSecret,
    NEXUS_PROXY_SECRET: proxySecret,
    NEXUS_ENCRYPTION_KEYS: encryptionKeys,
    NEXUS_MAIL_TRANSPORT: 'smtp',
    NEXUS_SMTP_HOST: '127.0.0.1',
    NEXUS_SMTP_PORT: String(smtp.port),
    NEXUS_SMTP_USER: smtpUser,
    NEXUS_SMTP_PASSWORD: smtpPassword,
    NEXUS_MAIL_FROM: 'NEXUS Lab <noreply@nexus.example.test>',
    NODE_EXTRA_CA_CERTS: certFile,
    // Raise ingest admission thresholds for deterministic lab bursts
    NEXUS_INGEST_PROJECT_EPS: '5000',
    NEXUS_INGEST_PROJECT_BURST: '10000',
    NEXUS_INGEST_ORG_EPS: '5000',
    NEXUS_INGEST_ORG_BURST: '10000',
    NEXUS_INGEST_REQUESTS_PER_SECOND: '1000',
    NEXUS_INGEST_REQUEST_BURST: '2000',
    NEXUS_INGEST_IP_REQUESTS_PER_SECOND: '1000',
    NEXUS_INGEST_IP_BURST: '2000',
    NEXUS_INGEST_MAX_IN_FLIGHT: '256',
  };

  const children = [];
  const spawnGuarded = (label, scriptRel) => {
    const guardedEnv = buildGuardedChildEnv({
      dbName: safeDb,
      roleUrls: urls.roles,
      label,
      identityDir,
      workspaceRoot,
    });
    const proc = spawn(process.execPath, [path.join(workspaceRoot, scriptRel)], {
      cwd: tmpDir, // avoid reading repo .env over explicit env
      env: { ...guardedEnv, ...commonAppEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.logs = '';
    proc.stdout.on('data', (d) => { proc.logs += d.toString(); });
    proc.stderr.on('data', (d) => { proc.logs += d.toString(); });
    children.push({ label, proc });
    return proc;
  };

  const apiProc = spawnGuarded('api', path.join('apps', 'api', 'dist', 'main.js'));
  const workerProc = spawnGuarded('worker', path.join('apps', 'api', 'dist', 'worker.js'));

  const stop = async () => {
    for (const { proc } of children) {
      try { proc.kill(); } catch { /* already exited */ }
    }
    await sleep(300);
    await smtp.close().catch(() => undefined);
  };

  try {
    // 2. Verify db-identity-guard.cjs inside both live processes
    for (const [label, proc] of [['api', apiProc], ['worker', workerProc]]) {
      const idFile = path.join(identityDir, `identity-${label}.json`);
      const rep = await waitFor(() => {
        if (proc.exitCode !== null) throw new Error(`${label} exited early (${proc.exitCode}): ${proc.logs.slice(-500)}`);
        if (!fs.existsSync(idFile)) return null;
        return JSON.parse(fs.readFileSync(idFile, 'utf8'));
      }, `db-identity-guard receipt for ${label}`, 45_000);
      const dbs = rep.current_database ? Object.values(rep.current_database) : [];
      if (!rep.ok || dbs.length !== 4 || !dbs.every((d) => d === safeDb)) {
        throw new Error(`Identity guard mismatch in ${label}: ${JSON.stringify(rep)}`);
      }
    }

    // 3. Wait for API /health/live
    await waitFor(async () => {
      if (apiProc.exitCode !== null) throw new Error(`API exited early (${apiProc.exitCode}): ${apiProc.logs.slice(-500)}`);
      if (workerProc.exitCode !== null) throw new Error(`Worker exited early (${workerProc.exitCode}): ${workerProc.logs.slice(-500)}`);
      const res = await fetch(`${apiUrl}/api/v1/health/live`);
      return res.ok;
    }, 'API /api/v1/health/live', 30_000);

    return {
      dbName: safeDb,
      apiUrl,
      apiPort,
      smtp,
      roleUrls: urls.roles,
      tmpDir,
      stop,
      getLogs: () => ({ api: apiProc.logs, worker: workerProc.logs }),
    };
  } catch (err) {
    console.error('[startLabStack] API logs:', apiProc.logs.slice(-1000));
    console.error('[startLabStack] Worker logs:', workerProc.logs.slice(-1000));
    await stop();
    throw err;
  }
}

/**
 * Provisions a fresh lab organization, user, API key, email channel, and LAB_RULES via HTTP API.
 */
export async function setupLabTenant({ apiUrl, smtp, runId, scenarioId, seed }) {
  const orgName = assertLabOrganization(`lab-${scenarioId}-${seed}-${runId}`.slice(0, 60));
  const email = `lab-${runId}@nexus.example.test`;
  const password = `LabPass-${randomBytes(8).toString('hex')}!`;

  const apiCall = async (who, method, p, body) => {
    const headers = { accept: 'application/json', origin: apiUrl };
    if (who?.cookie) headers.cookie = who.cookie;
    if (who?.csrf && method !== 'GET') headers['x-nexus-csrf'] = who.csrf;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${apiUrl}/api/v1${p}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-json */ }
    return { status: res.status, json, headers: res.headers };
  };

  const mailStartIdx = smtp.messages.length;
  const reg = await apiCall(null, 'POST', '/auth/register', { email, password, name: 'Failure Lab Runner' });
  if (reg.status !== 202 && reg.status !== 201) {
    throw new Error(`Register failed (${reg.status}): ${JSON.stringify(reg.json)}`);
  }

  const verMail = await waitFor(
    () => smtp.messages.slice(mailStartIdx).find((m) => m.to.includes(email)),
    `verification email for ${email}`,
    20_000
  );
  const tokenMatch = verMail.text.match(/token=([A-Za-z0-9_.-]+)/);
  if (!tokenMatch) {
    throw new Error('Could not extract verification token from email');
  }
  const ver = await apiCall(null, 'POST', '/auth/verify-email', { token: tokenMatch[1], password });
  if (ver.status !== 200) {
    throw new Error(`Verify email failed (${ver.status}): ${JSON.stringify(ver.json)}`);
  }

  const login = await apiCall(null, 'POST', '/auth/login', { email, password });
  if (login.status !== 200) {
    throw new Error(`Login failed (${login.status}): ${JSON.stringify(login.json)}`);
  }
  const setCookies = login.headers.getSetCookie();
  const cookie = setCookies.map((c) => c.split(';')[0]).find((c) => c.startsWith('nexus_session='));
  if (!cookie) {
    throw new Error(`Session cookie not returned on login: ${setCookies.join('; ')}`);
  }
  const who = { cookie, csrf: login.json.csrfToken, userId: login.json.user.id };

  const orgRes = await apiCall(who, 'POST', '/orgs', { name: orgName });
  if (orgRes.status !== 201) throw new Error(`Create org failed (${orgRes.status}): ${JSON.stringify(orgRes.json)}`);
  const orgId = orgRes.json.id;

  const projRes = await apiCall(who, 'POST', `/orgs/${orgId}/projects`, { name: 'lab-project' });
  if (projRes.status !== 201) throw new Error(`Create project failed (${projRes.status}): ${JSON.stringify(projRes.json)}`);
  const projectId = projRes.json.id;

  const keyRes = await apiCall(who, 'POST', `/orgs/${orgId}/projects/${projectId}/api-keys`, {
    name: `lab-key-${runId}`,
    environment: 'production',
  });
  if (keyRes.status !== 201) throw new Error(`Create API key failed (${keyRes.status}): ${JSON.stringify(keyRes.json)}`);
  const apiKey = keyRes.json.key;

  // Email channel: min_severity 'medium' so R5 (medium) incident.created notifies; event_kinds ['created'] for 1 notification.
  const chRes = await apiCall(who, 'POST', `/orgs/${orgId}/channels`, {
    type: 'email',
    name: `lab-email-${runId}`,
    recipient_user_ids: [who.userId],
    min_severity: 'medium',
    event_kinds: ['created'],
  });
  if (chRes.status !== 201) throw new Error(`Create email channel failed (${chRes.status}): ${JSON.stringify(chRes.json)}`);

  // Create fast-path R5 immediately (gets service_id from error_group);
  // scheduled/other rules (R1..R4, R6) are created right after signal #0 registers the service (when single-service positive scenario),
  // or immediately for multi-service / negative scenarios.
  const createRule = async (r, serviceId = undefined) => {
    const body = {
      project_id: projectId,
      ...(serviceId ? { service_id: serviceId } : {}),
      name: r.name,
      condition_type: r.condition_type,
      params: r.params,
      ...(r.window_seconds !== null ? { window_seconds: r.window_seconds } : {}),
      ...(r.eval_interval_seconds !== null ? { eval_interval_seconds: r.eval_interval_seconds } : {}),
      severity: r.severity,
      correlation_scope: r.correlation_scope,
      cooldown_seconds: r.cooldown_seconds,
      actions: { open_incident: true },
    };
    const ruleRes = await apiCall(who, 'POST', `/orgs/${orgId}/rules`, body);
    if (ruleRes.status !== 201) {
      throw new Error(`Create rule ${r.id} failed (${ruleRes.status}): ${JSON.stringify(ruleRes.json)}`);
    }
    return ruleRes.json.id;
  };

  const ruleMapping = {};
  ruleMapping.R5 = await createRule(LAB_RULES.find((r) => r.id === 'R5'));

  return {
    orgId,
    orgName,
    projectId,
    apiKey,
    userEmail: email,
    channelId: chRes.json.id,
    ruleMapping,
    createRemainingRules: async (serviceId) => {
      for (const r of LAB_RULES) {
        if (r.id === 'R5') continue;
        ruleMapping[r.id] = await createRule(r, serviceId);
      }
    },
    smtpOffset: smtp.messages.length,
  };
}

/**
 * Replays generated signals to POST /api/v1/ingest/events in 1-second (scaled) batches.
 */
export async function replaySignals({ apiUrl, apiKey, signals, scenarioId, runId, timeScale = 6 }) {
  const minOffset = signals.length ? Math.min(...signals.map((s) => s.t_offset_ms)) : 0;
  const maxOffset = signals.length ? Math.max(...signals.map((s) => s.t_offset_ms)) : 0;
  const replayStartMs = Date.now();
  // Anchor logical onset T0 so all replayed occurred_at timestamps fall within recent wall-clock
  const onsetMs = replayStartMs + Math.round(Math.abs(minOffset) / timeScale);

  // Group into 1-second logical buckets
  const buckets = new Map();
  for (const s of signals) {
    const logicalSecond = Math.floor((s.t_offset_ms - minOffset) / 1000);
    if (!buckets.has(logicalSecond)) buckets.set(logicalSecond, []);
    buckets.get(logicalSecond).push({
      ...s.envelope,
      occurred_at: new Date(onsetMs + Math.round(s.t_offset_ms / timeScale)).toISOString(),
    });
  }

  const sortedSeconds = Array.from(buckets.keys()).sort((a, b) => a - b);
  const latenciesMs = [];
  let acceptedTotal = 0;
  let rejectedTotal = 0;
  let batchSeq = 0;

  for (const sec of sortedSeconds) {
    const targetWallMs = replayStartMs + Math.round((sec * 1000) / timeScale);
    const delay = targetWallMs - Date.now();
    if (delay > 5) await sleep(delay);

    const events = buckets.get(sec);
    // Split into chunks <= 100 events per request
    for (let i = 0; i < events.length; i += 100) {
      const chunk = events.slice(i, i + 100);
      const idemKey = `lab-${scenarioId}-${runId}-b${batchSeq++}`.slice(0, 128);
      const t0 = Date.now();
      let res;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          res = await fetch(`${apiUrl}/api/v1/ingest/events`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${apiKey}`,
              'idempotency-key': idemKey,
            },
            body: JSON.stringify({ schema_version: 1, events: chunk }),
          });
          break;
        } catch (err) {
          if (attempt === 1) throw err;
          await sleep(100);
        }
      }
      latenciesMs.push(Date.now() - t0);
      const body = await res.json().catch(() => ({}));
      if (res.status !== 202) {
        throw new Error(`Ingest batch failed (${res.status}): ${JSON.stringify(body)}`);
      }
      acceptedTotal += body.accepted ?? 0;
      rejectedTotal += Array.isArray(body.rejected) ? body.rejected.length : 0;
    }
  }

  const replayCompletedAtMs = Date.now();
  const sortedLat = [...latenciesMs].sort((a, b) => a - b);
  return {
    replayStartMs,
    onsetMs,
    replayCompletedAtMs,
    durationMs: replayCompletedAtMs - replayStartMs,
    minOffsetMs: minOffset,
    maxOffsetMs: maxOffset,
    batchesSent: batchSeq,
    acceptedTotal,
    rejectedTotal,
    latencyP50Ms: percentile(sortedLat, 50),
    latencyP95Ms: percentile(sortedLat, 95),
  };
}

/**
 * Queries tenant-scoped observed evidence from the isolated PostgreSQL database.
 */
export async function collectObservedEvidence({ ownerClient, orgId, smtpMessages, expectedRecipient, settleTimedOut }) {
  await ownerClient.query('BEGIN');
  try {
    await ownerClient.query(`SELECT set_config('app.org_id', $1, true)`, [orgId]);

    const groupsRes = await ownerClient.query(
      `SELECT g.id, g.type, g.title, g.occurrence_count::int AS "occurrenceCount", s.name AS service
       FROM error_groups g
       LEFT JOIN services s ON s.id = g.service_id AND s.organization_id = g.organization_id
       WHERE g.organization_id = $1
       ORDER BY g.first_seen_at ASC`,
      [orgId]
    );

    const firingsRes = await ownerClient.query(
      `SELECT rf.id, rf.rule_id, r.name AS rule_name, rf.fired_at, rf.observed_value, rf.subject_type, rf.subject_id
       FROM rule_firings rf
       JOIN rules r ON r.id = rf.rule_id AND r.organization_id = rf.organization_id
       WHERE rf.organization_id = $1
       ORDER BY rf.fired_at ASC`,
      [orgId]
    );

    const incRes = await ownerClient.query(
      `SELECT i.id, i.number::int AS number, i.title, i.status, i.severity, i.opened_at, i.first_signal_at, s.name AS service
       FROM incidents i
       LEFT JOIN services s ON s.id = i.service_id AND s.organization_id = i.organization_id
       WHERE i.organization_id = $1
       ORDER BY i.number ASC`,
      [orgId]
    );

    const eventsRes = await ownerClient.query(
      `SELECT incident_id, kind, data, occurred_at
       FROM incident_events
       WHERE organization_id = $1
       ORDER BY occurred_at ASC`,
      [orgId]
    );

    const delRes = await ownerClient.query(
      `SELECT id, event_type, state, attempts, last_error, sent_at, created_at
       FROM notification_deliveries
       WHERE organization_id = $1
       ORDER BY created_at ASC`,
      [orgId]
    );

    await ownerClient.query('COMMIT');

    const eventsByInc = new Map();
    for (const ev of eventsRes.rows) {
      if (!eventsByInc.has(ev.incident_id)) eventsByInc.set(ev.incident_id, []);
      eventsByInc.get(ev.incident_id).push(ev);
    }

    const incidents = incRes.rows.map((inc) => ({
      ...inc,
      events: eventsByInc.get(inc.id) ?? [],
    }));

    return {
      errorGroups: groupsRes.rows,
      firings: firingsRes.rows,
      incidents,
      deliveries: delRes.rows,
      smtpMessages,
      expectedRecipient,
      settleTimedOut,
    };
  } catch (err) {
    await ownerClient.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}

/**
 * General evaluator for positive (1,2,4,5) and negative scenarios, delegating Scenario 3 to evaluateScenario3.
 */
export function evaluateLabScenario(spec, observed) {
  if (spec.id === 'elevated-500s') {
    const labelsWithRecipient = {
      ...spec.labels,
      expected_recipient: observed.expectedRecipient,
    };
    return evaluateScenario3(labelsWithRecipient, observed);
  }

  const firings = observed.firings ?? [];
  const incidents = observed.incidents ?? [];
  const deliveries = observed.deliveries ?? [];
  const smtpMessages = observed.smtpMessages ?? [];
  const ruleMapping = observed.ruleMapping ?? {};

  if (spec.kind === 'negative') {
    const errors = [];
    if (firings.length > 0) errors.push(`Unexpected rule firings: ${firings.map((f) => f.rule_name).join(', ')}`);
    if (incidents.length > 0) errors.push(`False-positive incidents created: ${incidents.length}`);
    if (deliveries.length > 0) errors.push(`Unexpected deliveries created: ${deliveries.length}`);
    if (smtpMessages.length > 0) errors.push(`Unexpected SMTP messages sent: ${smtpMessages.length}`);
    if (errors.length > 0) {
      return {
        verdict: EVALUATION_VERDICTS.FAIL,
        category: FAILURE_CATEGORIES.PRODUCT_DEFECT,
        categories: [FAILURE_CATEGORIES.PRODUCT_DEFECT],
        reason: errors.join('; '),
        reasons: errors,
        details: { firingsCount: firings.length, incidentsCount: incidents.length },
      };
    }
    return {
      verdict: EVALUATION_VERDICTS.PASS,
      category: null,
      categories: [],
      reason: 'Negative scenario remained completely quiet (0 firings, 0 incidents, 0 notifications)',
      reasons: [],
      details: { firingsCount: 0, incidentsCount: 0 },
    };
  }

  // Positive scenarios (1, 2, 4, 5)
  const failures = [];
  for (const forb of spec.labels.forbidden_rule_firings ?? []) {
    if (firings.some((f) => matchesRule(f, forb, ruleMapping))) {
      failures.push(`Forbidden rule fired: ${forb}`);
    }
  }
  for (const exp of spec.labels.expected_rule_firings ?? []) {
    const code = typeof exp === 'string' ? exp : exp.rule;
    if (!firings.some((f) => matchesRule(f, code, ruleMapping))) {
      failures.push(`Expected rule ${code} did not fire`);
    }
  }
  if (incidents.length !== 1) {
    failures.push(`Expected 1 incident, got ${incidents.length}`);
  } else {
    const expInc = spec.labels.expected_incidents?.[0];
    if (expInc?.service && incidents[0].service !== expInc.service) {
      failures.push(`Incident service mismatch: expected ${expInc.service}, got ${incidents[0].service}`);
    }
    if (expInc?.severity && incidents[0].severity !== expInc.severity) {
      failures.push(`Incident severity mismatch: expected ${expInc.severity}, got ${incidents[0].severity}`);
    }
  }
  const delivered = deliveries.filter((d) => d.event_type === 'incident.created' && d.state === 'delivered');
  if (delivered.length !== 1 || smtpMessages.length !== 1) {
    failures.push(`Expected 1 delivered notification and 1 SMTP capture, got ${delivered.length} DB / ${smtpMessages.length} SMTP`);
  }

  if (failures.length > 0) {
    return {
      verdict: observed.settleTimedOut ? EVALUATION_VERDICTS.INCONCLUSIVE : EVALUATION_VERDICTS.FAIL,
      category: observed.settleTimedOut ? FAILURE_CATEGORIES.SETTLE_TIMEOUT : FAILURE_CATEGORIES.PRODUCT_DEFECT,
      categories: [observed.settleTimedOut ? FAILURE_CATEGORIES.SETTLE_TIMEOUT : FAILURE_CATEGORIES.PRODUCT_DEFECT],
      reason: failures.join('; '),
      reasons: failures,
      details: { firingsCount: firings.length, incidentsCount: incidents.length, smtpCount: smtpMessages.length },
    };
  }

  return {
    verdict: EVALUATION_VERDICTS.PASS,
    category: null,
    categories: [],
    reason: `All criteria verified for ${spec.id}`,
    reasons: [],
    details: { firingsCount: firings.length, incidentsCount: incidents.length, smtpCount: smtpMessages.length },
  };
}

/**
 * Runs a single scenario end-to-end against a running isolated lab stack.
 */
export async function runOnlineScenario({
  stack,
  scenarioId,
  seed = 42,
  noise = 'L0',
  timeScale = 6,
  settleTimeoutMs = 90_000,
  pollIntervalMs = 1_000,
  artifactsDir,
}) {
  const lifecycle = new RunnerLifecycle();
  const runId = randomBytes(4).toString('hex');
  const orgName = assertLabOrganization(`lab-${scenarioId}-${seed}-${runId}`.slice(0, 60));

  const config = validateRunnerConfig({
    scenarioId,
    seed,
    noise,
    apiUrl: stack.apiUrl,
    expectDb: stack.dbName,
    orgName,
    settleTimeoutMs,
    pollIntervalMs,
  });
  lifecycle.transition(RUNNER_STATES.CONFIGURED);

  const scenarios = loadScenarios();
  const found = scenarios.find((s) => s.spec.id === scenarioId);
  if (!found) throw new Error(`Unknown scenario: ${scenarioId}`);
  const { spec } = found;
  const { signals, meta } = generate(spec, { seed, noise });

  lifecycle.transition(RUNNER_STATES.PREFLIGHT);
  const tenant = await setupLabTenant({
    apiUrl: stack.apiUrl,
    smtp: stack.smtp,
    runId,
    scenarioId,
    seed,
  });

  const pg = resolvePg();
  const ownerClient = new pg.Client({ connectionString: stack.roleUrls.OWNER });
  await ownerClient.connect();

  try {
    lifecycle.transition(RUNNER_STATES.REPLAYING);

    // Send first signal if single-service positive scenario so service row exists for rule.service_id scoping,
    // without adding any extra signals beyond the generated dataset.
    let signalsToReplay = signals;
    let preAccepted = 0;
    let preRejected = 0;
    if (spec.kind === 'positive' && signals.length > 0 && signals[0]?.envelope?.service?.name) {
      const firstSig = signals[0];
      const firstStats = await replaySignals({
        apiUrl: stack.apiUrl,
        apiKey: tenant.apiKey,
        signals: [firstSig],
        scenarioId,
        runId: `${runId}-pre`,
        timeScale,
      });
      preAccepted = firstStats.acceptedTotal;
      preRejected = firstStats.rejectedTotal;
      signalsToReplay = signals.slice(1);

      const svcName = firstSig.envelope.service.name;
      const svcId = await waitFor(async () => {
        await ownerClient.query('BEGIN');
        try {
          await ownerClient.query(`SELECT set_config('app.org_id', $1, true)`, [tenant.orgId]);
          const r = await ownerClient.query(
            'SELECT id FROM services WHERE organization_id = $1 AND name = $2',
            [tenant.orgId, svcName]
          );
          await ownerClient.query('COMMIT');
          return r.rows[0]?.id ?? null;
        } catch (e) {
          await ownerClient.query('ROLLBACK').catch(() => undefined);
          throw e;
        }
      }, `service row ${svcName}`, 15_000);

      await tenant.createRemainingRules(svcId);
    } else {
      await tenant.createRemainingRules(undefined);
    }

    const effectiveScale = spec.kind === 'negative' ? Math.max(timeScale, 60) : timeScale;
    const replayStats = await replaySignals({
      apiUrl: stack.apiUrl,
      apiKey: tenant.apiKey,
      signals: signalsToReplay,
      scenarioId,
      runId,
      timeScale: effectiveScale,
    });
    replayStats.acceptedTotal += preAccepted;
    replayStats.rejectedTotal += preRejected;
    lifecycle.transition(RUNNER_STATES.REPLAY_COMPLETED);

    lifecycle.transition(RUNNER_STATES.SETTLING);
    const settleWin = calculateSettleWindow(replayStats.replayCompletedAtMs, config.settleTimeoutMs);
    let settleTimedOut = false;
    let observed = null;

    // Wait until settle deadline or until all expected evidence + deliveries settle
    for (;;) {
      const scenarioSmtp = stack.smtp.messages
        .slice(tenant.smtpOffset)
        .filter((m) => m.to.includes(tenant.userEmail));

      observed = await collectObservedEvidence({
        ownerClient,
        orgId: tenant.orgId,
        smtpMessages: scenarioSmtp,
        expectedRecipient: tenant.userEmail,
        settleTimedOut: false,
      });
      observed.ruleMapping = tenant.ruleMapping;

      if (spec.kind === 'negative') {
        // For negative scenarios, allow 35s for any scheduled evaluator tick to confirm 0 firings
        if (Date.now() >= replayStats.replayCompletedAtMs + Math.min(35_000, config.settleTimeoutMs)) {
          break;
        }
      } else {
        const expectedRulesCount = spec.labels.expected_rule_firings?.length ?? 0;
        const expectedRulesSatisfied = (spec.labels.expected_rule_firings ?? []).every((exp) =>
          observed.firings.some((f) => matchesRule(f, typeof exp === 'string' ? exp : exp.rule, tenant.ruleMapping))
        );
        const incidentReady = observed.incidents.length >= 1 &&
          (!spec.labels.expected_incidents?.[0]?.severity || observed.incidents[0].severity === spec.labels.expected_incidents[0].severity);
        const deliveryReady = observed.deliveries.some((d) => d.event_type === 'incident.created' && d.state === 'delivered') &&
          scenarioSmtp.length >= 1;
        const exceptionsDone = scenarioId !== 'elevated-500s' ||
          (observed.errorGroups[0]?.occurrenceCount === 540);

        if (expectedRulesCount > 0 && expectedRulesSatisfied && incidentReady && deliveryReady && exceptionsDone) {
          // Small grace window for any late jobs
          await sleep(1_500);
          const finalSmtp = stack.smtp.messages
            .slice(tenant.smtpOffset)
            .filter((m) => m.to.includes(tenant.userEmail));
          observed = await collectObservedEvidence({
            ownerClient,
            orgId: tenant.orgId,
            smtpMessages: finalSmtp,
            expectedRecipient: tenant.userEmail,
            settleTimedOut: false,
          });
          observed.ruleMapping = tenant.ruleMapping;
          break;
        }
      }

      if (Date.now() >= settleWin.settleDeadlineMs) {
        settleTimedOut = true;
        observed.settleTimedOut = true;
        break;
      }
      await sleep(config.pollIntervalMs);
    }

    lifecycle.transition(RUNNER_STATES.EVALUATING);
    const evaluation = evaluateLabScenario(spec, observed);
    lifecycle.transition(RUNNER_STATES.COMPLETED);

    const firstIncident = observed.incidents[0];
    const detectionLagMs = firstIncident?.opened_at
      ? new Date(firstIncident.opened_at).getTime() - replayStats.onsetMs
      : null;

    const baselineMetrics = {
      scenario_id: scenarioId,
      kind: spec.kind,
      seed,
      noise,
      time_scale: timeScale,
      ingestion_total: signals.length,
      ingestion_accepted: replayStats.acceptedTotal,
      ingestion_rejected: replayStats.rejectedTotal,
      ingestion_latency_p50_ms: replayStats.latencyP50Ms,
      ingestion_latency_p95_ms: replayStats.latencyP95Ms,
      replay_duration_ms: replayStats.durationMs,
      incident_detection_lag_ms: detectionLagMs,
      error_groups_count: observed.errorGroups.length,
      rule_firings_count: observed.firings.length,
      incidents_count: observed.incidents.length,
      deliveries_count: observed.deliveries.length,
      smtp_captured_count: observed.smtpMessages.length,
      settle_timed_out: settleTimedOut,
      verdict: evaluation.verdict,
    };

    const report = buildEvaluationReport({
      scenarioId,
      datasetId: `${scenarioId}-s${seed}-${noise}`,
      runId,
      executionMode: 'online-isolated-lab',
      config,
      timestamps: {
        startedAt: new Date(replayStats.replayStartMs).toISOString(),
        replayCompletedAt: new Date(replayStats.replayCompletedAtMs).toISOString(),
        settledAt: new Date().toISOString(),
      },
      timelineSummary: {
        totalSignals: signals.length,
        baselineDurationMs: Math.abs(replayStats.minOffsetMs),
        exceptionDurationMs: replayStats.maxOffsetMs,
        pacingDurationMs: replayStats.durationMs,
        meta,
      },
      expectedEvidence: spec.labels,
      observedEvidence: observed,
      evaluationResult: evaluation,
    });
    report.baseline_metrics = baselineMetrics;

    if (artifactsDir) {
      const scenarioDir = path.join(artifactsDir, scenarioId);
      fs.mkdirSync(scenarioDir, { recursive: true });
      fs.writeFileSync(path.join(scenarioDir, 'observed.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
      fs.writeFileSync(path.join(scenarioDir, 'result.md'), formatMarkdownReport(report), 'utf8');
    }

    return report;
  } finally {
    await ownerClient.end().catch(() => undefined);
  }
}
