// AI Investigation pipeline orchestrator & pg-boss consumer (ADR-006, AI-GOVERNANCE).
import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { schema, withTenant, type Db } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import {
  JOB_QUEUES,
  JobHandlerRegistry,
  PoisonError,
  type JobContext,
  type JobHandler,
} from '../platform/index.js';
import { buildEvidencePack, collectIncidentEvidence, formatPackUserMessage } from './pack-builder.js';
import {
  AI_BUDGET_DEFAULTS,
  CircuitBreaker,
  DEFAULT_FAKE_SCRIPT,
  FakeProvider,
  TransientProviderError,
  costUsd,
  type LlmProvider,
} from './provider.js';
import {
  InvestigationOutputSchema,
  PROMPT_VERSION,
  SCHEMA_VERSION,
  SYSTEM_PROMPT_V1,
  validateInvestigationOutput,
} from './validator.js';

export const LLM_PROVIDER = Symbol('LLM_PROVIDER');
const activeAbortControllers = new Map<string, AbortController>();

export function abortActiveInvestigation(investigationId: string): boolean {
  const ctrl = activeAbortControllers.get(investigationId);
  if (!ctrl) return false;
  ctrl.abort();
  return true;
}

export interface InvestigateJobPayload {
  organizationId: string;
  investigationId: string;
}

function parsePayload(data: unknown): InvestigateJobPayload {
  if (!data || typeof data !== 'object') throw new PoisonError('ai-investigate: payload must be an object');
  const d = data as Record<string, unknown>;
  if (typeof d.organizationId !== 'string' || typeof d.investigationId !== 'string') {
    throw new PoisonError('ai-investigate: organizationId and investigationId are required');
  }
  return { organizationId: d.organizationId, investigationId: d.investigationId };
}

