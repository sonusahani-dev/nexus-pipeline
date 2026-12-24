# Task 3.5 owner review report: fingerprint corpus, 20-event sample

Date: 19 November 2026. Status: independent review aid. It is NOT a sign-off. The owner still has to tick `packages/shared/test/fingerprint-corpus/review-checklist.md`.

Scope: read-only investigation. Nothing in the repo was changed except this file. The assessments below are derived from the demo source (`tools/failure-lab-capture/services/**`), the captured fixture (`events.ndjson`: message, `raw_stack`, `cause_chain` attribute) and a fresh run of the existing `fingerprint()` function. They are not derived from the existing label.

## 0. How the fingerprint was recomputed

`packages/shared/src/fingerprint.ts` was imported directly (`node --experimental-strip-types`) and run over the `envelope.payload` type, message and frames of all 156 fixture events. The script lives in the session scratchpad, outside the repo. This path skips `normalizeException` (envelope validation), so it is not the exact test path. It does reproduce every number the evidence file reports: 51 distinct fingerprints over 55 labels, exactly 5 over-merge collisions and 1 over-split (`domain.card-declined`). That is strong indirect evidence that the frames are passed through unchanged.

Rule recap (v1): canonical = `v1` + exception type + up to 5 in-app frames as `filename:function` (no line numbers). If no in-app frame exists, the first 3 frames are used. If there are no frames at all, the normalized message template is used. The message is IGNORED whenever frames exist.

The 8-char fingerprint prefixes quoted below are the first 8 hex chars of the sha256.

## 1. Summary table

| # | Case | Verdict | Confidence | One-line reason |
|---|------|---------|-----------|-----------------|
| 1 | db-failures.undefined-column-EU | AGREE | high | `region_code` column does not exist; wrapped at `repo.mjs:44` |
| 2 | db-failures.search-syntax-1 | AGREE | high | unquoted term `5x` concatenated at `repo.mjs:56`; but group text says 42601 for all, and event -0 is really 42703 |
| 3 | db-failures.raw-search-syntax-0 | UNSURE | medium | message is `column "abc" does not exist` (same PG error as raw-undefined-column); label root-cause text (42601) is wrong for this event |
| 4 | http-failures.inventory-500-sku-101 | AGREE | high | upstream 5xx thrown as `UpstreamError` at `upstream.mjs:15` |
| 5 | http-failures.fetch-refused-0 | AGREE | high (label), medium (gate honesty) | ECONNREFUSED proven by `cause_chain`; fingerprint cannot see it |
| 6 | http-failures.fetch-refused-1 | AGREE | high / medium | same |
| 7 | http-failures.fetch-refused-2 | AGREE | high / medium | same |
| 8 | json-parse-failures.webhook-1 | AGREE | medium | one unguarded `JSON.parse` at `parsers.mjs:8`; inputs differ |
| 9 | json-parse-failures.webhook-3 | AGREE | medium | same code site; input is an HTML page |
| 10 | json-parse-failures.webhook-4 | AGREE | medium | same code site; input is the string `undefined` |
| 11 | json-parse-failures.config-0 | AGREE | medium-high | `JSON.parse` at `parsers.mjs:13` on truncated blob |
| 12 | json-parse-failures.config-1 | AGREE | medium-high | same, input `not json` |
| 13 | json-parse-failures.config-2 | AGREE | medium-high | same, input `{'a':1}` |
| 14 | type-range-failures.customer-profile-11 | AGREE | high | `customer.profile` undefined, `format.mjs:8` |
| 15 | type-range-failures.badge-avatar-21 | AGREE | high (label) | `avatar` undefined, `format.mjs:15`; collides with badge-theme (limitation) |
| 16 | type-range-failures.hook-search | AGREE | high | plugin has no `onLoad`, `format.mjs:22` |
| 17 | type-range-failures.repeat-0 | AGREE | high | negative repeat count (width 2 minus length 18), `format.mjs:57` |
| 18 | fs-failures.tail-manifest-1 | AGREE | medium-high (label) | reading `.` (a directory), EISDIR; collides with tail-template-enoent |
| 19 | domain-failures.card-declined-o-11 | AGREE | high | `chargeCard` always declines, `payment.mjs:11` |
| 20 | domain-failures.stock-sku-3 | AGREE | high | `reserveStock` always throws, `payment.mjs:17` |

Totals: AGREE 19, UNSURE 1, DISAGREE 0. No row is a clear label error. Row 3 needs an owner decision, and several group-description texts are inaccurate (section 5).

Reading convention used in the entries: "Fingerprint" is what v1 computes; "Matches label" means the fingerprint equals the one shared by all events of the same label and differs from all other labels, except where a collision is stated.

## 2. Row-by-row entries

### Row 1. db-failures.undefined-column-EU
- Code path: `listOrdersByRegion` runs `SELECT id, region_code FROM cap_scratch.cap_orders WHERE region_code = $1` (`services/orders-db/repo.mjs:41`). The scratch table has no `region_code` column. PostgreSQL raises 42703, caught at line 42 and rethrown as `RepositoryError` at `repo.mjs:44`. Fixture: type `RepositoryError`, message `cannot list orders for region EU`, `cause_chain` = `error: column "region_code" does not exist`.
- Note for the checklist: the "top frame" `repo.mjs:44` is the wrap site, the failing query is at line 41. This is normal (the throw site is what V8 records).
- Label `db.undefined-column`: AGREE. The root cause is a query against a non-existent column (schema/code drift), deterministic for any region value.
- Same label: undefined-column-US-WEST, -APAC (3 events, only the region in the message differs).
- Distinguished from: `db.raw-undefined-column` (same SQL error, but the unwrapped `listOrdersByRegionRaw`, `repo.mjs:48-51`). The distinction is by code path and stack shape, not by DB root cause. It is defensible because it is a different function with a different thrown error type, and fingerprint v1 keeps it separate.
- Fingerprint `cbb8e150`: `RepositoryError`, `repo.mjs:listOrdersByRegion`, `harness.mjs:captureCase`, `capture.mjs:<anonymous>`. Unique to this group. Matches label.

