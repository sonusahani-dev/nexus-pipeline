// Log query DSL parser (plan B1.3, ARCHITECTURE 12). Pure: string in, AST out. The AST is compiled to parameterized SQL by query-compiler.ts.
// FD-4 gate: text terms (a bare word or a "phrase") PARSE but are reported in `textTerms`; the service rejects them (text_search_unavailable)
// until the S-4 decision exists. Nothing here builds SQL.

export const LEVELS = ['debug', 'info', 'warn', 'error', 'fatal'] as const;
export type Level = (typeof LEVELS)[number];

export const DSL_LIMITS = { maxChars: 512, maxTerms: 8, maxAttrTerms: 3, maxValueChars: 256, attrKey: /^[A-Za-z0-9_.-]{1,64}$/ } as const;

export type FieldName = 'service' | 'level' | 'release' | 'trace_id' | 'span_id' | 'logger' | 'attr';
export interface FieldTerm { field: FieldName; /** attribute key for `attr.<key>` */ key?: string; negated: boolean; values: string[]; position: number }
export interface ParsedQuery { terms: FieldTerm[]; textTerms: { position: number; text: string }[] }

export class QueryParseError extends Error {
  constructor(readonly position: number, message: string) { super(message); this.name = 'QueryParseError'; }
}

const SIMPLE_FIELDS = new Set(['service', 'level', 'release', 'trace_id', 'span_id', 'logger']);
const isWs = (c: string) => c === ' ' || c === '\t' || c === '\n' || c === '\r';
const clip = (s: string) => (s.length > 40 ? `${s.slice(0, 40)}...` : s);

function levelsFrom(raw: string, pos: number): string[] {
  const v = raw.toLowerCase();
  if (v.startsWith('>=')) {
    const i = (LEVELS as readonly string[]).indexOf(v.slice(2));
    if (i < 0) throw new QueryParseError(pos, `level must be one of ${LEVELS.join(', ')} after >=`);
    return LEVELS.slice(i) as unknown as string[];
  }
  const out: string[] = [];
  for (const p of v.split(',')) {
    if (!(LEVELS as readonly string[]).includes(p)) throw new QueryParseError(pos, `unknown level; use ${LEVELS.join(', ')}, a comma list, or >=warn`);
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

export function parseQuery(q: string): ParsedQuery {
  if (q.length > DSL_LIMITS.maxChars) throw new QueryParseError(DSL_LIMITS.maxChars, `query is longer than ${DSL_LIMITS.maxChars} characters`);
  for (let k = 0; k < q.length; k++) {
    const c = q.charCodeAt(k);
    if ((c < 0x20 && !isWs(q[k]!)) || c === 0x7f) throw new QueryParseError(k, 'control characters are not allowed');
  }
  const terms: FieldTerm[] = [];
  const textTerms: ParsedQuery['textTerms'] = [];
  let attrCount = 0;
  let count = 0;
  let i = 0;
  const n = q.length;
  while (i < n) {
    while (i < n && isWs(q[i]!)) i++;
    if (i >= n) break;
    const start = i;
    if (++count > DSL_LIMITS.maxTerms) throw new QueryParseError(start, `at most ${DSL_LIMITS.maxTerms} terms are allowed`);
    let negated = false;
    if (q[i] === '-') {
      negated = true; i++;
      if (i >= n || isWs(q[i]!)) throw new QueryParseError(start, "a '-' must be followed by a field term");
    }
    if (q[i] === '"') {
      if (negated) throw new QueryParseError(start, 'negation applies to field terms only');
      const r = readQuoted(q, i);
      textTerms.push({ position: start, text: r.value });
      i = r.end;
      continue;
    }
    let j = i;
    while (j < n && q[j] !== ':' && !isWs(q[j]!)) j++;
    if (j >= n || q[j] !== ':') {
      if (negated) throw new QueryParseError(start, 'negation applies to field terms only');
      textTerms.push({ position: start, text: q.slice(i, j) });
      i = j;
      continue;
    }
    const name = q.slice(i, j);
    let field: FieldName;
    let key: string | undefined;
    if (SIMPLE_FIELDS.has(name)) field = name as FieldName;
    else if (name.startsWith('attr.')) {
      key = name.slice(5);
      if (!DSL_LIMITS.attrKey.test(key)) throw new QueryParseError(start, 'attribute key must match [A-Za-z0-9_.-] and be 1 to 64 characters');
      if (++attrCount > DSL_LIMITS.maxAttrTerms) throw new QueryParseError(start, `at most ${DSL_LIMITS.maxAttrTerms} attr.* terms are allowed`);
      field = 'attr';
    } else throw new QueryParseError(start, `unknown field '${clip(name)}'; allowed: service, level, release, trace_id, span_id, logger, attr.<key>`);
    i = j + 1;
    const valuePos = i;
    let value: string;
    if (q[i] === '"') {
      const r = readQuoted(q, i);
      value = r.value; i = r.end;
      if (i < n && !isWs(q[i]!)) throw new QueryParseError(i, 'expected whitespace after the closing quote');
    } else {
      let k = i;
      while (k < n && !isWs(q[k]!)) { if (q[k] === '"') throw new QueryParseError(k, 'unexpected quote; quote the whole value'); k++; }
      value = q.slice(i, k);
      i = k;
    }
    if (value.length === 0) throw new QueryParseError(valuePos, `field '${clip(name)}' needs a value`);
    if (value.length > DSL_LIMITS.maxValueChars) throw new QueryParseError(valuePos, `value is longer than ${DSL_LIMITS.maxValueChars} characters`);
    const values = field === 'level' ? levelsFrom(value, valuePos) : [value];
    terms.push({ field, ...(key !== undefined ? { key } : {}), negated, values, position: start });
  }
  return { terms, textTerms };
}

function readQuoted(q: string, at: number): { value: string; end: number } {
  let out = '';
  let i = at + 1;
  while (i < q.length) {
    const c = q[i]!;
    if (c === '\\' && i + 1 < q.length && (q[i + 1] === '"' || q[i + 1] === '\\')) { out += q[i + 1]; i += 2; continue; }
    if (c === '"') return { value: out, end: i + 1 };
    out += c;
    i++;
  }
  throw new QueryParseError(at, 'unterminated quote');
}

/** Order-independent canonical form of the filter set (bound into the pagination cursor). */
export function canonicalQuery(p: ParsedQuery): string {
  return p.terms.map((t) => JSON.stringify([t.negated, t.field, t.key ?? null, t.values])).sort().join('\n');
}
