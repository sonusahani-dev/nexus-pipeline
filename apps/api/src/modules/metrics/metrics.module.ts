import { Module } from '@nestjs/common';
import { MetricPointWriter } from './metric-writer.js';
import { MetricsController } from './metrics.controller.js';
import { MetricsReader } from './metrics-reader.js';
import { DEFAULT_METRICS_QUERY_OPTIONS, METRICS_QUERY_OPTIONS, MetricsReadService } from './metrics-read.service.js';

/**
 * metrics module (task 3.15; ADR-001 section 5, Phase 3 plan section 6). A small basic-metrics workstream, not an observability platform. Owns
 * metric storage (metric_series, metric_points), the ingestion write interface (MetricPointWriter, registered by telemetry), retention and the
 * public MetricsReader for rules. Allowed imports (matrix): platform, catalog.
 * This module is the WRITE side only and has no platform providers, so the worker process can load it without the HTTP stack.
 */
@Module({ providers: [MetricPointWriter, MetricsReader], exports: [MetricPointWriter, MetricsReader] })
export class MetricsModule {}

/** HTTP read side (series list and bounded query). Loaded by the API process only. */
@Module({ controllers: [MetricsController], providers: [MetricsReadService, { provide: METRICS_QUERY_OPTIONS, useValue: { ...DEFAULT_METRICS_QUERY_OPTIONS } }] })
export class MetricsReadModule {}