### Row 2. db-failures.search-syntax-1
- Code path: `searchOrders` concatenates the term unquoted: `` WHERE note = ${term} `` (`repo.mjs:56`), wrapped as `RepositoryError('order search failed')` at `repo.mjs:59`. Term `5x` gives PG `trailing junk after numeric literal at or near "5x"` (42601).
- Label `db.search-syntax`: AGREE for this event. The real defect is the unquoted interpolation (an injection-class bug), whatever the PG error code is.
- Caveat (label text, not membership): the group `root_cause` in `labels.json` and `scenarios/db.mjs:35` says "(42601 syntax error)". Event `search-syntax-0` (term `hello`) actually produces `column "hello" does not exist` (42703), and `-2` (`it's`) produces `unterminated quoted string` (42601). So one of three events is not a syntax error at the PG level. The label by code defect is still right; the description is imprecise.
- Same label: search-syntax-0, -2. Distinguished from `db.undefined-column` (different function, different bug) and `db.raw-search-syntax` (wrapped vs unwrapped).
- Fingerprint `6a110b44`: `RepositoryError`, `repo.mjs:searchOrders`, harness frames. Unique. Matches label.

### Row 3. db-failures.raw-search-syntax-0 (known limitation: over_merge)
- Code path: `searchOrdersRaw` does `return client.query(...)` WITHOUT await inside an async function (`repo.mjs:63-66`). The failing frames are `node_modules/pg/lib/client.js:694` (not in-app), then `node:internal/...`, then the harness `async captureCase` (`harness.mjs:70`) and `capture.mjs:41`. No frame of `repo.mjs` exists. Fixture: type `error` (pg names its DatabaseError `error`), message `column "abc" does not exist`, no cause.
- Label `db.raw-search-syntax`: UNSURE. The code defect (unquoted term, `repo.mjs:65`) is the same as row 2 and is real. But for this specific event the PostgreSQL error is 42703 "column does not exist", which is the same error class and message shape as `db.raw-undefined-column` (`column "region_code" does not exist`). Only the sibling event `-1` (`7z`) is a genuine syntax error. The label text `(42601 syntax error)` is false for event 0. An independent observer looking only at the captured event cannot tell the two apart, which is exactly why the fingerprinter merges them.
- Same label: raw-search-syntax-1 (the only other event, term `7z`, 42601).
- Distinguished from: `db.raw-undefined-column` (raw-undefined-column-EU, -APAC), which has the identical fingerprint. Root causes differ in the code (missing schema column vs unquoted user term), but the observable symptom for event 0 is identical. So the distinction is "justified by the code", "not observable from the event".
- Fingerprint `c5e1bb59`: type `error`, then the only in-app frames `harness.mjs:captureCase`, `capture.mjs:<anonymous>`. Identical for raw-undefined-column-EU/-APAC and both raw-search events. Does NOT match the label (4 events, 2 labels). Marked over_merge in `labels.json`.
- Whether the label or the fingerprinter is wrong: the fingerprinter, in the sense of v1 design (it cannot distinguish two throw sites that leave no frame; see section 4). The label is not wrong about the code. The owner should note that for event 0 the label is only defensible via the code, not via the symptom.

### Row 4. http-failures.inventory-500-sku-101
- Code path: `fetchInventory` calls `fetch(...)` (`services/http-gateway/upstream.mjs:14`), the local upstream answers a non-2xx status, and `upstream.mjs:15` throws `UpstreamError('inventory service returned 500 for sku-101', 500)`. Fixture type `UpstreamError`, no cause.
- Label `http.inventory-5xx`: AGREE. Root cause is an upstream 5xx on the inventory call.
- Same label: inventory-502-sku-202, -503-sku-303, -500-sku-404 (4 events). Note status codes differ (500/502/503), same throw site; reasonable, it is one failing dependency.
- Distinguished from `http.pricing-5xx` (`fetchPricing`, `upstream.mjs:19-24`, 2 events). Different function and different upstream route, and the message shape is identical, so the split is justified only by function name, which is what the fingerprint uses. Justified.
- Fingerprint `ed8a96cf`: `UpstreamError`, `upstream.mjs:fetchInventory`, harness frames. Unique. Matches label.

