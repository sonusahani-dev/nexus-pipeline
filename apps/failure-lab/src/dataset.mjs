// Dataset v1 (plan B4.5): dataset/v1/<scenario>/<seed>-<noise>/ with scenario.json, signals.ndjson and labels.json. observed.json and result.md are produced by
// the runner (later milestone) and never by the generator. Datasets are reproducible from seeds, so they are generated on demand and not committed.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { labRuleSetHash } from './lab-rules.mjs';
import { generate, GENERATOR_VERSION } from './signals.mjs';
import { validateScenarioSpec } from './spec.mjs';

export const DATASET_FORMAT = 'nexus-failure-lab-dataset';
export const DATASET_FORMAT_VERSION = 1;
export const SCENARIOS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scenarios');
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

export function loadScenarios(dir = SCENARIOS_DIR) {
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => {
    const raw = fs.readFileSync(path.join(dir, f), 'utf8');
    const spec = JSON.parse(raw);
    return { file: f, spec, specSha256: sha256(raw) };
  });
}

export const signalsNdjson = (signals) => signals.map((s) => JSON.stringify({ t_offset_ms: s.t_offset_ms, event_id: s.envelope.event_id, label_tags: s.label_tags, envelope: s.envelope })).join('\n') + '\n';
export const signalsSha256 = (signals) => sha256(signalsNdjson(signals));

/** Builds the three dataset files in memory (validates the spec first: an invalid spec never produces a dataset). */
export function buildDataset(spec, specSha256, { seed, noise = 'L0' }) {
  const errors = validateScenarioSpec(spec);
  if (errors.length) throw new Error(`scenario ${spec?.id} is invalid: ${errors.join('; ')}`);
  const { signals, meta } = generate(spec, { seed, noise });
  const ndjson = signalsNdjson(signals);
  const scenarioJson = {
    format: DATASET_FORMAT, format_version: DATASET_FORMAT_VERSION, scenario_id: spec.id, kind: spec.kind, seed, noise,
    generator_version: GENERATOR_VERSION, lab_rule_set_hash: labRuleSetHash(), spec_sha256: specSha256,
    timing: 'signals carry offsets (ms) relative to the onset (t=0); occurred_at uses the fixed epoch 2026-01-01T00:00:00Z and is re-timed at replay',
    signals: { count: signals.length, sha256: sha256(ndjson), counts: meta.counts, noise_effects: meta.noise_effects, end_offset_s: meta.end_offset_s },
  };
  const labelsJson = { scenario_id: spec.id, written_by: 'hand, in the scenario specification, before any run; never derived from NEXUS output', ...spec.labels };
  return { files: { 'scenario.json': JSON.stringify(scenarioJson, null, 2) + '\n', 'signals.ndjson': ndjson, 'labels.json': JSON.stringify(labelsJson, null, 2) + '\n' }, scenarioJson };
}

/** Writes a dataset directory. Never overwrites: an existing directory must already hold identical bytes, otherwise it throws (no destructive behavior). */
export function writeDataset(root, spec, specSha256, opts) {
  const { files, scenarioJson } = buildDataset(spec, specSha256, opts);
  const dir = path.join(root, `v${DATASET_FORMAT_VERSION}`, spec.id, `${opts.seed}-${opts.noise ?? 'L0'}`);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) { if (fs.readFileSync(p, 'utf8') !== content) throw new Error(`refusing to overwrite ${p}: existing content differs`); continue; }
    fs.writeFileSync(p, content);
  }
  return { dir, scenarioJson };
}

/** Reads a dataset directory and verifies the signals hash recorded in scenario.json. */
export function readDataset(dir) {
  const scenario = JSON.parse(fs.readFileSync(path.join(dir, 'scenario.json'), 'utf8'));
  if (scenario.format !== DATASET_FORMAT || scenario.format_version !== DATASET_FORMAT_VERSION) throw new Error(`unsupported dataset format in ${dir}`);
  const raw = fs.readFileSync(path.join(dir, 'signals.ndjson'), 'utf8');
  if (sha256(raw) !== scenario.signals.sha256) throw new Error(`signals.ndjson hash mismatch in ${dir}`);
  const signals = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  if (signals.length !== scenario.signals.count) throw new Error(`signal count mismatch in ${dir}`);
  return { scenario, signals, labels: JSON.parse(fs.readFileSync(path.join(dir, 'labels.json'), 'utf8')) };
}
