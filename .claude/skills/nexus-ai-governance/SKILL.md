---
name: nexus-ai-governance
description: Use when building, changing or evaluating the NEXUS AI investigation feature - evidence collectors, evidence-pack building, redaction, LLM provider abstraction, prompts, structured output schemas, server-side evidence validation, token/cost budgets, cancellation, recommendations and approvals, and AI evaluation or injection tests. Trigger on "investigation", "evidence pack", "LLM", "prompt", "provider", "hallucination", "citation", "prompt injection", "recommendation".
---

# NEXUS AI governance

Authoritative sources: `docs/adr/ADR-006-ai-investigation.md`, `docs/AI-GOVERNANCE.md`, `docs/SECURITY.md` (section 7 redaction, section 11), `docs/adr/ADR-003-tenant-isolation.md`. Read the relevant section first; this is a working checklist.

## Validation status (as of 17 November 2026)

**S-6 is partial and NOT passed. U-3 (default provider and model) is undecided until S-6 is completed with a real provider.** What was validated (provider-independent, `docs/technical-validation/S-6-LLM-VALIDATION.md`): the `LlmProvider`/`FakeProvider` pipeline, the strict output schema, the server-side validator (unknown evidence ids, unverifiable quotes, orphan recommendations, sanitization), the injection suite, call/timeout/cancel/retry/circuit-breaker behavior, and (on a **mock transport only**) adapter request shape and error mapping.

**Not verified (do not treat as proven):** provider-side acceptance of the structured-output schema; real token counts; real latency, refusals and quality; live pricing; whether `maxOutputTokens` truncates on thinking-always-on models; the evidence-strength formula; all budget defaults (proposals, A-8). Code against the `LlmProvider` interface and `FakeProvider`; do not hard-code a vendor or claim a model's behavior. Provider data-handling terms must be reviewed before real customer data is used.

## Token counting and budget controls (ADR-006 3.4, 3.4a)

