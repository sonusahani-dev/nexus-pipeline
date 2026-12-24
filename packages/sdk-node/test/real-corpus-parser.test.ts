// Parser stability on REAL stacks (task 3.5): the raw V8 stack strings captured from the demo services
// (packages/shared/test/fingerprint-corpus/events.ndjson, regenerate with `node tools/failure-lab-capture/capture.mjs`) go through
// parseV8Stack again and must equal the frames stored in the envelope the SDK built at capture time. Stored stacks are normalized to the
// fake root /repo (file:///repo/...), so they are parsed with rootDir '/repo'.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isInApp, parseV8Stack, type Frame } from '../src/index.js';

interface Rec { case_id: string; raw_stack: string | null; envelope: { payload: { stacktrace?: { frames: Frame[] } } } }
const records: Rec[] = readFileSync(new URL('../../shared/test/fingerprint-corpus/events.ndjson', import.meta.url), 'utf8')
  .trim().split('\n').map((l) => JSON.parse(l) as Rec);

describe('real-error corpus: SDK stack parser', () => {
  it('re-parsing the stored raw stack reproduces the stored envelope frames exactly (parser stability)', () => {
    expect(records.length).toBeGreaterThanOrEqual(60);
    for (const r of records) {
      const frames = parseV8Stack(r.raw_stack, { rootDir: '/repo' });
      expect(frames, r.case_id).toEqual(r.envelope.payload.stacktrace?.frames ?? []);
    }
  });

  it('in_app classification: demo code is in-app, node_modules and node: internals are not', () => {
    let demo = 0, modules = 0, internals = 0, pseudo = 0;
    for (const r of records) {
      for (const f of parseV8Stack(r.raw_stack, { rootDir: '/repo' })) {
        const file = f.filename ?? '';
        if (file.startsWith('tools/failure-lab-capture/')) { expect(f.in_app, `${r.case_id} ${file}`).toBe(true); expect(f.lineno).toBeTypeOf('number'); demo++; }
        else if (file.includes('node_modules/')) { expect(f.in_app, `${r.case_id} ${file}`).toBe(false); modules++; }
        else if (file.startsWith('node:')) { expect(f.in_app, `${r.case_id} ${file}`).toBe(false); internals++; }
        else if (file === '<anonymous>' || f.lineno === undefined) { expect(f.in_app, `${r.case_id} ${file}`).toBe(false); pseudo++; }
        else throw new Error(`${r.case_id}: unclassified frame ${file}`);
      }
    }
    console.log(`[parser] frames: demo(in_app)=${demo} node_modules=${modules} node:internals=${internals} pseudo=${pseudo}`);
    expect(demo).toBeGreaterThan(300);
    expect(modules).toBeGreaterThan(5); // pg / pg-pool frames from the raw driver errors
    expect(internals).toBeGreaterThan(50);
  });

  it('frame paths are normalized: no absolute drive or file:// path survives the parser', () => {
    for (const r of records) {
      for (const f of parseV8Stack(r.raw_stack, { rootDir: '/repo' })) {
        expect(f.filename, r.case_id).not.toMatch(/^[A-Za-z]:|^\/|^file:/);
        expect(f.filename, r.case_id).not.toContain(String.fromCharCode(92));
      }
    }
  });

  it('isInApp agrees with the stored flag for every stored frame', () => {
    for (const r of records) for (const f of r.envelope.payload.stacktrace?.frames ?? []) expect(isInApp(f.filename, f.lineno), r.case_id).toBe(f.in_app);
  });
});
