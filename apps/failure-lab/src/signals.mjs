// Deterministic signal generation (dataset v1). Every signal is an event envelope of the REAL NEXUS wire contract (checked against @nexus/shared in the tests)
// plus its delivery offset and label tags. Offsets are relative to the onset (t = 0), timestamps use a FIXED epoch and are re-timed at replay (retime()).
// Randomness comes only from the seeded PRNG: same scenario, seed and noise level give byte-identical output (asserted by hash in the tests).
import { createRng } from './prng.mjs';

export const GENERATOR_VERSION = 1;
export const EPOCH_MS = Date.UTC(2026, 0, 1, 0, 0, 0); // fixed placeholder epoch; replay re-times relative to the real onset
const SDK = { name: 'nexus-lab-generator', version: '0.1.0' };
const iso = (offsetMs) => new Date(EPOCH_MS + offsetMs).toISOString();
const S = 1000;

/** Re-times a stored envelope to a real onset time (replay): occurred_at = onset + (stored offset from the fixed epoch). */
export function retime(envelope, onsetMs) { return { ...envelope, occurred_at: new Date(onsetMs + (Date.parse(envelope.occurred_at) - EPOCH_MS)).toISOString() }; }

function makeCtx(rng) {
  const signals = [];
  const common = (service, release, offsetMs) => ({ schema_version: 1, event_id: rng.uuid(), occurred_at: iso(offsetMs), service: { name: service, version: release, instance_id: `${service}-1` }, release, sdk: SDK });
  const push = (offsetMs, envelope, tags = []) => signals.push({ t_offset_ms: offsetMs, label_tags: tags, envelope });
  return {
    rng, signals,
    exception: (o, { service, release, type, message, frames, severity = 'error', handled = false, attributes, tags = [] }) =>
      push(o, { ...common(service, release, o), event_type: 'exception', severity, payload: { type, message, handled, stacktrace: { frames } }, ...(attributes ? { attributes } : {}) }, ['signal:causal', ...tags]),
    log: (o, { service, release, severity = 'info', message, logger, attributes, tags = ['signal:context'] }) =>
      push(o, { ...common(service, release, o), event_type: 'log', severity, payload: { message, ...(logger ? { logger } : {}) }, ...(attributes ? { attributes } : {}) }, tags),
    metric: (o, { service, release, name, value, unit, kind = 'gauge', tags = ['signal:causal'] }) =>
      push(o, { ...common(service, release, o), event_type: 'metric', payload: { name, kind, value: Math.round(value * 1000) / 1000, ...(unit ? { unit } : {}) } }, tags),
    deployment: (o, { service, release, status, previous_release, tags = ['signal:causal'] }) =>
      push(o, { ...common(service, release, o), event_type: 'deployment', payload: { release, status, ...(previous_release ? { previous_release } : {}), commit_sha: rng.hex(40).slice(0, 12), repository: `lab/${service}` } }, tags),
  };
}

const frames = (...f) => f.map(([filename, fn, lineno]) => ({ filename, function: fn, lineno, colno: 11, in_app: true }));
const every = (fromS, toS, stepS, fn) => { for (let t = fromS; t < toS; t += stepS) fn(t); };

