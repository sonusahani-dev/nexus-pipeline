# Phase 3 final closure review

Date: 19 November 2026. Type: read-only review (this file and `docs/PHASE4-READINESS-REVIEW.md` are the only files written). Nothing was implemented, committed, pushed, reset, stashed, started, stopped or cleaned. No tests were run in this review; every figure below is quoted from the documents named, or from direct inspection of files, and is marked as such.

Inputs read: `docs/PHASE3-CLOSURE-REPORT.md`, `docs/PHASE3-IMPLEMENTATION-PLAN.md`, `docs/TASK3.5-OWNER-REVIEW.md`, `docs/phase3-evidence/3.18-gates.md`, `docs/phase3-evidence/3.5.md`, `packages/shared/test/fingerprint-corpus/review-checklist.md`, `docs/FINGERPRINT-V2-PROPOSAL.md`, `docs/ARCHITECTURE.md` (corpus paragraph), `docs/REVIEW-RESOLUTION.md`, PRD Phase 4 text, the Git working tree. Git: branch `main` has no commits; everything is untracked (`??`), unchanged in nature since the start. Nothing is staged or committed.

## 1. Verdict

Phase 3 implementation is complete and documented. Formal closure still needs (a) one cheap re-verification (full test suite after the `req.clientIp` change), (b) a handful of documentation corrections listed in section 3, and (c) the owner's explicit approval of the closure report and the decisions in section 6. None of the open decisions blocks starting Phase 4 work; three of them affect how much the Phase 4 baselines can be trusted (section 5).

## 2. Evidence status: what was run, by whom, when

| Evidence | Source | Status |
|---|---|---|
| Closure `pnpm test`: api 1,297, shared 350, database 281, web 225, sdk-node 64 (2,217); build, typecheck, boundaries clean; E2E 63/63 | `PHASE3-CLOSURE-REPORT.md` sections 1, 10, 11, 12 (run before the `authz.ts` edit) | previously reported |
| After the `req.clientIp` change in `platform/authz.ts`: `identity`, `security-matrix`, `rbac-matrix` (130 passed) and api `tsc` | closure report section 10 | previously reported; **full suite NOT re-run** |
| Seed 20261118 reproduces the 20-event sample exactly; `fingerprint-real-corpus` + `fingerprint` 31 passed; sdk `real-corpus-parser` 4 passed; gated 144/50/50, 26 over-merge, 8 over-split; 127/156 collision-free | `TASK3.5-OWNER-REVIEW.md` section 13 and the owner's statement in the task brief | executed in the 3.5 follow-up (not re-executed in this review) |
| Capture rerun (`capture.mjs`) | | not performed |
| Independent review of the other 136 labels | | not performed |
| Real kill of a worker process mid-batch | `3.18-gates.md` (scenario 3 partial) | not performed (crash simulated by job expiry and rollback) |
| Load smoke ~950 events/s | `3.18-gates.md` | previously reported (3 runs, raised limits) |

## 3. Documentation consistency findings (checked against the current files)

Corrections are NOT made here (this review writes only two files); each row says what to fix.

| # | Finding | Where | Suggested fix |
|---|---|---|---|
| C1 | Status is current in the plan header and task table, but old "not started" text remains in historical sections: "every other task stays 'not started'" in the 3.0b record heading; "Phase 3 not started" in the owner-decision table row 8 and in 2.3; "every Phase 3 task is 'not started'" at the start of 2.4; "Phase 3 NOT started" in the Part A and Part B status lines; "not started (task 3.15)" in the metrics status line | `PHASE3-IMPLEMENTATION-PLAN.md` lines 64, 112, 136, 140, 193, 921, 1488 | add a dated "superseded: see task table" note to each (they were left as planning-time history) |
| C2 | Closure report mixes only gated numbers with "12 documented known limitations" and does not state the 127/156 collision-free figure, the 29 events involved in a disagreement, or the corrected description of the 12 | closure report section 14 (scenario 14 bullet), `ARCHITECTURE.md` corpus paragraph (gated figure only, "F1 to F5") | add both figures with the method (gated = 144/156, 92.3 percent; collision-free = 127/156, 81.4 percent) |
| C3 | Closure report does not reference the new documents or the follow-up | closure report sections 2, 14, 15 | reference `TASK3.5-OWNER-REVIEW.md` (sections 11-16), `FINGERPRINT-V2-PROPOSAL.md`, this review |
| C4 | Gated and full-corpus metrics: in `3.5.md` and `3.18-gates.md` they are separate and labeled; in `ARCHITECTURE.md` and closure report only gated is quoted | as above | see C2 |
| C5 | Six collision cases documented on both sides? Yes in `3.18-gates.md` (lists the 12 limitation events and the six partner groups) and in the checklist notes (rows 3, 5-7, 15, 18, plus the two pairs outside the sample). `3.5.md` line 20 now clarifies frameless vs limitation sets | verified by reading | none |
| C6 | 20-event sample not presented as review of all 156: checklist notes and `3.18-gates.md` say so; `ARCHITECTURE.md` paragraph says the sample review is "open" but not that 136 labels are unreviewed | | add one sentence to `ARCHITECTURE.md` |
| C7 | Checklist: generated table unchanged; hand-added section is headed "Reviewer notes (hand-added ...; capture.mjs regenerates the table above and would drop this section)" | verified by reading | none; note that regenerating the checklist erases the notes, so keep a copy before any `capture.mjs` rerun |
| C8 | D1 to D9 remain unticked/unapproved in `TASK3.5-OWNER-REVIEW.md` section 15; checklist boxes and signature fields untouched | verified by reading | none |
| C9 | The wording "Gated tier" 100 percent could be misread as corpus accuracy | | keep the caveat "agreement with implementer-assigned labels on 7 demo services" next to every quote |

