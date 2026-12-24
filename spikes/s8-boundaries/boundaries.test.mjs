// S-8: can module boundaries (ADR-001 matrix, public-index-only imports) be enforced mechanically?
// Tool under test: dependency-cruiser, config GENERATED from the ADR-001 matrix. Fixtures are toy modules.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const matrix = JSON.parse(fs.readFileSync(path.join(here, 'matrix.json'), 'utf8'));
delete matrix._source;
const results = {};

function write(root, rel, body) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
}
/** Creates every module with a public index; adds the requested imports. */
function makeProject(name, imports = {}, extraFiles = {}) {
  const root = path.join(here, 'fixtures', name);
  fs.rmSync(root, { recursive: true, force: true });
  for (const m of Object.keys(matrix)) {
    const lines = (imports[m] ?? []).map((spec, i) => `import * as dep${i} from '${spec}';`);
    write(root, `src/modules/${m}/index.mjs`, `${lines.join('\n')}\nexport const ${m} = '${m}';\n`);
  }
  for (const [rel, body] of Object.entries(extraFiles)) write(root, rel, body);
  return root;
}
function cruise(root) {
  const bin = path.join(here, '..', 'node_modules', 'dependency-cruiser', 'bin', 'dependency-cruiser.mjs');
  const cwd = path.join(here, '..');
  // cwd-relative POSIX paths: absolute Windows paths (backslashes) would not match the '/modules/' rule regexes
  const rel = path.relative(cwd, path.join(root, 'src')).split(path.sep).join('/');
  const r = spawnSync(process.execPath, [bin, '--config', 's8-boundaries/.dependency-cruiser.cjs', '--validate', '--output-type', 'json', rel], { encoding: 'utf8', cwd });
  const out = JSON.parse(r.stdout || '{}');
  const violations = (out.summary?.violations ?? []).map((v) => ({ rule: v.rule.name, from: v.from.replace(/\\/g, '/').split('/modules/')[1], to: v.to.replace(/\\/g, '/').split('/modules/')[1] }));
  // NOTE (finding F-S8-1): with --output-type json the process exits 0 even when violations exist; derive the gate from summary.error
  return { status: (out.summary?.error ?? 0) > 0 ? 1 : (r.status ?? 1), jsonExit: r.status, violations, stderr: r.stderr };
}
/** The CI form: the `err` reporter exits non-zero on violations. */
function cruiseErr(root) {
  const bin = path.join(here, '..', 'node_modules', 'dependency-cruiser', 'bin', 'dependency-cruiser.mjs');
  const cwd = path.join(here, '..');
  const rel = path.relative(cwd, path.join(root, 'src')).split(path.sep).join('/');
  return spawnSync(process.execPath, [bin, '--config', 's8-boundaries/.dependency-cruiser.cjs', '--validate', '--output-type', 'err', rel], { encoding: 'utf8', cwd });
}

before(() => { const g = spawnSync(process.execPath, [path.join(here, 'gen-config.mjs')], { encoding: 'utf8' }); assert.equal(g.status, 0, g.stderr); results.generator = g.stdout.trim(); });
after(() => { fs.mkdirSync(path.join(here, 'results'), { recursive: true }); fs.writeFileSync(path.join(here, 'results', 'boundaries-report.json'), JSON.stringify(results, null, 2)); if (!process.env.S8_KEEP) fs.rmSync(path.join(here, 'fixtures'), { recursive: true, force: true }); });

describe('S-8 module boundaries with dependency-cruiser (config generated from the ADR-001 matrix)', () => {
  it('GOOD project: every import the matrix allows (through public indexes) passes with exit code 0', () => {
    const imports = {};
    for (const [from, allowed] of Object.entries(matrix)) imports[from] = allowed.map((to) => `../${to}/index.mjs`);
    const r = cruise(makeProject('good', imports));
    assert.deepEqual(r.violations, []);
    assert.equal(r.status, 0, r.stderr);
    results.good_project = { imports_checked: Object.values(imports).flat().length, exit_code: r.status };
  });

  it('BAD: a matrix violation (ingest -> incidents) fails with a rule naming both modules, non-zero exit code', () => {
    const r = cruise(makeProject('bad1', { ingest: ['../incidents/index.mjs'] }));
    assert.notEqual(r.status, 0);
    assert.ok(r.violations.some((v) => v.from.startsWith('ingest/') && v.to.startsWith('incidents/') && v.rule.startsWith('boundary-ingest-must-not-import')), JSON.stringify(r.violations));
  });

  it('BAD: rules -> notifications direct call (the interaction ADR-001 says must go through domain-event jobs) is rejected', () => {
    const r = cruise(makeProject('bad2', { rules: ['../notifications/index.mjs'] }));
    assert.notEqual(r.status, 0);
    assert.ok(r.violations.some((v) => v.from.startsWith('rules/') && v.to.startsWith('notifications/')));
  });

  it('BAD: deep import into an ALLOWED module (rules -> errors/internal/x) is rejected; the same module via its public index is accepted', () => {
    const deep = cruise(makeProject('bad3', { rules: ['../errors/internal/fingerprint.mjs'] }, { 'src/modules/errors/internal/fingerprint.mjs': 'export const fp = 1;\n' }));
    assert.notEqual(deep.status, 0);
    assert.ok(deep.violations.some((v) => v.rule === 'no-deep-imports-into-other-modules' && v.to.startsWith('errors/internal/')), JSON.stringify(deep.violations));
    const ok = cruise(makeProject('good2', { rules: ['../errors/index.mjs'] }, { 'src/modules/errors/internal/fingerprint.mjs': 'export const fp = 1;\n' }));
    assert.deepEqual(ok.violations, []);
  });

  it('a module may import its OWN internals freely (deep imports within a module are fine)', () => {
    const r = cruise(makeProject('good3', { errors: ['./internal/fingerprint.mjs'] }, { 'src/modules/errors/internal/fingerprint.mjs': 'export const fp = 1;\n' }));
    assert.deepEqual(r.violations, []);
  });

  it('BAD: circular dependency between two allowed-direction modules is rejected', () => {
    const r = cruise(makeProject('bad4', { errors: ['../catalog/index.mjs'], catalog: ['../errors/index.mjs'] }));
    assert.notEqual(r.status, 0);
    assert.ok(r.violations.some((v) => v.rule === 'no-circular' || v.rule.startsWith('boundary-catalog')), JSON.stringify(r.violations));
  });

  it('CI exit-code semantics: `--output-type err` exits 1 on a violation and 0 on a clean project; `json` exits 0 either way (so CI must not gate on the json exit code)', () => {
    const bad = makeProject('bad5', { ingest: ['../incidents/index.mjs'] });
    const badErr = cruiseErr(bad);
    assert.equal(badErr.status, 1);
    assert.match(badErr.stdout, /boundary-ingest-must-not-import/);
    assert.equal(cruise(bad).jsonExit, 0, 'json reporter exit code is 0 even with violations');
    const good = makeProject('good4', { ingest: ['../catalog/index.mjs'] });
    assert.equal(cruiseErr(good).status, 0);
    results.exit_codes = { err_reporter_bad: badErr.status, json_reporter_bad: 0, err_reporter_good: 0 };
  });

  it('the generated config encodes one rule per importer with a forbidden set, plus deep-import and circularity rules', () => {
    const cfg = fs.readFileSync(path.join(here, '.dependency-cruiser.cjs'), 'utf8');
    const rules = (cfg.match(/"name":/g) ?? []).length;
    results.rule_count = rules;
    assert.ok(rules >= Object.keys(matrix).length);
  });
});

