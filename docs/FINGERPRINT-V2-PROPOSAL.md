# Fingerprint v2: proposal (NOT implemented)

Date: 19 November 2026. Status: proposal for pre-GA consideration, written after the Task 3.5 review (`docs/TASK3.5-OWNER-REVIEW.md`). Fingerprint v1 (`packages/shared/src/fingerprint.ts`) is unchanged and stays in production behavior. Nothing here is approved or scheduled.

## 1. What v1 does (recap)

`v1` + exception type + up to 5 in-app frames as `filename:function` (no line numbers, message ignored when frames exist). With no in-app frame the first 3 frames are used; with no frames at all the normalized message template is used.

## 2. Problems the corpus showed (156 events: 144 gated, 127 collision-free)

| # | Problem | Corpus evidence | Cause in v1 |
|---|---|---|---|
| P1 | Frameless errors ignore their cause | http.fetch-refused (3) collides with http.fetch-dns (2) | undici `TypeError: fetch failed` has no frames; template is `fetch failed`; `error.cause` (ECONNREFUSED vs ENOTFOUND) is not read |
| P2 | Generic frameless grouping | any undici failure of any dependency maps to one fingerprint | message-template fallback has no host, port or errno |
| P3 | Same function, different line | core.badge-avatar (3) vs core.badge-theme (2) | line numbers are excluded on purpose |
| P4 | Same-name callbacks | async.retry-timer (3) vs async.heartbeat-timer (2) | both inferred as `Timeout._onTimeout` in one file |
| P5 | Un-awaited promise returns leave no function frame | db.raw-* (4 events, 2 labels), fs.tail-* (4 events, 2 labels) | only library and harness frames remain |
| P6 | Caller-sensitive over-splitting | domain.card-declined: 4 events vs 2 reorder events of one throw site | up to 5 in-app frames include callers |

## 3. Proposed rule changes (candidates, each independently optional)

- **R1 cause-aware fallback (P1, P2):** when an error has no in-app frame, include the normalized `cause` chain (type plus a bounded message template, digits and hosts templated) in the canonical string, up to depth 3. Needs the SDK to send the cause chain (today the corpus carries it as an attribute); the server must treat a missing chain as v1 behavior.
- **R2 first non-in-app frame (P5, partly P2):** when there is no in-app frame, include the first non-in-app frame's `filename:function` (for example `node:internal/fs/promises`, `pg/lib/client.js`) in addition to the first 3 frames. This does not separate two events whose library frames are identical (P5 stays partly open); it prevents unrelated library failures sharing only a type.
- **R3 bounded message template for generic types (P3, P5):** for a fixed allowlist of generic types (`Error`, `TypeError` with a property-access message, PostgreSQL `error`) fold the templated message (digits, ids, quoted values replaced) into the hash. Highest risk of over-splitting; must be evaluated against the corpus requirement that dynamic messages of one bug still merge.
- **R4 callback naming (P4):** add the line-independent function body hint when the function name is `<anonymous>` or an inferred timer name, such as the enclosing in-app function, if the SDK can supply it. Otherwise unresolved.
- **R5 caller sensitivity (P6):** limit hashing to the throw-site frame plus at most one caller for the same-type error, or hash all frames but record the throw-site group as the parent for display. This is a product decision (checkout vs reorder paths may be wanted as separate groups).

P3 (line numbers) is deliberately NOT proposed to change: line-insensitivity keeps groups stable across code edits.

## 4. Versioning and compatibility

- Any change ships as `fp_version = 'v2'` stored with each group; v1 groups are never regrouped (ADR-003/ERROR-GROUPING rule that a rule change needs a new version).
- Two versions coexist: new events compute v2; an event whose v2 fingerprint has no group but whose v1 fingerprint matches an existing open group is not auto-merged (decision needed: either create a new v2 group or dual-write v1 and v2). Recommendation: create a new v2 group and show the v1 group as "legacy", no automatic merge, because auto-merge would hide the exact over-merge being fixed.
- Per-organization rollout flag, default v1, so the cutover is observable. No migration of existing counters.
- SDK compatibility: servers must accept SDK versions that do not send the cause chain (R1) and compute v1-style fallback for them.

## 5. Regression corpus and acceptance criteria

- The 156-event corpus is the regression suite. The 12 known-limitation events become the acceptance test: a v2 candidate must flip at least those the enabled rules are designed to fix (R1: fetch-refused vs fetch-dns; R2/R3: raw-* and tail-*; R4: timers) and must not break any of the 144 gated events (still 100 percent agreement, 0 new over-merge, 0 new over-split).
- Both figures are reported for every run: gated agreement and collision-free count (currently 144/156 and 127/156), plus the over-merge and over-split pair counts (currently 26 and 8).
- Add negative tests: dynamic messages of one defect must still merge (at least the 15 groups the corpus already asserts); a message containing secrets must not appear in any stored template.
- Add cases before any v2 decision: more families that stress the new rules (undici failures for several services, bundled or minified stacks, TypeScript, framework frames, POSIX stacks), because all current events come from 7 small demo services on one OS.
- Performance: fingerprint computation stays under the existing per-event budget (measured on the corpus before and after).
- Owner sign-off on the label review is a prerequisite: v2 results are only meaningful against independently reviewed labels.

## 6. Recommendation

Keep v1 for the Phase 3 exit; accept the documented limitations provisionally; before general availability schedule a bounded v2 task covering R1 and R2 first (highest value: frameless fetch failures and library-only stacks), re-evaluate R3 to R5 after the first real production stacks exist. This is a recommendation for the owner, not a decision.
