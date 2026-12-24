// S-7: evaluate fingerprint v1 against the real-error corpus. Gated cases must group perfectly; limitation cases
// are asserted to behave as DOCUMENTED (so the documentation cannot silently rot); judgment cases are reported.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseV8Stack, normalizeFunction, normalizeMessage, normalizePath, fingerprintV1 } from './fingerprint.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const corpus = JSON.parse(fs.readFileSync(path.join(here, 'corpus', 'corpus.json'), 'utf8'));
const evaluated = corpus.events.map((e) => {
  const frames = parseV8Stack(e.stack, { rootDir: e.rootDir ?? undefined });
  const fp = fingerprintV1({ type: e.type, message: e.message, frames, fingerprint: e.fingerprint });
  return { ...e, frames, fp: fp.fingerprint, canonical: fp.canonical };
});
const byGroup = (list) => Object.groupBy(list, (e) => e.group);

function pairwise(list) {
  let tp = 0, fp = 0, fn = 0, tn = 0;
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    const sameIdeal = list[i].group === list[j].group;
    const sameFp = list[i].fp === list[j].fp;
    if (sameIdeal && sameFp) tp++; else if (!sameIdeal && sameFp) fp++; else if (sameIdeal && !sameFp) fn++; else tn++;
  }
  return { tp, fp_over_merge_pairs: fp, fn_over_split_pairs: fn, tn, precision: +(tp / Math.max(1, tp + fp)).toFixed(4), recall: +(tp / Math.max(1, tp + fn)).toFixed(4) };
}

describe('S-7 parser and normalizers', () => {
  it('parses V8 frame formats: new, async, [as alias], bare location, file URL, Windows, POSIX, node: internals, pseudo frames', () => {
    const stack = [
      'Error: x',
      '    at new Foo (C:\\srv\\app\\src\\foo.js:1:2)',
      '    at async Bar.run [as go] (/srv/app/src/bar.js:3:4)',
      '    at file:///C:/srv/app/src/baz.mjs:5:6',
      '    at Object.<anonymous> (/srv/app/node_modules/lib/i.js:7:8)',
      '    at node:internal/main/run_main_module:36:49',
      '    at Array.map (<anonymous>)',
      '    at async Promise.any (index 0)',
    ].join('\n');
    const f = parseV8Stack(stack, { rootDir: 'C:\\srv\\app' });
    assert.equal(f.length, 7);
    // new Foo, Bar.run (POSIX path outside the Windows rootDir stays absolute but is still in_app), baz.mjs => in_app;
    // node_modules, node: internals, "(<anonymous>)" and "(index 0)" pseudo frames => not in_app
    assert.deepEqual(f.map((x) => x.in_app), [true, true, true, false, false, false, false]);
    assert.equal(f[0].filename, 'src/foo.js');
    assert.equal(f[2].filename, 'src/baz.mjs');
  });

  it('rootDir normalization: Windows, POSIX and file URL forms of the same file map to the same relative path', () => {
    assert.equal(normalizePath('C:\\srv\\app\\src\\a.js', 'C:\\srv\\app'), 'src/a.js');
    assert.equal(normalizePath('/srv/app/src/a.js', '/srv/app'), 'src/a.js');
    assert.equal(normalizePath('file:///C:/srv/app/src/a.js', 'C:/srv/app'), 'src/a.js');
    assert.equal(normalizePath('file:///C:/srv/app/src/a.js?v=2', 'C:\\srv\\app'), 'src/a.js');
  });

  it('function normalization strips async/new/Object./Module./[as x], maps empty to <anonymous>', () => {
    assert.equal(normalizeFunction('async Bar.run [as go]'), 'Bar.run');
    assert.equal(normalizeFunction('Module.handlePayment'), 'handlePayment');
    assert.equal(normalizeFunction('Object.<anonymous>'), '<anonymous>');
    assert.equal(normalizeFunction(undefined), '<anonymous>');
    assert.equal(normalizeFunction('new Foo'), 'Foo');
  });

  it('message template normalization (uuid, ts, ip, email, url query, quoted, hex, digits)', () => {
    assert.equal(normalizeMessage('Order 3f2504e0-4f89-41d3-9a0c-0305e82c3301 not found at 2026-11-17T00:30:00.000Z'), 'Order <uuid> not found at <ts>');
    assert.equal(normalizeMessage('connect ECONNREFUSED 127.0.0.1:5432'), 'connect ECONNREFUSED <ip>');
    assert.equal(normalizeMessage('bad mail bob@example.com'), 'bad mail <email>');
    assert.equal(normalizeMessage('GET https://api.x.com/v1/u?token=abc failed'), 'GET https://api.x.com/v<n>/u failed');
    assert.equal(normalizeMessage("Unexpected token 'x' in 12 bytes"), 'Unexpected token <str> in <n> bytes');
    assert.equal(normalizeMessage('id deadbeef12 gone'), 'id <hex> gone');
  });
});

