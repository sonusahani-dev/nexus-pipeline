# ADR-005: Telemetry Intake (OTLP/HTTP), Event Envelope, and Thin Node SDK

- **Status:** Approved baseline (owner, 17 November 2026). **Amended 17 November 2026 after technical validation** (S-2 tier 1 passed 27/27; S-7 passed at spike level 12/12). Still pending: **OTLP tier 2** (spans, exception mapping, histograms, cumulative sums), gRPC, Collector as a sender, exporter behavior on `429`/`Retry-After`; the **real-error fingerprint corpus from the demo services is a Phase 3 gate** (the spike corpus was self-authored); the 5-frame fingerprint depth is unvalidated; TypeScript-compiled, bundled and POSIX stacks are untested.
- **Date:** 17 November 2026
- **Related:** ADR-004, ADR-006, `SDK-SPEC.md`, `DATABASE.md`
- **Resolves review items:** #4 (Node-only grouping scope), #7 (OTLP scope and SDK responsibilities), #9 (canonical envelope and typed payloads)

## 1. Context and problem

The PRD listed both OpenTelemetry and a custom SDK without saying how they relate, defined `events`, `logs` and `traces` tables with overlapping meaning, and showed an ingest payload with an untrusted `project_id`. Supporting "every telemetry protocol" is explicitly out of scope. We need a small, precise intake surface that demonstrates real standards support, keeps the data model coherent, and is achievable by one developer.

## 2. Alternatives considered

| Option | Verdict |
|---|---|
| Custom protocol and SDK only | Rejected. Ignores the standard customers already use; weak credibility. |
| OpenTelemetry only (no SDK) | Rejected. OTel's exception handling is span events and log attributes with unparsed stack strings; error grouping needs structured frames. Also no deployment events. |
| Be Sentry-protocol compatible (reuse Sentry SDKs) | Considered seriously: mature SDKs for free. Rejected because the project goal is to demonstrate its own pipeline and SDK, and protocol fidelity work would dominate scope. |
| **OTLP/HTTP receiver for logs and metrics (tier 1), plus a thin Node SDK for exceptions, logs, gauge/delta-counter metrics and deployments** | **Chosen.** |

## 3. Decision

### 3.1 Canonical event envelope

All telemetry, whether from the SDK or mapped from OTLP, becomes an **envelope** with a typed payload. Full field definitions are in `SDK-SPEC.md` (wire) and `DATABASE.md` (storage). Summary:

- **Client-supplied:** `schema_version`, `event_id`, `event_type`, `occurred_at`, `service` (`name`, optional `version`, `instance_id`), optional `release`, `trace_id`, `span_id`, `severity` (for exception/log), `payload` (typed), `attributes` (bounded map), `sdk`.
- **Server-assigned (never trusted from the client):** `organization_id`, `project_id`, `environment_id`, `received_at`, `ingest_request_id`, effective `occurred_at`, `source` (`sdk` | `otlp` | `api`), flags (`late`, `clock_skew_clamped`).

Event types and storage:

| `event_type` | Payload | Storage table | Tier |
|---|---|---|---|
| `exception` | `type`, `message`, `stacktrace.frames[]`, `handled`, optional `fingerprint` override | `error_events` (+ `error_groups`) | MVP (Phase 1) |
| `log` | `message`, optional structured `body`, `logger` | `log_records` | MVP (Phase 3) |
| `metric` | `name`, `kind` (`gauge` or `sum_delta`), `value`, `unit` | `metric_points` | MVP (Phase 3) |
| `deployment` | `release`, `status`, `commit_sha`, `repository`, `previous_release`, `url` | `deployments` | MVP (Phase 3) |
| `span` | name, kind, duration, status, parent | `spans` | Phase 6 (tier 2) |
| `custom` | free-form | not stored in MVP | Deferred (P2) |

This **replaces** the PRD's generic `events` table with typed tables and removes the separate `/ingest/logs` and `/ingest/traces` endpoints: one `POST /api/v1/ingest/events` carries all SDK event types in a batch; OTLP covers bulk logs/metrics/traces through its own standard paths.

### 3.2 OTLP/HTTP receiver scope

