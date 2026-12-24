// Capture harness: runs one demo-service code path, catches the REAL error it produces, passes it through the REAL SDK
// (NexusClient.captureException -> build() -> parseV8Stack, the exact production path; only the network send is replaced by
// beforeSend returning null), and records the envelope, the raw V8 stack, the console lines and the deployment context.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO_ROOT, sdk } from './deps.mjs';

const BASE_TIME = Date.parse('2026-11-18T09:00:00.000Z');
let counter = 0;

export function serviceMeta(dir) {
  return JSON.parse(readFileSync(path.join(REPO_ROOT, 'tools', 'failure-lab-capture', 'services', dir, 'service.json'), 'utf8'));
}

function deterministicEventId(caseId) {
  const h = createHash('sha1').update(caseId).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-7${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Console capture while one case runs. */
function captureConsole(lines) {
  const originals = {};
  for (const [name, stream] of [['log', 'stdout'], ['info', 'stdout'], ['debug', 'stdout'], ['warn', 'stderr'], ['error', 'stderr']]) {
    originals[name] = console[name];
    console[name] = (...args) => { lines.push({ stream, text: args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ') }); };
  }
  return () => { for (const [k, v] of Object.entries(originals)) console[k] = v; };
}

/** Helpers for failures that never reach a catch block: they surface only through process-level events. */
export const fatal = {
  /** Calls fn() WITHOUT awaiting it; resolves (as a throw) with the reason of the resulting unhandled rejection. */
  unhandledRejection(fn) {
    return new Promise((_resolve, reject) => {
      const prior = process.listeners('unhandledRejection');
      process.removeAllListeners('unhandledRejection');
      const onReject = (reason) => { restore(); reject(reason); };
      const restore = () => { process.removeListener('unhandledRejection', onReject); for (const l of prior) process.on('unhandledRejection', l); };
      process.on('unhandledRejection', onReject);
      fn();
    });
  },
  /** Calls fn() (which schedules a timer, immediate or emit) and rejects with the error that reaches uncaughtException. */
  uncaught(fn) {
    return new Promise((_resolve, reject) => {
      const prior = process.listeners('uncaughtException');
      process.removeAllListeners('uncaughtException');
      const onUncaught = (err) => { restore(); reject(err); };
      const restore = () => { process.removeListener('uncaughtException', onUncaught); for (const l of prior) process.on('uncaughtException', l); };
      process.on('uncaughtException', onUncaught);
      try { fn(); } catch (e) { restore(); reject(e); }
    });
  },
};

export async function captureCase(scenario, def, env) {
  counter++;
  const caseId = `${scenario.id}.${def.key}`;
  const meta = serviceMeta(def.service ?? scenario.service);
  const version = def.version ?? meta.version;
  const release = `${meta.name}@${version}`;
  const clock = BASE_TIME + counter * 7000;
  const logs = [];
  const restoreConsole = captureConsole(logs);
  let error;
  let completed = false;
  try {
    await def.run(env);
    completed = true;
  } catch (e) {
    error = e;
  } finally {
    restoreConsole();
  }
  if (completed) throw new Error(`case ${caseId} did not fail: a demo-service path must really fail`);

  let envelope;
  const client = new sdk.NexusClient({
    key: 'capture-harness-offline', endpoint: 'http://127.0.0.1:9', service: meta.name, serviceVersion: version, release,
    rootDir: REPO_ROOT, now: () => clock, flushIntervalMs: 3_600_000,
    beforeSend: (event) => { envelope = event; return null; },
  });
  client.captureException(error, { handled: def.handled ?? true, severity: def.severity ?? 'error', attributes: { 'capture.case': caseId } });
  if (!envelope) throw new Error(`case ${caseId}: SDK produced no envelope`);
  envelope.event_id = deterministicEventId(caseId);

  const deployment = def.deployment ?? { release, version, status: 'running', source: 'service.json', synthetic: false };
  return {
    case_id: caseId,
    scenario: scenario.id,
    family: scenario.family,
    raw_stack: typeof error?.stack === 'string' ? error.stack : null,
    envelope,
    logs,
    deployment,
  };
}

// --- machine-independence: repo root, home directory and user name never reach a fixture ----------------------------------
const USER = (() => { try { return os.userInfo().username; } catch { return process.env.USERNAME ?? ''; } })();

const posix = (s) => s.split(String.fromCharCode(92)).join('/');

export function sanitizeText(text) {
  let t = text;
  const root = REPO_ROOT;
  t = t.split(`file:///${posix(root)}`).join('file:///repo');
  for (const f of new Set([root, posix(root)])) t = t.split(f).join('/repo');
  t = t.replace(/\/repo[^\s)'"]*/g, (m) => posix(m)); // backslashes after the root become POSIX separators
  if (USER) {
    for (const home of new Set([os.homedir(), posix(os.homedir())])) t = t.split(home).join('<home>');
    t = t.split(USER).join('<user>');
  }
  // Ephemeral values that differ on every run and carry no grouping information (the rest of the message stays as the runtime wrote it).
  t = t.replace(/\b(127\.0\.0\.1|localhost|::1):\d{2,5}\b/g, '$1:<port>');
  t = t.replace(/\bport([= ])\d{4,5}\b/g, 'port$1<port>');
  t = t.replace(/\bProcess \d+/g, 'Process <pid>').replace(/\btransaction \d+/g, 'transaction <xid>').replace(/\btuple \(\d+,\d+\)/g, 'tuple (<tid>)');
  return t;
}

export function sanitizeRecord(value) {
  if (typeof value === 'string') return sanitizeText(value);
  if (Array.isArray(value)) return value.map(sanitizeRecord);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitizeRecord(v)]));
  return value;
}