export async function runInvestigationPipeline(
  db: Db,
  payload: InvestigateJobPayload,
  provider: LlmProvider,
  breaker: CircuitBreaker,
  budgets = AI_BUDGET_DEFAULTS,
): Promise<{ status: string }> {
  const { organizationId, investigationId } = payload;

  // 1. Load investigation row & transition to running (unless already cancelled)
  const invRow = await withTenant(db, organizationId, async (tx) => {
    const [row] = await tx
      .select()
      .from(schema.aiInvestigations)
      .where(and(eq(schema.aiInvestigations.organizationId, organizationId), eq(schema.aiInvestigations.id, investigationId)))
      .limit(1);
    if (!row) throw new PoisonError(`ai-investigate: investigation ${investigationId} not found`);
    if (row.status === 'cancelled') return null;

    await tx
      .update(schema.aiInvestigations)
      .set({ status: 'running', startedAt: new Date() })
      .where(and(eq(schema.aiInvestigations.organizationId, organizationId), eq(schema.aiInvestigations.id, investigationId)));
    return row;
  });

  if (!invRow) return { status: 'cancelled' };

  const abortCtrl = new AbortController();
  activeAbortControllers.set(investigationId, abortCtrl);
  const timeoutTimer = setTimeout(() => abortCtrl.abort(), budgets.timeoutMs);

  let packHash: string | null = null;
  let builtPack: Awaited<ReturnType<typeof buildEvidencePack>>['pack'] | null = null;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let callsUsed = 0;

  try {
    // 2. Collect deterministic, tenant-scoped evidence
    const collected = await withTenant(db, organizationId, (tx) =>
      collectIncidentEvidence(tx, organizationId, invRow.incidentId),
    );

    // 3. Build redacted pack & count tokens with provider's own mechanism
    const built = await buildEvidencePack({
      investigationId,
      incident: collected.incident,
      window: collected.window,
      items: collected.items,
      provider,
      maxItems: budgets.maxItems,
      maxInputTokens: budgets.maxInputTokens,
    });
    builtPack = built.pack;
    packHash = built.pack.pack_hash;

    // Persist redacted pack immediately so it remains visible even on provider failure
    await withTenant(db, organizationId, async (tx) => {
      await tx
        .update(schema.aiInvestigations)
        .set({ packHash, pack: builtPack as unknown as Record<string, unknown> })
        .where(and(eq(schema.aiInvestigations.organizationId, organizationId), eq(schema.aiInvestigations.id, investigationId)));
    });

    // 4. Pre-call budget & circuit breaker checks
    if (breaker.isOpen()) {
      throw new Error('AI provider circuit breaker is open due to repeated transient failures');
    }

    const worstCaseCost = costUsd(provider.model, {
      inputTokens: built.providerInputTokens * budgets.maxCalls,
      outputTokens: budgets.maxOutputTokens * budgets.maxCalls,
    });
    if (worstCaseCost > budgets.maxCostUsd) {
      throw new Error(`Worst-case investigation cost $${worstCaseCost.toFixed(4)} exceeds limit $${budgets.maxCostUsd}`);
    }

    // Check cancellation before calling provider
    const stillActive = await withTenant(db, organizationId, async (tx) => {
      const [r] = await tx
        .select({ status: schema.aiInvestigations.status })
        .from(schema.aiInvestigations)
        .where(and(eq(schema.aiInvestigations.organizationId, organizationId), eq(schema.aiInvestigations.id, investigationId)));
      return r?.status === 'running';
    });
    if (!stillActive || abortCtrl.signal.aborted) {
      return { status: 'cancelled' };
    }

    // 5. Synthesize (maxCalls = 2 including 1 bounded repair attempt)
    let parsedOutput: ReturnType<typeof InvestigationOutputSchema.parse> | null = null;
    let lastErrorText = '';
    const userMessage = formatPackUserMessage(builtPack);

    for (let attempt = 0; attempt < budgets.maxCalls; attempt++) {
      if (abortCtrl.signal.aborted) return { status: 'cancelled' };
      callsUsed++;

      const input =
        attempt === 0
          ? userMessage
          : `${userMessage}\n\nPrevious output failed validation (${lastErrorText}). Return ONLY valid JSON matching the schema and citing only evidence_ids from <DATA>.`;

      let resp;
      try {
        resp = await provider.complete({
          system: SYSTEM_PROMPT_V1,
          input,
          responseSchema: { type: 'object', additionalProperties: false },
          maxOutputTokens: budgets.maxOutputTokens,
          timeoutMs: budgets.timeoutMs,
          signal: abortCtrl.signal,
        });
        breaker.recordSuccess();
      } catch (err) {
        if ((err as Error).name === 'AbortError' || abortCtrl.signal.aborted) {
          return { status: 'cancelled' };
        }
        if (err instanceof TransientProviderError) {
          breaker.recordFailure();
        }
        throw err;
      }

      totalInputTokens += resp.usage.inputTokens;
      totalOutputTokens += resp.usage.outputTokens;

      const actualCost = costUsd(provider.model, { inputTokens: totalInputTokens, outputTokens: totalOutputTokens });
      if (actualCost > budgets.maxCostUsd) {
        throw new Error(`Actual investigation cost $${actualCost.toFixed(4)} exceeded cap $${budgets.maxCostUsd}`);
      }

      try {
        const json = JSON.parse(resp.outputText);
        parsedOutput = InvestigationOutputSchema.parse(json);
        break;
      } catch (err) {
        lastErrorText = (err as Error).message.slice(0, 200);
      }
    }

    if (abortCtrl.signal.aborted) return { status: 'cancelled' };

    const totalCost = costUsd(provider.model, { inputTokens: totalInputTokens, outputTokens: totalOutputTokens });

    if (!parsedOutput) {
      await withTenant(db, organizationId, async (tx) => {
        await tx
          .update(schema.aiInvestigations)
          .set({
            status: 'failed_validation',
            inputTokens: totalInputTokens,
            outputTokens: totalOutputTokens,
            costUsd: totalCost,
            callsUsed,
            failureReason: `Structured output validation failed: ${lastErrorText}`,
            completedAt: new Date(),
          })
          .where(and(eq(schema.aiInvestigations.organizationId, organizationId), eq(schema.aiInvestigations.id, investigationId)));
      });
      return { status: 'failed_validation' };
    }

    // 6. Server-side validation of evidence IDs, quotes, recommendations, and sanitization
    const validated = validateInvestigationOutput(parsedOutput, builtPack);
    const finalStatus = validated.findings.length > 0 || validated.insufficient_evidence ? 'completed' : 'failed_validation';

    // 7. Persist results under tenant context (re-checking cancellation atomically)
    await withTenant(db, organizationId, async (tx) => {
      const [cur] = await tx
        .select({ status: schema.aiInvestigations.status })
        .from(schema.aiInvestigations)
        .where(and(eq(schema.aiInvestigations.organizationId, organizationId), eq(schema.aiInvestigations.id, investigationId)))
        .for('update');
      if (!cur || cur.status === 'cancelled') return;

      const hypIdMap = new Map<string, string>();
      for (const f of validated.findings) {
        const dbId = uuidv7();
        if (f.kind === 'hypothesis') hypIdMap.set(f.id, dbId);
        await tx.insert(schema.aiFindings).values({
          id: dbId,
          organizationId,
          investigationId,
          kind: f.kind,
          statement: f.statement,
          rank: f.rank,
          evidenceIds: f.evidence_ids,
          contradictingEvidenceIds: f.contradicting_evidence_ids,
          quotedValues: f.quoted_values,
          gaps: f.gaps,
          evidenceStrength: f.evidence_strength as unknown as Record<string, unknown>,
        });
      }

      for (const rec of validated.recommendations) {
        const hypDbId = hypIdMap.get(rec.hypothesis_id);
        if (!hypDbId) continue;
        await tx.insert(schema.aiRecommendations).values({
          id: uuidv7(),
          organizationId,
          investigationId,
          hypothesisId: hypDbId,
          text: rec.text,
          risk: rec.risk,
          status: 'proposed',
        });
      }

      const topHyp = validated.findings.find((f) => f.kind === 'hypothesis');
      await tx
        .update(schema.aiInvestigations)
        .set({
          status: finalStatus,
          provider: provider.name,
          model: provider.model,
          promptVersion: PROMPT_VERSION,
          schemaVersion: SCHEMA_VERSION,
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          costUsd: totalCost,
          callsUsed,
          summary: validated.summary,
          insufficientEvidence: validated.insufficient_evidence,
          evidenceStrength: (topHyp?.evidence_strength ?? null) as unknown as Record<string, unknown>,
          validationStats: validated.stats as unknown as Record<string, unknown>,
          failureReason: finalStatus === 'failed_validation' ? 'All findings were dropped by server-side validation' : null,
          completedAt: new Date(),
        })
        .where(and(eq(schema.aiInvestigations.organizationId, organizationId), eq(schema.aiInvestigations.id, investigationId)));
    });

    return { status: finalStatus };
  } catch (err) {
    if (abortCtrl.signal.aborted) {
      await withTenant(db, organizationId, async (tx) => {
        await tx
          .update(schema.aiInvestigations)
          .set({ status: 'cancelled', cancelledAt: sql`coalesce(cancelled_at, now())` })
          .where(and(eq(schema.aiInvestigations.organizationId, organizationId), eq(schema.aiInvestigations.id, investigationId)));
      });
      return { status: 'cancelled' };
    }

    const totalCost = callsUsed > 0 ? costUsd(provider.model, { inputTokens: totalInputTokens, outputTokens: totalOutputTokens }) : 0;
    await withTenant(db, organizationId, async (tx) => {
      await tx
        .update(schema.aiInvestigations)
        .set({
          status: 'failed',
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          costUsd: totalCost,
          callsUsed,
          failureReason: (err as Error).message.slice(0, 500),
          completedAt: new Date(),
        })
        .where(and(eq(schema.aiInvestigations.organizationId, organizationId), eq(schema.aiInvestigations.id, investigationId)));
    });
    return { status: 'failed' };
  } finally {
    clearTimeout(timeoutTimer);
    activeAbortControllers.delete(investigationId);
  }
}

@Injectable()
export class InvestigateHandler implements JobHandler<unknown> {
  readonly queue = JOB_QUEUES.aiInvestigate;
  private readonly provider: LlmProvider;
  private readonly breaker = new CircuitBreaker();

  constructor(
    @Inject(JobHandlerRegistry) registry: JobHandlerRegistry,
    @Optional() @Inject(LLM_PROVIDER) provider?: LlmProvider,
  ) {
    this.provider = provider ?? new FakeProvider(DEFAULT_FAKE_SCRIPT);
    registry.register(this);
  }

  async handle(data: unknown, ctx: JobContext): Promise<void> {
    const payload = parsePayload(data);
    await runInvestigationPipeline(ctx.db, payload, this.provider, this.breaker);
  }
}
