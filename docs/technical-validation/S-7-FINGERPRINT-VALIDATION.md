# S-7: Error Fingerprinting Validation

**Status: PASS at spike level.** Fingerprint v1 is implementable as specified, and the corpus mechanism works. **The accuracy numbers describe a corpus written by the implementer, not real-world traffic**, and several limitations are documented below.

## Objective

Build a representative Node.js error corpus and measure grouping behavior of fingerprint v1 (`ARCHITECTURE.md` section 8): identical errors from different requests, different errors from one source file, dynamic ids/timestamps, different line numbers, missing stacks, similar-but-different exceptions; document accuracy and limitations.

## Environment

Node v24.16.0 on Windows (`win32`); no dependencies beyond Node's built-ins. Code: `spikes/s7-fingerprint/` (`fingerprint.mjs`, `generate-corpus.mjs`, `fingerprint.test.mjs`, `corpus/corpus.json`).

## Implementation approach

- **The corpus is generated from real errors.** `generate-corpus.mjs` writes real source files (ESM `.mjs`, CJS `.cjs`, a fake `node_modules` package) into two temporary "deployments" (`app-a`, and `app-b` with 15 padding lines to shift every line number and a different root), executes them, and records `err.stack`, `err.name`, `err.message`. Real V8 formats (ESM `file://` URLs, CommonJS paths, `async` frames, `node:fs`/`node:net` internals, `Array.map (<anonymous>)`, `AggregateError` with no frames, `cause` chains, real `ENOENT`/`ECONNREFUSED`/`JSON.parse`/`RangeError` recursion). Temp roots are rewritten to `C:\srv\app-a` / `app-b` in the stored corpus.
- Six hand-written **synthetic** cases cover POSIX/Windows/file-URL path styles and minified browser bundles (formats this machine cannot produce).
- `parseV8Stack` implements `SDK-SPEC` section 4; `fingerprintV1` implements `ARCHITECTURE` 8.2 (type + up to 5 in-app frames as `path:function`, no line numbers; fall back to 3 frames of any kind; fall back to the normalized message template; custom `fingerprint[]` override).
- Each case carries an **ideal group label** and a **tier**: `gated` (must group exactly), `judgment` (product choice; reported), `limitation` (known to fail; asserted so documentation stays true).

## Corpus

71 events: **65 real, 6 synthetic**; 29 labeled groups; 57 gated, 3 judgment, 11 limitation. Covers: same error with different request values (3 messages), same error after a redeploy with **different line numbers and root dir**, dynamic UUID/ISO-timestamp messages, same source line with different TypeError messages, same type + message from two different files, same function with different error types, `node:fs` ENOENT with random paths, `JSON.parse` errors with varying inputs, thrown strings and `Error` with deleted stack (template fallback), recursion `RangeError` (truncated 10-frame stacks) in two functions, `node_modules` throw reached from two app callers, `cause` chains, `AggregateError`, anonymous callbacks in distinct enclosing functions, explicit fingerprint override, async stacks.

## Results (12/12 tests pass)

| Measure | Value |
|---|---|
| **Gated cases** pairwise precision / recall | **1.00 / 1.00** (49 true-positive pairs, 0 over-merge, 0 over-split) |
| All cases vs ideal labels (including judgment and limitation) | precision **0.883**, recall **0.663** (53 TP, 7 over-merge pairs, 27 over-split pairs) |
| Excluding synthetic cases | precision 0.907, recall 0.645 |
| Distinct labeled groups / distinct fingerprints | 29 / 30 |
| Mutation check | the corpus **does** detect known-bad variants: including line numbers, including the raw message, or skipping `rootDir` normalization each cause over-splits in the gated set |

### Documented behavior (asserted in tests)

| ID | Behavior | Effect |
|---|---|---|
| L1 | Errors with **no in-app frames** (for example `ECONNREFUSED` from `net`, only `node:net` frames) from **different callers** share one fingerprint | over-merge |
| L2 | Two anonymous callbacks inside the **same enclosing function** share a fingerprint | over-merge |
| L3 | If the SDK's **`rootDir` is not configured**, absolute paths differ per deployment | over-split across deploys |
| L4 | Minified/bundled stacks with identical short function names from different bugs share a fingerprint | over-merge (unsupported by design) |
| J1 | The **same throw site reached from a different caller** gets a different fingerprint (v1 includes up to 5 in-app frames, so callers count) | split; product judgment, not a defect |
| - | `AggregateError` from `Promise.any` has **no frames** at all, so it falls to the message template | groups by message only |

### Findings that amend the spec

1. **F-S7-1:** `in_app` as specified (false only for `node_modules/` and `node:`) is **insufficient**: pseudo-frames such as `at async Promise.any (index 0)` and `at Array.map (<anonymous>)` have no line/column and would be classed in-app. The spike requires a line number for `in_app`. `SDK-SPEC` section 4 should say so.
2. **F-S7-2:** `rootDir` must default to `process.cwd()` at SDK init (the SDK-SPEC example sets it; the prose should require a default) and L3 should be documented.
3. **F-S7-3:** whether 5 in-app frames is the right depth (J1 caller sensitivity) cannot be settled from this corpus; alternatives (3, or "top frame + one caller") were **not** measured.
4. Real stacks also contain frames of the **test harness** (anonymous, outside `rootDir`), which stay in-app; real applications will have framework frames outside `node_modules` too (for example bundled server code), which this corpus does not represent.

## Limitations

- **Self-authored corpus (N = 71, 29 groups).** The gated 100% means "the algorithm does what the author designed it to do on cases the author anticipated". It is not an estimate of production grouping accuracy. S-7 as scoped in the review (seed from real errors produced by demo services) still needs a corpus built from the **actual demo services** (Phase 3/4).
- Windows only for real stacks (POSIX/Linux frame formats are synthetic); Node 24 only; no TypeScript-compiled, bundled (esbuild/webpack) or source-mapped stacks; no `ts-node`/`tsx`.
- No performance measurement of the parser or fingerprint.
- No evaluation of alternative algorithms.

## ADR and open-decision impact

| Item | Impact |
|---|---|
| ADR-005 3.4 / `ARCHITECTURE.md` 8 | Algorithm v1 is implementable and testable. Add the L1-L4 and J1 limitations, the corpus tiers, and the 60-case requirement (met mechanically, 71 cases) with the caveat that the **real-error corpus from the demo services is still required before Phase 3 exit**. |
| `SDK-SPEC.md` section 4 | Amend `in_app` (line number required) and `rootDir` default. |
| ADR-001 / U-11 | Corpus tests need both the SDK parser and the server fingerprint: supports keeping `packages/sdk-node` in the initial workspace. |
| **S-7** | **Resolved (pass) at spike level**; real-corpus validation remains a Phase 3 gate. |

## Reproduce

```bash
cd spikes && npm run test:s7        # runs the stored corpus
npm run gen:s7                       # regenerates corpus.json from real errors (overwrites it)
```
