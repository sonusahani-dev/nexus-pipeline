// S-7 spike: V8 stack parser (SDK side, SDK-SPEC section 4) + fingerprint v1 (ARCHITECTURE section 8.2).
// Spike code: implements the documented algorithm as written so the corpus can measure it.
import crypto from 'node:crypto';

const FRAME_RE_PAREN = /^\s*at (?:(async) )?(?:(new) )?(.*?) \((.*)\)\s*$/; // at [async] [new] fn (location)
const FRAME_RE_BARE = /^\s*at (?:(async) )?(.*)\s*$/; // at [async] location

function splitLocation(loc) {
  // loc examples: file:///C:/x/y.mjs:10:5 | C:\x\y.cjs:10:5 | /app/x.js:1:2 | node:internal/foo:1:2 | <anonymous>
  const m = loc.match(/^(.*?):(\d+):(\d+)$/);
  if (m) return { file: m[1], lineno: Number(m[2]), colno: Number(m[3]) };
  return { file: loc, lineno: undefined, colno: undefined };
}

export function normalizePath(file, rootDir) {
  if (!file) return file;
  let f = file;
  if (f.startsWith('file://')) {
    f = f.replace(/^file:\/\/\/?/, '');
    try { f = decodeURIComponent(f); } catch { /* keep */ }
    if (/^[A-Za-z]:/.test(f) === false && !f.startsWith('/')) f = '/' + f; // posix file URL
  }
  f = f.replace(/\\/g, '/').replace(/\?.*$/, '');
  if (rootDir) {
    const r = rootDir.replace(/\\/g, '/').replace(/\/+$/, '');
    if (f.toLowerCase().startsWith(r.toLowerCase() + '/')) f = f.slice(r.length + 1);
  }
  return f;
}

export function parseV8Stack(stack, { rootDir } = {}) {
  if (typeof stack !== 'string' || !stack) return [];
  const frames = [];
  for (const line of stack.split('\n')) {
    if (!/^\s+at /.test(line)) continue;
    let fn;
    let loc;
    let m = line.match(FRAME_RE_PAREN);
    if (m) { fn = ((m[2] ? 'new ' : '') + m[3]).trim(); loc = m[4]; }
    else { m = line.match(FRAME_RE_BARE); if (!m) continue; fn = undefined; loc = m[2].trim(); }
    const isAsync = Boolean(m[1]);
    const { file, lineno, colno } = splitLocation(loc);
    const filename = normalizePath(file, rootDir);
    // Spike finding F-S7-2: pseudo/native frames such as "at async Promise.any (index 0)" or "(<anonymous>)" carry no
    // line:col; treating them as in_app would pollute fingerprints, so in_app additionally requires a line number.
    const in_app = Boolean(filename) && lineno !== undefined && !/(^|\/)node_modules\//.test(filename) && !filename.startsWith('node:') && filename !== '<anonymous>';
    frames.push({ function: isAsync && fn ? `async ${fn}` : fn, filename, lineno, colno, in_app });
    if (frames.length >= 50) break;
  }
  return frames;
}

export function normalizeFunction(fn) {
  if (!fn) return '<anonymous>';
  let f = fn.trim();
  f = f.replace(/^async /, '').replace(/^new /, '');
  f = f.replace(/^(Object|Module|Function)\./, '');
  f = f.replace(/ \[as [^\]]*\]$/, '');
  if (f === '' || f === '<anonymous>' || f === '?') return '<anonymous>';
  return f.slice(0, 120);
}

export function normalizeMessage(msg) {
  let s = String(msg ?? '');
  s = s.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>');
  s = s.replace(/\b([a-z][a-z0-9+.-]*:\/\/[^\s/?#]+)([^\s?#]*)(\?[^\s]*)?/gi, (_m, a, b) => `${a}${b}`);
  s = s.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>');
  s = s.replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, '<ts>');
  s = s.replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '<ip>');
  s = s.replace(/\b(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{1,4}\b/gi, '<ip>');
  s = s.replace(/"[^"]*"|'[^']*'/g, '<str>');
  s = s.replace(/\b[0-9a-f]{8,}\b/gi, '<hex>');
  s = s.replace(/\d+/g, '<n>');
  s = s.replace(/\s+/g, ' ').trim();
  return s.slice(0, 200);
}

/** event: { type, message, frames[], fingerprint?[] } -> { fingerprint, fp_version, canonical } */
export function fingerprintV1(event) {
  if (Array.isArray(event.fingerprint) && event.fingerprint.length) {
    const canonical = ['custom', ...event.fingerprint].join('\n');
    return { fingerprint: crypto.createHash('sha256').update(canonical).digest('hex'), fp_version: 'custom', canonical };
  }
  const lines = ['v1', event.type || 'Error'];
  const frames = event.frames ?? [];
  const inApp = frames.filter((f) => f.in_app);
  const chosen = inApp.length ? inApp.slice(0, 5) : frames.slice(0, 3);
  if (chosen.length) {
    for (const f of chosen) lines.push(`${f.filename ?? '<unknown>'}:${normalizeFunction(f.function)}`);
  } else {
    lines.push(normalizeMessage(event.message));
  }
  const canonical = lines.join('\n');
  return { fingerprint: crypto.createHash('sha256').update(canonical).digest('hex'), fp_version: 'v1', canonical };
}
