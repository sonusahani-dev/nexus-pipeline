# S-2: OTLP/HTTP Decoding and Canonical-Envelope Mapping Validation

**Status: PASS for tier 1 (logs; gauge and delta-sum metrics) in both encodings, with gzip.** Tier-2 items (spans, exception mapping, histograms, cumulative sums) and gRPC were not exercised.

## Objective

Validate OTLP/HTTP request decoding (protobuf and JSON) and mapping into the canonical NEXUS envelope (ADR-005, `SDK-SPEC`), including malformed payloads, unsupported fields and schema validation, using bytes produced by the **official OpenTelemetry exporters** rather than self-encoded data.

## Environment

Node v24.16.0. Official exporters: `@opentelemetry/exporter-logs-otlp-http` and `-proto` 0.301.2, `@opentelemetry/exporter-metrics-otlp-http` and `-proto` 0.301.2, `@opentelemetry/sdk-logs` 3.1.1, `@opentelemetry/sdk-metrics` 3.1.1, `@opentelemetry/resources` 3.1.1, `@opentelemetry/api` 1.10.0. Decoder: `protobufjs` 7.6.6 runtime plus **one vendored generated file** from `@opentelemetry/otlp-transformer@0.57.2` (static protobufjs code generated from the official protos, Apache-2.0). `zod` 4.6.7 for envelope validation. Code: `spikes/s2-otlp/`.

## Implementation approach

- **Decoder choice (finding):** the current `@opentelemetry/otlp-transformer` (0.301.2) exports **only request serializers and response decoders**, no request decoder. The `otlp-grpc-exporter-base@0.57.2` tarball contains no `.proto` files. The old `otlp-transformer@0.57.2` ships protobufjs-generated `ExportLogsServiceRequest.decode` / `ExportMetricsServiceRequest.decode` (and trace), which decoded payloads from the **newer** exporters correctly. For the real build, generate decoders from a **pinned copy of `opentelemetry-proto`** with `pbjs` rather than depending on an old package's internals.
- Receiver (`otlp.mjs`): `POST /api/v1/otlp/v1/{logs|metrics|traces}`; Bearer key check; Content-Length check; body read capped at 1 MiB; gzip with `maxOutputLength` 5 MiB; content-type negotiation; `Req.decode` -> `toObject({longs: String, bytes: String, enums: Number})`; mapping; per-record Zod validation; OTLP-style responses (HTTP 200 with `partialSuccess` for per-record rejections, same encoding as the request); applies the ADR-004 clock policy.
- Mapping (A-10): `service.name` -> service; `service.version` -> release unless `nexus.release`; `deployment.environment[.name]` ignored but mismatches counted; severity number -> debug/info/warn/error/fatal with `severityText` fallback; time -> `timeUnixNano`, then `observedTimeUnixNano`, then server time; trace/span ids hex (zero ids dropped); int64 beyond 2^53 kept as strings; arrays/kvlists JSON-encoded; bytes dropped; attribute/message/size bounds from `SDK-SPEC` 2.4; deterministic event ids `sha256(requestKey:position)` where `requestKey` = `Idempotency-Key` header or `sha256(body)`.

## Test cases and results (27 tests, 27/27 pass)

