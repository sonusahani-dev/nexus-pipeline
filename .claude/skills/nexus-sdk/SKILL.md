---
name: nexus-sdk
description: Use when building or changing the NEXUS thin Node.js SDK (@nexus-monitor/node) or any client of the ingestion wire contract - event envelope and typed payloads, stack parsing, batching, retry and backoff, idempotency keys, redaction, uncaught-exception handling, graceful shutdown, contract tests. Trigger on "SDK", "captureException", "sdk-node", "envelope", "batching", "flush", "redact", "Idempotency-Key client".
---

# NEXUS SDK

Authoritative sources: `docs/SDK-SPEC.md` (normative for wire contract and SDK behavior), `docs/adr/ADR-005-telemetry-and-sdk.md`, `docs/adr/ADR-004-event-ingestion-and-queue.md` (sections 3.4-3.7), `docs/ARCHITECTURE.md` section 8 (fingerprint inputs). Read the relevant section first; this is a working checklist.

## Status and pending items

**`packages/sdk-node` is accepted in the initial workspace (U-11, 17 November 2026)** and is a dev dependency of the shared fingerprint/corpus tests (the corpus runs through the SDK parser and the server fingerprint). Field names and limits in `SDK-SPEC.md` are proposals (A-8); the normative machine-readable form will be the Zod schemas in `packages/shared`. Validated by S-7 (spike level, 12/12): the V8 parser and `rootDir` normalization against real Node stacks, plus limitations L1-L4/J1. **Pending:** the real-error corpus from the demo services (Phase 3 gate), POSIX/TypeScript-compiled/bundled stack handling, frame-depth evaluation. Contract tests must be revisited if the envelope changes. Do not publish to npm or claim compatibility guarantees until documented.

## Scope

In scope: exceptions, logs, gauge and delta-counter metrics, deployment events; batching, retry, redaction, graceful shutdown; Node.js 18 or newer; **zero runtime dependencies**; dual ESM/CJS with types.

Out of scope (do not add): framework or database auto-instrumentation, span/trace creation (use OpenTelemetry), source maps, browser or other runtimes, sampling strategies, disk buffering, OTLP (a server-side receiver, not an SDK feature).

## Non-negotiable behavior

1. **Never block, never throw, never keep the process alive.** Capture calls are synchronous O(1) enqueues; timers use `unref()`; invalid input is dropped with a single debug warning.
2. **Identity is the credential.** The SDK sends only `Authorization: Bearer <key>`; it never sends `organization_id`, `project_id` or `environment` as authoritative fields.
3. **Idempotency:** one `Idempotency-Key` per batch, reused on every retry; each event has a stable `event_id` (UUIDv7 generated at capture time) and client `occurred_at`.
4. **Bounded everything:** queue 1,000 events or 5 MiB, drop **oldest** when full and count drops (reported via a synthetic `nexus.sdk.dropped` log event); batch ≤ 100 events; flush at 100 events, after 5 s, or on `flush()`/`close()`; request timeout 5 s; gzip above 1 KiB; one in-flight request by default; internal capture rate guard.
5. **Retry:** retry network errors, timeouts, `429` (except `quota_exceeded`) and `5xx`; base 1 s, factor 2, max 30 s, full jitter, max 5 attempts, honor `Retry-After` (cap 60 s); never retry other `4xx`. After `401/403` pause transport 5 minutes and warn once; after 5 consecutive failed batches pause 30 s. SDK diagnostics at most once per minute.
6. **Response handling** follows `SDK-SPEC` 2.5 (partial rejections are counted, not retried).
7. **Uncaught handlers are opt-in** (`captureUncaught`). Preserve Node's crash semantics: capture with `fatal`/`handled: false`, `flush(2000)`, then exit with code 1 unless other listeners exist; for `unhandledRejection`, re-raise the fatal path if no other listener exists (adding a listener otherwise suppresses Node's default). No signal handlers installed by default; `enableShutdownHooks()` is explicit and never calls `process.exit` itself.
8. **Redaction (best effort, additive):** default key denylist (`password`, `secret`, `token`, `authorization`, `cookie`, `api_key`, `private_key`, `session`, card-related keys, etc.), value patterns (Bearer tokens, JWT-shaped strings, AWS key ids, Luhn-valid card numbers), depth limit 6, `[REDACTED]`; user config is additive; defaults can only be disabled with an explicit flag that logs a warning; `beforeSend` runs after default redaction. State plainly in docs that redaction is not a guarantee and the in-memory queue is lost on abnormal process death.
9. **Stack parsing:** V8 text to `Frame[]` (innermost first, ≤ 50 frames); **`in_app` requires a line number** and is false for `node_modules/` and `node:` paths (pseudo-frames such as `at async Promise.any (index 0)` and `(<anonymous>)` are never in-app); paths relative to `rootDir` (**defaults to `process.cwd()` at init**), `file://` removed, backslashes normalized, query strings stripped; line numbers are sent but the server fingerprint ignores them. Unparseable stack (and `AggregateError` from `Promise.any`, which has no frames) means no `stacktrace`; the server falls back to the message template.
   - Server rules the SDK must respect: `Content-Length` is validated before reading the body and early `4xx`/`413` responses carry `Connection: close`, so never assume a keep-alive connection survives a rejected request; size batches below the 1 MiB / 100 events / 64 KiB limits.
