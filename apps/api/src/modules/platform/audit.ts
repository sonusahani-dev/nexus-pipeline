import { auditLogs, type TenantTx } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import type { AuthedRequest } from './authz.js';

export interface AuditEntry {
  organizationId: string;
  actorType: 'user' | 'system' | 'api_key' | 'ai';
  actorId?: string | null;
  /** Dotted verb, e.g. `member.role_changed`, `api_key.created`, `project.archived`, `org.ownership_transferred`. */
  action: string;
  targetType?: string;
  targetId?: string;
  /** Structured, NEVER secrets (no tokens, passwords, API key secrets). */
  data?: Record<string, unknown>;
  requestId?: string | undefined;
  ip?: string | undefined;
  userAgent?: string | undefined;
}

/** Request attributes worth recording on every audit row. */
export const auditRequestInfo = (req: AuthedRequest): Pick<AuditEntry, 'requestId' | 'ip' | 'userAgent'> => ({
  requestId: req.requestId,
  ip: req.clientIp,
  userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 400) : undefined,
});

/**
 * Appends an audit row INSIDE the caller's tenant transaction, so the record commits or rolls back atomically with the action
 * it describes (SECURITY.md 10). audit_logs is append-only for the runtime roles (INSERT/SELECT grants + immutability trigger).
 */
export async function recordAudit(tx: TenantTx, e: AuditEntry): Promise<void> {
  await tx.insert(auditLogs).values({
    id: uuidv7(),
    organizationId: e.organizationId,
    actorType: e.actorType,
    actorId: e.actorId ?? null,
    action: e.action,
    targetType: e.targetType ?? null,
    targetId: e.targetId ?? null,
    requestId: e.requestId ?? null,
    ip: e.ip ?? null,
    userAgent: e.userAgent ?? null,
    data: e.data ?? {},
  });
}