### Rows 5-7. http-failures.fetch-refused-0, -1, -2 (frameless; label is gated, not marked limitation)
- Code path: `scenarios/http.mjs:48` calls `up.fetchInventory('http://127.0.0.1:<closed port>', sku)`. `fetch(...)` at `upstream.mjs:14` rejects with undici's `TypeError: fetch failed`. That error is created inside undici, so `raw_stack` is the single line `TypeError: fetch failed` with ZERO frames. The real cause is in `error.cause`: fixture attribute `cause_chain` = `Error: connect ECONNREFUSED 127.0.0.1:<port>`.
- Label `http.fetch-refused`: AGREE (high). The cause chain proves the port is closed.
- Same label: the three events -0, -1, -2 (all differ only by sku and port).
- Distinguished from `http.fetch-dns` (fetch-dns-0, -1: `getaddrinfo ENOTFOUND inventory.invalid` etc.), which is the same throw site with a different real cause (DNS vs refused connection). The cause chain differs, so the split is justified by different root causes: refused connection means the service is down, ENOTFOUND means a bad host name/config. They need different remediation.
- Fingerprint `836c080a`: no frames, so the canonical string is `v1`, `TypeError`, `fetch failed`. Shared with fetch-dns-0/-1. Matches the label ONLY because the two colliding events are carved out of the gated set. Treat these three rows as "label correct, fingerprint blind to the cause".
- Reading note for the gate: because the fallback is the message template and the template is `fetch failed` with no host or port, ANY undici network failure of any dependency maps to this one fingerprint (per service/environment). The corpus shows only one service doing fetch, so it cannot reveal the broader over-merge.

### Rows 8-10. json-parse-failures.webhook-1, -3, -4
- Code path: `parseWebhookBody(text)` is a bare `JSON.parse(text)` (`services/ingest-parser/parsers.mjs:8`). Inputs (`scenarios/json.mjs:22`): -1 is `{bad`, -3 is `<html>`, -4 is `undefined`. Fixture type `SyntaxError` with messages `Expected property name or '}' ...`, `Unexpected token '<', "<html>" is not valid JSON`, `"undefined" is not valid JSON`. Top frame is `JSON.parse (<anonymous>)` (not in-app); first in-app frame is `parsers.mjs:8 parseWebhookBody`.
- Label `json.webhook-body`: AGREE with medium confidence. There is one code defect (unguarded parse of untrusted input) and one fix (validate or catch). The producer-side causes differ (malformed JSON vs an HTML error page vs a stringified undefined), which a human triaging could regard as three upstream bugs. The grouping is consistent with the convention used elsewhere (one throw site, one group) but the owner should state that convention.
- Same label: webhook-0 (empty), -2 (truncated `{"a":`), -5 (trailing comma), plus the 3 rows above (6 events). The messages differ in 5 distinct forms; v1 groups them because the message is ignored when frames exist (this is the intended "stable fingerprint across dynamic values" behavior).
- Distinguished from `json.config-blob` (different function) and `json.response-body` (`readJsonResponse`, `parsers.mjs:17-21`). Justified: different functions, different producers.
- Fingerprint `02b3f842`: `SyntaxError`, `parsers.mjs:parseWebhookBody`, `scenarios/json.mjs:run`, harness frames. Unique. Matches label.

### Rows 11-13. json-parse-failures.config-0, -1, -2
- Code path: `parseConfigBlob` calls `JSON.parse(text)` at `parsers.mjs:13`. The later `parsed.settings` line is never reached. Inputs: -0 `{"settings":` (truncated), -1 `not json`, -2 `{'a':1}`.
- Label `json.config-blob`: AGREE (medium-high), same reasoning as the webhook rows (one throw site; different bad inputs).
- Same label: config-0, -1, -2 (3 events).
- Distinguished from `json.webhook-body`. Note config-2 and webhook-1 have the identical message (`Expected property name or '}' in JSON at position 1`) and the same exception type, so the ONLY thing separating them is the in-app function name. That is a good test of the "frames beat message" rule and the separation is justified (different callers, different bad data sources).
- Fingerprint `f5fd47e1`: `SyntaxError`, `parsers.mjs:parseConfigBlob`, `scenarios/json.mjs:run`, harness frames. Unique. Matches label.

### Row 14. type-range-failures.customer-profile-11
- Code path: `formatCustomer(customer)` does `customer.profile.name.toUpperCase()` (`services/catalog-core/format.mjs:8`); the scenario passes `{ id: 11 }` (no `profile`; `scenarios/core.mjs:27`). Fixture: `TypeError: Cannot read properties of undefined (reading 'name')`.
- Label `core.customer-profile`: AGREE. Root cause is a missing `profile` object.
- Same label: customer-profile-12, -13. Distinguished from the other null-deref groups (`core.cart-null-items`, `core.badge-*`), which are different functions. Justified.
- Fingerprint `2d62cb69`: `TypeError`, `format.mjs:formatCustomer`, `scenarios/core.mjs:run`, harness frames. Unique. Matches label.

### Row 15. type-range-failures.badge-avatar-21 (counterpart of a known limitation)
- Code path: `renderBadge(user, 'avatar')` reads `user.profile.avatar.url` (`format.mjs:15`); scenario passes `profile: {}` (`scenarios/core.mjs:28`). Fixture: `TypeError: Cannot read properties of undefined (reading 'url')`.
- Label `core.badge-avatar`: AGREE. Root cause: `avatar` missing on an existing profile.
- Same label: badge-avatar-22, -23. Distinguished from `core.badge-theme` (badge-theme-31, -32, `format.mjs:17`: `user.settings.theme.name` with `settings` undefined, message `reading 'theme'`). These are two distinct bugs on different lines of one function; the distinction is justified by root cause (different property, different missing object, different fix).
- Fingerprint `369d9373`: `TypeError`, `format.mjs:renderBadge`, `scenarios/core.mjs:run`, harness frames. Identical for the badge-theme events, so the label split does NOT hold at fingerprint level. Marked as over_merge on the badge-theme side only. The messages differ (`'url'` vs `'theme'`) but v1 ignores them when frames exist.
- Which is wrong: the fingerprinter (by design: line numbers are excluded in v1 so the same bug survives edits that move lines). The label is right.

