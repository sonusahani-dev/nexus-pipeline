// V8 stack parsing (SDK-SPEC section 4). Validated against real Node errors in spike S-7 and the shared corpus.
export interface Frame {
  function?: string;
  filename?: string;
  module?: string;
  lineno?: number;
  colno?: number;
  in_app: boolean;
}

const FRAME_PAREN = /^\s*at (?:(async) )?(?:(new) )?(.*?) \((.*)\)\s*$/;
const FRAME_BARE = /^\s*at (?:(async) )?(.*)\s*$/;
export const MAX_FRAMES = 50;

function splitLocation(loc: string): { file: string; lineno?: number; colno?: number } {
  const m = /^(.*?):(\d+):(\d+)$/.exec(loc);
  if (m) return { file: m[1]!, lineno: Number(m[2]), colno: Number(m[3]) };
  return { file: loc };
}

/** Relative POSIX-style path: strips file://, backslashes and query strings; relative to rootDir when it matches. */
export function normalizePath(file: string, rootDir?: string): string {
  let f = file;
  if (f.startsWith('file://')) {
    f = f.replace(/^file:\/\/\/?/, '');
    try { f = decodeURIComponent(f); } catch { /* keep as is */ }
    if (!/^[A-Za-z]:/.test(f) && !f.startsWith('/')) f = `/${f}`;
  }
  f = f.replace(/\\/g, '/').replace(/\?.*$/, '');
  if (rootDir) {
    const r = rootDir.replace(/\\/g, '/').replace(/\/+$/, '');
    if (f.toLowerCase().startsWith(`${r.toLowerCase()}/`)) f = f.slice(r.length + 1);
  }
  return f;
}

/**
 * `in_app` is false for node_modules, `node:` internals and pseudo-frames. Pseudo-frames such as
 * `at async Promise.any (index 0)` or `at Array.map (<anonymous>)` carry no line number, so a line number is REQUIRED
 * for in_app (spike S-7 finding F-S7-1; SDK-SPEC 4).
 */
export function isInApp(filename: string | undefined, lineno: number | undefined): boolean {
  if (!filename || lineno === undefined) return false;
  if (filename === '<anonymous>' || filename.startsWith('node:')) return false;
  return !/(^|\/)node_modules\//.test(filename);
}

/** Parses V8 `Error.stack` text into frames, innermost first (max 50). Unparseable lines are skipped. */
export function parseV8Stack(stack: unknown, opts: { rootDir?: string } = {}): Frame[] {
  if (typeof stack !== 'string' || !stack) return [];
  const frames: Frame[] = [];
  for (const line of stack.split('\n')) {
    if (!/^\s+at /.test(line)) continue;
    let fn: string | undefined;
    let loc: string;
    let isAsync: boolean;
    const paren = FRAME_PAREN.exec(line);
    if (paren) {
      fn = `${paren[2] ? 'new ' : ''}${paren[3]}`.trim();
      loc = paren[4]!;
      isAsync = Boolean(paren[1]);
    } else {
      const bare = FRAME_BARE.exec(line);
      if (!bare) continue;
      loc = bare[2]!.trim();
      isAsync = Boolean(bare[1]);
    }
    const { file, lineno, colno } = splitLocation(loc);
    const filename = normalizePath(file, opts.rootDir);
    const frame: Frame = { in_app: isInApp(filename, lineno), filename };
    if (fn) frame.function = isAsync ? `async ${fn}` : fn;
    if (lineno !== undefined) frame.lineno = lineno;
    if (colno !== undefined) frame.colno = colno;
    frames.push(frame);
    if (frames.length >= MAX_FRAMES) break;
  }
  return frames;
}
