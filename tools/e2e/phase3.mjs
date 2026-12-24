// Phase 3 (task 3.18) real-process flows, run by tools/e2e/run.mjs against the SAME real stack (production-mode API, worker, real PostgreSQL,
// real HTTP, real SMTP relay, no auth bypass, no mocks, no direct database writes). The only direct database access is READ-ONLY (pg-boss job
// counts for the "jobs drained" check) through the owner connection from the repo .env.
//
// Flow: signup/login (real emailed verification) -> org/project/key -> email channel + new_error_group rule (open_incident + notify) -> raw HTTP
// exception ingest -> worker -> rule fires -> incident opens -> list/detail -> deployment ingest (CI adapter) links to the incident -> state
// transitions with server-side permissions (viewer 403, engineer and owner allowed) -> log + metric events over /ingest/events and one OTLP/HTTP JSON
// request per signal -> logs/metrics query endpoints -> second tenant sees nothing (404) -> organization delete -> keys revoked immediately, jobs drained.
//
// Notification channel note: the SSRF policy blocks loopback/private webhook targets at SAVE time and at every send, and its only test allowance
// (UrlPolicy.testAllowAddress) is an in-process seam that is refused in production and is not reachable from a real process. A real webhook receiver
// on loopback is therefore impossible by design: this script asserts the save-time refusal (the policy working end to end) and delivers the
// notification over the REAL SMTP path (email channel -> worker -> STARTTLS+AUTH relay).
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';