### Row 16. type-range-failures.hook-search
- Code path: `runHook(plugin)` calls `plugin.onLoad()` (`format.mjs:22`) for `{ name: 'search' }` (no `onLoad`; `scenarios/core.mjs:33`). Fixture: `TypeError: plugin.onLoad is not a function`.
- Label `core.hook-not-function`: AGREE. Root cause: plugins without an `onLoad` hook are not guarded.
- Same label: hook-audit, hook-billing. Only one function throws this error shape, no confusable group. Justified.
- Fingerprint `5beb0a47`: `TypeError`, `format.mjs:runHook`, ... Unique. Matches label.

### Row 17. type-range-failures.repeat-0
- Code path: `padLabel('averyverylonglabel', 2)` does `' '.repeat(width - label.length)` (`format.mjs:57`): 2 minus 18 is -16, and `String.repeat` throws. Fixture: `RangeError: Invalid count value: -16`; the sibling event has -13. The top frame `String.repeat (<anonymous>)` is not in-app; the first in-app frame is `format.mjs:57 padLabel`.
- Label `core.repeat-count`: AGREE. Root cause: width smaller than the label gives a negative count.
- Same label: repeat-1 (2 events). Distinguished from `core.invalid-array-length` (`allocateSlots`, `new Array(count)`, also a RangeError, different function, different bug). Justified.
- Fingerprint `8b344d73`: `RangeError`, `format.mjs:padLabel`, ... Unique. Matches label. The dynamic count (-16 vs -13) is correctly ignored.

### Row 18. fs-failures.tail-manifest-1 (counterpart of a known limitation)
- Code path: `readManifestTail(dirName)` does `return fsp.readFile(path.posix.join(SCRATCH, dirName), 'utf8')` WITHOUT await (`services/file-storage/storage.mjs:31-34`). The scenario passes `'.'` for -1 (`manifests` for -0; `scenarios/fs.mjs:47`), a directory, so the read fails with `EISDIR: illegal operation on a directory, read`. Because the promise is returned unawaited, V8 records no async frame for `readManifestTail`. Raw stack: `at async readFileHandle (node:internal/fs/promises:556:24)`, `at async captureCase (harness.mjs:70)`, `at async capture.mjs:41`. No frame of `storage.mjs` at all.
- Label `fs.tail-manifest-eisdir`: AGREE for the root cause (reading a directory as a file; the fixture message says EISDIR). Confidence medium-high because the event itself carries no information about WHICH function failed, so the label rests entirely on the known scenario code.
- Same label: tail-manifest-0 (2 events).
- Distinguished from `fs.tail-template-enoent` (tail-template-welcome, -digest: `loadTemplateTail`, `storage.mjs:16-19`, ENOENT on a missing template): different errno, different function, different fix. Justified by root cause. Also separate from `fs.manifest-eisdir` (manifest-dir-0..2, awaited version, `storage.mjs:26-29`). That pair has the SAME errno and same kind of bug (EISDIR) and differs only in the await pattern, so the label split there is by code path, not by root cause; the fingerprint also splits it, so there is no disagreement.
- Fingerprint `b8d6b4a4`: type `Error`, in-app frames `harness.mjs:captureCase`, `capture.mjs:<anonymous>`. Same as both tail-template events. Over-merge, tail-template side marked limitation.
- Which is wrong: neither exactly. The pattern (`return promise` in async function) is the S-7 L1 family. v1 has nothing function-specific to hash.

### Row 19. domain-failures.card-declined-o-11
- Code path: `chargeCard(order)` throws a simulated `GatewayError` inside a try and rethrows `PaymentDeclinedError('card declined for order o-11', { cause })` (`services/checkout/payment.mjs:9-11`). Fixture: `cause_chain` = `GatewayError: issuer declined transaction o-11-25`. Frames: `chargeCard`, `checkout.mjs:placeOrder`, `checkout.mjs:handleCheckout`, `scenarios/domain.mjs:run`, `harness.mjs:captureCase`.
- Label `domain.card-declined`: AGREE. The root cause is the issuer declining; it is a business outcome, not a software bug (handled error).
- Same label: card-declined-o-12, -13, -14 (via `handleCheckout`) and card-declined-reorder-o-21, -o-22 (via `handleReorder`; marked over_split).
- The split: the reorder events share the throw site `chargeCard` but the fingerprint includes the next in-app caller frames, so they get `e3cd85bf` instead of `30c712d1`. Is the label right? Root cause (issuer decline) is the same, so grouping them is the right label; the split is the S-7 J1 behavior ("same throw site reached from another handler splits"), which can also be argued as a feature (checkout vs reorder flows are different business paths). That is a product decision, not a label defect.
- Fingerprint `30c712d1` for o-11..o-14. Matches the label within the gated set (4 events), and differs from the 2 reorder events.

### Row 20. domain-failures.stock-sku-3
- Code path: `reserveStock(order)` always throws `InventoryError('<sku> is out of stock (requested <n>)')` (`payment.mjs:15-18`; the throw is line 17). Fixture: `InventoryError: sku-3 is out of stock (requested 4)`. Frames: `reserveStock`, `checkout.mjs:submitStock`, `scenarios/domain.mjs:run`, harness.
- Label `domain.out-of-stock`: AGREE. Note it lives in `payment.mjs` although it is stock logic; harmless.
- Same label: stock-sku-1, -2. Distinguished from `domain.validate-quantity`/`validate-email` and `card-declined` (different error types and functions). Justified.
- Fingerprint `81290b82`. Unique. Matches label.

