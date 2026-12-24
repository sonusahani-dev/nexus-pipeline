# OTLP protobuf decoder decision (task 3.3a, FD-10)

- **Status:** Decided, implemented and tested (19 November 2026). Alternative (a) chosen. `protobufjs` is **not installed** and nothing was added to any `package.json` or the lockfile.
- **Related:** ADR-005 section 3.2 (tier 1 OTLP), S-2 (`docs/technical-validation/S-2-OTLP-VALIDATION.md`), plan tasks 3.3 and 3.3a, section 2.4 FD-10, Part B B1.5 (OTLP bullet), mapping A-10.
- **Code:** `apps/api/src/modules/ingest/otlp/` (`wire.ts`, `decode.ts`, `json.ts`, `map.ts`, `response.ts`, `otlp.service.ts`, `otlp.controller.ts`), tests `apps/api/test/otlp*.test.ts`.

## 1. Question

Task 3.3a: how does the API decode `ExportLogsServiceRequest` and `ExportMetricsServiceRequest` (OTLP/HTTP protobuf) safely, given FD-10 (no `protobufjs` unless technically required, exact pin chosen at that time, only in the package that needs it, generation tooling dev-only)?

## 2. Alternatives evaluated (before any install)

| | (a) Hand-written bounded wire decoder for the exact subset | (b) `protobufjs` + decoders generated at build time from a pinned `opentelemetry-proto` | (c) OTLP/JSON only |
|---|---|---|---|
| New runtime dependency | none | `protobufjs` (runtime), `protobufjs-cli` or `pbjs` (dev) | none |
| Supply chain | none | a large transitive tree plus a generated 800 KB file (the S-2 vendored file is 825 KB) checked in or built | none |
| Covers the S-2 receiver test list | yes (see section 4, all cases executed) | yes in S-2 (27/27 with the vendored decoder) | cannot: the protobuf cases would not exist |
| Bounds under our control (depth, field count, string length, allocation) | by construction, in 150 lines | protobufjs has no depth, field-count or string limits; unbounded recursion on nested messages is a known class of problem, so wrappers or patches would be needed | native `JSON.parse` of at most 5 MiB, bounded by the existing caps |
| Truncated input | every length is validated against the remaining bytes of the current message; tested at every cut point | protobufjs throws `RangeError`/`Error: index out of range` of its own, mapped to 400 in the spike | n/a |
| Unknown fields | skipped by wire type | skipped | ignored |
| int64 | exact via `BigInt`, safe numbers or decimal strings | `Long`, converted with `{ longs: String }` | decimal strings or numbers, parsed with `BigInt` |
| Official exporters | works for the subset (proto3 wire format is stable) | works | the JS exporters default to protobuf in many setups, and `OTEL_EXPORTER_OTLP_PROTOCOL=http/json` is not the default for the Collector or Java/Python exporters |
| Maintenance | we own the field numbers of 5 messages (logs and metrics subset); changes in `opentelemetry-proto` are additive (new fields are skipped) | pin and regenerate on every proto release; generation tooling in the build | none |
| Compatibility risk | a mistake in a field number would be silent | none for the field numbers | proto customers cannot send |

Evidence that (a) is sufficient and safe:

1. The subset is small and frozen: `ExportLogsServiceRequest`, `ResourceLogs`, `ScopeLogs`, `LogRecord`, `ExportMetricsServiceRequest`, `ResourceMetrics`, `ScopeMetrics`, `Metric` (gauge, sum, histogram, exponential histogram, summary), `NumberDataPoint`, `Resource`, `InstrumentationScope`, `KeyValue`, `AnyValue`. OTLP v1 field numbers never change, only grow.
2. The only complex parts of protobuf wire format are varints, five wire types and length-delimited nesting. Groups (wire types 3 and 4) are deprecated and rejected; wire types 6 and 7 are invalid.
3. A decoder tied to the exact subset can also **count** histogram, exponential histogram and summary points without decoding them (needed for `rejectedDataPoints`), and can enforce NEXUS-specific bounds (1000 log records, 2000 data points, 100 resources, AnyValue depth 16, 128 attributes kept, 64 collection entries kept, strings cut at 64 KiB) that a generic generated decoder cannot.
4. The tests do not rely on the decoder agreeing with itself: an independent encoder written in the test (`apps/api/test/otlp-encoder.ts`) produces the bytes, and two messages are given as literal hex computed by hand from `logs.proto` and `metrics.proto`.

Why (b) was **not** required: no S-2 test case needs generated code, the needed bounds are easier to guarantee in a purpose-written reader, and the owner's condition for `protobufjs` ("only if technically required") is not met. For the record, the registry check made for this decision (`npm view protobufjs version time`, 19 November 2026): latest `8.8.1`, published 2026-10-11 (older than two weeks, so it would have qualified as a pin); `7.6.6` published 2026-08-27. Not installed.

Why (c) alone is insufficient: the standard OTLP/HTTP protobuf encoding is what most exporters and the Collector send by default; tier 1 must accept it. (c) is supported **in addition** (see section 3).

## 3. Decision

**(a) is chosen, and OTLP/JSON is supported too** (it is nearly free: `JSON.parse` of at most 5 MiB plus a converter into the same decoded shapes, `json.ts`). Both encodings feed one mapper (`map.ts`) and one response writer; the response uses the request's encoding (protobuf in, protobuf out; JSON in, JSON out).

