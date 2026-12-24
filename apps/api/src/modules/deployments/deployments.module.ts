import { Module } from '@nestjs/common';
import { DeploymentCorrelator } from './deployment-correlator.js';
import { DeploymentWriter } from './deployment-writer.js';
import { DeploymentsController, ReleasesController } from './deployments.controller.js';
import { DeploymentsReadService } from './deployments-read.service.js';

/**
 * deployments module (task 3.12, ADR-001 section 5, FD-2). Owns deployment records (deployments), the ingestion write interface (DeploymentWriter, registered
 * in the event writer registry by telemetry), the release correlator and the read API (deployment.read). Deployments are recorded through the ingestion path
 * only (no manual-recording permission; owner decision of 18 November 2026). `rules` must NOT import this module: communication is by queue job
 * (rule-fast-path, link-deployment); `incidents` may import its public correlator. Allowed imports (matrix): platform, catalog, errors.
 * This module is the WRITE and correlation side only and has no HTTP providers, so the worker process can load it without the HTTP stack.
 */
@Module({ providers: [DeploymentWriter, DeploymentCorrelator], exports: [DeploymentWriter, DeploymentCorrelator] })
export class DeploymentsModule {}

/** HTTP read side (deployments API). Loaded by the API process only: it needs the platform guards and DB_APP that the worker composition does not have. */
@Module({ imports: [DeploymentsModule], controllers: [DeploymentsController, ReleasesController], providers: [DeploymentsReadService] })
export class DeploymentsApiModule {}
