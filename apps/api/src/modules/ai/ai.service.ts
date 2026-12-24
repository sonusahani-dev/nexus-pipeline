// AI Investigation HTTP service (ADR-006, AI-GOVERNANCE).
import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, desc, eq, gte, sql } from 'drizzle-orm';
import { isUuid, schema, withTenant, type Db } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import {
  DB_APP,
  JOB_SENDER,
  JOB_QUEUES,
  ProblemException,
  recordAudit,
  type AuditEntry,
  type JobSender,
} from '../platform/index.js';
import { abortActiveInvestigation } from './investigate.handler.js';
import { AI_BUDGET_DEFAULTS, DEFAULT_FAKE_SCRIPT, FakeProvider, type LlmProvider } from './provider.js';
import { PROMPT_VERSION, SCHEMA_VERSION } from './validator.js';

export interface AiActor {
  userId: string;
  organizationId: string;
  audit: Pick<AuditEntry, 'requestId' | 'ip' | 'userAgent'>;
}

@Injectable()
export class AiService {
  private readonly providerName: string;
  private readonly modelName: string;

  constructor(
    @Inject(DB_APP) private readonly db: Db,
    @Inject(JOB_SENDER) private readonly sender: JobSender,
    @Optional() provider?: LlmProvider,
  ) {
    const p = provider ?? new FakeProvider(DEFAULT_FAKE_SCRIPT);
    this.providerName = p.name;
    this.modelName = p.model;
  }

  async startInvestigation(actor: AiActor, incidentId: string) {
    if (!isUuid(incidentId)) throw new ProblemException(400, 'invalid_id', 'incident id must be a UUID');

    return withTenant(this.db, actor.organizationId, async (tx) => {
      const [inc] = await tx
        .select({ id: schema.incidents.id })
        .from(schema.incidents)
        .where(and(eq(schema.incidents.organizationId, actor.organizationId), eq(schema.incidents.id, incidentId)))
        .limit(1);
      if (!inc) throw new ProblemException(404, 'not_found', 'incident not found');

      // Enforce per-org daily caps (20 investigations / $5.00 USD)
      const dayStart = new Date();
      dayStart.setUTCHours(0, 0, 0, 0);
      const dailyRes = await tx
        .select({
          count: sql<number>`count(*)::int`,
          cost: sql<number>`coalesce(sum(${schema.aiInvestigations.costUsd}), 0)::float8`,
        })
        .from(schema.aiInvestigations)
        .where(
          and(
            eq(schema.aiInvestigations.organizationId, actor.organizationId),
            gte(schema.aiInvestigations.createdAt, dayStart),
          ),
        );
      const daily = dailyRes[0] ?? { count: 0, cost: 0 };
      if (daily.count >= AI_BUDGET_DEFAULTS.dailyOrgMaxInvestigations) {
        throw new ProblemException(429, 'ai_daily_limit', 'daily AI investigation count cap reached for organization');
      }
      if (daily.cost >= AI_BUDGET_DEFAULTS.dailyOrgMaxCostUsd) {
        throw new ProblemException(429, 'ai_daily_cost_limit', 'daily AI investigation cost cap reached for organization');
      }

      const [active] = await tx
        .select({ id: schema.aiInvestigations.id })
        .from(schema.aiInvestigations)
        .where(
          and(
            eq(schema.aiInvestigations.organizationId, actor.organizationId),
            eq(schema.aiInvestigations.incidentId, incidentId),
            sql`${schema.aiInvestigations.status} IN ('queued', 'running')`,
          ),
        )
        .limit(1);
      if (active) {
        throw new ProblemException(409, 'investigation_in_progress', 'an active investigation already exists for this incident');
      }

      const id = uuidv7();
      await tx.insert(schema.aiInvestigations).values({
        id,
        organizationId: actor.organizationId,
        incidentId,
        status: 'queued',
        provider: this.providerName,
        model: this.modelName,
        promptVersion: PROMPT_VERSION,
        schemaVersion: SCHEMA_VERSION,
        requestedBy: actor.userId,
      });

      await tx.insert(schema.incidentEvents).values({
        id: uuidv7(),
        organizationId: actor.organizationId,
        incidentId,
        actorType: 'user',
        actorId: actor.userId,
        kind: 'investigation_started',
        data: { investigation_id: id },
      });

      await recordAudit(tx, {
        organizationId: actor.organizationId,
        actorType: 'user',
        actorId: actor.userId,
        action: 'ai.investigation.started',
        targetType: 'incident',
        targetId: incidentId,
        data: { investigation_id: id },
        ...actor.audit,
      });

      await this.sender.send(tx, JOB_QUEUES.aiInvestigate, {
        organizationId: actor.organizationId,
        investigationId: id,
      });

      return { id, incident_id: incidentId, status: 'queued' };
    });
  }

