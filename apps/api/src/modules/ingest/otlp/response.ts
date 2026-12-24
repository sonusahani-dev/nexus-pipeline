// OTLP/HTTP responses: ExportLogsServiceResponse / ExportMetricsServiceResponse in the request's encoding. Success is an empty message
// ({} in JSON); per-record rejections are HTTP 200 with partial_success (rejected_* count + error_message). Exporters only log a warning
// for partial success, so the message must be actionable.
export type Signal = 'logs' | 'metrics';
export interface PartialSuccess { rejected: number; messages: Array<{ count: number; message: string }> }

const MAX_MESSAGE_CHARS = 1000;
const MAX_DISTINCT = 5;

/** At most five distinct reasons with their counts, bounded in length. */
export function errorMessage(p: PartialSuccess): string {
  const parts = p.messages.slice(0, MAX_DISTINCT).map((m) => (m.count > 1 ? `${m.message} (${m.count} records)` : m.message));
  if (p.messages.length > MAX_DISTINCT) parts.push(`and ${p.messages.length - MAX_DISTINCT} more reasons`);
  const s = parts.join('; ');
  return s.length > MAX_MESSAGE_CHARS ? `${s.slice(0, MAX_MESSAGE_CHARS - 3)}...` : s;
}

function varint(n: number): Buffer {
  const out: number[] = [];
  let v = n;
  while (v >= 0x80) { out.push((v % 0x80) | 0x80); v = Math.floor(v / 0x80); }
  out.push(v);
  return Buffer.from(out);
}
const lenField = (field: number, payload: Buffer): Buffer => Buffer.concat([varint(field * 8 + 2), varint(payload.length), payload]);

/** Protobuf response body: field 1 partial_success { 1: rejected (int64 varint), 2: error_message }. Empty when nothing was rejected. */
export function encodeProtobufResponse(p: PartialSuccess | undefined): Buffer {
  if (!p || p.rejected === 0) return Buffer.alloc(0);
  const inner = Buffer.concat([Buffer.concat([varint(1 * 8 + 0), varint(p.rejected)]), lenField(2, Buffer.from(errorMessage(p), 'utf8'))]);
  return lenField(1, inner);
}

export function jsonResponse(signal: Signal, p: PartialSuccess | undefined): Record<string, unknown> {
  if (!p || p.rejected === 0) return {};
  return { partialSuccess: { [signal === 'logs' ? 'rejectedLogRecords' : 'rejectedDataPoints']: p.rejected, errorMessage: errorMessage(p) } };
}
