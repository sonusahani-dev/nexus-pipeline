#!/usr/bin/env node
// NEXUS B4a corpus capture (task 3.5). Runs the demo services' real failing code paths, builds the Phase 1 exception envelope
// through the real @nexus-monitor/node SDK and writes the labeled fixtures to packages/shared/test/fingerprint-corpus/.
//
//   node tools/failure-lab-capture/capture.mjs            regenerate the committed fixtures
//   node tools/failure-lab-capture/capture.mjs --dry-run  run everything, write nothing, print the summary
//
// Labels (the `group` of each case and its root cause text) are written BY HAND in scenarios/*.mjs from the known root cause of the
// code path that produced the event. They are never computed from the fingerprint algorithm or from any NEXUS output.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './lib/deps.mjs';
import { captureCase, sanitizeRecord } from './lib/harness.mjs';
import db from './scenarios/db.mjs';
import http from './scenarios/http.mjs';
import json from './scenarios/json.mjs';
import core from './scenarios/core.mjs';
import fsScenario from './scenarios/fs.mjs';
import domain from './scenarios/domain.mjs';
import release from './scenarios/release.mjs';
import jobs from './scenarios/jobs.mjs';

const SCENARIOS = [db, http, json, core, fsScenario, domain, release, jobs];
const OUT = path.join(REPO_ROOT, 'packages', 'shared', 'test', 'fingerprint-corpus');
const dryRun = process.argv.includes('--dry-run');

process.chdir(REPO_ROOT); // relative scratch paths in fs error messages are relative to the repo root

const records = [];
const labels = { events: {}, groups: {} };
const scenarioDocs = [];

for (const scenario of SCENARIOS) {
  const env = await scenario.setup();
  const seen = new Set();
  try {
    for (const def of scenario.cases) {
      if (seen.has(def.key)) throw new Error(`duplicate case key ${scenario.id}.${def.key}`);
      seen.add(def.key);
      if (!scenario.groups[def.group]) throw new Error(`case ${def.key}: group ${def.group} has no root cause text`);
      const rec = sanitizeRecord(await captureCase(scenario, def, env));
      records.push(rec);
      const label = { group: def.group, family: scenario.family, scenario: scenario.id };
      if (def.limitation) Object.assign(label, { known_limitation: true, limitation_kind: def.limitation.kind, limitation_with_group: def.limitation.with_group ?? null, limitation_note: def.limitation.note });
      labels.events[rec.case_id] = label;
      process.stdout.write('.');
    }
  } finally {
    await scenario.teardown(env);
  }
  const ids = records.filter((r) => r.scenario === scenario.id).map((r) => r.case_id);
  scenarioDocs.push({
    id: scenario.id,
    family: scenario.family,
    service: scenario.service,
    root_cause: scenario.root_cause,
    labeling: 'expected_group_key is assigned by hand from the known root cause of the demo code path (as in S-7); it is not derived from NEXUS output',
    groups: Object.entries(scenario.groups).map(([key, root_cause]) => ({ expected_group_key: key, root_cause, event_ids: ids.filter((i) => labels.events[i].group === key) })).filter((g) => g.event_ids.length),
    events: ids.map((i) => ({ case_id: i, expected_group_key: labels.events[i].group, ...(labels.events[i].known_limitation ? { known_limitation: true, limitation_kind: labels.events[i].limitation_kind } : {}) })),
    notes: scenario.notes,
  });
  for (const g of scenarioDocs.at(-1).groups) labels.groups[g.expected_group_key] = { family: scenario.family, scenario: scenario.id, root_cause: g.root_cause, event_count: g.event_ids.length };
}
process.stdout.write('\n');

// --- review checklist: 20 events picked with a fixed-seed PRNG (reproducible) -------------------------------------------------
function mulberry32(seed) { return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const rnd = mulberry32(20261118);
const pool = [...records];
const picked = [];
while (picked.length < 20 && pool.length) picked.push(pool.splice(Math.floor(rnd() * pool.length), 1)[0]);
picked.sort((a, b) => records.indexOf(a) - records.indexOf(b));
const topFrame = (r) => { const f = r.envelope.payload.stacktrace?.frames; if (!f?.length) return '(no frames)'; const app = f.find((x) => x.in_app); const fmt = (x) => `${x.filename}:${x.lineno ?? '?'} ${x.function ?? '<anonymous>'}`; return `top: ${fmt(f[0])}${app ? ` | first in-app: ${fmt(app)}` : ' | NO in-app frame'}`; };
const checklist = [
  '# Owner / lead review checklist (task 3.5)',
  '',
  'The labels of this corpus were assigned by the implementer from the known root cause of the demo code (as in S-7). The owner or lead must review this',
  'sample of 20 events (picked with a fixed-seed PRNG, seed 20261118, so the list is reproducible). For each line: does the label (expected group) match the real root cause',
  'of the code path named in the stack? Tick the box, or write the correction next to it.',
  '',
  '| OK | case id | error type | stack top frame | expected group | known limitation |',
  '|----|---------|------------|-----------------|----------------|------------------|',
  ...picked.map((r) => `| [ ] | ${r.case_id} | ${r.envelope.payload.type} | ${topFrame(r).replace(/\|/g, '/')} | ${labels.events[r.case_id].group} | ${labels.events[r.case_id].known_limitation ? labels.events[r.case_id].limitation_kind : 'no'} |`),
  '',
  'Reviewer: ______________________   Date: ______________   Result (all agree / corrections): ______________________',
  '',
].join('\n');

const summary = { events: records.length, families: new Set(records.map((r) => r.family)).size, groups: Object.keys(labels.groups).length, known_limitation_events: Object.values(labels.events).filter((e) => e.known_limitation).length };
console.log(JSON.stringify(summary));
if (dryRun) process.exit(0);

rmSync(path.join(OUT, 'scenarios'), { recursive: true, force: true });
mkdirSync(path.join(OUT, 'scenarios'), { recursive: true });
writeFileSync(path.join(OUT, 'events.ndjson'), `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);
writeFileSync(path.join(OUT, 'labels.json'), `${JSON.stringify({
  schema: 'nexus.fingerprint-corpus.labels/1',
  labeling: 'Hand-assigned by the implementer from the known root cause of each demo code path (S-7 style). NOT derived from NEXUS output. The owner or lead must review the sample in review-checklist.md.',
  captured_with: 'node tools/failure-lab-capture/capture.mjs',
  summary,
  groups: labels.groups,
  events: labels.events,
}, null, 2)}\n`);
for (const d of scenarioDocs) writeFileSync(path.join(OUT, 'scenarios', `${d.id}.json`), `${JSON.stringify(d, null, 2)}\n`);
writeFileSync(path.join(OUT, 'review-checklist.md'), checklist);
console.log(`wrote ${path.relative(REPO_ROOT, OUT).split(path.sep).join('/')}`);