- Content types: `application/x-protobuf` and `application/json`; anything else is `415`. `Content-Encoding`: `gzip` or identity, anything else `415` (existing `inflateBody`, 5 MiB decompressed cap, bomb guard).
- JSON rules: lowerCamelCase names (snake_case also accepted), hex trace and span ids, int64 as decimal strings or numbers, enums as numbers or names (severity, aggregation temporality), `bytesValue` dropped, unknown fields ignored, non-conforming shapes are `400`.
- Limits (`otlp/limits.ts`): 1000 log records, 2000 data points (histogram points count), 100 resources, 400000 protobuf fields per request (CPU bound), AnyValue depth 16, 128 attributes kept per element (the rest are skipped without allocation), 64 entries kept per array or kvlist, strings decoded from at most 64 KiB, keys at most 256 bytes. Exceeding a count limit is `413` with an actionable message ("lower the exporter batch size"); malformed or too deep input is `400`.
- Invalid UTF-8: decoded with replacement characters (U+FFFD), never an error; a bad byte in one log line must not drop its whole batch (exporters do not retry `400`).
- A hidden failure mode is rejected explicitly: a known field with the wrong wire type is malformed input (`400`), not silently skipped.
- Everything the decoders throw on bad input is `OtlpDecodeError` (400) or `OtlpLimitError` (413). Any other exception would be a bug and surfaces as 500; the fuzz tests assert it never happens.

## 4. S-2 receiver test list as the acceptance

All cases below are executed in the repository (real HTTP and PostgreSQL where marked HTTP; the decoder is also tested directly). Counts are in the evidence file `docs/phase3-evidence/3.3.md`.

| S-2 case | Where | Result |
|---|---|---|
| Truncated protobuf at EVERY cut point never throws an unhandled error or hangs | decoder unit test (all 272 prefixes of a rich logs message, all 222 of a metrics message) and HTTP test (every prefix of two requests, 200 or 400, never 500) | only the empty prefix and the whole message are well-formed (single top-level field); every other prefix is `OtlpDecodeError`/400; whole loops finish in milliseconds. A message with several top-level fields additionally decodes at the exact field boundaries (undetectable by design in protobuf) |
| Decompression bomb | HTTP | 50 MiB of zeros (under 1 MiB gzipped) is 413 and `Connection: close` |
| Oversize (compressed body, declared Content-Length) | HTTP | 413 before reading; connection closed; next request on the same keep-alive agent succeeds |
| Wrong content type / encoding | HTTP | 415 |
| Unknown fields | decoder + HTTP | skipped at every nesting level for all wire types (varint, fixed64, length-delimited, fixed32) |
| int64 as strings | decoder + HTTP | values beyond 2^53 are decimal strings (protobuf `int_value` and JSON `intValue`) |
| Huge counts | decoder + HTTP | 1001 records, 2001 data points, 101 resources, a flood of 400000+ tiny fields: 413 |
| Deep nesting | decoder + HTTP | 17 levels rejected; 4000 levels rejected without recursion problems; JSON nested 50000 levels rejected |
| Invalid UTF-8 | decoder + HTTP | replacement characters, accepted |
| Empty request | HTTP | 200, empty body (protobuf) or `{}` (JSON) |
| Bearer before decode | HTTP with a spy on `OtlpDecoder` | an unauthenticated (none, garbage, session cookie, tampered key) request with a garbage body never reaches the decoder; an oversized declared Content-Length without a key is 401, not 413 |
| Keep-alive / connection closing on early rejections | HTTP | `Connection: close` on 401, 413, 415, 400, 429, 503 |
| Fuzz | decoder | seeded generator: 4000 random inputs and 5000 mutations, splices, insertions, deletions and truncations of valid messages; only `OtlpDecodeError`, each decode under 250 ms; a 5 MiB adversarial buffer is cut by the field budget in under 2 s |

### Official exporter oracle

The S-2 spike vendors one protobufjs-generated file (`spikes/s2-otlp/vendor/otlp-proto-root.cjs`) whose runtime `protobufjs/minimal` is **not installed** in this workspace (the spike's `node_modules` is absent), and installing it is not allowed by this task. So no payload captured from the official OpenTelemetry JS exporters is used in the tests; the substitute is the independent test encoder plus two literal byte strings computed by hand from the `.proto` files. This is recorded as a gap (plan criterion "official-exporter payloads" for tasks 3.14 and 3.15 still needs real exporter captures, which can be added without any dependency in the repository by committing captured byte fixtures).

## 5. Consequences

- No dependency, no generation step, no vendored 800 KB file. FD-10 is satisfied by the "alternatives first" path; ADR-005 section 3.2 text that says decoders are generated with `pbjs` is superseded by this decision (an ADR-005 note is the lead's to add; this task does not edit ADRs or the plan).
- If a future OTLP feature needs more messages (traces, tier 2 histograms), extend `decode.ts` with the same helpers; re-evaluate (b) only if the subset grows beyond what is reasonable to hand-maintain, using this document's criteria.
- The decoded intermediate shape (`types.ts`) is the contract between decoders and the mapper; both protobuf and JSON produce it.
