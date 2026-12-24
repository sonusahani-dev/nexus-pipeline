# Failure Lab corpus capture slice (B4a, task 3.5)

Plain Node scripts under `tools/failure-lab-capture/` that run small demo services which **really fail**, push each real error through the **real SDK** (`packages/sdk-node`, `NexusClient.captureException`, V8 stack parser) and write hand-labeled fixtures to `packages/shared/test/fingerprint-corpus/`. The fixtures seed the S-7 fingerprint corpus gate (mandatory scenario 14): the old S-7 corpus was written by the implementer and is **not** evidence of production accuracy; this one comes from errors produced by running code.

This is the Phase 3 capture slice only. The Failure Lab application, the runner, dataset v1, noise variants, scoring and baselines are B4b (Phase 4, task 4.0). `apps/failure-lab` does not exist in Phase 3.

## How to run

Prerequisites: the local docker PostgreSQL on `localhost:55432` is up (the `DATABASE_URL_OWNER` of `.env`, or the documented value of `.env.example`, is read in memory only and never written anywhere), and the SDK is built (`pnpm --filter @nexus-monitor/node build`).

```
node tools/failure-lab-capture/capture.mjs            # regenerate the committed fixtures
node tools/failure-lab-capture/capture.mjs --dry-run  # run everything, write nothing, print the summary
pnpm --filter @nexus/shared exec vitest run test/fingerprint-real-corpus.test.ts
pnpm --filter @nexus-monitor/node exec vitest run test/real-corpus-parser.test.ts
```

The run takes about 20 seconds. Database work happens only in schema `cap_scratch` (tables `cap_orders`, `cap_items`, `cap_stock`), which the script drops and recreates at the start and drops at the end; nothing else in the database is touched. File-system cases use `tools/failure-lab-capture/.scratch/`, removed at the end. The local HTTP upstream binds `127.0.0.1` on an ephemeral port. DNS cases use `.invalid` names. Nothing leaves the machine.

## Layout

| Path | Content |
|---|---|
| `tools/failure-lab-capture/services/<service>/` | demo services (multi-file; `service.json` holds name and version used as the release string) |
| `tools/failure-lab-capture/scenarios/*.mjs` | one file per failure family: setup, hand-written group labels with root cause text, the cases |
| `tools/failure-lab-capture/lib/` | SDK/pg resolution, capture harness, sanitizer |
| `tools/failure-lab-capture/capture.mjs` | runs all scenarios and writes the fixtures |
| `packages/shared/test/fingerprint-corpus/events.ndjson` | one JSON record per event: `case_id`, `raw_stack` (V8 text as the SDK saw it), `envelope` (the Phase 1 exception envelope built by the SDK), `logs` (console lines emitted by the service during the case), `deployment` |
| `packages/shared/test/fingerprint-corpus/labels.json` | label of every event, group summary, known limitations |
| `packages/shared/test/fingerprint-corpus/scenarios/<scenario>.json` | one file per family: id, family, root cause, `expected_group_key` per event, notes |
| `packages/shared/test/fingerprint-corpus/review-checklist.md` | the 20 events the owner or lead reviews (fixed-seed random pick) |

## What is captured

156 events, 8 families, 55 labeled groups (50 groups of gated events plus 5 groups made only of known-limitation events; the reorder events share a gated group).

