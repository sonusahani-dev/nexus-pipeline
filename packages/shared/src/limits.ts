// Proposed limits and targets (ADR-004 3.6, SDK-SPEC 2.4; assumption A-8): configurable defaults, not guarantees.
export const LIMITS = {
  /** Compressed request body. */
  maxCompressedBytes: 1 * 1024 * 1024,
  /** Decompressed request body (zip-bomb guard). */
  maxDecompressedBytes: 5 * 1024 * 1024,
  maxEventsPerRequest: 100,
  maxEventBytes: 64 * 1024,
  maxMessageBytes: 8 * 1024,
  maxFrames: 50,
  maxAttributeKeys: 64,
  maxAttributeKeyLength: 128,
  maxAttributeValueBytes: 4 * 1024,
  maxIdempotencyKeyLength: 128,
  maxServicesPerProject: 50,
  /** Serialized log `payload.body` (larger bodies are dropped and flagged `body_truncated`). */
  maxLogBodyBytes: 16 * 1024,
  /** Depth limit for log bodies (SDK-SPEC section 6). */
  maxLogBodyDepth: 6,
} as const;

export const CLOCK = {
  /** Accept occurred_at from this long before receipt... */
  maxAgeMs: 24 * 3600_000,
  /** ...to this long after receipt; later values are clamped to receipt time. */
  maxFutureMs: 5 * 60_000,
  /** Older than this (but inside maxAge) is flagged `late`. */
  lateAfterMs: 120_000,
} as const;

/** Project key format: nxs_<env>_<prefix>_<secret> (ADR-004 3.4). */
export const KEY_FORMAT = /^nxs_(development|staging|production)_([a-z0-9]{12})_([A-Za-z0-9_-]{32,})$/;