## 3. Cross-cutting observations on the 20 rows

1. In every row where a fingerprint disagrees with a label, the disagreement is caused by a stack that lacks a function-specific in-app frame (rows 3, 5-7, 18) or by line-insensitivity (row 15), or by caller-sensitivity (row 19). None is a case of a wrong label about the code. The labels were assigned from the code, which is what the review asks the owner to confirm.
2. The checklist's "known limitation" column says `no` for rows 5-7, 15 and 18, but each of those events shares its fingerprint with a differently-labeled event. They are "no" only because the colliding partner was the one marked. See section 6.
3. Labels are at code-path granularity (function and throw site), not at "real-world root cause" granularity. The owner should confirm that is the intended definition of "same root cause" for this gate (decision D1 in section 8).

## 4. Known limitations in detail (the six over-merge/over-split pairs)

All five over-merge collisions and the one over-split were re-derived (section 0). Each row gives the mechanism, which side is wrong, and the options.

| Pair (marked side vs unmarked side) | Mechanism | Wrong: label or fingerprinter? |
|---|---|---|
| db.raw-search-syntax (2) vs db.raw-undefined-column (2) | `return client.query(...)` without await (`repo.mjs:48-51`, `63-66`). pg errors have type `error`, top frame is `node_modules/pg/lib/client.js` (not in-app), and no frame of the repo remains. Only the harness frames are in-app, identical for both. For event raw-search-syntax-0 the PG message is also the same 42703 | Fingerprinter (S-7 L1). The labels are right by code; for event 0 the symptom is also identical |
| http.fetch-dns (2) vs http.fetch-refused (3) | undici `TypeError: fetch failed` has no frames; v1 uses the message template `fetch failed`; the cause lives only in `error.cause` which v1 does not read | Fingerprinter (design gap: no use of `cause`). Labels are right and verified by `cause_chain` |
| core.badge-theme (2) vs core.badge-avatar (3) | same function and type, different lines (15 vs 17). v1 drops line numbers deliberately | Fingerprinter by design (line numbers change on every edit). Labels right |
| fs.tail-template-enoent (2) vs fs.tail-manifest-eisdir (2) | `return fsp.readFile(...)` without await (`storage.mjs:16-19`, `31-34`): only `node:internal/fs/promises` plus caller frames remain, shared by both | Fingerprinter (S-7 L1). Labels right |
| async.heartbeat-timer (2) vs async.retry-timer (3) | two timer callbacks in one file both get the inferred name `Timeout._onTimeout` | Fingerprinter (S-7 L2). Labels right (not in the 20, see section 7) |
| domain.card-declined reorder (2) vs card-declined (4), over-split | up to 5 in-app frames include callers; reorder reaches `chargeCard` from `handleReorder` | Arguable: either the fingerprint's caller sensitivity is a defect (J1) or a feature. The label is the argument |

Options, for the owner (nothing implemented):

A. Accept as documented limitation (the current state).
- Consequence: the gate passes honestly only on the gated tier. Production groups in these shapes will over-merge (frameless fetch, un-awaited promise returns, same-name callbacks). The PRD wording ("100 percent of a corpus passes") is met only with the carve-out, see section 6.

B. Change the fingerprint algorithm (new `fp_version` v2; the file says any rule change needs a new version, existing groups are never regrouped).
- Candidate rules, from the README: use `error.cause` (or its template) when no in-app frame exists; use the first non-in-app frame (`node:internal`, `node_modules`) when there is no in-app frame; fold a bounded message template into the hash for generic types.
- Consequence: fixes fetch-refused/dns and probably tail-manifest/template and raw-search/undefined-column (if the message is part of the hash for frameless cases, but note raw event 0 still collides with raw-undefined-column by message, since both are 42703). Does not fix badge (needs line numbers or message) or heartbeat/retry. Message-in-hash risks over-splitting dynamic messages (the corpus has many same-group events with different messages; the test asserts at least 15 such groups). Requires a v2 migration plan, a corpus re-run, and a regrouping policy.

C. Relabel (change labels to match v1).
- Merge the colliding labels (raw-*, fetch-*, tail-*, badge-*, timer-*) into 5 combined groups.
- Consequence: the gate would read 100 percent with no carve-outs and 50 groups would become 50 groups but with 5 combined labels (so 156 events, about 50 groups). This is achievable but mixes distinct root causes (ECONNREFUSED vs ENOTFOUND, two different null derefs), and it would be the labels bending to the algorithm, which defeats the purpose of an independent corpus. I do not recommend it; it is listed because it is a choice the owner may be tempted by.

D. Hybrid (recommended for discussion, not for me to decide): keep v1 unchanged for shipping, keep the limitations documented, and add a bounded v2 task before GA that targets the two highest-value fixes (use `cause` for frameless events; a rule for events with no in-app frame). The 12 events then become the acceptance test for v2.

## 5. Label metadata inaccuracies (not row verdicts)

