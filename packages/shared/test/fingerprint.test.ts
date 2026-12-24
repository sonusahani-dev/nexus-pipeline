// Fingerprint v1 against the S-7 corpus (copied from spikes/s7-fingerprint: generated from REAL Node errors on Windows,
// plus 6 synthetic cases) run through the REAL SDK parser. CAVEAT: the corpus was authored by the implementer, so "gated 100%"
// means "does what was designed on anticipated cases". A corpus built from the demo services' real errors is a PHASE 3 GATE.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseV8Stack } from '@nexus-monitor/node';
import { culprit, fingerprint, normalizeFunction, normalizeMessage } from '../src/index.js';

interface CorpusEvent { id: string; group: string; tier: 'gated' | 'judgment' | 'limitation'; kind: 'real' | 'synthetic'; type: string; message: string; stack?: string; rootDir: string | null; fingerprint?: string[] }
const corpus = JSON.parse(readFileSync(new URL('./fixtures/fingerprint-corpus.json', import.meta.url), 'utf8')) as { events: CorpusEvent[] };
const evaluated = corpus.events.map((e) => {
  const frames = parseV8Stack(e.stack, { rootDir: e.rootDir ?? undefined });
  const fp = fingerprint({ type: e.type, message: e.message, frames, fingerprintOverride: e.fingerprint });
  return { ...e, frames, ...fp };
});
const byGroup = (list: typeof evaluated) => Object.groupBy(list, (e) => e.group) as Record<string, typeof evaluated>;

describe('normalizers', () => {
  it('function names', () => {
    expect(normalizeFunction('async Bar.run [as go]')).toBe('Bar.run');
    expect(normalizeFunction('Module.handlePayment')).toBe('handlePayment');
    expect(normalizeFunction('Object.<anonymous>')).toBe('<anonymous>');
    expect(normalizeFunction(undefined)).toBe('<anonymous>');
  });
  it('message templates', () => {
    expect(normalizeMessage('Order 3f2504e0-4f89-41d3-9a0c-0305e82c3301 not found at 2026-11-17T00:30:00.000Z')).toBe('Order <uuid> not found at <ts>');
    expect(normalizeMessage('connect ECONNREFUSED 127.0.0.1:5432')).toBe('connect ECONNREFUSED <ip>');
    expect(normalizeMessage("Unexpected token 'x' in 12 bytes")).toBe('Unexpected token <str> in <n> bytes');
  });
  it('culprit is the first in-app frame', () => {
    expect(culprit([{ in_app: false, filename: 'node:fs', function: 'x' }, { in_app: true, filename: 'src/a.ts', function: 'Module.go' }])).toBe('src/a.ts:go');
    expect(culprit([])).toBeUndefined();
  });
});

describe('S-7 corpus (real Node errors)', () => {
  it('has at least 60 cases, most of them real', () => {
    expect(corpus.events.length).toBeGreaterThanOrEqual(60);
    expect(corpus.events.filter((e) => e.kind === 'real').length).toBeGreaterThanOrEqual(50);
  });

  it('GATED cases group exactly as labeled: no over-merge, no over-split', () => {
    const gated = evaluated.filter((e) => e.tier === 'gated');
    const problems: string[] = [];
    for (const [group, evs] of Object.entries(byGroup(gated))) {
      const fps = new Set(evs.map((e) => e.fingerprint));
      if (fps.size !== 1) problems.push(`OVER-SPLIT ${group}: ${[...new Set(evs.map((e) => e.canonical))].join(' || ')}`);
    }
    const seen = new Map<string, string>();
    for (const e of gated) {
      if (seen.has(e.fingerprint) && seen.get(e.fingerprint) !== e.group) problems.push(`OVER-MERGE ${seen.get(e.fingerprint)} + ${e.group}`);
      if (!seen.has(e.fingerprint)) seen.set(e.fingerprint, e.group);
    }
    expect(problems).toEqual([]);
  });

  it('documented LIMITATIONS still hold (the documentation stays true): L1 internals-only stacks merge, L2 anonymous callbacks merge, L3 missing rootDir splits, L4 minified bundles merge', () => {
    const fpsOf = (g: string) => new Set(evaluated.filter((e) => e.group === g && e.tier === 'limitation').map((e) => e.fingerprint));
    expect([...fpsOf('ECONNREFUSED_PAYMENTS')]).toEqual([...fpsOf('ECONNREFUSED_INVENTORY')]);
    expect([...fpsOf('TWOANON_1')]).toEqual([...fpsOf('TWOANON_2')]);
    expect(fpsOf('DB_TIMEOUT_PAYMENT').size).toBe(2);
    expect([...fpsOf('MINIFIED_BUG_1')]).toEqual([...fpsOf('MINIFIED_BUG_2')]);
  });

  it('JUDGMENT: the same throw site reached from a different caller is a different group (up to 5 in-app frames are used)', () => {
    const gatedFps = (g: string) => new Set(evaluated.filter((e) => e.group === g && e.tier === 'gated').map((e) => e.fingerprint));
    for (const e of evaluated.filter((x) => x.tier === 'judgment')) expect(gatedFps(e.group).has(e.fingerprint)).toBe(false);
  });

  it('library frames are excluded when in-app frames exist; ENOENT paths and JSON.parse messages do not split groups', () => {
    for (const g of ['ENOENT_READCONFIG', 'JSONPARSE', 'LIB_VIA_USELIB']) expect(new Set(evaluated.filter((e) => e.group === g).map((e) => e.fingerprint)).size).toBe(1);
    expect(evaluated.find((e) => e.group === 'LIB_VIA_USELIB')!.canonical).not.toContain('node_modules');
  });

  it('explicit fingerprint override groups across sites and never collides with automatic fingerprints', () => {
    const custom = evaluated.filter((e) => e.group === 'CARD_DECLINED_CUSTOM_FP');
    expect(new Set(custom.map((e) => e.fingerprint)).size).toBe(1);
    expect(custom[0]!.fpVersion).toBe('custom');
    expect(evaluated.filter((e) => e.group !== 'CARD_DECLINED_CUSTOM_FP').some((e) => e.fingerprint === custom[0]!.fingerprint)).toBe(false);
  });

  it('MUTATION CHECK: line numbers, raw messages, or skipped rootDir normalization would over-split the gated set (so a pass is meaningful)', () => {
    const gated = evaluated.filter((e) => e.tier === 'gated');
    const splits = (canon: (e: (typeof gated)[number]) => string) => Object.values(byGroup(gated)).reduce((n, evs) => n + new Set(evs.map(canon)).size - 1, 0);
    expect(splits((e) => e.canonical)).toBe(0);
    expect(splits((e) => e.frames.filter((f) => f.in_app).slice(0, 5).map((f) => `${f.filename}:${normalizeFunction(f.function)}:${f.lineno}`).join('|') || e.canonical)).toBeGreaterThan(0);
    expect(splits((e) => `${e.canonical}\n${e.message}`)).toBeGreaterThan(0);
    expect(splits((e) => parseV8Stack(e.stack).filter((f) => f.in_app).slice(0, 5).map((f) => `${f.filename}:${normalizeFunction(f.function)}`).join('|') || e.canonical)).toBeGreaterThan(0);
  });
});