## 4. Remaining items, classified

| Item | Class | Reason | Action |
|---|---|---|---|
| Full test suite not re-run after the `authz.ts` change | **1. Required before Phase 4** | one-line production change; only 130 tests plus `tsc` ran afterwards; cost about 10 minutes. It writes test rows into the shared dev database (as every earlier run did), so it needs the owner's go-ahead because this review was restricted from database operations | run `pnpm test` and `pnpm e2e` once, record counts in the closure report |
| Documentation corrections C1 to C3, C6 | **1. Required before Phase 4** (small) | so the next phase starts from consistent records | edit the listed documents |
| Owner approval of the closure report | **1. Required before Phase 4** | the directive says to wait for explicit owner authorization | owner |
| Capture rerun not performed | **2. Accepted follow-up** | fixtures are committed and the corpus tests run against them; a rerun needs services and the local database. Phase 4 B4b reruns capture anyway (new fixtures must be regenerated by seed) | rerun when Phase 4 starts using the lab; keep a copy of the checklist notes first |
| Review of the other 136 labels | **2. Accepted follow-up**, with a condition | labels affect Phase 4's over-merge/over-split baselines; they do not affect starting Phase 4 | complete before the Phase 4 baseline report is published (decision D8) |
| 20-event checklist awaiting the owner's tick and signature | **2. Accepted follow-up** (owner action) | the PRD scenario 14 gate is fully met only after it, but nothing in Phase 4 start depends on it | owner, D9 |
| Real worker kill/recovery test | **2. Accepted follow-up** | crash recovery is proven by job expiry plus rollback tests and DLQ tests; the real SIGKILL test belongs with Phase 7 recovery testing (PRD) and may be earlier if the owner wants | add using the load-smoke harness |
| External-user readiness checklist (3.0a) | **3. Deferred operational decision** | gates the first external user, not Phase 3 or 4 implementation | owner |
| Org-deletion retention, audit-log retention, PII erasure, restore, backups (3.17a) | **3. Deferred product decision** | purge mechanism exists and is disabled; nothing in Phase 4 needs it | owner |
| S-4 log text search decision (3.4a) | **3. Deferred product decision** | text search disabled; Phase 4 scenarios use structured filters | owner |
| Stale tick jobs in the dev database (about 45,000 `created` rows; expire 2 December 2026) | **2. Accepted follow-up** | they sit in the shared dev queue; they can distort Phase 4 timing | run Phase 4 baselines on a fresh throwaway database (as the load smoke does) |

## 5. Impact of the fingerprint evidence on closure

- The corpus tests (31 plus 4) confirm what `3.5.md` reports: gated tier 144 events, 50 groups, 0 over-merge, 0 over-split; all events 26 over-merge pairs and 8 over-split pairs; 127 of 156 events involved in no disagreement. The two views must always be quoted together (C2, C4).
- The six cases (fetch-refused/fetch-dns, raw-search/raw-undefined, badge-avatar/badge-theme, tail-manifest/tail-template, retry/heartbeat timers, card-declined reorder over-split) are documented on both sides in `3.18-gates.md` and in the checklist notes.
- Fingerprint v1 is unchanged; the v2 proposal is explicitly not implemented and not approved.
- Not established: independent confirmation of 136 labels, behavior on production stacks (bundled, TypeScript, POSIX), capture reproducibility on another machine.

## 6. Owner decision sheet (D1 to D9)

None is decided here. "Blocks Phase 4" means blocks starting Phase 4 work.

