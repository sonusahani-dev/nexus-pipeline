import { createHash } from 'node:crypto';
import type { Frame } from './envelope.js';

/**
 * Error fingerprint v1 (ARCHITECTURE.md section 8, validated in spike S-7 on a self-authored corpus; the real-error corpus
 * from the demo services remains a Phase 3 gate). Node.js (V8) stacks only, no source maps.
 * Changing ANY rule here requires a new fp_version: existing groups are never silently regrouped.
 */
export const FP_VERSION = 'v1';

export function normalizeFunction(fn: string | undefined): string {
  if (!fn) return '<anonymous>';
  let f = fn.trim();
  f = f.replace(/^async /, '').replace(/^new /, '');
  f = f.replace(/^(Object|Module|Function)\./, '');
  f = f.replace(/ \[as [^\]]*\]$/, '');
  if (f === '' || f === '<anonymous>' || f === '?') return '<anonymous>';
  return f.slice(0, 120);
}

/** Message template: dynamic values become placeholders. Used for the no-frames fallback, never when frames exist. */
export function normalizeMessage(msg: string): string {
  let s = String(msg ?? '');
  s = s.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>');
  s = s.replace(/\b([a-z][a-z0-9+.-]*:\/\/[^\s/?#]+)([^\s?#]*)(\?[^\s]*)?/gi, (_m, a: string, b: string) => `${a}${b}`);
  s = s.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>');
  s = s.replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, '<ts>');
  s = s.replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '<ip>');
  s = s.replace(/\b(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{1,4}\b/gi, '<ip>');
  s = s.replace(/"[^"]*"|'[^']*'/g, '<str>');
  s = s.replace(/\b[0-9a-f]{8,}\b/gi, '<hex>');
  s = s.replace(/\d+/g, '<n>');
  return s.replace(/\s+/g, ' ').trim().slice(0, 200);
}

export interface FingerprintInput {
  type: string;
  message: string;
  frames: readonly Frame[];
  fingerprintOverride?: readonly string[];
}
export interface FingerprintResult { fingerprint: string; fpVersion: string; canonical: string }

export function fingerprint(input: FingerprintInput): FingerprintResult {
  if (input.fingerprintOverride?.length) {
    const canonical = ['custom', ...input.fingerprintOverride].join('\n');
    return { fingerprint: createHash('sha256').update(canonical).digest('hex'), fpVersion: 'custom', canonical };
  }
  const lines: string[] = [FP_VERSION, input.type || 'Error'];
  const inApp = input.frames.filter((f) => f.in_app);
  const chosen = inApp.length ? inApp.slice(0, 5) : input.frames.slice(0, 3);
  if (chosen.length) for (const f of chosen) lines.push(`${f.filename ?? '<unknown>'}:${normalizeFunction(f.function)}`); // line/column numbers are excluded: they change with every edit
  else lines.push(normalizeMessage(input.message));
  const canonical = lines.join('\n');
  return { fingerprint: createHash('sha256').update(canonical).digest('hex'), fpVersion: FP_VERSION, canonical };
}

/** Where the error originates: the first in-app frame (or the first frame at all). */
export function culprit(frames: readonly Frame[]): string | undefined {
  const f = frames.find((x) => x.in_app) ?? frames[0];
  return f ? `${f.filename ?? '<unknown>'}:${normalizeFunction(f.function)}` : undefined;
}