Base path: `/api/v1/otlp`, so standard exporters (configured with that base endpoint) call `/api/v1/otlp/v1/logs`, `/v1/metrics`, `/v1/traces`. Auth is the same project key via `Authorization: Bearer` (set through `OTEL_EXPORTER_OTLP_HEADERS`). Both `application/x-protobuf` and `application/json` encodings and `gzip` content-encoding are accepted.

| Capability | Tier 1 (Phase 3) | Tier 2 (Phase 6) | Not supported |
|---|---|---|---|
| Transport | OTLP/HTTP | same | OTLP/gRPC |
| Logs | Yes | Yes | |
| Metrics: gauge | Yes | Yes | |
| Metrics: sum, **delta** temporality | Yes | Yes | |
| Metrics: sum, cumulative temporality | Rejected with `partial_success` and a message to set `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta` | Reconsidered (needs per-series state) | |
| Metrics: histogram | Rejected | count/sum only (buckets dropped) | Exponential histograms |
| Traces / spans | Rejected | Yes (span metadata) | Span links/events beyond exceptions |
| Exceptions via span events / log `exception.*` attributes | Stored as logs only | Mapped to `exception` events (server-side V8 stack parser for Node) | Non-Node stack formats |
| Profiles | | | Not supported |

**Decoders (S-2, validated for tier 1):** request decoding uses **protocol decoders generated at build time (`pbjs`) from a pinned copy of `opentelemetry-proto`** (pin the exact release in the repository and record it). The current official `@opentelemetry/otlp-transformer` exports only request serializers and response decoders, so it cannot be used for receiving. The spike vendored one generated file from `@opentelemetry/otlp-transformer@0.57.2` purely as a spike shortcut; **that file is not the production approach**. JSON requests are parsed natively with the OTLP/JSON rules (hex trace/span ids, 64-bit integers possibly as strings, enum integers).

**Receiver rules (S-2):** Bearer key checked before decoding (`401`); `Content-Length` validated before reading (`413`); streamed body capped at **1 MiB compressed**; gzip inflated with a hard cap of **5 MiB decompressed** (decompression bomb verified: 50 MiB of zeros in 50,988 bytes returned `413`); at most **100 events per request** and **64 KiB per event** after mapping; early 4xx/413 responses send **`Connection: close`**; unsupported content-type or content-encoding `415`; malformed protobuf/JSON `400` (never `500`); unknown fields ignored; responses use the request's encoding.

**Required receiver tests (in the repository):** malformed input (garbage bytes, invalid JSON, wrong JSON shape); **truncated protobuf** at many cut points (spike: 12/12 rejected with `400`); **compressed** input (valid gzip, invalid gzip, decompression bomb, oversized compressed body, oversized `Content-Length`); unsupported content-type and content-encoding; unknown protobuf and JSON fields; empty request (valid); per-record rejection with `partial_success` (exporters treat it as a warning, so the message must be actionable); partial success for histograms and cumulative sums; payloads from the **official exporters** in both encodings with and without gzip; keep-alive reuse after an early `413`.

Mappings (assumptions A-10, validated for logs and gauge/delta-sum metrics in S-2): resource `service.name` to `service.name`; `service.version` to `release` unless a `nexus.release` resource attribute is present; `deployment.environment[.name]` is ignored (environment comes from the key) and a mismatch increments a metric; OTLP `severityNumber` 1-4 to `debug`, 5-8 `debug`, 9-12 `info`, 13-16 `warn`, 17-20 `error`, 21-24 `fatal`; timestamps from `timeUnixNano`, falling back to `observedTimeUnixNano`, then server time; log body string to `message`, structured body to `body`.

Responses follow the OTLP spec: HTTP 200 with `partial_success` (`rejected_*` count and `error_message`) for per-item rejections; 429/503 with `Retry-After` for overload/unavailability (retryable by exporters); 400 for malformed requests. OTLP events have no client event ids; ids are derived deterministically from a content hash plus position, and request-level idempotency uses the body hash (ADR-004).

### 3.3 Thin Node.js SDK (`@nexus-monitor/node`)

Responsibilities (normative detail in `SDK-SPEC.md`):