| Family (scenario) | Events | Real failure sources |
|---|---|---|
| database (`db-failures`) | 32 | statement_timeout cancellation 57014, undefined column 42703, SQL syntax and undefined name, unique 23505 and foreign key 23503 violations in the scratch tables, a real deadlock 40P01 between two transactions, ECONNREFUSED to a closed port, pg pool exhaustion (`timeout exceeded when trying to connect`), plus the same errors escaping unwrapped from the driver |
| http (`http-failures`) | 22 | 5xx from a local upstream, `fetch failed` with ECONNREFUSED or ENOTFOUND cause, ECONNRESET (socket hang up), `AbortSignal.timeout` TimeoutError, controller AbortError, `dns.lookup` ENOTFOUND |
| json-parse (`json-parse-failures`) | 11 | six different malformed bodies into `JSON.parse`, another function, `Response.json()` on an HTML body |
| type-range (`type-range-failures`) | 30 | TypeError (undefined and null dereference with varying property names, not a function, invalid URL), RangeError (invalid array length, maximum call stack in two functions, toFixed digits, invalid repeat count) |
| file-system (`fs-failures`) | 20 | ENOENT (async, sync, directory listing), EISDIR, EPERM write to a read-only file (EACCES on POSIX), ENOTDIR |
| domain-validation (`domain-failures`) | 18 | custom Error subclasses thrown from named functions across files, `cause` chains up to depth 3, the same throw site through two handlers |
| bad-release (`bad-release`) | 8 | simulated bad release `checkout@2.1.0` (a guard removed: TypeError on every coupon-less order) and hotfix `2.1.1` (a new validation error); the code paths are real, the deployment records are synthetic and carry `synthetic: true` |
| async (`async-failures`) | 15 | unhandled promise rejections, errors thrown inside `setTimeout` callbacks, an EventEmitter `error` with no listener, `Promise.any` AggregateError |

Every event is produced by calling demo service code, repeated with varied inputs so some events must group (same root cause, different ids, numbers and messages) and others must stay apart (same error class and message shape from different functions, two bugs in one function and so on). Events with a `deployment` record use the service version from `service.json` (`service@version`); only the bad-release family has synthetic records. Phase 3 has no deployment ingestion yet (task 3.12), so deployment and log context are stored as fixture side data next to the envelope, not inside it.

## How labels are assigned

Every case carries a hand-written `group` and every group a hand-written root cause sentence, both in `tools/failure-lab-capture/scenarios/*.mjs`. They are assigned **by the implementer from the known root cause of the demo code path that produced the event, as in S-7**: the question is "do these two events come from the same defect or condition in the code?", never "does the fingerprint put them together". Labels are not computed from the fingerprint, from NEXUS output or from error text similarity. The owner or the lead must review a sample: `review-checklist.md` lists 20 events with their stack top frame and label (fixed-seed pick, reproducible).

When a real event is not grouped as labeled by fingerprint v1, `fingerprint.ts` is not changed (any rule change needs a new `fp_version`). The case is instead marked `known_limitation: true` in `labels.json` with the kind (`over_merge` or `over_split`), the colliding group and the reason, excluded from the 100 percent assertion and asserted explicitly in the test, so a future fingerprint version that fixes a case fails that assertion and the label can be flipped.

## Machine independence

Absolute paths are normalized before saving: the repo root becomes `/repo` in raw stacks (`file:///repo/...`) and messages, the SDK is told `rootDir` is the repo root so envelope frames are relative (`tools/failure-lab-capture/...`), home directory and user name are replaced, and ephemeral values (ports, PostgreSQL process, transaction and tuple ids) become placeholders. Event ids are derived from the case id, event times from a fixed clock. A test asserts that no fixture contains a drive path, a home directory, the user name, a connection string with credentials, a configured secret value from `.env`/`.env.example` or any token-like string.

Regeneration is reproducible apart from one source of noise: the node-internal tail frames of a few async stacks (for example `runNextTicks` after an `await` that resumes from a timer) can differ between runs. They are never in-app, so fingerprints and labels are unaffected.

## Results

Run on 18 November 2026 (Windows 11, Node 24.16.0, PostgreSQL via docker):

- `packages/shared/test/fingerprint-real-corpus.test.ts`: 21 of 21 tests pass. Gated cases (144 events, 50 groups): 50 distinct fingerprints, **155 true-positive pairs, 0 over-merge pairs, 0 over-split pairs, 100 percent agreement within the gated tier, which is 144 of 156 events (92.3 percent)**. All 156 events including the 12 known-limitation events: 161 true-positive pairs, 26 over-merge pairs, 8 over-split pairs, every disagreement tied to a documented limitation. Counting both sides of every collision, **127 of 156 events (81.4 percent) are collision-free** (29 events take part in at least one disagreeing pair). The full corpus is not 100 percent accurate; "100 percent" applies only to the gated tier.
- `packages/sdk-node/test/real-corpus-parser.test.ts`: 4 of 4 tests pass. Re-parsing every stored raw stack reproduces the stored envelope frames exactly; frame classes: 489 demo frames (all in_app), 6 node_modules frames, 137 `node:` internals, 20 pseudo frames (no line number), none in_app.