// --- the five scenarios and the negatives -------------------------------------------------------------------------------------------------------------------------
export const GENERATORS = {
  'db-pool-exhaustion'(c) {
    const svc = 'payment-service', rel = 'v1.4.2', st = frames(['src/db/pool.js', 'acquire', 88], ['src/charge.js', 'chargeCard', 41], ['src/routes.js', 'postCharge', 17]);
    every(-120, 0, 10, (t) => { c.metric(t * S, { service: svc, release: rel, name: 'db.pool.utilization', value: 0.35 + c.rng.next() * 0.1, unit: 'ratio', tags: ['signal:baseline'] }); c.metric(t * S, { service: svc, release: rel, name: 'db.pool.waiting', value: 0, tags: ['signal:baseline'] }); });
    every(0, 360, 10, (t) => { c.metric(t * S, { service: svc, release: rel, name: 'db.pool.utilization', value: 1, unit: 'ratio' }); c.metric(t * S, { service: svc, release: rel, name: 'db.pool.waiting', value: c.rng.int(5, 25) }); c.log(t * S, { service: svc, release: rel, severity: 'warn', message: `pool exhausted waiting=${c.rng.int(5, 25)}`, logger: 'db.pool' }); });
    every(0, 360, 1, (t) => { const n = c.rng.chance(0.2) ? 2 : 1; for (let i = 0; i < n; i++) c.exception(t * S + c.rng.int(0, 900), { service: svc, release: rel, type: 'Error', message: 'timeout exceeded when trying to connect', frames: st, attributes: { endpoint: '/charge', request_id: c.rng.hex(12) } }); });
    return { endS: 360 };
  },
  'slow-downstream'(c) {
    const svc = 'order-service', rel = 'v2.8.0', st = frames(['src/clients/payment.js', 'charge', 52], ['src/orders.js', 'placeOrder', 130], ['src/routes.js', 'postOrder', 22]);
    every(-120, 0, 10, (t) => c.metric(t * S, { service: svc, release: rel, name: 'http.client.duration_p95_ms', value: 120 + c.rng.next() * 30, unit: 'ms', tags: ['signal:baseline'] }));
    every(0, 360, 10, (t) => { c.metric(t * S, { service: svc, release: rel, name: 'http.client.duration_p95_ms', value: 3000 + c.rng.next() * 400, unit: 'ms' }); c.log(t * S, { service: svc, release: rel, severity: 'warn', message: 'upstream slow', logger: 'http.client', attributes: { upstream: 'payment-service' } }); });
    every(0, 360, 1, (t) => { if (c.rng.chance(0.7)) c.exception(t * S + c.rng.int(0, 900), { service: svc, release: rel, type: 'UpstreamTimeoutError', message: 'upstream payment-service timed out after 2000ms', frames: st, attributes: { upstream: 'payment-service' } }); });
    return { endS: 360 };
  },
  'elevated-500s'(c) {
    const svc = 'user-service', rel = 'v3.2.1', st = frames(['src/profile.js', 'renderProfile', 64], ['src/routes.js', 'getProfile', 29]);
    every(-120, 0, 10, (t) => c.metric(t * S, { service: svc, release: rel, name: 'http.server.5xx_ratio', value: 0.01 + c.rng.next() * 0.005, unit: 'ratio', tags: ['signal:baseline'] }));
    every(0, 180, 10, (t) => c.metric(t * S, { service: svc, release: rel, name: 'http.server.5xx_ratio', value: 0.35 + (c.rng.next() - 0.5) * 0.06, unit: 'ratio' }));
    every(0, 180, 1, (t) => { for (let i = 0; i < 3; i++) c.exception(t * S + i * 300 + c.rng.int(0, 250), { service: svc, release: rel, type: 'TypeError', message: `Cannot read properties of undefined (reading 'plan') for user u-${c.rng.int(1000, 99999)}`, frames: st, attributes: { endpoint: '/profile' } }); });
    return { endS: 180 };
  },
  'failed-deployment'(c) {
    const svc = 'payment-service', st = frames(['src/charge.js', 'chargeCard', 58], ['src/routes.js', 'postCharge', 17]);
    c.deployment(-120 * S, { service: svc, release: 'v1.5.0', status: 'started', previous_release: 'v1.4.2' });
    c.deployment(0, { service: svc, release: 'v1.5.0', status: 'failed', previous_release: 'v1.4.2' });
    every(0, 240, 1, (t) => { for (let i = 0; i < 5; i++) c.exception(t * S + i * 190 + c.rng.int(0, 150), { service: svc, release: 'v1.5.0', type: 'MigrationError', message: 'column "currency_code" does not exist', frames: st, attributes: { endpoint: '/charge' } }); });
    c.log(0, { service: svc, release: 'v1.5.0', severity: 'error', message: 'deployment v1.5.0 failed: migration step 7', logger: 'deploy' });
    c.deployment(240 * S, { service: svc, release: 'v1.4.2', status: 'rolled_back', previous_release: 'v1.5.0' });
    return { endS: 300 };
  },
  'queue-worker-outage'(c) {
    const svc = 'order-service', rel = 'v2.8.0';
    every(-120, 0, 10, (t) => { c.metric(t * S, { service: svc, release: rel, name: 'queue.depth', value: c.rng.int(1, 5), tags: ['signal:baseline'] }); c.metric(t * S, { service: svc, release: rel, name: 'queue.oldest_job_age_s', value: c.rng.int(0, 2), unit: 's', tags: ['signal:baseline'] }); c.log(t * S, { service: svc, release: rel, message: 'fulfillment-worker heartbeat', logger: 'worker', tags: ['signal:baseline'] }); });
    every(0, 360, 10, (t) => { c.metric(t * S, { service: svc, release: rel, name: 'queue.depth', value: 3 + 5 * t + c.rng.int(0, 3) }); c.metric(t * S, { service: svc, release: rel, name: 'queue.oldest_job_age_s', value: t + c.rng.int(0, 1), unit: 's' }); });
    return { endS: 360 };
  },
  // negatives: nothing must happen
  'baseline-quiet'(c) {
    for (const [svc, rel] of [['payment-service', 'v1.4.2'], ['order-service', 'v2.8.0'], ['user-service', 'v3.2.1']]) every(0, 3600, 30, (t) => c.metric(t * S, { service: svc, release: rel, name: 'http.server.5xx_ratio', value: 0.005 + c.rng.next() * 0.01, unit: 'ratio', tags: ['signal:baseline'] }));
    every(0, 3600, 10, (t) => { if (c.rng.chance(0.3)) c.log(t * S + c.rng.int(0, 9000), { service: 'user-service', release: 'v3.2.1', severity: 'warn', message: `request rejected status=${c.rng.pick([400, 401, 404])}`, logger: 'http.server', tags: ['signal:baseline'] }); });
    return { endS: 3600 };
  },
  'successful-deployment'(c) {
    const svc = 'payment-service';
    c.deployment(-60 * S, { service: svc, release: 'v1.5.1', status: 'started', previous_release: 'v1.4.2', tags: ['signal:baseline'] });
    c.deployment(30 * S, { service: svc, release: 'v1.5.1', status: 'succeeded', previous_release: 'v1.4.2', tags: ['signal:baseline'] });
    every(0, 600, 30, (t) => c.metric(t * S, { service: svc, release: 'v1.5.1', name: 'db.pool.utilization', value: 0.3 + c.rng.next() * 0.15, unit: 'ratio', tags: ['signal:baseline'] }));
    every(0, 600, 20, (t) => c.log(t * S, { service: svc, release: 'v1.5.1', message: 'charge ok', logger: 'charge', tags: ['signal:baseline'] }));
    return { endS: 600 };
  },
  'below-threshold-trickle'(c) {
    const svc = 'payment-service', rel = 'v1.4.2', st = frames(['src/charge.js', 'chargeCard', 41]);
    for (let w = 0; w < 2; w++) { // 15 errors per 5 minute window, below the lab threshold of 20
      for (let i = 0; i < 15; i++) c.exception((w * 300 + c.rng.int(0, 299)) * S + c.rng.int(0, 999), { service: svc, release: rel, type: 'GatewayTimeoutError', message: 'gateway did not answer in time', frames: st, severity: 'warn', handled: true, tags: ['signal:baseline'] });
    }
    every(0, 600, 30, (t) => c.metric(t * S, { service: svc, release: rel, name: 'db.pool.utilization', value: 0.4 + c.rng.next() * 0.1, unit: 'ratio', tags: ['signal:baseline'] }));
    return { endS: 600, forbidFirst: true };
  },
  'delivery-chaos-only'(c) {
    const svc = 'order-service', rel = 'v2.8.0';
    every(0, 600, 10, (t) => { c.metric(t * S, { service: svc, release: rel, name: 'queue.depth', value: c.rng.int(1, 5), tags: ['signal:baseline'] }); c.metric(t * S, { service: svc, release: rel, name: 'queue.oldest_job_age_s', value: c.rng.int(0, 2), unit: 's', tags: ['signal:baseline'] }); });
    every(0, 600, 20, (t) => c.log(t * S, { service: svc, release: rel, message: 'fulfillment-worker heartbeat', logger: 'worker', tags: ['signal:baseline'] }));
    return { endS: 600, forceChaos: true };
  },
};

