/**
 * Deterministic failure: retrying cannot help (tenant mismatch, missing row, corrupt payload, no writer). A job handler that throws
 * this is sent to the dead-letter queue on its FIRST failure; every other error is retried with the queue's backoff. Lives in platform
 * so every module with a job handler (telemetry, rules, incidents, notifications, deployments, ...) shares one meaning.
 */
export class PoisonError extends Error {
  constructor(message: string) { super(message); this.name = 'PoisonError'; }
}
