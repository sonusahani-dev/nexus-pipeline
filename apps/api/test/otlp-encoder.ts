// Test-only OTLP protobuf ENCODER, written independently of the production decoder (so the decoder is not only tested against itself).
// Field numbers are from opentelemetry-proto v1.x (logs.proto, metrics.proto, common.proto, resource.proto).

export const varint = (n: number | bigint): Buffer => {
  let v = BigInt.asUintN(64, BigInt(n));
  const out: number[] = [];
  while (v >= 0x80n) { out.push(Number(v & 0x7fn) | 0x80); v >>= 7n; }
  out.push(Number(v));
  return Buffer.from(out);
};
const tag = (f: number, wt: number) => varint(f * 8 + wt);
export const vi = (f: number, n: number | bigint) => Buffer.concat([tag(f, 0), varint(n)]);
export const fx64 = (f: number, n: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt.asUintN(64, n)); return Buffer.concat([tag(f, 1), b]); };
export const fx32 = (f: number, n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return Buffer.concat([tag(f, 5), b]); };
export const dbl = (f: number, n: number) => { const b = Buffer.alloc(8); b.writeDoubleLE(n); return Buffer.concat([tag(f, 1), b]); };
export const ld = (f: number, payload: Buffer | string) => { const p = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload; return Buffer.concat([tag(f, 2), varint(p.length), p]); };
export const cat = (...parts: Buffer[]) => Buffer.concat(parts);

// AnyValue
export const aStr = (s: string | Buffer) => ld(1, s);
export const aBool = (b: boolean) => vi(2, b ? 1 : 0);
export const aInt = (n: number | bigint) => vi(3, n);
export const aDbl = (n: number) => dbl(4, n);
export const aArr = (...vals: Buffer[]) => ld(5, cat(...vals.map((v) => ld(1, v))));
export const aKv = (...kvs: Buffer[]) => ld(6, cat(...kvs.map((kv) => ld(1, kv))));
export const aBytes = (b: Buffer) => ld(7, b);
/** KeyValue message body (wrap with ld(fieldNo, ...) to attach as an attribute). */
export const kv = (key: string, value: Buffer) => cat(ld(1, key), ld(2, value));
const attrs = (field: number, list: Array<[string, Buffer]>) => cat(...list.map(([k, v]) => ld(field, kv(k, v))));

export const resource = (list: Array<[string, Buffer]>) => ld(1, attrs(1, list));

export interface LogSpec {
  timeNs?: bigint; observedNs?: bigint; sev?: number; sevText?: string; body?: Buffer; attrs?: Array<[string, Buffer]>;
  traceId?: Buffer; spanId?: Buffer; extra?: Buffer;
}
export const logRecord = (s: LogSpec): Buffer => cat(
  s.timeNs !== undefined ? fx64(1, s.timeNs) : Buffer.alloc(0),
  s.sev !== undefined ? vi(2, s.sev) : Buffer.alloc(0),
  s.sevText !== undefined ? ld(3, s.sevText) : Buffer.alloc(0),
  s.body ? ld(5, s.body) : Buffer.alloc(0),
  attrs(6, s.attrs ?? []),
  s.traceId ? ld(9, s.traceId) : Buffer.alloc(0),
  s.spanId ? ld(10, s.spanId) : Buffer.alloc(0),
  s.observedNs !== undefined ? fx64(11, s.observedNs) : Buffer.alloc(0),
  s.extra ?? Buffer.alloc(0),
);
export const scopeLogs = (scopeName: string | undefined, records: Buffer[]) => cat(scopeName !== undefined ? ld(1, ld(1, scopeName)) : Buffer.alloc(0), ...records.map((r) => ld(2, r)));
export const resourceLogs = (res: Array<[string, Buffer]>, scopes: Buffer[]) => cat(resource(res), ...scopes.map((s) => ld(2, s)));
export const logsRequest = (...rls: Buffer[]) => cat(...rls.map((r) => ld(1, r)));

export interface PointSpec { timeNs?: bigint; asDouble?: number; asInt?: bigint; attrs?: Array<[string, Buffer]>; flags?: number; extra?: Buffer }
export const numberPoint = (s: PointSpec): Buffer => cat(
  fx64(2, 1n), // start_time_unix_nano
  s.timeNs !== undefined ? fx64(3, s.timeNs) : Buffer.alloc(0),
  s.asDouble !== undefined ? dbl(4, s.asDouble) : Buffer.alloc(0),
  s.asInt !== undefined ? fx64(6, s.asInt) : Buffer.alloc(0),
  attrs(7, s.attrs ?? []),
  s.flags !== undefined ? vi(8, s.flags) : Buffer.alloc(0),
  s.extra ?? Buffer.alloc(0),
);
export const gauge = (points: Buffer[]) => ld(5, cat(...points.map((p) => ld(1, p))));
export const sum = (points: Buffer[], temporality: number, monotonic = true) => ld(7, cat(...points.map((p) => ld(1, p)), vi(2, temporality), vi(3, monotonic ? 1 : 0)));
/** Histogram / exponential histogram / summary with opaque data points (`n` of them, each a few arbitrary bytes). */
export const histogram = (n: number, temporality = 1) => ld(9, cat(...Array.from({ length: n }, (_, i) => ld(1, cat(fx64(3, 5n), vi(4, i + 1)))), vi(2, temporality)));
export const expHistogram = (n: number, temporality = 1) => ld(10, cat(...Array.from({ length: n }, () => ld(1, cat(fx64(3, 5n), vi(3, 2)))), vi(2, temporality)));
export const summary = (n: number) => ld(11, cat(...Array.from({ length: n }, () => ld(1, cat(fx64(3, 5n), vi(4, 3))))));
export const metric = (name: string, unit: string | undefined, data: Buffer) => cat(ld(1, name), unit !== undefined ? ld(3, unit) : Buffer.alloc(0), data);
export const scopeMetrics = (metrics: Buffer[]) => cat(...metrics.map((m) => ld(2, m)));
export const resourceMetrics = (res: Array<[string, Buffer]>, scopes: Buffer[]) => cat(resource(res), ...scopes.map((s) => ld(2, s)));
export const metricsRequest = (...rms: Buffer[]) => cat(...rms.map((r) => ld(1, r)));

/** Seeded PRNG (mulberry32) for the fuzz tests. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** Minimal reader for ExportXServiceResponse bodies: returns { rejected, message } of partial_success (field 1). */
export function readPartialSuccess(body: Buffer): { rejected: number; message: string } | undefined {
  if (body.length === 0) return undefined;
  let pos = 0;
  const rv = () => { let r = 0; let m = 1; for (;;) { const b = body[pos++]!; r += (b & 0x7f) * m; if (b < 0x80) return r; m *= 128; } };
  if (rv() !== 1 * 8 + 2) throw new Error('unexpected response tag');
  const len = rv();
  const end = pos + len;
  const out = { rejected: 0, message: '' };
  while (pos < end) {
    const t = rv();
    if (t === 8) out.rejected = rv();
    else if (t === 18) { const l = rv(); out.message = body.toString('utf8', pos, pos + l); pos += l; } else throw new Error(`unexpected tag ${t}`);
  }
  return out;
}

export const NS = (ms: number) => BigInt(ms) * 1_000_000n;