  async listForIncident(organizationId: string, incidentId: string) {
    if (!isUuid(incidentId)) throw new ProblemException(400, 'invalid_id', 'incident id must be a UUID');
    return withTenant(this.db, organizationId, async (tx) => {
      const items = await tx
        .select({
          id: schema.aiInvestigations.id,
          incident_id: schema.aiInvestigations.incidentId,
          status: schema.aiInvestigations.status,
          provider: schema.aiInvestigations.provider,
          model: schema.aiInvestigations.model,
          prompt_version: schema.aiInvestigations.promptVersion,
          schema_version: schema.aiInvestigations.schemaVersion,
          summary: schema.aiInvestigations.summary,
          insufficient_evidence: schema.aiInvestigations.insufficientEvidence,
          evidence_strength: schema.aiInvestigations.evidenceStrength,
          input_tokens: schema.aiInvestigations.inputTokens,
          output_tokens: schema.aiInvestigations.outputTokens,
          cost_usd: schema.aiInvestigations.costUsd,
          created_at: schema.aiInvestigations.createdAt,
          completed_at: schema.aiInvestigations.completedAt,
        })
        .from(schema.aiInvestigations)
        .where(
          and(
            eq(schema.aiInvestigations.organizationId, organizationId),
            eq(schema.aiInvestigations.incidentId, incidentId),
          ),
        )
        .orderBy(desc(schema.aiInvestigations.createdAt))
        .limit(20);
      return { items };
    });
  }

  async getInvestigation(organizationId: string, investigationId: string) {
    if (!isUuid(investigationId)) throw new ProblemException(400, 'invalid_id', 'investigation id must be a UUID');
    return withTenant(this.db, organizationId, async (tx) => {
      const [inv] = await tx
        .select()
        .from(schema.aiInvestigations)
        .where(and(eq(schema.aiInvestigations.organizationId, organizationId), eq(schema.aiInvestigations.id, investigationId)))
        .limit(1);
      if (!inv) throw new ProblemException(404, 'not_found', 'investigation not found');

      const findings = await tx
        .select()
        .from(schema.aiFindings)
        .where(and(eq(schema.aiFindings.organizationId, organizationId), eq(schema.aiFindings.investigationId, investigationId)));

      const recommendations = await tx
        .select()
        .from(schema.aiRecommendations)
        .where(
          and(
            eq(schema.aiRecommendations.organizationId, organizationId),
            eq(schema.aiRecommendations.investigationId, investigationId),
          ),
        );

      return {
        investigation: {
          id: inv.id,
          incident_id: inv.incidentId,
          status: inv.status,
          provider: inv.provider,
          model: inv.model,
          prompt_version: inv.promptVersion,
          schema_version: inv.schemaVersion,
          pack_hash: inv.packHash,
          pack: inv.pack,
          input_tokens: inv.inputTokens,
          output_tokens: inv.outputTokens,
          cost_usd: inv.costUsd,
          calls_used: inv.callsUsed,
          summary: inv.summary,
          insufficient_evidence: inv.insufficientEvidence,
          evidence_strength: inv.evidenceStrength,
          validation_stats: inv.validationStats,
          failure_reason: inv.failureReason,
          created_at: inv.createdAt,
          started_at: inv.startedAt,
          completed_at: inv.completedAt,
          cancelled_at: inv.cancelledAt,
        },
        findings,
        recommendations,
      };
    });
  }