## Findings and known limitations of fingerprint v1 on real errors

The 12 events below are excluded from the gated 100 percent and asserted as limitations. They extend the S-7 limitations L1, L2 and J1 with real evidence.

| # | Events (expected / actual) | Why |
|---|---|---|
| F1 | `fs-failures.tail-template-*` (ENOENT) expected apart from `fs.tail-manifest-eisdir` (EISDIR); actual: same fingerprint. Also `db.raw-search-syntax` against `db.raw-undefined-column` | `async function f() { return fsp.readFile(...) }` (no `await`) leaves no frame of `f` in the stack: `fs.promises` errors then contain only `node:internal/fs/promises` frames and the caller's frames. The in-app frames are the callers, shared by unrelated failures. Same for the raw `pg` cases (`return client.query(...)` without await). With `await` the service frame is present and grouping is correct (the gated `fs.*` and wrapped `db.*` groups prove it). It is a common code pattern. |
| F2 | `http-failures.fetch-dns-*` (ENOTFOUND) expected apart from `http.fetch-refused` (ECONNREFUSED); actual: same fingerprint | The undici `TypeError: fetch failed` has **no stack frames at all**, so v1 uses the message template ("fetch failed"), identical for every network failure of `fetch`. The cause is only in `error.cause` (the SDK stores it in the `cause_chain` attribute); v1 does not read it. TimeoutError, AbortError and AggregateError are also frameless (grouped by message, which is correct inside this corpus). |
| F3 | `type-range-failures.badge-theme-*` expected apart from `core.badge-avatar`; actual: same fingerprint | Two different bugs on different lines of one function share file, function and error type; v1 ignores line numbers by design (S-7 L2 family). |
| F4 | `async-failures.heartbeat-*` expected apart from `async.retry-timer`; actual: same fingerprint | Two different timer callbacks in one file both infer the name `Timeout._onTimeout` (S-7 L2). |
| F5 | `domain-failures.card-declined-reorder-*` expected together with `domain.card-declined`; actual: split | Same throw site reached from `handleReorder` instead of `handleCheckout`; v1 includes up to 5 in-app frames, so callers count (S-7 J1, a product judgment). In this corpus the harness frames occupy part of the five slots. |

Other observations (no failure of the assertion): the 5-frame in-app window includes capture harness frames that are constant across events; async stacks of unawaited promises are shorter than synchronous ones; Windows `EPERM` replaces POSIX `EACCES` for the read-only write.

Not covered, so the gated-tier 100 percent says nothing about them: TypeScript-compiled, bundled or source-mapped stacks, POSIX path formats from a real POSIX run (the corpus was captured on Windows), frameworks (NestJS, Express middleware frames), multi-process services, and any real customer traffic. The corpus is still implementer-labeled and small (156 events, 55 groups; only the 20-event sample is submitted for owner review, the other 136 labels have not received independent review); 100 percent on it means "agrees with the labels on these real code paths", not production accuracy.

## How this feeds Phase 4

- Task 4.0 (B4b) reuses `tools/failure-lab-capture/services/` as the base of the instrumented demo services and the labeled events as seeds of dataset v1; the label format (`scenario.json` with `expected_group_key`, root cause, notes) is the starting point of the dataset schema.
- The known limitations are inputs to an `fp_version` v2 decision: use `error.cause` or the top node-internal frame when no in-app frame exists, and a policy for one-frame callers. The corpus will then show the over-merge and over-split counts flip.
- Task 3.7 (regression logic) must not be declared done before this corpus passes (it does: see Results).
