// Public surface of the metrics module. Other modules import only from here.
export { MetricsModule, MetricsReadModule } from './metrics.module.js';
export { MetricPointWriter, type MetricsWriteOutcome } from './metric-writer.js';
export { MetricsReader, READER_MAX_WINDOW_MS, type AggregateParams, type AggregateResult, type ReaderAggregation } from './metrics-reader.js';
export { METRICS_QUERY_OPTIONS, DEFAULT_METRICS_QUERY_OPTIONS, type MetricsQueryOptions } from './metrics-read.service.js';
export { SERIES_CAP_PER_PROJECT } from './series-key.js';

import type { EventWriter } from '../platform/index.js';
import type { StoredOf } from '@nexus/shared';
/** The write interface implemented by MetricPointWriter (registered by telemetry/register-writers.ts). */
export type MetricsWriter = EventWriter<StoredOf<'metric'>>;