| Group | Case | Result |
|---|---|---|
| Official exporters | Logs, **protobuf** exporter: severity, trace/span ids, int/double/bool/array attributes, string/kvlist/empty bodies, service/release | pass |
| | Logs, **JSON** exporter: envelopes identical to protobuf (modulo ids/timestamps) | pass |
| | **gzip** compression on both encodings | pass |
| | Metrics (protobuf and JSON) with **DELTA**: gauge `0.97` and delta counter `8` accepted; histogram and cumulative up-down counter rejected with `partialSuccess`; exporters logged **warnings only** (no error, no retry storm) | pass (x2) |
| | Metrics with **CUMULATIVE**: only the gauge accepted; counters and histogram rejected; message names `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta` | pass (x2) |
| Hostile input | no/invalid key -> 401 before decoding | pass |
| | wrong content-type / encoding -> 415; wrong method -> 405; unknown path -> 404 | pass |
| | garbage bytes, invalid JSON, JSON of the wrong shape -> 400, never 500 | pass |
| | **Truncated protobuf** at 12 cut points: **12/12 rejected with 400** | pass |
| | Invalid gzip -> 400; **decompression bomb** (50 MiB of zeros, 50,988 bytes on the wire) -> 413; 1.5 MiB body -> 413 | pass |
| Compatibility | unknown protobuf field and unknown JSON fields ignored | pass |
| | empty request valid (200); traces endpoint returns 200 `partialSuccess.rejectedSpans = 2` | pass |
| | protobuf in -> protobuf out; `X-Nexus-Server-Time` present | pass |
| Mapping edges (crafted) | timestamp fallbacks and nanosecond precision; timestamp as a JSON number; zero/uppercase/short ids; severity boundaries 1,4,5,8,9,12,13,16,17,20,21,24 and out-of-range; attribute rules (int64 > 2^53 as string, truncation flags); message > 8 KiB; non-string bodies; unknown_service, `nexus.release`, environment mismatch counter; per-record schema rejection (oversized event, 300-char service name); deterministic ids; clock policy (clamp, reject > 24 h, late flag) | pass (10) |
| Performance | 1,000-record request, median of 30 runs, decode + map + Zod: protobuf **34-36 ms**, JSON **29-30 ms** (two runs: 35.8/29.1 and 34.2/30.4); wire size protobuf 181,964 B (gzip 3,505-3,575 B) vs JSON 411,109 B | measured |

### Findings

1. **F-S2-1:** OTLP request decoding is not available in the current official transformer package; a generated-protos decoder is required (see approach).
2. **F-S2-2 (receiver bug found and fixed):** after an early `413` on an oversized upload the keep-alive connection was reused and the next request got `ECONNRESET`. Fix: reject on `Content-Length` **before** reading and send `Connection: close` on early 4xx. Production must do the same (and the load balancer path should be checked).
3. **F-S2-3:** `SimpleLogRecordProcessor` sends one request per record (the test merged 4 requests); batching processors should be used in real exporter configs. Exporters treat `partialSuccess` as a warning, so the **rejection message is the only feedback customers see**: keep it actionable.
4. **F-S2-4:** int64 values arrive as strings in JSON and as `Long` in protobuf; precision loss must be avoided explicitly (done with strings; epoch-nanosecond timestamps exceed 2^53).
5. Throughput on one core (about 28-34 thousand records/s including validation) is far above the 200 events/s target; decode is not a bottleneck.

## Limitations

- **Not tested:** spans/traces decoding beyond counting, exception mapping from span events or log `exception.*` attributes (tier 2), exponential histograms, histogram count/sum handling, cumulative-to-delta conversion, gRPC, the OpenTelemetry Collector as a sender, other languages' exporters, exporter retry behavior on `429`/`Retry-After`, `BatchLogRecordProcessor`.
- Only CUMULATIVE was tested explicitly; the exporters' **default** temporality was not tested by omission.
- The vendored decoder predates newer proto fields (for example log `event_name`); unknown fields are skipped, but their content is ignored. Mapping against newer semantic conventions was not reviewed.
- Single process, loopback; no TLS; no reverse proxy.

## ADR and open-decision impact

| Item | Impact |
|---|---|
| **ADR-005 3.2** | Tier-1 OTLP is validated. Amend: decoders generated from a pinned `opentelemetry-proto`; receiver rejects on `Content-Length` and closes the connection on early errors; per-record rejections via `partialSuccess` with actionable messages; int64 as strings. |
| ADR-004 3.5 | Confirmed: deriving the request key from the body hash gives identical event ids for identical retries. |
| ADR-004 3.7 | Clock policy implemented and tested at the mapping boundary. |
| **S-2** | **Resolved (pass, tier 1).** Tier 2 stays for Phase 6 verification. |

## Reproduce

```bash
cd spikes && npm run test:s2
```