| ID | Decision required | Evidence | Recommended option | If accepted | If deferred | Blocks Phase 4? |
|---|---|---|---|---|---|---|
| D1 | Is "same root cause" defined as the code path (function/throw site), as the labels use now, or as the real-world cause? | All 20 rows were checked against the code-path definition; every label/fingerprint disagreement is a grouping limitation, none a wrong label (`TASK3.5-OWNER-REVIEW.md` sections 2, 3) | code path, stated explicitly in the corpus README and the PRD gate wording | labels stay; baselines in Phase 4 use the same definition | Phase 4 over-merge/over-split numbers are ambiguous | No, but settle before baselines are published |
| D2 | Row 3 `db-failures.raw-search-syntax-0`: accept the label (justified by `repo.mjs:65`, symptom identical to raw-undefined-column), correct description only, or relabel | event's error is PG 42703; descriptions corrected in labels.json, scenarios and `db.mjs` (follow-up section 11) | accept the label with the corrected description (already applied provisionally) | closes row 3 | row 3 stays UNSURE in the sign-off | No |
| D3 | Rows 5-7 `http.fetch-refused-0..2`: accept the label (ECONNREFUSED proven by the cause chain) while the fingerprint cannot separate it from `http.fetch-dns` | cause chain in fixtures; both are frameless `fetch failed` | accept | gate holds only with the carve-out documented | none | No |
| D4 | Rows 8-13: accept one unguarded `JSON.parse` call site as one group despite different bad inputs | same code site per group; frames beat message by design | accept | consistent with the code-path definition (D1) | none | No |
| D5 | Rows 15 and 18: accept the badge and tail limitations as v1 blind spots, or request v2 now | line-insensitivity (badge); un-awaited promise leaves no function frame (tail) | accept as documented, schedule v2 R1/R2 before GA | v1 ships | same, with a v2 task opened | No |
| D6 | Limitation policy: accept (A), new fingerprint version (B), relabel (C), hybrid (D) | `FINGERPRINT-V2-PROPOSAL.md` sections 3-6 | D: keep v1 now, bounded v2 (R1 cause-aware fallback, R2 first non-in-app frame) before GA; do not relabel to fit the algorithm | v1 stays through Phase 4 | production over-merge risk continues for frameless/un-awaited shapes | No |
| D7 | Gate wording: report only 144/156 gated, or both 144/156 (92.3 percent) and 127/156 collision-free (81.4 percent) with 26 over-merge and 8 over-split pairs | `3.5.md` tables; owner follow-up run | both figures, always together | closes C2, C4 | the single figure can be read as 100 percent accuracy | No, but fix before any external reporting |
| D8 | Whether unsampled families (bad-release 8, async 15) and the other 136 labels need a review pass before the gate is signed | sample covers 6 of 8 families and 14 of 55 groups (`TASK3.5-OWNER-REVIEW.md` section 7) | review the unsampled families and the section-8 list before the Phase 4 baseline is published, not before Phase 4 starts | scenario 14 evidence strengthens | the gate rests on implementer labels for 136 events | No (affects baselines) |
| D9 | Tick `review-checklist.md`, fill reviewer, date and result | 19 of 20 AGREE, 1 UNSURE (row 3), 0 DISAGREE | owner reviews and signs after D2 | PRD scenario 14 gate fully met | gate is "met with caveat" | No |

Additional owner decisions already open from the closure report (unchanged): 3.4a log text search, 3.17a retention/audit/PII/restore/backups, 3.0a readiness checklist, 3.7a grouping verification sign-off, active-incident preference in the engine, tick staleness policy.

## 7. Closure decision needed

The owner is asked to: (1) authorize the full-suite rerun (records the post-`authz.ts` counts), (2) authorize the documentation corrections C1 to C3 and C6, (3) confirm or amend D1 to D9, (4) approve or reject the Phase 3 closure report. Until (4), Phase 3 is "implemented locally, awaiting owner review", not "closed".

---

## 8. Update after the owner's readiness decision (19 November 2026)

The owner accepted the Phase 4 readiness review with explicit follow-ups. Documentation corrections made since this review was written (documentation only; no code, fingerprint, label, migration or database change):

| Finding | Status |
|---|---|
| C1 outdated "not started" text in the Phase 3 plan | **corrected**: dated "superseded 19 November 2026" notes added at the 3.0b record heading, owner-decision table row 8, section 2.3, the start of 2.4, FD-6 ("target design, not implemented"), the Part A and Part B status lines, the metrics status line (now "implemented 19 November 2026"), the task 3.2 record ("only exception enabled": superseded) and the 3.0b known-gaps paragraph (addressed by 3.17) |
| C2, C4 both fingerprint metrics missing | **corrected** in `PHASE3-CLOSURE-REPORT.md` (scenario 14 bullet, section 15) and `ARCHITECTURE.md` (corpus paragraph): gated 144/156 (92.3%) and collision-free 127/156 (81.4%) together |
| C3 closure report did not reference follow-up documents | **corrected** (section 15 lists the 3.5 owner review, v2 proposal and both review documents) |
| C6 136 labels not stated as unreviewed in ARCHITECTURE.md | **corrected** (also stated in the closure report) |
| D1 to D9 | **pending, unchanged**; the closure report states they are pending; nothing was approved |
| Full test suite after the `authz.ts` change | **still not run**: testing is not authorized yet; it will use an isolated database (`docs/PHASE4-BASELINE-TEST-DB-SETUP.md`, proposal) |

Webhook scope for the first Phase 4 baseline (owner decision): email delivery and webhook signature tests are allowed; loopback webhook scoring is excluded; SSRF validation is not modified and no environment bypass is introduced; any non-production SSRF testing switch needs separate approval. This resolves option 2 of `PHASE4-READINESS-REVIEW.md` section 4.