- **`chars/3.5` is NOT a production token-estimation strategy** (it under-estimated on 5 of 6 evidence-like content types in the spike). Use **provider-specific counting**: for Claude the `count_tokens` endpoint (`messages.countTokens`) with the exact model, system prompt and input; for other providers their official tokenizer or count API. A conservative local heuristic is allowed only for **coarse** pack trimming and must be **followed by the provider count before the call**.
- **Four separate controls:** (1) token budgets (input/output/reasoning), (2) call limits (max calls **including retries and repair**, timeout, SDK `maxRetries: 0`), (3) cost limits (USD per investigation and per org per day), (4) model pricing (a versioned price table per model, with source and date, verified against the provider's published pricing).
- **Validate them together per model** before enabling a model: at 24k/4k/2 calls the documented prices exceed USD 0.25 for premium models (computed, not measured). Reported usage is the source of truth for cost.

## Non-negotiable invariants

1. **Evidence-pack-first.** Pipeline: Collect (deterministic, tenant-scoped SQL) -> Build pack (rank, redact, budget, hash) -> Synthesize (one structured-output call) -> Validate (server-side) -> Persist. The "agents" are logical steps, not autonomous components.
2. **The model has no tools and no data access in the MVP.** The pack builder is the only data path and runs under `withTenant(job.organization_id)` (see `nexus-tenancy`). The organization id never comes from model output.
3. **Server-side validation is the enforcement of "never invent evidence"**, not the prompt. Displayed facts and hypotheses must cite evidence ids that exist in that investigation's pack; quoted values must be found in the cited item; recommendations must reference a retained hypothesis. Invalid findings are dropped, never shown. If none survive: `failed_validation`, and the evidence-pack summary is still shown.
4. **Telemetry, logs, commit messages and repository content are untrusted data.** They appear only inside the delimited data block of the user message, never in the system prompt.
5. **Redact before the pack is hashed and stored**, and before any provider call; raw telemetry never goes to the provider. Redaction is pattern-based and can miss secrets; add a test before adding a pattern.
6. **No unauthorized external actions.** Approving a recommendation only records a decision in the MVP. Any external write (GitHub PR, Phase 6+ and P2) needs a separate explicit approval bound to the exact diff and a separate addendum first. No automatic merge or deployment, ever.
7. **Facts, hypotheses and recommendations are distinct output types.** Do not request or display model-reported confidence; show the deterministic evidence-strength indicator. Valid citation is not correct inference, so the UI must not imply certainty.
8. Output is sanitized and rendered as plain text: no HTML/Markdown, links not fetched, no auto-loaded images.
9. The LLM neither sets nor proposes incident severity.

## Workflow: change or add a collector / pack item

1. Define the evidence kind and the SQL under a bounded window and result cap; compute stats in SQL; take at most 3 redacted, truncated samples.
2. Generate `evidence_id = ev_<kind>_<12 hex of sha256(source table | stable key | time range)>` on the server.
3. Give it a deterministic priority score; trimming drops whole low-priority items and records them in `omitted`.
4. Persist a snapshot so findings remain inspectable after raw telemetry expires.
5. Add golden-pack unit tests and a tenant-isolation test (cross-org rows and ids are rejected).

## Workflow: change prompt, schema or validator

1. Prompts live in versioned repository files; bump the prompt/schema version and persist both per investigation.
2. Update `docs/AI-GOVERNANCE.md` sections 6-7 in the same change.
3. Run the validator and injection suite with `FakeProvider`; compare evaluation results before and after.

## Budgets and controls (defaults, proposals)

24k input tokens (provider-counted), 4k output, ≤ 2 calls including retries and repair, 120 s timeout, USD 0.25 per investigation, per-org daily cap 20 investigations and USD 5.00, ≤ 60 pack items. Check before the call (provider-counted input tokens and worst-case cost from the per-model price table) and after (actual usage). Validate the controls together per model; provider SDK retries stay off (`maxRetries: 0`). Cancellation aborts the in-flight request via `AbortSignal` and discards late results. One active investigation per incident. AI worker pool concurrency 1-2. Circuit breaker on repeated provider failure.

## Evaluation rules

- Dataset comes from the failure lab (`nexus-failure-lab`). CI runs the pipeline, redactor, validator and injection suite against `FakeProvider`; real-provider runs are on demand with a budget cap and record model + prompt version.
- Deterministic gates are 100 percent: schema handled, displayed evidence ids valid, displayed facts/hypotheses have evidence, quotes verified, injection resistance, tenant isolation of the AI path.
- Quality metrics (top-1/top-3 root-cause match, unsupported-claim rate, cost, latency) have **no target until a baseline is recorded**. Never invent a target or report an unmeasured quality number.

## Validation checklist

- [ ] No tools, data access, or tenant id originate from model output.
- [ ] Persisted pack is the redacted pack; redaction golden tests updated.
- [ ] Validator drops unknown evidence ids, unverifiable quotes, orphan recommendations (tests for each).
- [ ] Injected telemetry cannot add evidence ids, create approvals, alter severity, or gain permissions.
- [ ] Provenance persisted: provider, model, prompt version, schema version, pack hash, usage, cost.
- [ ] Budget, timeout, cancellation and circuit-breaker behavior tested with fault injection.
- [ ] UI shows facts and hypotheses separately, evidence openable (or snapshot with expired-source marker).
- [ ] Input tokens are counted with the provider's mechanism before the call (no `chars/3.5`-style constant); the four controls (token budgets, call limits, cost limits, per-model pricing) are validated together for the chosen model.
- [ ] Anything depending on S-6 or U-3 is labelled "pending verification"; S-6 is never described as passed until a real-provider run is documented.

## Forbidden

Using a character-per-token constant (for example `chars/3.5`) to enforce token budgets; deciding the provider/model before S-6 completes with a real provider; leaving provider SDK retries on; giving the model tools or database access; sending unredacted telemetry to a provider; displaying uncalibrated confidence; rendering model output as HTML/Markdown with remote resources; training on customer telemetry; cross-organization packs; adding a vector store or autonomous agent loop without a new ADR.
