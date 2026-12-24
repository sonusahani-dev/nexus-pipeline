/** Service dependency constants (plan A4.2 / A4.5). One definition: the SQL predicate, the TypeScript predicate and the job all use these. */

/** An observed edge becomes effective after at least this many observations ... */
export const MIN_OBSERVATIONS = 3;
/** ... seen within this many days (the last observation must be newer than now - 7 days). Declared edges never expire. */
export const OBSERVATION_TTL_DAYS = 7;
/** Unit of the flood cap: at most one counted peer.service observation per (source, target) per bucket. */
export const PEER_BUCKET_SECONDS = 60;
/** Cap on distinct co-occurrence traces counted per project per run (plan A4.5). */
export const MAX_TRACES_PER_RUN = 100;
/** Evidence ring buffer size (also a CHECK constraint). */
export const MAX_EVIDENCE_SAMPLES = 5;
/** Default lookback of one inference run, and the hard upper bound of any requested `since`. */
export const DEFAULT_LOOKBACK_MS = 10 * 60_000;
export const MAX_LOOKBACK_MS = 24 * 3600_000;
/** Row limits that bound a single run: services per project, aggregated groups read per service and per query kind. */
export const MAX_SERVICES_PER_PROJECT = 200;
export const MAX_GROUPS_PER_SERVICE = 1000;
export const MAX_EDGES_PER_PROJECT = 5000;
/** Statement timeout of every query of a run. */
export const INFERENCE_STATEMENT_TIMEOUT_MS = 15_000;
/** Pruning: undeclared rows whose last observation is older than this are deleted (plan A4.5). */
export const PRUNE_AFTER_DAYS = 30;
export const PRUNE_BATCH = 2000;
/** Sweeper cadence. The prune task ticks hourly and its singleton key throttles it to once per day per organization. */
export const INFER_SWEEP_EVERY_MS = 5 * 60_000;
export const PRUNE_SWEEP_EVERY_MS = 60 * 60_000;
export const INFER_SINGLETON_SECONDS = 240;
export const PRUNE_SINGLETON_SECONDS = 23 * 3600;
export const SWEEP_PAGE = 500;
export const SWEEP_MAX_PAGES = 20;
