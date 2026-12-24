// Phase 3 gate (task 3.5, mandatory scenario 14): the REAL-ERROR corpus captured from the demo services
// (tools/failure-lab-capture, regenerate with `node tools/failure-lab-capture/capture.mjs`) runs through the SERVER path:
// normalizeException (envelope validation) then fingerprint() (fingerprint v1). Labels are hand-assigned by the implementer from the
// known root cause of each demo code path (S-7 style) and are reviewed by the owner or lead (review-checklist.md); they never
// come from NEXUS output. Events marked known_limitation are excluded from the 100 percent assertion and asserted explicitly instead,
// so a future fingerprint version that fixes one makes this test fail loudly and the label can be flipped.
import { readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { fingerprint, normalizeException } from '../src/index.js';

const dir = new URL('./fingerprint-corpus/', import.meta.url);
interface Rec { case_id: string; scenario: string; family: string; raw_stack: string | null; envelope: Record<string, unknown>; logs: { stream: string; text: string }[]; deployment: Record<string, unknown> }
interface Label { group: string; family: string; scenario: string; known_limitation?: true; limitation_kind?: 'over_merge' | 'over_split'; limitation_with_group?: string | null; limitation_note?: string }
const records: Rec[] = readFileSync(new URL('events.ndjson', dir), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Rec);
const labels = JSON.parse(readFileSync(new URL('labels.json', dir), 'utf8')) as { events: Record<string, Label>; groups: Record<string, unknown> };

const evaluated = records.map((r) => {
  const n = normalizeException(r.envelope);
  if (!n.ok) throw new Error(`${r.case_id}: server rejected the SDK envelope: ${n.rejection.message}`);
  const fp = fingerprint({ type: n.event.type, message: n.event.message, frames: n.event.frames, fingerprintOverride: n.event.fingerprintOverride });
  return { id: r.case_id, label: labels.events[r.case_id]!, fp: fp.fingerprint, canonical: fp.canonical };
});

const pairs = (list: typeof evaluated) => {
  let overMerge = 0, overSplit = 0, tp = 0;
  const problems: string[] = [];
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    const a = list[i]!, b = list[j]!;
    const sameLabel = a.label.group === b.label.group, sameFp = a.fp === b.fp;
    if (sameLabel && sameFp) tp++;
    else if (!sameLabel && sameFp) { overMerge++; problems.push(`OVER-MERGE ${a.id} (${a.label.group}) + ${b.id} (${b.label.group})`); }
    else if (sameLabel && !sameFp) { overSplit++; problems.push(`OVER-SPLIT ${a.id} + ${b.id} (${a.label.group})`); }
  }
  return { overMerge, overSplit, tp, problems };
};

describe('real-error corpus: structure', () => {
  it('has at least 60 events, 6 families and every event is labeled', () => {
    expect(records.length).toBeGreaterThanOrEqual(60);
    expect(new Set(records.map((r) => r.family)).size).toBeGreaterThanOrEqual(6);
    for (const r of records) expect(labels.events[r.case_id], r.case_id).toBeDefined();
    expect(Object.keys(labels.events)).toHaveLength(records.length);
    expect(new Set(records.map((r) => r.case_id)).size).toBe(records.length);
  });
  it('most events carry V8 frames; the frameless ones are the documented real runtime behavior (fetch failed, TimeoutError, AbortError, AggregateError)', () => {
    const frameless = records.filter((r) => !/\n\s+at /.test(r.raw_stack ?? '')).map((r) => r.case_id);
    console.log(`[corpus] frameless events=${frameless.length}: ${frameless.join(', ')}`);
    expect(frameless.length).toBeLessThan(records.length / 8);
    for (const id of frameless) expect(id).toMatch(/^(http-failures\.(fetch-|deadline-|shutdown-abort)|async-failures\.mirrors)/);
  });
  it('every event carries a real stack string, the SDK envelope, logs and deployment context', () => {
    for (const r of records) {
      expect(typeof r.raw_stack, r.case_id).toBe('string');
      expect(r.raw_stack!.length, r.case_id).toBeGreaterThan(0);
      expect(r.deployment.release, r.case_id).toBeTruthy();
      expect(r.logs.length, `${r.case_id} has no log lines`).toBeGreaterThan(0);
      expect((r.envelope.sdk as { name: string }).name).toBe('@nexus-monitor/node');
    }
  });
});

