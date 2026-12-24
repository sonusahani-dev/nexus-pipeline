import { describe, expect, it } from 'vitest';
import { mapHistogramCountSum, mapOtlpSpans, parseNodeStack } from '../tier2.js';

describe('Phase 6: OTLP Tier 2 (Node Stack Parser, Histograms, Spans)', () => {
  it('parses Node.js stacktraces and separates in_app vs node_modules/node: frames', () => {
    const stack = [
      "TypeError: Cannot read properties of undefined (reading 'plan')",
      '    at renderProfile (src/profile.js:64:11)',
      '    at Layer.handle [as handle_request] (node_modules/express/lib/router/layer.js:95:5)',
      '    at node:internal/process/task_queues:104:5',
    ].join('\n');

    const frames = parseNodeStack(stack);
    expect(frames.length).toBe(3);
    expect(frames[0]).toEqual({
      filename: 'src/profile.js',
      function: 'renderProfile',
      lineno: 64,
      colno: 11,
      in_app: true,
    });
    expect(frames[1]!.in_app).toBe(false);
    expect(frames[2]!.in_app).toBe(false);
  });

  it('maps OTLP histogram count and sum into delta sum metrics', () => {
    const events = mapHistogramCountSum(
      'http.server.duration',
      'ms',
      { count: 12, sum: 420.5, timeUnixNano: '1700000000000000000' },
      { schema_version: 1, service: { name: 'api' }, attributes: {} },
      'req-1',
      0,
      new Date(),
    ) as Array<{ payload: { name: string; kind: string; value: number } }>;

    expect(events.length).toBe(2);
    expect(events[0]!.payload).toEqual({ name: 'http.server.duration.count', kind: 'sum_delta', value: 12, unit: '1' });
    expect(events[1]!.payload).toEqual({ name: 'http.server.duration.sum', kind: 'sum_delta', value: 420.5, unit: 'ms' });
  });

  it('maps OTLP spans and embedded span exception events with trace_id and span_id', () => {
    const mapped = mapOtlpSpans(
      [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'checkout-api' } }] },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
                  spanId: '00f067aa0ba902b7',
                  name: 'POST /checkout',
                  startTimeUnixNano: '1700000000000000000',
                  endTimeUnixNano: '1700000000125000000',
                  status: { code: 2 },
                  events: [
                    {
                      name: 'exception',
                      attributes: [
                        { key: 'exception.type', value: { stringValue: 'TypeError' } },
                        { key: 'exception.message', value: { stringValue: 'null user' } },
                        { key: 'exception.stacktrace', value: { stringValue: 'TypeError: null\n    at charge (src/pay.ts:10:2)' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
      'req-span-1',
      new Date(),
    ) as Array<{ event_type: string; trace_id?: string; span_id?: string }>;

    expect(mapped.length).toBe(2);
    expect(mapped[0]!.event_type).toBe('log');
    expect(mapped[0]!.trace_id).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(mapped[1]!.event_type).toBe('exception');
    expect(mapped[1]!.span_id).toBe('00f067aa0ba902b7');
  });
});