- Initialize with project key, endpoint, service name, release.
- Capture explicit errors and (opt-in) uncaught exceptions and unhandled rejections, preserving Node's default crash semantics.
- Parse V8 stack traces into structured frames with an `in_app` flag (**`in_app` is true only for frames that have a line number and are not under `node_modules/` or `node:`**: pseudo-frames such as `at async Promise.any (index 0)` and `at Array.map (<anonymous>)` carry no line/column and are never in-app); paths are made relative to `rootDir`, **which defaults to `process.cwd()` at init**; attach trace/request context via `AsyncLocalStorage`.
- Emit logs, gauge metrics, delta counters, and deployment events.
- Batch and flush asynchronously from a bounded in-memory queue; retry with bounded exponential backoff and full jitter; honor `Retry-After`.
- Never block the request path, never throw to the host application, never keep the process alive.
- Redact configured keys and well-known secret patterns before sending.
- Flush on shutdown with a timeout.
- Zero runtime dependencies; Node 18 or newer.

Non-goals: auto-instrumentation of frameworks or databases, tracing/span creation (use OpenTelemetry), source maps, browser support, other languages.

### 3.4 Error-grouping scope (supporting decision)

Initial error grouping supports **Node.js stack traces (V8 format) only**, no source-map resolution. The fingerprint algorithm and the test-corpus requirements are specified in `ARCHITECTURE.md` section 8 and are normative: changing the algorithm requires bumping `fp_version`. Minified/bundled frontend or non-Node errors are unsupported in the MVP and must group poorly or not at all (documented, tested as "expected split").

**Phase placement (amended):** a minimal grouping implementation (fingerprint v1, group upsert) ships in the Phase 1 walking skeleton. The **real-error corpus requirement (at least 60 cases seeded from errors produced by the demo services) remains a Phase 3 gate**; the spike corpus (71 events, 65 real, written by the implementer) shows the mechanism works but is **not** evidence of production accuracy.

**Documented limitations of v1 (S-7, asserted in tests so the documentation stays true):**

| ID | Behavior | Effect |
|---|---|---|
| L1 | Errors with no in-app frames (for example `ECONNREFUSED` from `node:net`) from different callers share one fingerprint | over-merge |
| L2 | Two anonymous callbacks inside the same enclosing function share a fingerprint | over-merge |
| L3 | If `rootDir` is not configured, absolute paths differ per deployment | over-split across deployments (hence the `process.cwd()` default) |
| L4 | Minified or bundled stacks with identical short function names from different bugs share a fingerprint | over-merge (unsupported by design) |
| J1 | The same throw site reached from a different caller gets a different fingerprint (v1 uses up to 5 in-app frames, so callers count) | split; a product judgment, **not** validated: alternative depths were not measured |

`AggregateError` from `Promise.any` carries no frames and therefore groups by normalized message template only.

## 4. Reasons

- Standard OTLP input demonstrates real interoperability; restricting it to logs and metrics (delta/gauge) avoids per-series state and histogram semantics in the MVP.
- A thin SDK solves what OTLP does not (structured exceptions with parsed frames, deployment events) without becoming an APM agent.
- A single envelope with typed payloads gives AI and rules one coherent model, and makes storage tables unambiguous.
- Server-assigned tenancy fields remove an entire class of spoofing bugs.

## 5. Consequences and trade-offs

- OTLP exporters sending cumulative sums by default (the common default) will get rejection messages until reconfigured; this is a usability cost accepted for MVP.
- Two intake paths (SDK envelope and OTLP mapping) must stay semantically aligned; a shared mapping module and contract tests (SDK-produced envelope validated against `packages/shared` Zod schemas in CI) are required.
- The SDK duplicates a minimal set of envelope types to stay dependency-free; drift is caught by the contract test, not by the compiler.
- Server-side stack parsing for OTLP exceptions (tier 2) is Node-specific and will be wrong for other runtimes.

### What this decision does not solve