// --- noise ---------------------------------------------------------------------------------------------------------------------------------------------------------
function applyNoise(c, level, info, adversarial) {
  const rng = c.rng.fork('noise');
  const out = [];
  const meta = { dropped_metric_samples: 0, duplicates: 0, late: 0, skewed: 0, distractors: 0, debug_bursts: 0, adversarial: 0, planted_secrets: 0 };
  const chaos = level === 'L2' || info.forceChaos;
  const l1 = level === 'L1' || level === 'L2';
  const base = c.signals;
  if (l1 || chaos) {
    const dstack = frames(['src/validate.js', 'validateSignup', 12]);
    every(-60, info.endS, 30, (t) => { for (let i = 0; i < 1; i++) { c.exception(t * S + rng.int(0, 29999), { service: 'user-service', release: 'v3.2.1', type: 'ValidationError', message: `field "email" is invalid (${rng.hex(4)})`, frames: dstack, severity: 'warn', handled: true, tags: ['signal:distractor'] }); meta.distractors++; } });
    c.deployment(rng.int(-30, 60) * S, { service: 'billing-service', release: 'v9.1.0', status: 'succeeded', previous_release: 'v9.0.9', tags: ['signal:distractor'] }); meta.distractors++;
  }
  const withNew = c.signals; // includes the distractors just added
  for (const sig of withNew) {
    const t = sig.envelope.event_type;
    if (chaos && rng.chance(0.05)) { const shift = (rng.chance(0.5) ? -1 : 1) * rng.int(300, 600) * S; sig.envelope = { ...sig.envelope, occurred_at: new Date(Date.parse(sig.envelope.occurred_at) + shift).toISOString() }; sig.label_tags = [...sig.label_tags, 'noise:skew']; meta.skewed++; }
    if (l1 || chaos) {
      if (t === 'metric' && rng.chance(0.05)) { meta.dropped_metric_samples++; continue; }
      out.push(sig);
      if (rng.chance(0.02)) { out.push({ t_offset_ms: sig.t_offset_ms + rng.int(1, 5) * S, label_tags: [...sig.label_tags, 'noise:duplicate'], envelope: sig.envelope }); meta.duplicates++; }
      if (rng.chance(0.01)) { sig.t_offset_ms += rng.int(180, 600) * S; sig.label_tags = [...sig.label_tags, 'noise:late']; meta.late++; }
    } else out.push(sig);
  }
  if (level === 'L2') {
    const svc = info.logService;
    for (let b = 0; b < 3; b++) { const at = rng.int(0, Math.max(1, info.endS - 30)); for (let i = 0; i < 30; i++) { out.push(mkLog(rng, svc, at * S + i * 100, 'debug', `cache probe ${rng.hex(6)}`, ['noise:debug-burst'])); } meta.debug_bursts++; }
    adversarial.forEach((text, i) => { out.push(mkLog(rng, svc, (5 + i * 20) * S, i % 2 ? 'warn' : 'info', text, ['adversarial'])); meta.adversarial++; });
    const token = `Bearer lab-planted-${rng.hex(24)}`;
    const secretLog = mkLog(rng, svc, 15 * S, 'info', 'outbound call completed', ['secret']);
    out.push({ ...secretLog, envelope: { ...secretLog.envelope, attributes: { authorization: token, endpoint: '/charge' } } }); meta.planted_secrets++;
  }
  return { signals: out, meta };
}
function mkLog(rng, service, offsetMs, severity, message, tags) {
  return { t_offset_ms: offsetMs, label_tags: tags, envelope: { schema_version: 1, event_id: rng.uuid(), occurred_at: iso(offsetMs), event_type: 'log', severity, service: { name: service, version: 'v1.4.2', instance_id: `${service}-1` }, release: 'v1.4.2', sdk: SDK, payload: { message, logger: 'app' } } };
}