describe('S-7 corpus evaluation (real Node errors)', () => {
  it('corpus size and composition', () => {
    assert.ok(corpus.events.length >= 60, `corpus has ${corpus.events.length} cases; ARCHITECTURE 8.4 requires >= 60`);
    assert.ok(corpus.events.filter((e) => e.kind === 'real').length >= 50);
  });

  it('GATED cases group exactly as labeled: no over-merge, no over-split', () => {
    const gated = evaluated.filter((e) => e.tier === 'gated');
    const problems = [];
    for (const [group, evs] of Object.entries(byGroup(gated))) {
      const fps = new Set(evs.map((e) => e.fp));
      if (fps.size !== 1) problems.push(`OVER-SPLIT ${group}: ${fps.size} fingerprints; canonicals:\n${[...new Set(evs.map((e) => e.canonical))].join('\n---\n')}`);
    }
    const seen = new Map();
    for (const e of gated) {
      if (seen.has(e.fp) && seen.get(e.fp) !== e.group) problems.push(`OVER-MERGE ${seen.get(e.fp)} + ${e.group}\n${e.canonical}`);
      seen.set(e.fp, seen.get(e.fp) ?? e.group);
    }
    assert.deepEqual(problems, [], problems.join('\n'));
  });

  it('LIMITATIONS behave as documented (documentation stays true)', () => {
    const by = (g) => evaluated.filter((e) => e.group === g && e.tier === 'limitation');
    const fpsOf = (g) => new Set(by(g).map((e) => e.fp));
    // L1: internals-only stacks from different callers merge
    const pay = fpsOf('ECONNREFUSED_PAYMENTS'); const inv = fpsOf('ECONNREFUSED_INVENTORY');
    assert.equal(pay.size, 1); assert.equal(inv.size, 1);
    assert.deepEqual([...pay], [...inv], 'L1: ECONNREFUSED from different callers share one fingerprint (over-merge)');
    // L2: two anonymous callbacks inside the same enclosing function merge
    assert.deepEqual([...fpsOf('TWOANON_1')], [...fpsOf('TWOANON_2')], 'L2: anonymous callbacks in one enclosing function merge');
    // L3: without rootDir the same error from two deployments splits (and does not match the rooted group)
    const noRoot = by('DB_TIMEOUT_PAYMENT');
    assert.equal(new Set(noRoot.map((e) => e.fp)).size, 2, 'L3: rootDir not configured => absolute paths differ => over-split');
    const rooted = new Set(evaluated.filter((e) => e.group === 'DB_TIMEOUT_PAYMENT' && e.tier === 'gated').map((e) => e.fp));
    assert.ok(noRoot.every((e) => !rooted.has(e.fp)));
    // L4: minified frames from different bugs with the same minified names merge
    assert.deepEqual([...fpsOf('MINIFIED_BUG_1')], [...fpsOf('MINIFIED_BUG_2')], 'L4: minified bundles are unsupported (over-merge)');
  });

  it('JUDGMENT cases are reported (caller sensitivity): top in-app frames include callers, so the same throw site via a different caller splits', () => {
    const gatedFp = (g) => new Set(evaluated.filter((e) => e.group === g && e.tier === 'gated').map((e) => e.fp));
    const judgment = evaluated.filter((e) => e.tier === 'judgment');
    const outcome = judgment.map((e) => ({ group: e.group, note: e.note, merged_with_gated_group: gatedFp(e.group).has(e.fp) }));
    assert.ok(judgment.length >= 3);
    assert.ok(outcome.every((o) => o.merged_with_gated_group === false), 'documented behavior: different caller => different group (v1 uses up to 5 in-app frames)');
  });

  it('NODE_MODULES / internals: top in-app frames exclude library frames; ENOENT paths and JSON.parse messages do not split groups', () => {
    const fps = (g) => new Set(evaluated.filter((e) => e.group === g).map((e) => e.fp)).size;
    assert.equal(fps('ENOENT_READCONFIG'), 1);
    assert.equal(fps('JSONPARSE'), 1);
    assert.equal(fps('LIB_VIA_USELIB'), 1);
    const lib = evaluated.find((e) => e.group === 'LIB_VIA_USELIB');
    assert.ok(!lib.canonical.includes('node_modules'), 'library frames excluded from canonical form when in-app frames exist');
  });

  it('custom fingerprint override groups across sites and never collides with automatic fingerprints', () => {
    const custom = evaluated.filter((e) => e.group === 'CARD_DECLINED_CUSTOM_FP');
    assert.equal(new Set(custom.map((e) => e.fp)).size, 1);
    assert.ok(!evaluated.some((e) => e.group !== 'CARD_DECLINED_CUSTOM_FP' && e.fp === custom[0].fp));
  });

  it('MUTATION CHECK: the corpus detects known-bad algorithm variants (so a pass is meaningful)', () => {
    const gated = evaluated.filter((e) => e.tier === 'gated');
    const splitCount = (canon) => {
      let splits = 0;
      for (const evs of Object.values(byGroup(gated))) splits += new Set(evs.map(canon)).size - 1;
      return splits;
    };
    const withLines = (e) => e.fingerprint ? e.canonical : e.frames.filter((f) => f.in_app).slice(0, 5).map((f) => `${f.filename}:${normalizeFunction(f.function)}:${f.lineno}`).join('|') || e.canonical;
    const withMessage = (e) => `${e.canonical}\n${e.message}`;
    const withAbsPaths = (e) => e.fingerprint ? e.canonical : parseV8Stack(e.stack, {}).filter((f) => f.in_app).slice(0, 5).map((f) => `${f.filename}:${normalizeFunction(f.function)}`).join('|') || e.canonical;
    assert.equal(splitCount((e) => e.canonical), 0);
    assert.ok(splitCount(withLines) > 0, 'including line numbers must over-split across deployments');
    assert.ok(splitCount(withMessage) > 0, 'including the raw message must over-split dynamic messages');
    assert.ok(splitCount(withAbsPaths) > 0, 'skipping rootDir normalization must over-split across deploy roots');
  });

  it('REPORT: pairwise accuracy overall and per tier (written to results/)', () => {
    const report = {
      node: corpus.node, platform: corpus.platform, events: evaluated.length,
      by_kind: Object.fromEntries(Object.entries(Object.groupBy(evaluated, (e) => e.kind)).map(([k, v]) => [k, v.length])),
      by_tier: Object.fromEntries(Object.entries(Object.groupBy(evaluated, (e) => e.tier)).map(([k, v]) => [k, v.length])),
      distinct_groups_labeled: new Set(evaluated.map((e) => e.group)).size,
      distinct_fingerprints: new Set(evaluated.map((e) => e.fp)).size,
      pairwise_gated_only: pairwise(evaluated.filter((e) => e.tier === 'gated')),
      pairwise_all_cases_vs_ideal_labels: pairwise(evaluated),
      pairwise_excluding_synthetic: pairwise(evaluated.filter((e) => e.kind === 'real')),
    };
    fs.mkdirSync(path.join(here, 'results'), { recursive: true });
    fs.writeFileSync(path.join(here, 'results', 'fingerprint-report.json'), JSON.stringify(report, null, 2));
    assert.equal(report.pairwise_gated_only.fp_over_merge_pairs, 0);
    assert.equal(report.pairwise_gated_only.fn_over_split_pairs, 0);
  });
});