export async function runPhase3(h) {
  const { api, must, check, waitFor, signUp, provision, ingest, API, smtp, waitMail, INVITE_RE, run, root, dotenv, other } = h;
  const t0 = Date.now();
  const counts = {};
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const wait = (fn, label, ms = 60_000) => waitFor(fn, label, ms);

  // ---- users: owner, engineer, viewer in one organization (invitation emails are real SMTP deliveries) ----
  const erin = await signUp('erin');
  const P = await provision(erin, 'phase3');
  const joinAs = async (label, role) => {
    const u = await signUp(label);
    const from = smtp.messages.length;
    must(await api(erin, 'POST', `/orgs/${P.orgId}/invitations`, { email: u.email, role }), 201, `invite ${label}`);
    const inv = await waitMail(u.email, INVITE_RE, from, `invitation ${label}`);
    must(await api(u, 'POST', '/invitations/accept', { token: inv.token }), 200, `accept ${label}`);
    return u;
  };
  const fay = await joinAs('fay', 'engineer');
  const gus = await joinAs('gus', 'viewer');
  check('P3 signup/login with real emailed verification; org, project, API key created; engineer and viewer joined by emailed invitation', Boolean(P.apiKey && fay.cookie && gus.cookie), 'owner+engineer+viewer');

  // ---- channel + rule (authorization is server-side) ----
  const loop = await api(erin, 'POST', `/orgs/${P.orgId}/channels`, { type: 'webhook', name: 'loopback', url: 'https://127.0.0.1:8443/hook' });
  check('webhook channel pointed at loopback is refused at save by the SSRF policy (4xx, no channel stored)', loop.status >= 400 && loop.status < 500, `status=${loop.status} code=${loop.json?.code}`);
  const gusChannel = await api(gus, 'POST', `/orgs/${P.orgId}/channels`, { type: 'email', name: 'nope', recipient_user_ids: [gus.userId] });
  const gusRule = await api(gus, 'POST', `/orgs/${P.orgId}/rules`, { project_id: P.projectId, name: 'nope', condition_type: 'new_error_group', params: {}, severity: 'high', actions: { open_incident: true } });
  const fayRule = await api(fay, 'POST', `/orgs/${P.orgId}/rules`, { project_id: P.projectId, name: 'nope', condition_type: 'new_error_group', params: {}, severity: 'high', actions: { open_incident: true } });
  check('viewer cannot create a channel or a rule (403) and an engineer cannot create a rule (403): server-side RBAC', gusChannel.status === 403 && gusRule.status === 403 && fayRule.status === 403, `viewer-channel=${gusChannel.status} viewer-rule=${gusRule.status} engineer-rule=${fayRule.status}`);
  const channel = must(await api(erin, 'POST', `/orgs/${P.orgId}/channels`, { type: 'email', name: `p3 email ${run}`, recipient_user_ids: [erin.userId] }), 201, 'create email channel');
  const ruleName = `p3 new error group ${run}`;
  const rule = must(await api(erin, 'POST', `/orgs/${P.orgId}/rules`, {
    project_id: P.projectId, name: ruleName, condition_type: 'new_error_group', params: {}, severity: 'high',
    actions: { open_incident: true, notify: { channel_ids: [channel.id] } },
  }), 201, 'create rule');
  check('owner created an email channel and a new_error_group rule (open_incident + notify)', Boolean(channel.id && rule.id), `rule=${rule.id}`);

  // ---- ingest an error over raw HTTP -> worker -> rule fires -> incident ----
  const errType = `Phase3Error${run}`;
  const errEvent = { ...other.oneEvent(), service: { name: 'p3-checkout', version: '1' }, payload: { type: errType, message: `p3 failure ${run}`, handled: false, stacktrace: { frames: [{ function: 'pay', filename: 'pay.js', lineno: 7, colno: 1, in_app: true }] } } };
  const r1 = await ingest(API, P.apiKey, [errEvent]);
  const r1j = await r1.json();
  check('error ingested over raw HTTP (202, accepted 1)', r1.status === 202 && r1j.accepted === 1, `status=${r1.status} accepted=${r1j.accepted}`);
  const listed = await wait(async () => { const j = must(await api(erin, 'GET', `/orgs/${P.orgId}/incidents`), 200, 'list incidents'); return j.items?.length ? j : null; }, 'incident opened by the rule');
  const incSummary = listed.items[0];
  const inc = must(await api(erin, 'GET', `/orgs/${P.orgId}/incidents/${incSummary.id}`), 200, 'incident detail');
  counts.incidents = listed.items.length;
  check('rule fired and ONE incident opened (triggered, severity high) visible in list and detail', listed.items.length === 1 && inc.status === 'triggered' && inc.severity === 'high', `status=${inc.status} severity=${inc.severity} title=${inc.title}`);
  const firings = must(await api(erin, 'GET', `/orgs/${P.orgId}/rules/${rule.id}/firings`), 200, 'rule firings');
  counts.firings = (firings.items ?? firings).length;
  check('rule firing recorded for the rule', counts.firings >= 1, `firings=${counts.firings}`);
  const mail = await wait(() => smtp.messages.find((m) => m.to.includes(erin.email) && String(m.headers?.subject ?? '').includes(run) && /incident #[0-9]+ opened/i.test(String(m.headers?.subject ?? ''))), 'incident notification email', 60_000).catch(() => null);
  check('incident notification delivered over the real SMTP relay (STARTTLS) to the channel recipient', Boolean(mail?.tls), `subject=${mail?.headers?.subject}`);
  const dels = must(await api(erin, 'GET', `/orgs/${P.orgId}/channels/${channel.id}/deliveries`), 200, 'deliveries');
  const delItems = dels.items ?? dels;
  counts.deliveries = delItems.length;
  check('notification delivery recorded as sent for the channel', delItems.some((d) => d.state === 'delivered'), `deliveries=${delItems.map((d) => d.state).join(',')}`);

  // ---- deployment (CI adapter) linked to the incident ----
  const deployAt = new Date(new Date(inc.opened_at ?? inc.openedAt).getTime() - 5_000).toISOString();
  const dep = await fetch(`${API}/api/v1/ingest/deployments`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${P.apiKey}`, 'idempotency-key': `${randomUUID()}-dep` }, body: JSON.stringify({ release: `v${run}`, status: 'succeeded', service: 'p3-checkout', occurred_at: deployAt }) });
  check('deployment event accepted by the CI adapter (202)', dep.status === 202, `status=${dep.status}`);
  const deps = await wait(async () => { const j = must(await api(erin, 'GET', `/orgs/${P.orgId}/deployments`), 200, 'list deployments'); return j.items?.length ? j : null; }, 'deployment visible');
  const depId = deps.items[0].id;
  counts.deployments = deps.items.length;
  const depDetail = must(await api(erin, 'GET', `/orgs/${P.orgId}/deployments/${depId}`), 200, 'deployment detail');
  const links = await wait(async () => { const j = must(await api(erin, 'GET', `/orgs/${P.orgId}/incidents/${inc.id}/links`), 200, 'incident links'); return (j.items ?? j).some((l) => (l.kind === 'deployment')) ? j : null; }, 'deployment linked to the incident');
  check('deployment visible in list and detail and linked to the open incident by the link-deployment job', (depDetail.release ?? depDetail.deployment?.release) === `v${run}` && (links.items ?? links).some((l) => l.kind === 'deployment' && (l.ref_id ?? l.refId) === depId), `deployments=${deps.items.length} links=${(links.items ?? links).map((l) => l.kind).join(',')} detail-keys=${Object.keys(depDetail).join(',')} detail-release=${depDetail.release ?? depDetail.deployment?.release}`);

  // ---- state transitions with permissions ----
  const tr = (who, to, extra = {}, version) => api(who, 'POST', `/orgs/${P.orgId}/incidents/${inc.id}/transitions`, { to, expected_version: version, ...extra });
  const cur = async () => must(await api(erin, 'GET', `/orgs/${P.orgId}/incidents/${inc.id}`), 200, 'incident');
  let v = (await cur()).version;
  const viewerTr = await tr(gus, 'investigating', {}, v);
  const stillTriggered = (await cur()).status;
  check('viewer cannot transition an incident (403) and the incident is unchanged', viewerTr.status === 403 && stillTriggered === 'triggered', `status=${viewerTr.status} incident=${stillTriggered}`);
  const engTr = await tr(fay, 'investigating', {}, v);
  v = (await cur()).version;
  const ownTr = await tr(erin, 'resolved', { resolution_type: 'fixed', resolution_note: 'e2e' }, v);
  const finalInc = await cur();
  check('engineer (incident.manage) and owner can transition: triggered -> investigating -> resolved', engTr.status === 200 && ownTr.status === 200 && finalInc.status === 'resolved', `engineer=${engTr.status} owner=${ownTr.status} final=${finalInc.status}`);
  const timeline = must(await api(gus, 'GET', `/orgs/${P.orgId}/incidents/${inc.id}/timeline`), 200, 'viewer reads timeline');
  check('viewer can read the incident timeline (incident.read)', (timeline.items ?? timeline).length >= 3, `events=${(timeline.items ?? timeline).length}`);

  // ---- logs + metrics over /ingest/events, plus one OTLP/HTTP JSON request per signal ----
  const ts = () => new Date().toISOString();
  const logEv = (msg) => ({ schema_version: 1, event_id: randomUUID(), event_type: 'log', occurred_at: ts(), service: { name: 'p3-logger' }, severity: 'error', payload: { message: msg, logger: 'p3' }, attributes: {} });
  const metricEv = (name, value) => ({ schema_version: 1, event_id: randomUUID(), event_type: 'metric', occurred_at: ts(), service: { name: 'p3-logger' }, payload: { name, kind: 'gauge', value, unit: 'items' }, attributes: {} });
  const rb = await ingest(API, P.apiKey, [logEv(`p3 log http ${run}`), logEv(`p3 log http two ${run}`), metricEv('p3.queue.depth', 7), metricEv('p3.queue.depth', 9)]);
  const rbj = await rb.json();
  check('2 log + 2 metric events accepted over /ingest/events', rb.status === 202 && rbj.accepted === 4, `status=${rb.status} accepted=${rbj.accepted}`);
  const ns = () => String(BigInt(Date.now()) * 1_000_000n);
  const attrs = (o) => Object.entries(o).map(([key, value]) => ({ key, value: { stringValue: value } }));
  const otlp = (signal, doc) => fetch(`${API}/api/v1/otlp/v1/${signal}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${P.apiKey}` }, body: JSON.stringify(doc) });
  const ol = await otlp('logs', { resourceLogs: [{ resource: { attributes: attrs({ 'service.name': 'p3-otlp' }) }, scopeLogs: [{ logRecords: [{ timeUnixNano: ns(), severityNumber: 17, severityText: 'ERROR', body: { stringValue: `p3 otlp log ${run}` } }] }] }] });
  const om = await otlp('metrics', { resourceMetrics: [{ resource: { attributes: attrs({ 'service.name': 'p3-otlp' }) }, scopeMetrics: [{ metrics: [{ name: 'p3.otlp.gauge', unit: '1', gauge: { dataPoints: [{ asDouble: 42.5, timeUnixNano: ns() }] } }] }] }] });
  check('OTLP/HTTP JSON logs and metrics requests accepted (200)', ol.status === 200 && om.status === 200, `logs=${ol.status} metrics=${om.status}`);
  const q = `project=${P.projectId}&environment=${inc.environment_id ?? inc.environmentId}`;
  const win = () => `from=${encodeURIComponent(new Date(Date.now() - 3_600_000).toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`;
  const logs = await wait(async () => { const j = must(await api(gus, 'GET', `/orgs/${P.orgId}/logs?${q}&${win()}`), 200, 'logs'); return (j.items ?? []).length >= 3 ? j : null; }, 'logs queryable (3 records)');
  const msgs = logs.items.map((l) => l.message);
  counts.logs = logs.items.length;
  check('logs query (viewer) returns the HTTP-ingested and the OTLP-ingested records', msgs.includes(`p3 log http ${run}`) && msgs.includes(`p3 log http two ${run}`) && msgs.includes(`p3 otlp log ${run}`), `records=${logs.items.length}`);
  const mq = (name) => `/orgs/${P.orgId}/metrics/query?${q}&name=${encodeURIComponent(name)}&${win()}&step=1m&agg=max`;
  const mHttp = await wait(async () => { const j = must(await api(gus, 'GET', mq('p3.queue.depth')), 200, 'metric http'); return j.series?.length ? j : null; }, 'http metric queryable');
  const mOtlp = await wait(async () => { const j = must(await api(gus, 'GET', mq('p3.otlp.gauge')), 200, 'metric otlp'); return j.series?.length ? j : null; }, 'otlp metric queryable');
  const maxOf = (j) => Math.max(...j.series.flatMap((s) => s.points.map((p) => p.v)));
  counts.metricSeries = mHttp.series.length + mOtlp.series.length;
  check('metrics query returns the HTTP-ingested gauge (max 9) and the OTLP-ingested gauge (42.5)', maxOf(mHttp) === 9 && maxOf(mOtlp) === 42.5, `http-max=${maxOf(mHttp)} otlp-max=${maxOf(mOtlp)}`);
  const series = must(await api(gus, 'GET', `/orgs/${P.orgId}/metrics/series?${q}`), 200, 'metric series list');
  check('metric series list contains both series names', ['p3.queue.depth', 'p3.otlp.gauge'].every((n) => (series.items ?? series.series ?? []).some((s) => s.name === n)), `series=${(series.items ?? series.series ?? []).length}`);

  // ---- second tenant (bob, org B) cannot see any of it ----
  const B = other.B;
  const bob = other.bob;
  const base = `/orgs/${P.orgId}`;
  const foreign = await Promise.all([
    ['incidents', `${base}/incidents`], ['incident', `${base}/incidents/${inc.id}`], ['timeline', `${base}/incidents/${inc.id}/timeline`], ['rules', `${base}/rules`], ['rule', `${base}/rules/${rule.id}`],
    ['channels', `${base}/channels`], ['deployments', `${base}/deployments`], ['deployment', `${base}/deployments/${depId}`], ['logs', `${base}/logs?${q}&${win()}`], ['metrics', `${base}/metrics/query?${q}&name=p3.queue.depth&${win()}&step=1m&agg=max`],
  ].map(async ([n, p]) => [n, (await api(bob, 'GET', p)).status]));
  check('second tenant: every Phase 3 read of org P3 (incidents, incident, timeline, rules, channels, deployments, logs, metrics) is 404', foreign.every(([, s]) => s === 404), foreign.map(([n, s]) => `${n}=${s}`).join(' '));
  const ownOrg = await Promise.all([
    ['incidents', `/orgs/${B.orgId}/incidents`], ['deployments', `/orgs/${B.orgId}/deployments`], ['rules', `/orgs/${B.orgId}/rules`],
  ].map(async ([n, p]) => { const r = await api(bob, 'GET', p); return [n, r.status, (r.json?.items ?? []).length]; }));
  const cross = await Promise.all([`/orgs/${B.orgId}/incidents/${inc.id}`, `/orgs/${B.orgId}/deployments/${depId}`, `/orgs/${B.orgId}/rules/${rule.id}`, `/orgs/${B.orgId}/channels/${channel.id}`].map(async (p) => (await api(bob, 'GET', p)).status));
  check('second tenant, own org: Phase 3 lists are empty and org P3 ids requested under org B are 404 (no leak)', ownOrg.every(([, s, n]) => s === 200 && n === 0) && cross.every((s) => s === 404), `${ownOrg.map(([n, s, c]) => `${n}=${s}/${c}`).join(' ')} cross=${cross.join(',')}`);
  const bobTransition = await api(bob, 'POST', `${base}/incidents/${inc.id}/transitions`, { to: 'investigating', expected_version: 1 });
  check('second tenant cannot transition org P3\'s incident (404)', bobTransition.status === 404, `status=${bobTransition.status}`);

  // ---- organization delete: keys revoked immediately, queued jobs drained ----
  const burst = await Promise.all(Array.from({ length: 12 }, () => ingest(API, P.apiKey, [{ ...other.oneEvent(), payload: { type: `Drain${run}`, message: 'queued before delete', handled: true } }])));
  const queued = burst.filter((r) => r.status === 202).length;
  const del = await api(erin, 'DELETE', `/orgs/${P.orgId}`);
  const tDel = Date.now();
  const afterDel = await ingest(API, P.apiKey, [other.oneEvent()]);
  const msAfter = Date.now() - tDel;
  check('organization delete (owner) returns 204 and the org API key is rejected immediately (first request after delete, 401)', del.status === 204 && afterDel.status === 401, `delete=${del.status} ingest-after=${afterDel.status} in ${msAfter}ms, ${queued}/12 events queued before`);
  const afterRead = await api(erin, 'GET', `${base}/incidents`);
  check('after delete the former owner can no longer read the org (404)', afterRead.status === 404, `status=${afterRead.status}`);
  // jobs drained: no queued/retrying/active job of the deleted organization remains (the worker completes them without running the handler)
  let jobStates = null;
  try {
    const requirePg = createRequire(join(root, 'packages/database/package.json'));
    const pg = requirePg('pg');
    const c = new pg.Client({ connectionString: dotenv.DATABASE_URL_OWNER });
    await c.connect();
    try {
      const pending = async () => (await c.query(`SELECT count(*)::int AS n FROM pgboss.job WHERE data->>'organizationId' = $1 AND state IN ('created','retry','active') AND name NOT IN ('evaluate-rules','correlation-sweep')`, [P.orgId])).rows[0].n;
      // periodic tick jobs (evaluate-rules, correlation-sweep) are enqueued per organization by the scheduler and queue behind the shared development database's tick backlog; they are reported, not awaited
      const ticks = async () => (await c.query(`SELECT count(*)::int AS n FROM pgboss.job WHERE data->>'organizationId' = $1 AND state IN ('created','retry','active') AND name IN ('evaluate-rules','correlation-sweep')`, [P.orgId])).rows[0].n;
      await wait(async () => (await pending()) === 0, 'queued jobs of the deleted organization drained', 90_000).catch(async (e) => { const left = (await c.query(`SELECT name, state, count(*)::int AS n FROM pgboss.job WHERE data->>'organizationId' = $1 AND state IN ('created','retry','active') AND name NOT IN ('evaluate-rules','correlation-sweep') GROUP BY 1, 2`, [P.orgId])).rows; throw new Error(`${e.message}; still pending: ${JSON.stringify(left)}`); });
      jobStates = (await c.query(`SELECT name, state, count(*)::int AS n FROM pgboss.job WHERE data->>'organizationId' = $1 GROUP BY 1, 2 ORDER BY 1, 2`, [P.orgId])).rows;
      const failed = jobStates.filter((r) => r.state === 'failed').reduce((n, r) => n + r.n, 0);
      counts.jobsTotal = jobStates.reduce((n, r) => n + r.n, 0);
      counts.jobsFailed = failed;
      counts.pendingTickJobs = await ticks();
      check('queued jobs of the deleted organization (ingest, rule, incident, notification, deployment queues) all reached a terminal state (none created/retry/active), none failed', failed === 0, `jobs=${counts.jobsTotal} ${jobStates.map((r) => `${r.name}:${r.state}=${r.n}`).join(' ')}`);
    } finally { await c.end(); }
  } catch (e) {
    check(`jobs drained check: ${e.message}`, false);
  }
  console.log(`PHASE3 counts: ${JSON.stringify(counts)} in ${Math.round((Date.now() - t0) / 1000)}s`);
}
