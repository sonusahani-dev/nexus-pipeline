import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { and, eq, ne } from 'drizzle-orm';
import { schema } from '@nexus/database';
import { OrgDeletionRegistry, type OrgDeletionContext, type OrgDeletionParticipant } from '../platform/index.js';
import { ApiKeyService } from './api-key.service.js';

/**
 * Catalog's part of organization deletion (FD-6, task 3.0b): every API key of the organization is revoked in the deletion
 * transaction (an already revoked key keeps its original revoked_at), and after COMMIT the in-process key cache is dropped so the
 * revocation is immediate on this instance. Other instances rely on the documented cache TTL (30 s), and ApiKeyService.authenticate
 * additionally rejects keys of soft-deleted organizations on every cache miss.
 */
@Injectable()
export class ApiKeysOrgDeletion implements OrgDeletionParticipant, OnModuleInit {
  readonly name = 'api_keys';

  constructor(@Inject(OrgDeletionRegistry) private readonly registry: OrgDeletionRegistry, @Inject(ApiKeyService) private readonly keys: ApiKeyService) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async revoke(tx: Parameters<OrgDeletionParticipant['revoke']>[0], ctx: OrgDeletionContext): Promise<Record<string, number>> {
    const k = schema.apiKeys;
    const rows = await tx.update(k).set({ status: 'revoked', revokedAt: ctx.now }).where(and(eq(k.organizationId, ctx.organizationId), ne(k.status, 'revoked'))).returning({ id: k.id });
    return { keysRevoked: rows.length };
  }

  afterCommit(ctx: OrgDeletionContext): void {
    this.keys.invalidateOrganization(ctx.organizationId);
  }
}