- A receiver that accepts OTLP does not make NEXUS a metrics or tracing backend: no histograms, no query language for metrics, no trace UI in the MVP.
- SDK-side redaction is best-effort. Applications can still put secrets in free-text messages; server-side scrubbing (SECURITY.md section 7) is a second layer, not a guarantee.
- Grouping quality for minified, transpiled or non-Node stacks is not addressed.

## 6. Risks and unresolved questions

- **S-2 (resolved, pass for tier 1):** generated decoders from pinned protos; decode plus map plus Zod validation of 1,000 log records took about 34-36 ms (protobuf) and 29-30 ms (JSON) on one core in the spike (a baseline). **Pending:** tier 2 (spans, exception mapping, histogram count/sum, cumulative-to-delta), gRPC, Collector as sender, exporter retry behavior on `429`, batching processors, exporters' default temporality (only explicit CUMULATIVE was tested), TLS/reverse-proxy behavior.
- **S-7 (resolved at spike level):** the real-error corpus from the demo services is a **Phase 3 gate**; frame depth 5 vs alternatives unvalidated; POSIX, TypeScript-compiled and bundled stacks untested.
- Cardinality control (service cap, metric series cap of 500 per project) needs real-world tuning.
- Whether to publish the SDK to npm during the project (naming/ownership) is deferred; local workspace linking is sufficient for the demo. `packages/sdk-node` is in the initial workspace (ADR-001, U-11).

## Amendment 17 November 2026 (technical validation)

- `in_app` requires a line number; `rootDir` defaults to `process.cwd()`; `AggregateError` has no frames (template fallback).
- Receiver rules restated (size limits, `Content-Length` before reading, `Connection: close`), generated decoders from a pinned `opentelemetry-proto`, and the required malformed/compressed/unsupported-payload tests.
- Limitations L1-L4 and J1 documented; real-error corpus is a Phase 3 gate; grouping starts in Phase 1.
- Evidence: `docs/technical-validation/S-2-OTLP-VALIDATION.md` (27/27), `S-7-FINGERPRINT-VALIDATION.md` (12/12).
- Pending: OTLP tier 2, gRPC, real-error corpus, frame-depth evaluation.

## Note 18 November 2026 (owner decision 7, protobufjs)

`protobufjs` is approved for OTLP protobuf decoding if technically required (S-2 decoders are generated with `pbjs`). Conditions: pin an exact version at least two weeks old (check `npm view protobufjs version time` when adding; as of 18 November 2026 the registry latest is 8.8.1, published 11 October 2026), add it only to the package that needs it (`apps/api`; generation tooling as a dev dependency), generate decoders at build time from the pinned `opentelemetry-proto` (no vendored spike file), document the reason in the change, and add no other new dependency for this purpose. Plan reference: `docs/PHASE3-IMPLEMENTATION-PLAN.md` section 2 (issue 9) and task 3.3a.


Clarification (final planning update, 18 November 2026): `protobufjs` is NOT installed and is added only when the OTLP logs decoder implementation task (task 3.3a in `docs/PHASE3-IMPLEMENTATION-PLAN.md`) actually starts and a genuine requirement is confirmed after alternatives are evaluated; the version is pinned and re-checked against the registry at that time (8.8.1 above is the value seen on 18 November 2026, not a pin).

## Note 19 November 2026 (OTLP decoder decision: protobufjs plan superseded)

The 18 November 2026 note above (owner decision 7) and the amendment line "generated decoders from a pinned `opentelemetry-proto`" are **superseded for the implementation** by `docs/OTLP-DECODER-DECISION.md` (task 3.3a, decided and tested 19 November 2026): the OTLP logs and metrics receiver uses a **hand-written, bounded protobuf wire decoder for the exact message subset**, and OTLP/JSON is also accepted; `protobufjs` is **not installed** (its condition "only if technically required" was not met), so no version pin was needed. The registry check recorded there: latest `8.8.1`, published 2026-10-11, would have qualified. The receiver rules of section 3.2 (Bearer key before decode, `Content-Length` before reading, 1 MiB / 5 MiB caps, `Connection: close` on early 4xx) are implemented as written. Still unverified: payloads captured from official OpenTelemetry exporters (the tests use an independent encoder and hand-computed hex), and tier 2. The ADR text above is left unchanged on purpose.