describe('real-error corpus: server fingerprint v1 vs hand-assigned labels', () => {
  const gated = evaluated.filter((e) => !e.label.known_limitation);
  const limited = evaluated.filter((e) => e.label.known_limitation);

  it('GATED cases: 100 percent agreement, no over-merge and no over-split (pairwise)', () => {
    const r = pairs(gated);
    const groups = new Set(gated.map((e) => e.label.group)).size;
    const fps = new Set(gated.map((e) => e.fp)).size;
    const allPairs = r.tp + r.overMerge + r.overSplit;
    console.log(`[corpus] gated events=${gated.length} labeled groups=${groups} distinct fingerprints=${fps} same-label pairs=${r.tp + r.overSplit} true-positive pairs=${r.tp} over-merge pairs=${r.overMerge} over-split pairs=${r.overSplit} `);
    console.log(`[corpus] all events=${evaluated.length} known-limitation events=${limited.length} total event pairs=${(evaluated.length * (evaluated.length - 1)) / 2} (gated relevant pairs ${allPairs})`);
    expect(r.problems).toEqual([]);
    expect(r.overMerge).toBe(0);
    expect(r.overSplit).toBe(0);
    expect(fps).toBe(groups);
  });

  it('ALL cases including known limitations: counts are printed and pinned', () => {
    const all = pairs(evaluated);
    console.log(`[corpus] ALL events: true-positive pairs=${all.tp} over-merge pairs=${all.overMerge} over-split pairs=${all.overSplit}`);
    for (const p of all.problems) console.log(`[corpus]   ${p}`);
    // every disagreement involves at least one event that is documented as a known limitation
    const limitedIds = new Set(limited.map((e) => e.id));
    for (const p of all.problems) expect([...p.matchAll(/[a-z0-9-]+\.[A-Za-z0-9._-]+/g)].some((m) => limitedIds.has(m[0])), `undocumented disagreement: ${p}`).toBe(true);
  });

  describe('documented known limitations (a fix of the algorithm flips these)', () => {
    for (const e of limited) {
      it(`${e.id}: ${e.label.limitation_kind}`, () => {
        expect(e.label.limitation_note).toBeTruthy();
        if (e.label.limitation_kind === 'over_merge') {
          const others = evaluated.filter((o) => o.id !== e.id && o.label.group !== e.label.group && o.fp === e.fp);
          expect(others.length, `expected ${e.id} to collide with a differently labeled group (known limitation)`).toBeGreaterThan(0);
          if (e.label.limitation_with_group) expect(others.some((o) => o.label.group === e.label.limitation_with_group)).toBe(true);
        } else {
          const others = evaluated.filter((o) => o.id !== e.id && o.label.group === e.label.group && o.fp !== e.fp);
          expect(others.length, `expected ${e.id} to split from its labeled group (known limitation)`).toBeGreaterThan(0);
        }
      });
    }
  });
});

describe('real-error corpus: fingerprint stays stable across the same root cause', () => {
  it('the dynamic parts of the messages differ inside a gated group while the fingerprint does not', () => {
    const byGroup = Object.groupBy(records.filter((r) => !labels.events[r.case_id]!.known_limitation), (r) => labels.events[r.case_id]!.group) as Record<string, Rec[]>;
    const varied = Object.values(byGroup).filter((rs) => new Set(rs.map((r) => (r.envelope.payload as { message: string }).message)).size > 1);
    expect(varied.length).toBeGreaterThanOrEqual(15); // many groups really group events with different messages
  });
});

// --- fixture hygiene: machine independence and no secrets ---------------------------------------------------------------------
describe('real-error corpus: fixtures are machine independent and free of secrets', () => {
  const files = ['events.ndjson', 'labels.json', 'review-checklist.md', ...readdirSync(new URL('scenarios/', dir)).map((f) => `scenarios/${f}`)];
  const texts = files.map((f) => ({ f, text: readFileSync(new URL(f, dir), 'utf8') }));
  const homeParts = (() => {
    const out = new Set<string>();
    try { out.add(os.userInfo().username); } catch { /* ignore */ }
    out.add(path.basename(os.homedir()));
    return [...out].filter((p) => p.length >= 3);
  })();

  it('contains no absolute path of this machine, home directory or user name', () => {
    const BS = String.fromCharCode(92);
    const drive = new RegExp(`(^|[^A-Za-z])[A-Za-z]:(${BS}${BS}|/(?!/))`);
    for (const { f, text } of texts) {
      expect(drive.test(text), `${f}: drive-letter absolute path`).toBe(false);
      expect(/\/Users\/|\/home\/|\/root\//.test(text) || text.includes(`${BS}Users${BS}`), `${f}: home directory`).toBe(false);
      expect(text.includes(os.homedir()) || text.includes(os.homedir().split(BS).join('/')), `${f}: this machine's home directory`).toBe(false);
      for (const part of homeParts) expect(text.toLowerCase().includes(part.toLowerCase()), `${f}: user/home name "${part.length > 0 ? '<redacted>' : ''}"`).toBe(false);
    }
  });

  it('stacks are relative to the repo root: every in-app frame of every event is under tools/failure-lab-capture/', () => {
    for (const r of records) {
      const frames = ((r.envelope.payload as { stacktrace?: { frames: { filename?: string; in_app: boolean }[] } }).stacktrace?.frames) ?? [];
      for (const fr of frames) {
        if (fr.in_app) expect(fr.filename, r.case_id).toMatch(/^tools\/failure-lab-capture\//);
        else expect(fr.filename, r.case_id).toMatch(/^(node:|node_modules\/|<anonymous>$|index [0-9]+$|tools\/failure-lab-capture\/)/);
      }
    }
  });

  it('contains no secret-looking string or connection password', () => {
    const passwords = (() => {
      const found: string[] = [];
      for (const file of ['.env.example', '.env']) {
        try {
          const txt = readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8');
          for (const m of txt.matchAll(/^[A-Z_]*(?:PASSWORD|SECRET|TOKEN|KEY)[A-Z_]*=(.+)$/gm)) if (m[1]!.trim().length >= 4) found.push(m[1]!.trim());
        } catch { /* file may not exist */ }
      }
      return found;
    })();
    const patterns: [string, RegExp][] = [
      ['connection string with credentials', /postgres(?:ql)?:\/\/[^\s"'/]*@/i],
      ['credential assignment', /(password|passwd|pwd|secret|api[_-]?key|authorization|bearer|private[_-]?key)\s*["']?\s*[:=]/i],
      ['dev password marker', /_dev_pw/],
      ['long token-like string', /[A-Za-z0-9+/_=]{40,}/],
      ['JWT', /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./],
      ['private key block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
    ];
    for (const { f, text } of texts) {
      for (const [name, re] of patterns) expect(re.test(text), `${f}: ${name}`).toBe(false);
      for (const pw of passwords) expect(text.includes(pw), `${f}: contains a configured secret value`).toBe(false);
    }
  });
});