- `db.search-syntax` and `db.raw-search-syntax` root-cause text says 42601. Events `search-syntax-0` (`hello`) and `raw-search-syntax-0` (`abc`) really produce 42703 `column "<term>" does not exist`. Membership is right (same code defect, `repo.mjs:56`, `65`), the description is not. Cosmetic but misleading for the one raw-search event the owner is asked to review.
- `docs/phase3-evidence/3.18-gates.md` (scenario 14 qualification) calls the 12 limitations "frameless fetch/abort errors and raw pg errors". That is inaccurate. See section 6: only 2 of the 12 are frameless; the frameless TimeoutError/AbortError/AggregateError events are gated, not limitations.

## 6. Risks to the PRD scenario 14 gate

Gate as stated in the PRD (`nexus-prd.md` around line 399): 100 percent of a corpus of at least 60 labeled cases passes. Current claim: 144 of 156 gated at 100 percent, 12 excluded.

The 12 known-limitation events (from `labels.json`):

| Group (marked) | Events | Kind | Collides with |
|---|---|---|---|
| db.raw-search-syntax | raw-search-syntax-0, -1 | over_merge | db.raw-undefined-column |
| http.fetch-dns | fetch-dns-0, -1 | over_merge | http.fetch-refused |
| core.badge-theme | badge-theme-31, -32 | over_merge | core.badge-avatar |
| fs.tail-template-enoent | tail-template-welcome, -digest | over_merge | fs.tail-manifest-eisdir |
| async.heartbeat-timer | heartbeat-1, -2 | over_merge | async.retry-timer |
| domain.card-declined | card-declined-reorder-o-21, -o-22 | over_split | (splits from its own group) |

Observations:
1. Not 12 frameless events. The frameless events are a different set of 12: fetch-refused 0-2, fetch-dns 0-1, deadline x3, shutdown-abort x2, mirrors x2. Only fetch-dns-0/-1 are limitations. The other 10 frameless events are gated and pass, because their types (`TimeoutError`, `AbortError`, `AggregateError`) differ per group and the sole same-type collision (`fetch failed`) is resolved by excluding the dns events.
2. Which side is marked is a convention, not a finding. In each over-merge pair, one label stays gated although its fingerprint is shared with another label (raw-undefined-column 2, fetch-refused 3, badge-avatar 3, tail-manifest 2, retry-timer 3 = 13 events; plus the 4 card-declined events paired with the over-split). Events involved in at least one disagreeing pair: 12 + 13 + 4 = 29 of 156, i.e. 127 of 156 (81.4 percent) are collision-free events, against the 144 (92.3 percent) in the gated claim. The 34 disagreeing pairs (26 over-merge + 8 over-split) are all disclosed and asserted.
3. Cherry-picking assessment: I find no sign of hiding failures. The limitations are disclosed in labels, README, evidence and CI-asserted so a v2 flips them. The marked events look like deliberately added adversarial cases ("extends S-7 L1, L2, J1"), which cuts against cherry-picking toward passing. Two things can still be read as favorable framing: (a) the carve-out makes the invariant "50 groups equals 50 distinct fingerprints" hold by construction, since in every colliding pair one of the colliding groups is simply removed from the gated set; (b) the 3.18 summary text mis-describes what the 12 are. A stricter reviewer could count both sides of each collision as failing, which gives 127 of 156.
4. 100 percent measures agreement with the implementer's labels on 7 small demo services, one machine (Windows, Node 24), plain ESM stacks. No bundled/minified/source-mapped stacks, no TypeScript, no framework frames, no POSIX run (EPERM here vs EACCES on POSIX). The PRD itself says the corpus is not production accuracy.
5. The owner review is still open (3.18-gates states the gate is only fully met after it). This report does not close it.
6. Frameless production risk: the corpus shows 12 frameless events but real services will have many more (every undici failure). The template fallback `fetch failed` has no host, so all of them collapse to one group.

## 7. Is the 20-sample representative?

The sample is a uniform random draw without stratification (`capture.mjs:66-72`, mulberry32 seed 20261118, 20 of 156), so large groups dominate. I did not re-run the draw to confirm reproducibility.

| Family (events) | In sample | Comment |
|---|---|---|
| database (32) | 3 rows (undefined-column, search-syntax, raw-search-syntax) | no row for timeout, unique, fk, deadlock, connect-refused, pool-exhausted, raw-report-timeout, raw-connect-refused |
| http (22) | 4 rows (inventory-5xx, fetch-refused x3) | no row for pricing-5xx (the group most similar to inventory-5xx), stream-reset, deadline, shutdown-abort, dns-lookup, fetch-dns |
| json-parse (11) | 6 rows (webhook x3, config x3) | no row for json.response-body |
| type-range (30) | 4 rows (customer-profile, badge-avatar, hook, repeat) | no row for cart-null-items, invalid-url, array-length, recursion x2, to-fixed |
| file-system (20) | 1 row (tail-manifest) | no row for template-enoent (awaited), sync variants, manifest-eisdir, report-readonly (EPERM on Windows), uploads-enotdir, spool-enoent |
| domain (18) | 2 rows (card-declined, out-of-stock) | no row for validate-*, pricing-config (3-deep cause chain), reorder |
| bad-release (8) | 0 | not covered |
| async (15) | 0 | not covered, including the heartbeat limitation and unhandledRejection/uncaught fatals |

Coverage: 6 of 8 families, 14 of 55 labeled groups. Over-weighted: JSON (6 of 20) and frameless events (3 of 20). Not covered: bad-release, async, and 41 labeled groups. Two of the 12 limitation events are not in the sample; the sample touches 4 of the 6 limitation pairs (raw-search, fetch via refused, badge via avatar, tail via manifest), not heartbeat or card-declined reorder. For a label audit, the owner should treat the sample as a spot check and not as proof for the whole corpus.

