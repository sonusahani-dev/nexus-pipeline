// Phase 6 Integrations Service: GitHub least-privilege connection & commit comparison, Slack webhook formatting.
// Strictly honors ADR-001 (imports only platform, @nexus/database, @nexus/shared) and PRD P2 (no autonomous PR/patch generation).
import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { isUuid, schema, withTenant, type Db } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import {
  DB_APP,
  KEYRING,
  ProblemException,
  channelAad,
  recordAudit,
  type AuditEntry,
  type Keyring,
} from '../platform/index.js';

export interface IntegrationActor {
  userId: string;
  organizationId: string;
  audit: Pick<AuditEntry, 'requestId' | 'ip' | 'userAgent'>;
}

export interface CreateIntegrationInput {
  kind: 'github' | 'slack';
  name: string;
  repository?: string;
  token?: string;
  webhook_url?: string;
}

export interface CompareCommitsInput {
  deployment_id?: string;
  repository: string;
  commit_sha: string;
  previous_sha?: string;
  commit_summary?: string;
  files_changed?: number;
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA_RE = /^[0-9a-f]{7,40}$/i;

export function formatSlackIncidentPayload(input: {
  incidentNumber: number;
  title: string;
  severity: string;
  status: string;
  url: string;
}) {
  return {
    text: `[NEXUS] ${input.severity.toUpperCase()} Incident #${input.incidentNumber}: ${input.title} (${input.status})`,
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `*Incident #${input.incidentNumber}* (${input.severity})\n${input.title}\nStatus: \`${input.status}\``,
        },
      },
      {
        type: 'context',
        elements: [{ type: 'mrkdwn', text: `Link: ${input.url}` }],
      },
    ],
  };
}

@Injectable()
export class IntegrationsService {
  constructor(
    @Inject(DB_APP) private readonly db: Db,
    @Inject(KEYRING) private readonly keyring: Keyring,
  ) {}

  async list(organizationId: string) {
    return withTenant(this.db, organizationId, async (tx) => {
      const items = await tx
        .select({
          id: schema.integrations.id,
          kind: schema.integrations.kind,
          name: schema.integrations.name,
          display_hint: schema.integrations.displayHint,
          enabled: schema.integrations.enabled,
          created_at: schema.integrations.createdAt,
        })
        .from(schema.integrations)
        .where(and(eq(schema.integrations.organizationId, organizationId), isNull(schema.integrations.deletedAt)))
        .orderBy(desc(schema.integrations.createdAt));
      return { items };
    });
  }

  async connect(actor: IntegrationActor, input: CreateIntegrationInput) {
    const id = uuidv7();
    let displayHint = '';
    let secretJson = '';

    if (input.kind === 'github') {
      if (!input.repository || !REPO_RE.test(input.repository)) {
        throw new ProblemException(422, 'invalid_repository', 'repository must be in owner/repo format');
      }
      if (!input.token || input.token.trim().length < 8) {
        throw new ProblemException(422, 'invalid_token', 'read-only GitHub token is required');
      }
      displayHint = input.repository;
      secretJson = JSON.stringify({ repository: input.repository, token: input.token.trim() });
    } else {
      if (!input.webhook_url) {
        throw new ProblemException(422, 'invalid_webhook', 'Slack webhook_url is required');
      }
      let parsed: URL;
      try {
        parsed = new URL(input.webhook_url);
      } catch {
        throw new ProblemException(422, 'invalid_webhook', 'Slack webhook_url must be a valid URL');
      }
      if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'hooks.slack.com') {
        throw new ProblemException(422, 'unsafe_webhook_url', 'Slack webhook_url must use https://hooks.slack.com/');
      }
      displayHint = `${parsed.hostname}/...`;
      secretJson = JSON.stringify({ webhook_url: input.webhook_url });
    }

    const aad = channelAad(actor.organizationId, id, input.kind, 'config');
    const sealed = this.keyring.seal(secretJson, aad);

    return withTenant(this.db, actor.organizationId, async (tx) => {
      await tx.insert(schema.integrations).values({
        id,
        organizationId: actor.organizationId,
        kind: input.kind,
        name: input.name.trim(),
        configEncrypted: sealed.blob,
        keyId: sealed.keyId,
        displayHint,
        enabled: true,
        createdBy: actor.userId,
      });

      await recordAudit(tx, {
        organizationId: actor.organizationId,
        actorType: 'user',
        actorId: actor.userId,
        action: `integration.${input.kind}.connected`,
        targetType: 'integration',
        targetId: id,
        data: { kind: input.kind, display_hint: displayHint },
        ...actor.audit,
      });

      return { id, kind: input.kind, name: input.name.trim(), display_hint: displayHint, enabled: true };
    });
  }

  async disconnect(actor: IntegrationActor, integrationId: string) {
    if (!isUuid(integrationId)) throw new ProblemException(400, 'invalid_id', 'integration id must be a UUID');
    return withTenant(this.db, actor.organizationId, async (tx) => {
      const [row] = await tx
        .select({ id: schema.integrations.id, kind: schema.integrations.kind })
        .from(schema.integrations)
        .where(
          and(
            eq(schema.integrations.organizationId, actor.organizationId),
            eq(schema.integrations.id, integrationId),
            isNull(schema.integrations.deletedAt),
          ),
        )
        .limit(1);
      if (!row) throw new ProblemException(404, 'not_found', 'integration not found');

      const now = new Date();
      await tx
        .update(schema.integrations)
        .set({ enabled: false, deletedAt: now, configEncrypted: null, keyId: null, updatedAt: now })
        .where(and(eq(schema.integrations.organizationId, actor.organizationId), eq(schema.integrations.id, integrationId)));

      await recordAudit(tx, {
        organizationId: actor.organizationId,
        actorType: 'user',
        actorId: actor.userId,
        action: `integration.${row.kind}.disconnected`,
        targetType: 'integration',
        targetId: integrationId,
        data: {},
        ...actor.audit,
      });

      return { id: integrationId, disconnected: true };
    });
  }

  /**
   * Records read-only GitHub commit comparison context for a deployment (no patch or PR generation).
   */
  async recordCommitContext(actor: IntegrationActor, input: CompareCommitsInput) {
    if (!REPO_RE.test(input.repository)) throw new ProblemException(422, 'invalid_repository', 'repository must be owner/repo');
    if (!SHA_RE.test(input.commit_sha)) throw new ProblemException(422, 'invalid_sha', 'commit_sha must be hex');
    if (input.previous_sha && !SHA_RE.test(input.previous_sha)) {
      throw new ProblemException(422, 'invalid_sha', 'previous_sha must be hex');
    }

    const compareUrl = input.previous_sha
      ? `https://github.com/${input.repository}/compare/${input.previous_sha}...${input.commit_sha}`
      : `https://github.com/${input.repository}/commit/${input.commit_sha}`;

    const id = uuidv7();
    return withTenant(this.db, actor.organizationId, async (tx) => {
      await tx.insert(schema.githubCommitContexts).values({
        id,
        organizationId: actor.organizationId,
        deploymentId: input.deployment_id && isUuid(input.deployment_id) ? input.deployment_id : null,
        repository: input.repository,
        commitSha: input.commit_sha,
        previousSha: input.previous_sha ?? null,
        compareUrl,
        commitSummary: input.commit_summary?.slice(0, 500) ?? null,
        filesChanged: input.files_changed ?? 0,
      });

      return {
        id,
        repository: input.repository,
        commit_sha: input.commit_sha,
        previous_sha: input.previous_sha ?? null,
        compare_url: compareUrl,
        files_changed: input.files_changed ?? 0,
      };
    });
  }
}
