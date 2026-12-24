/**
 * Phase 3 queue definitions (ADR-004 3.9; docs/PHASE3-IMPLEMENTATION-PLAN.md A2.5, A3, A4, B3, M). ONE static table so the owner-run
 * `installQueues` step (no DI) can create every queue and dead-letter queue, and so handlers refer to queues by constant, never by string.
 * The ingest queue keeps its own definition in queue.ts (Phase 1). Retry numbers are the plan's; a module owner may tune ITS entry only
 * (with a test), never another module's.
 *
 * Semantics: `retryLimit` attempts with exponential backoff (pg-boss backoff is NOT proven to equal full jitter, ADR-004 3.3);
 * `expireInSeconds` is the crash-recovery bound of an active job; every queue has a `<name>-dlq` where PoisonError jobs go on their first failure.
 */
export interface QueueDef {
  readonly name: string;
  readonly dlq: string;
  /** pg-boss queue options (createQueue/updateQueue). */
  readonly options: { readonly retryLimit: number; readonly retryDelay: number; readonly retryBackoff: boolean; readonly retryDelayMax: number; readonly expireInSeconds: number };
  /** pg-boss work() options. */
  readonly work: { readonly pollingIntervalSeconds: number; readonly batchSize: number; readonly localConcurrency: number };
}

const q = (name: string, options: Partial<QueueDef['options']> = {}, work: Partial<QueueDef['work']> = {}): QueueDef => ({
  name,
  dlq: `${name}-dlq`,
  options: { retryLimit: 5, retryDelay: 5, retryBackoff: true, retryDelayMax: 300, expireInSeconds: 60, ...options },
  work: { pollingIntervalSeconds: 1, batchSize: 5, localConcurrency: 2, ...work },
});

export const JOB_QUEUES = {
  // Part A: rules, incidents, correlation, service relationships
  ruleFastPath: q('rule-fast-path'),
  evaluateRules: q('evaluate-rules', { retryLimit: 2 }),
  processRuleFiring: q('process-rule-firing', { retryLimit: 8, expireInSeconds: 120 }),
  correlateErrorGroup: q('correlate-error-group'),
  correlationSweep: q('correlation-sweep', { retryLimit: 2, expireInSeconds: 120 }),
  inferServiceDependencies: q('infer-service-dependencies', { retryLimit: 2, expireInSeconds: 120 }),
  pruneServiceDependencies: q('prune-service-dependencies', { retryLimit: 2, expireInSeconds: 120 }),
  // A -> B contract (canonical payloads in the plan, section 4 contract table)
  incidentDomainEvent: q('incident-domain-event', { retryLimit: 8, expireInSeconds: 120 }),
  ruleNotify: q('rule-notify', { retryLimit: 8, expireInSeconds: 120 }),
  // Part B: notifications and deployments
  deliverNotification: q('deliver-notification', { retryLimit: 0, expireInSeconds: 45 }),
  rotateChannelKeys: q('rotate-channel-keys', { retryLimit: 1, expireInSeconds: 300 }),
  linkDeployment: q('link-deployment'),
  // Task 3.17 (mechanism only: the retention duration is a pending owner decision, FD-6)
  purgeOrganization: q('purge-organization', { retryLimit: 5, expireInSeconds: 300 }),
  // Phase 5: AI Investigation
  aiInvestigate: q('ai-investigate', { retryLimit: 1, expireInSeconds: 180 }, { localConcurrency: 2 }),
} as const;

export const ALL_JOB_QUEUES: readonly QueueDef[] = Object.values(JOB_QUEUES);