## 8. Labels beyond the 20 that the owner should look at

1. `async.heartbeat-timer` vs `async.retry-timer` (and the `Timeout._onTimeout` naming). Not sampled, and it is a limitation. Quick check: `tools/failure-lab-capture/services/jobs-runner/jobs.mjs`.
2. `domain.card-declined` reorder events (o-21, o-22): confirm that "same root cause, different handler" should be one group (label) or two (v1 behavior).
3. `fs.manifest-eisdir` vs `fs.tail-manifest-eisdir`, and `fs.template-enoent` vs `fs.tail-template-enoent`: same errno and same bug class split only by an await pattern. Confirm that this code-path granularity is intended.
4. `db.undefined-column` vs `db.raw-undefined-column` and `db.search-syntax` vs `db.raw-search-syntax`: same pattern (wrapped vs raw).
5. `http.fetch-dns` vs `http.dns-lookup` (`dns.lookup` ENOTFOUND, `upstream.mjs:48-51`): same ENOTFOUND symptom, different mechanism and group.
6. `http.inventory-5xx` vs `http.pricing-5xx`: identical shape, separated only by function. Not in the sample.
7. `release.coupon-regression` vs `release.coupon-range`: both from `applyCoupon`; the labels follow the release version and error type. Not in the sample; worth a look because the group names encode release semantics from synthetic deployment records (flagged `synthetic: true`).
8. `db.search-syntax` / `db.raw-search-syntax` description text (section 5).
9. `domain.pricing-config`: only 2 events, 3-level cause chain; the fingerprint depends on frames only.

## 9. What I could not verify

- I did not re-run the capture (`node tools/failure-lab-capture/capture.mjs`); it needs the local PostgreSQL and I was told not to start services. Everything about error text comes from the committed fixture.
- I did not run vitest; I recomputed fingerprints with a scratch script and compared with the figures reported in `docs/phase3-evidence/3.5.md`. My run skips `normalizeException` (the test uses it). My results match the documented collisions, but I did not diff against test output line by line.
- I did not re-run the seed-20261118 draw to confirm the 20 rows are the true reproducible sample.
- I did not read all demo services line by line, only those the 20 rows and the limitations touch (`orders-db`, `http-gateway`, `ingest-parser`, `catalog-core`, `checkout/payment.mjs`, `file-storage`, scenario files for db/fs/http/json/core/release/jobs). I did not read `checkout/checkout.mjs`, `jobs-runner/jobs.mjs` in detail.
- The `sdk-node` stack parser was only skimmed (`isInApp` rule: node_modules, `node:` and line-less frames are not in-app). I did not run `real-corpus-parser.test.ts`.
- PostgreSQL error codes (42703, 42601) are inferred from the captured messages and the SQL, not from a stored `code` field.
- No POSIX, no other Node version, no real production stacks. Whether a real code path matches these demo bugs is outside this review.

## 10. Decisions the owner must make

- [ ] D1. Confirm the definition of "same root cause" for labels: code path (function/throw site), as used now, or real-world cause. All 20 rows were checked against the first definition.
- [ ] D2. Row 3 (`db-failures.raw-search-syntax-0`): accept the label (justified by code `repo.mjs:65`, symptom identical to raw-undefined-column), correct the group description (42601 claim), or relabel the event.
- [ ] D3. Rows 5-7 (`http-failures.fetch-refused-0..2`): accept that the label is correct (ECONNREFUSED) while the fingerprint cannot separate it from fetch-dns, and that the 3 rows are gated only because the dns events are carved out.
- [ ] D4. Rows 8-13 (JSON): accept that one unguarded `JSON.parse` site is one group despite different bad inputs.
- [ ] D5. Rows 15 and 18: accept the badge and tail limitations as documented (fingerprint blind spots, labels right), or request a v2 task.
- [ ] D6. Choose a limitation policy: A accept, B new fingerprint version, C relabel, D hybrid (section 4). Recommended for discussion: A now plus a bounded B before GA.
- [ ] D7. Decide how scenario 14 is reported: "144 of 156 gated" only, or additionally "127 of 156 collision-free events, 34 disagreeing pairs", so the carve-out is visible in the gate wording. Consider fixing the 3.18-gates sentence that describes the 12 as "frameless fetch/abort and raw pg errors".
- [ ] D8. Decide whether the unsampled families (bad-release, async) and the items in section 8 need an extra review pass before the gate is signed.
- [ ] D9. If satisfied, tick `review-checklist.md` and fill in reviewer, date and result. This report does not do that.

---

# Follow-up resolution (19 November 2026)

Status after the follow-up: the findings below are resolved in documentation only. Fingerprint v1, the labels (group keys), the corpus events, migrations and production behavior are unchanged. The owner signature is NOT filled in and the task is NOT formally approved.

## 11. Provisional owner decisions applied

