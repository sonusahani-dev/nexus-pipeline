/** Bounds enforced by the OTLP decoders (wire and JSON). Everything is allocation-limited by construction. */
export const OTLP_LIMITS = {
  /** Log records per request (more is a 413 with an actionable message: lower the exporter batch size). */
  maxLogRecords: 1000,
  /** Data points per request, of any kind. */
  maxDataPoints: 2000,
  maxResources: 100,
  /** Total protobuf fields read in one request (CPU bound independent of how the bytes are laid out). */
  maxFields: 400_000,
  /** AnyValue nesting (array/kvlist). Deeper input is rejected, not truncated. */
  maxDepth: 16,
  /** Attributes kept per element; further ones are skipped (not allocated). */
  maxAttributesKept: 128,
  /** Entries kept per array/kvlist value. */
  maxCollectionKept: 64,
  /** Bytes kept per decoded string (the rest of the field is skipped). */
  maxStringBytes: 64 * 1024,
  maxKeyBytes: 256,
} as const;
