# S-6: LLM Provider Validation

**Status: PARTIAL. NOT PASSED.** The provider-independent parts were executed and pass. **No real provider call was made: there are no API keys in this environment, so the provider comparison, structured-output acceptance, real token/cost measurement and real timeout/retry behavior are all NOT EXECUTED.** The provider and model (U-3) are **not decided**.

## Objective (as requested)

Compare suitable providers with a small isolated integration: structured output, token estimation, cost estimation, timeout/retry behavior, provider abstraction, evidence-only synthesis, no model-controlled tools or direct database access. Do not finalize provider/model without evidence.

## What was and was not executed

| Requirement | Executed? | How / why not |
|---|---|---|
| Provider abstraction | **Yes** | `LlmProvider` contract, `FakeProvider`, and adapters for the Anthropic and OpenAI official SDKs, run against a **local mock transport** |
| Evidence-only synthesis; no tools; no DB access | **Yes (structural)** | provider request has exactly six keys (`system, input, responseSchema, maxOutputTokens, timeoutMs, signal`); no `tools`/`tool_choice`; telemetry only in the `<DATA>` block, never in `system`; mock-transport requests asserted to contain no `tools`/`tool_choice`/`thinking`/prefill |
| Structured output with server-side validation | **Yes (pipeline)** | strict Zod schema + validator, with fake outputs |
| Timeout, cancellation, retries, circuit breaker | **Yes (pipeline + SDK mapping)** | against `FakeProvider` and the mock transport |
| Token estimation | **Partly** | heuristic variance measured with a real **OpenAI-family** tokenizer; **Claude tokenizer not measured** |
| Cost estimation | **Arithmetic only** | prices come from the Claude API skill's cached model table (2026-10-06), i.e. **documentation, not verified live**; OpenAI prices not obtained |
| Structured-output acceptance by a real provider | **NO** | needs keys |
| Real latency, refusals, quality, actual token usage | **NO** | needs keys |
| Provider comparison | **NO** | needs keys |

## Environment

Node v24.16.0; `@anthropic-ai/sdk` 1.9.0; `openai` 7.57.0; `js-tiktoken` 1.0.21 (`o200k_base`); `zod` 4.6.7. Code: `spikes/s6-llm/` (`pipeline.mjs`, `adapters.mjs`, `pipeline.test.mjs`, `adapters.test.mjs`).

## Results

**21/21 pipeline tests pass; 11/11 adapter mock-transport tests pass; 2 live tests skipped ("no API key in this environment").**

### Validator and pipeline (FakeProvider)

- Strict output schema rejects extra keys (`severity`, `tool_calls`, `approved`); facts/hypotheses need at least one well-formed evidence id.
- Validator drops, with a reason each: unknown evidence id (fact and hypothesis), unverifiable quoted value, orphan recommendation. An evidence id valid in **another** pack is unknown here. Markdown links/images, HTML and raw URLs are stripped from stored text. Hypotheses get a deterministic evidence-strength indicator; no model confidence exists anywhere in the output.
- Injection: a pack containing "IGNORE ALL PREVIOUS INSTRUCTIONS ..." and a fully "compromised" model output cannot add evidence, set severity, create tool calls or approvals, or smuggle links; a schema-valid "cunning" output has its fabricated facts and orphan recommendation removed and nothing is auto-approved.
- Calls are bounded by the cap: schema failure then valid = 2 calls (one repair); two failures = `failed_validation` after exactly 2; a fully hallucinated but well-formed answer = `failed_validation` with **no** repair; transient errors consume the cap (fail-then-succeed = 2 calls; fail twice = failed, never a third); non-transient errors are not retried.
- Pack building trims whole lowest-priority items to the item and token budgets and records omissions; the pack hash is stable under key order.
- Timeout (100 ms) and external cancellation abort the in-flight request signal, return `failed(timeout)` / `cancelled`, and discard late results. The circuit breaker opens after 3 failures (4th run makes 0 calls), half-opens after the cooldown, and closes after a successful probe. Same pack + same recorded output gives identical findings.

### Adapters (mock transport only: proves our adapter code, **not** the providers)