1. Labels represent the actual code defect (root-cause family). Root-cause correctness and fingerprint grouping correctness are separate properties: every disagreement in the corpus is a grouping limitation of fingerprint v1, none is a wrong root-cause label.
2. `db.raw-search-syntax-0`: label accepted by its source defect (`repo.mjs:65`). The false "42601" description is corrected: this event produces PostgreSQL 42703 `column "abc" does not exist`. Descriptions of `db.search-syntax` (42703 for `hello`, 42601 for `5x`, `it's`) and `db.raw-search-syntax` (42703 for `abc`, 42601 for `7z`) were corrected in `labels.json`, `scenarios/db-failures.json` and `tools/failure-lab-capture/scenarios/db.mjs`.
3. `http.fetch-refused` labels accepted (verified ECONNREFUSED cause chain). The collision with `http.fetch-dns` is documented (rows 5-7 in the checklist notes).
4. Grouping malformed webhook inputs under `parseWebhookBody` accepted.
5. Fingerprint v1 unchanged; limitations accepted provisionally; bounded v2 recommendation written in `docs/FINGERPRINT-V2-PROPOSAL.md` (not implemented).
6. Both figures are reported: 144 of 156 gated (92.3 percent) and 127 of 156 collision-free (81.4 percent). Method: 29 events take part in at least one disagreeing pair (limitation side 12, partner side 13, card-declined gated side 4); gated = corpus minus the 12 events marked known_limitation; collision-free = corpus minus every event in any disagreeing pair. Pairs: 26 over-merge, 8 over-split.
7. The 156-event corpus has not passed independent owner review. Only the 20-event sample is submitted; the other 136 labels remain implementer-assigned.

## 12. Resolved findings

- 3.18-gates.md wrongly described the 12 excluded events as "frameless fetch/abort and raw pg errors": corrected (the 12 are raw-search-syntax 2, fetch-dns 2, badge-theme 2, tail-template-enoent 2, heartbeat-timer 2, card-declined reorder 2; the 12 frameless events are a different set, 10 of them gated and passing). Same clarification added to `docs/phase3-evidence/3.5.md`.
- The "known limitation: no" column in the checklist marks only one side of each collision. The table is generated and was left untouched; a hand-added "Reviewer notes" section now lists both sides of every collision for rows 3, 5-7, 15, 18 and the pairs outside the sample.
- Wrong PostgreSQL error-code descriptions corrected (decision 2).
- The v2 proposal covers cause-aware fallback, generic frameless grouping, badge same-function collision, timer callbacks, caller-sensitive over-splitting, versioning and compatibility, regression corpus and acceptance criteria.

## 13. Verification performed in this follow-up (all non-destructive; no service started, no database touched)

| Check | How | Result |
|---|---|---|
| Seed-20261118 sample reproduces exactly | node script: read `events.ndjson` in order, mulberry32(20261118), draw 20 without replacement, sort by corpus order, compare with the case ids in `review-checklist.md` | 20 of 20 identical, same order; corpus has 156 records |
| Fingerprint through the real `normalizeException` path | `packages/shared`: `npx vitest run test/fingerprint-real-corpus.test.ts test/fingerprint.test.ts` (the corpus test calls `normalizeException` then `fingerprint`) | 2 files, 31 tests passed; printed: gated events 144, labeled groups 50, distinct fingerprints 50, same-label pairs 155, TP 155, over-merge 0, over-split 0; all events TP 161, over-merge 26, over-split 8 |
| Six collision/over-split cases | the same run prints and asserts each limitation individually (raw-search/raw-undefined, fetch-dns/fetch-refused, badge-theme/badge-avatar, tail-template/tail-manifest, heartbeat/retry timer, card-declined reorder over-split) | all asserted by the passing test; 29 events involved (127 collision-free) |
| Real-corpus parser | `packages/sdk-node`: `npx vitest run test/real-corpus-parser.test.ts` | 1 file, 4 tests passed |
| Corpus files after the description edit | the corpus tests above were run after the `labels.json` edit | still passing, counts unchanged |

Previously reported (not re-executed here): the 3.18 gates agent's `pnpm test` run (shared 350) and the evidence file figures; the full-suite closure run of earlier today (shared 350, sdk-node 64).

## 14. Verification still incomplete

- The capture itself (`tools/failure-lab-capture/capture.mjs`) was not re-run (needs services and the local database); error text, including the PostgreSQL error codes, comes from the committed fixtures and the demo source. PostgreSQL error codes remain inferred from messages, not read from a stored `code` field.
- The 136 labels outside the sample, the demo source files not read by the review (`checkout/checkout.mjs`, `jobs-runner/jobs.mjs` in detail), POSIX and other Node versions, bundled/minified/TypeScript stacks.
- Whether real production stacks resemble these demo defects.
- Unsampled families: bad-release and async were not in the 20-event sample.

## 15. Owner decisions awaiting explicit confirmation

- [ ] D1 definition of "same root cause" (code path, as used) confirmed.
- [ ] D2 row 3 accepted as described in decision 2.
- [ ] D3 rows 5-7 accepted with the documented fetch-dns collision.
- [ ] D4 rows 8-13 JSON grouping accepted.
- [ ] D5 rows 15 and 18 limitations accepted (v1) or a v2 task requested.
- [ ] D6 limitation policy (recommended: v1 now, bounded v2 before GA, see the proposal).
- [ ] D7 gate wording (both figures, 144/156 and 127/156) confirmed.
- [ ] D8 extra review pass for unsampled families (bad-release, async) and the section 8 items, or waived.
- [ ] D9 tick `review-checklist.md`, fill reviewer, date and result (not done by the assistant).

## 16. Ready for final owner sign-off?

Ready for the owner to review and sign: yes for the 20-event checklist. The sample reproduces exactly, 19 of 20 rows were assessed AGREE and 1 UNSURE (row 3, resolved by decision 2 pending the owner's confirmation), no row is a clear label error, and the documentation is now consistent. It is not sign-off for the other 136 labels or for fingerprint accuracy in production. The signature block in the checklist is untouched.