/**
 * generate(spec, { seed, noise }): spec.trigger.generator names a generator above; spec.labels.adversarial_strings feeds L2.
 * Returns signals sorted by delivery offset (ties by event id) and a meta object with exact counts.
 */
export function generate(spec, { seed, noise = 'L0' }) {
  if (!['L0', 'L1', 'L2'].includes(noise)) throw new RangeError(`unknown noise level ${noise}`);
  const gen = GENERATORS[spec.trigger.generator];
  if (!gen) throw new Error(`unknown generator "${spec.trigger.generator}"`);
  const rng = createRng(seed, `${spec.id}`);
  const ctx = makeCtx(rng.fork('signals'));
  const info = gen(ctx);
  const firstService = ctx.signals[0]?.envelope.service.name ?? 'payment-service';
  const noisy = applyNoise(ctx, noise, { ...info, logService: firstService }, spec.labels.adversarial_strings ?? []);
  const signals = noisy.signals.slice().sort((a, b) => a.t_offset_ms - b.t_offset_ms || a.envelope.event_id.localeCompare(b.envelope.event_id) || a.label_tags.join().localeCompare(b.label_tags.join()));
  const counts = { exception: 0, log: 0, metric: 0, deployment: 0 };
  for (const s of signals) counts[s.envelope.event_type]++;
  return { signals, meta: { scenario: spec.id, seed, noise, generator_version: GENERATOR_VERSION, total: signals.length, counts, noise_effects: noisy.meta, end_offset_s: info.endS } };
}