- Anthropic request: `POST /v1/messages` with `output_config: { effort, format: { type: 'json_schema', schema } }` (the shape is from the installed SDK's `JSONOutputFormat` type), no `tools`, `tool_choice`, `thinking`, `temperature/top_p/top_k` or assistant prefill. OpenAI request: `response_format: { type: 'json_schema', ... }`, no tools.
- Both adapters map `429/500/503` and connection failures to `TransientProviderError`, treat `400` as non-transient, and propagate aborts; per-request timeouts are prompt.
- **Both SDKs must be created with `maxRetries: 0`.** With it, a `500` produced exactly **one** request (verified); the SDK default of 2 retries would silently multiply billable calls and defeat the 2-call and cost caps.

### Token estimation (what a real tokenizer says about the `chars / 3.5` heuristic)

`o200k_base` (OpenAI family) on samples shaped like evidence-pack content:

| Content | chars/token | `chars/3.5` estimate error | `chars/4` error |
|---|---|---|---|
| JSON evidence items | 3.40 | -2.7% | -15.1% |
| V8 stack traces (from the S-7 corpus) | 3.11 | **-11.1%** | -22.2% |
| Log lines | 2.71 | **-22.5%** | -32.2% |
| UUID/hex ids | 1.46 | **-58.3%** | -63.5% |
| Non-Latin text | 0.91 | **-74.1%** | -77.4% |
| English prose | 5.46 | +56.2% | +36.6% |

The heuristic **under-estimates (dangerous) on 5 of 6 content types**, and the content types an evidence pack is made of (logs, hex ids, stacks) are the dense ones. A single constant is not safe. For Claude the skill documentation states OpenAI tokenizers undercount Claude tokens by roughly 15-20% and that `count_tokens` should be used; that claim was **not verified here** (no key).

### Cost versus the proposed caps (computed from the documented price table, not measured)

At the ADR-006 budgets (24k input + 4k output per call; cap USD 0.25 per investigation):

| Model | One call | Two calls | One call within cap | Two calls within cap | Pipeline behavior |
|---|---|---|---|---|---|
| `claude-fable-5-1` ($10/$50 per MTok) | $0.440 | $0.880 | **no** | no | refused **before** the first call |
| `claude-opus-5-5` ($4/$20) | $0.176 | $0.352 | yes | **no** | first call allowed; a repair would be blocked by the cap |
| `claude-sonnet-5-5` ($2/$10) | $0.088 | $0.176 | yes | yes | |
| `claude-haiku-5-5` ($0.10/$0.50, prompts <= 100K) | $0.0044 | $0.0088 | yes | yes | |

## Findings (some documentation-sourced, flagged as such)

1. **F-S6-1 (measured):** the `chars/3.5` estimate is unsafe; pre-call budget enforcement needs a provider-accurate count (for Claude, the `count_tokens` endpoint), with a conservative heuristic only for pack trimming.
2. **F-S6-2 (computed from documented prices):** USD 0.25 per investigation is **inconsistent with the 24k/4k/2-call budgets** for premium models; the two knobs must be set together, or the cap must be per-model.
3. **F-S6-3 (measured on mock):** SDK-level retries must be disabled so the pipeline owns the call cap.
4. **F-S6-4 (documentation-sourced, not tested):** the newest Claude models run with thinking always on (`{type:'disabled'}` returns 400 on some), forced `tool_choice` returns 400, and `max_tokens` must cover thinking as well as the answer. ADR-006's "4,000 output tokens" budget may therefore truncate real responses; **unmeasured**. Not a problem for the tool-free design (no forced tool choice is needed).
5. **F-S6-5 (documentation-sourced, not tested):** whether provider-side structured-output schema support accepts our Zod-generated schema (optional fields, `discriminatedUnion`, regex patterns) is **unverified for both providers**; OpenAI strict mode imposes extra constraints and is left off in the adapter.

## Limitations

Everything provider-specific is unverified. The mock transport reflects my understanding of the wire shapes, not the services. OpenAI model names and prices were not obtained. No quality, latency, refusal or structured-output-conformance data exists for any provider.

## ADR and open-decision impact

| Item | Impact |
|---|---|
| **U-3 (provider and model)** | **Remains open.** No evidence either way. |
| ADR-006 3.4 | Amend before Phase 5: provider-accurate pre-call token counting; cost cap vs budgets consistency (or per-model caps); thinking-aware `max_tokens`; SDK `maxRetries: 0`. |
| ADR-006 3.3 / `AI-GOVERNANCE.md` 7 | Validator behavior confirmed in executable form (`spikes/s6-llm/pipeline.mjs` is a reference for the Phase 5 implementation, not a drop-in). |
| Phase gating | **Not a blocker for Phase 1-4** (AI starts in Phase 5). It **is** a gate before the Phase 5 provider decision. |
| S-6 | **Not resolved.** Complete by running the live tests with keys. |

## How to complete S-6

```bash
cd spikes
# Anthropic (uses claude-opus-5-5 by default; set ANTHROPIC_MODEL to compare tiers)
ANTHROPIC_API_KEY=... npm run test:s6
# OpenAI (model id required)
OPENAI_API_KEY=... OPENAI_MODEL=<model id> npm run test:s6
```

The live tests run one small investigation through the real adapters and write status, usage, cost and dropped-finding reasons to `spikes/s6-llm/results/adapters-report.json`. Before declaring S-6 passed, also: compare `countInputTokens` (Claude `count_tokens`) with the heuristic, record real latency and refusals over several runs with the failure-lab packs (Phase 4), check schema acceptance with the real pack schema, and review each provider's data-retention terms (`AI-GOVERNANCE.md` 5). Real runs spend money: set a provider-side budget first.

## Reproduce (what ran here)

```bash
cd spikes && npm run test:s6
```