10. The SDK carries no secrets in logs, and never reads or sends request bodies, query strings or headers (except `traceparent` in the optional middleware).

## Server acceptance rules the SDK must respect (task 3.2)

- The server validates `exception`, `log`, `metric`, `deployment`, but accepts a type only while a writer is registered for it. **Today only `exception` is enabled**; the others return per-event `unsupported_event_type` (non-retryable, count and log once). The current SDK sends exceptions only.
- Severity is required for exception and log, optional for metric and deployment. Log `body` is depth-limited to 6 and dropped (flag `body_truncated`) above 16 KiB; deployment `commit_sha` is hex 7-64 and `url` http(s) only; metric `value` must be finite.
- Events persisted before 3.2 have no `eventType` and are treated as exceptions (server-side compatibility rule; do not change the exception wire format).
- The server scrubs every accepted event again before storing it (JWT detected structurally on the server (compact JWS/JWE whose first segment decodes to a JSON object with a string `alg`; the SDK keeps its own simpler regex), Luhn plus issuer prefix for cards, URL userinfo, control characters stripped from `message`, flag `redacted`); emails and IPs are not redacted in storage. The SDK layer remains the first, best-effort layer.

## Workflow: change the envelope or a payload

1. Update the Zod schema in `packages/shared` and `docs/SDK-SPEC.md` together; bump `schema_version` only for a breaking change (the server accepts the current and previous versions).
2. Update server mapping (`ADR-005` 3.1-3.2) and `DATABASE.md` if storage changes; record new fields as assumptions.
3. Update the SDK types (duplicated minimally to stay dependency-free) and run the contract test that validates SDK-produced envelopes against the shared schemas.

## Workflow: change batching, retry or shutdown behavior

1. Change `SDK-SPEC.md` sections 5 and 8 first; confirm it is consistent with `ADR-004` server behavior (429 semantics, idempotency).
2. Implement with injected clock and RNG.
3. Add fault-injection tests: `429` with `Retry-After`, `503`, timeouts, connection reset; assert bounded attempts, idempotency-key reuse, drop accounting.

## Validation checklist

- [ ] Capture benchmark under budget (target: median under 50 µs; measure before claiming).
- [ ] Hostile inputs (cyclic objects, throwing getters, huge strings) never throw or hang.
- [ ] Timers do not keep the process alive (test with a script that should exit).
- [ ] Idempotency key identical across retries of a batch; `event_id` stable.
- [ ] Backoff schedule, `Retry-After`, circuit breaker and drop counters tested.
- [ ] `uncaughtException` / `unhandledRejection` scenarios preserve exit code 1 and flush within the bound.
- [ ] Redaction tests include documented false negatives.
- [ ] Contract test against `packages/shared` schemas passes.
- [ ] Zero runtime dependencies verified in the package manifest.
- [ ] Stack parser uses the shared corpus inputs (`ARCHITECTURE` 8.4) and covers: pseudo-frames without line numbers (not in-app), ESM `file://`, CommonJS, Windows/POSIX paths, `node:` internals, `async` frames, `AggregateError` without frames, `rootDir` default.
- [ ] A request rejected early (`413` with `Connection: close`) is followed by a successful request on a new connection.

## Forbidden

Adding runtime dependencies; sending tenant identity fields as trusted data; unbounded queues or retries; blocking or throwing capture calls; installing process handlers or signal handlers implicitly; auto-instrumentation or tracing features; inventing wire fields not in `SDK-SPEC.md` without updating it.