  async cancelInvestigation(actor: AiActor, investigationId: string) {
    if (!isUuid(investigationId)) throw new ProblemException(400, 'invalid_id', 'investigation id must be a UUID');
    abortActiveInvestigation(investigationId);

    return withTenant(this.db, actor.organizationId, async (tx) => {
      const [inv] = await tx
        .select({ id: schema.aiInvestigations.id, status: schema.aiInvestigations.status })
        .from(schema.aiInvestigations)
        .where(
          and(
            eq(schema.aiInvestigations.organizationId, actor.organizationId),
            eq(schema.aiInvestigations.id, investigationId),
          ),
        )
        .for('update');
      if (!inv) throw new ProblemException(404, 'not_found', 'investigation not found');

      if (inv.status === 'queued' || inv.status === 'running') {
        await tx
          .update(schema.aiInvestigations)
          .set({ status: 'cancelled', cancelledAt: new Date() })
          .where(
            and(
              eq(schema.aiInvestigations.organizationId, actor.organizationId),
              eq(schema.aiInvestigations.id, investigationId),
            ),
          );
      }

      await recordAudit(tx, {
        organizationId: actor.organizationId,
        actorType: 'user',
        actorId: actor.userId,
        action: 'ai.investigation.cancelled',
        targetType: 'ai_investigation',
        targetId: investigationId,
        data: {},
        ...actor.audit,
      });

      return { id: investigationId, status: 'cancelled' };
    });
  }

  async decideRecommendation(
    actor: AiActor,
    recommendationId: string,
    decision: 'approved' | 'rejected',
    note?: string,
  ) {
    if (!isUuid(recommendationId)) throw new ProblemException(400, 'invalid_id', 'recommendation id must be a UUID');

    return withTenant(this.db, actor.organizationId, async (tx) => {
      const [rec] = await tx
        .select()
        .from(schema.aiRecommendations)
        .where(
          and(
            eq(schema.aiRecommendations.organizationId, actor.organizationId),
            eq(schema.aiRecommendations.id, recommendationId),
          ),
        )
        .for('update');
      if (!rec) throw new ProblemException(404, 'not_found', 'recommendation not found');

      const [inv] = await tx
        .select({ incidentId: schema.aiInvestigations.incidentId })
        .from(schema.aiInvestigations)
        .where(
          and(
            eq(schema.aiInvestigations.organizationId, actor.organizationId),
            eq(schema.aiInvestigations.id, rec.investigationId),
          ),
        )
        .limit(1);

      const now = new Date();
      await tx
        .update(schema.aiRecommendations)
        .set({
          status: decision,
          decidedBy: actor.userId,
          decisionNote: note ? note.slice(0, 500) : null,
          decidedAt: now,
        })
        .where(
          and(
            eq(schema.aiRecommendations.organizationId, actor.organizationId),
            eq(schema.aiRecommendations.id, recommendationId),
          ),
        );

      if (inv) {
        await tx.insert(schema.incidentEvents).values({
          id: uuidv7(),
          organizationId: actor.organizationId,
          incidentId: inv.incidentId,
          actorType: 'user',
          actorId: actor.userId,
          kind: 'recommendation_decision',
          data: { recommendation_id: recommendationId, decision, note: note ?? null },
        });
      }

      await recordAudit(tx, {
        organizationId: actor.organizationId,
        actorType: 'user',
        actorId: actor.userId,
        action: `ai.recommendation.${decision}`,
        targetType: 'ai_recommendation',
        targetId: recommendationId,
        data: { investigation_id: rec.investigationId },
        ...actor.audit,
      });

      return { id: recommendationId, status: decision, decided_at: now.toISOString() };
    });
  }
}
