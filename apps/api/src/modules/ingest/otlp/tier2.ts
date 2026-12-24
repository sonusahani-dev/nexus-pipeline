// OTLP Tier 2 helpers (Phase 6): Node.js stack parser, histogram count/sum mapping, and span/trace mapping.
import { deriveEventId, nsToIso } from './map.js';

export interface ParsedStackFrame {
  filename: string;
  function: string;
  lineno: number;
  colno?: number;
  in_app: boolean;
}

const FRAME_WITH_FN_RE = /^\s*at\s+(.+?)\s+\((.+):(\d+):(\d+)\)\s*$/;
const FRAME_ANON_RE = /^\s*at\s+(.+):(\d+):(\d+)\s*$/;

/**
 * Parses a Node.js Error.stack string into structured NEXUS StackFrame entries.
 * Marks `node_modules` and `node:` internal frames as `in_app: false`.
 */
export function parseNodeStack(stack: string): ParsedStackFrame[] {
  const frames: ParsedStackFrame[] = [];
  for (const line of String(stack ?? '').split(/\r?\n/)) {
    let fn = '<anonymous>';
    let filename = '';
    let lineno = 0;
    let colno: number | undefined;

    const mFn = FRAME_WITH_FN_RE.exec(line);
    if (mFn) {
      fn = mFn[1]!.trim();
      filename = mFn[2]!.trim();
      lineno = Number(mFn[3]);
      colno = Number(mFn[4]);
    } else {
      const mAnon = FRAME_ANON_RE.exec(line);
      if (!mAnon) continue;
      filename = mAnon[1]!.trim();
      lineno = Number(mAnon[2]);
      colno = Number(mAnon[3]);
    }

    if (!filename || !Number.isFinite(lineno) || lineno < 0) continue;
    const inApp = !filename.includes('node_modules') && !filename.startsWith('node:');
    frames.push({
      filename: filename.slice(0, 300),
      function: fn.slice(0, 200),
      lineno,
      ...(colno !== undefined && Number.isFinite(colno) ? { colno } : {}),
      in_app: inApp,
    });
  }
  return frames.slice(0, 50);
}

/**
 * Maps an OTLP histogram data point (count & sum) into delta sum metrics.
 */
export function mapHistogramCountSum(
  name: string,
  unit: string,
  point: { count?: number | string; sum?: number; timeUnixNano?: string | number | bigint },
  baseHead: Record<string, unknown>,
  requestKey: string,
  positionBase: number,
  receivedAt: Date,
): unknown[] {
  const out: unknown[] = [];
  const occurredAt =
    point.timeUnixNano !== undefined
      ? (nsToIso(BigInt(point.timeUnixNano)) ?? receivedAt.toISOString())
      : receivedAt.toISOString();

  const cnt = point.count !== undefined ? Number(point.count) : undefined;
  if (cnt !== undefined && Number.isFinite(cnt)) {
    out.push({
      ...baseHead,
      event_id: deriveEventId(requestKey, positionBase),
      occurred_at: occurredAt,
      event_type: 'metric',
      payload: { name: `${name}.count`.slice(0, 200), kind: 'sum_delta', value: cnt, unit: '1' },
    });
  }
  if (point.sum !== undefined && Number.isFinite(point.sum)) {
    out.push({
      ...baseHead,
      event_id: deriveEventId(requestKey, positionBase + 1),
      occurred_at: occurredAt,
      event_type: 'metric',
      payload: { name: `${name}.sum`.slice(0, 200), kind: 'sum_delta', value: point.sum, ...(unit ? { unit } : {}) },
    });
  }
  return out;
}

/**
 * Maps OTLP JSON resourceSpans into NEXUS log (span summary + trace_id/span_id) and exception events.
 */
export function mapOtlpSpans(
  resourceSpans: Array<Record<string, unknown>>,
  requestKey: string,
  receivedAt: Date,
): unknown[] {
  const events: unknown[] = [];
  let pos = 0;

  for (const rs of resourceSpans ?? []) {
    const resAttrs = ((rs.resource as Record<string, unknown> | undefined)?.attributes ?? []) as Array<{ key: string; value?: { stringValue?: string } }>;
    const svcName = resAttrs.find((a) => a.key === 'service.name')?.value?.stringValue;
    if (!svcName) continue;
    const svcVersion = resAttrs.find((a) => a.key === 'service.version')?.value?.stringValue;

    const scopeSpans = (rs.scopeSpans ?? []) as Array<Record<string, unknown>>;
    for (const ss of scopeSpans) {
      const spans = (ss.spans ?? []) as Array<Record<string, unknown>>;
      for (const sp of spans) {
        const startNs = sp.startTimeUnixNano ? BigInt(sp.startTimeUnixNano as string) : undefined;
        const endNs = sp.endTimeUnixNano ? BigInt(sp.endTimeUnixNano as string) : undefined;
        const durationMs = startNs !== undefined && endNs !== undefined && endNs >= startNs
          ? Number((endNs - startNs) / 1_000_000n)
          : 0;
        const occurredAt = nsToIso(endNs ?? startNs) ?? receivedAt.toISOString();
        const traceId = typeof sp.traceId === 'string' ? sp.traceId : undefined;
        const spanId = typeof sp.spanId === 'string' ? sp.spanId : undefined;
        const statusCode = (sp.status as Record<string, unknown> | undefined)?.code;
        const isError = statusCode === 2 || statusCode === 'STATUS_CODE_ERROR';

        events.push({
          schema_version: 1,
          event_id: deriveEventId(requestKey, pos++),
          occurred_at: occurredAt,
          service: { name: svcName, ...(svcVersion ? { version: svcVersion } : {}) },
          event_type: 'log',
          severity: isError ? 'error' : 'info',
          ...(traceId ? { trace_id: traceId } : {}),
          ...(spanId ? { span_id: spanId } : {}),
          attributes: { span_name: String(sp.name ?? 'span'), duration_ms: durationMs },
          payload: { message: `span ${String(sp.name ?? 'span')} (${durationMs}ms)`, logger: 'otlp.trace' },
        });

        const spanEvents = (sp.events ?? []) as Array<Record<string, unknown>>;
        for (const ev of spanEvents) {
          if (ev.name !== 'exception') continue;
          const attrs = (ev.attributes ?? []) as Array<{ key: string; value?: { stringValue?: string } }>;
          const exType = attrs.find((a) => a.key === 'exception.type')?.value?.stringValue ?? 'Error';
          const exMsg = attrs.find((a) => a.key === 'exception.message')?.value?.stringValue ?? 'Exception in span';
          const exStack = attrs.find((a) => a.key === 'exception.stacktrace')?.value?.stringValue ?? '';
          const frames = parseNodeStack(exStack);
          events.push({
            schema_version: 1,
            event_id: deriveEventId(requestKey, pos++),
            occurred_at: occurredAt,
            service: { name: svcName, ...(svcVersion ? { version: svcVersion } : {}) },
            event_type: 'exception',
            severity: 'error',
            ...(traceId ? { trace_id: traceId } : {}),
            ...(spanId ? { span_id: spanId } : {}),
            payload: {
              type: exType.slice(0, 200),
              message: exMsg.slice(0, 1000),
              handled: false,
              stacktrace: {
                frames: frames.length > 0 ? frames : [{ filename: 'unknown', function: String(sp.name ?? 'span'), lineno: 1, in_app: true }],
              },
            },
          });
        }
      }
    }
  }
  return events;
}
