// Public surface of the deployments module. Other modules import only from here.
export { DeploymentsModule, DeploymentsApiModule } from './deployments.module.js';
export { DeploymentWriter, PROJECT_WIDE_SERVICE } from './deployment-writer.js';
export {
  DeploymentCorrelator, MARKER_MAX_MINUTES, SUSPECT_WINDOW_DEFAULT_MINUTES, SUSPECT_WINDOW_MAX_MINUTES,
  type SuspectQuery, type SuspectDeployment, type SuspectReason, type SuspectMarker, type GroupReleaseRef,
} from './deployment-correlator.js';
export { computeImpact, IMPACT_WINDOW_MIN, IMPACT_WINDOW_MAX, IMPACT_WINDOW_DEFAULT, type DeploymentImpact, type ImpactDeployment } from './deployment-impact.js';

import type { EventWriter } from '../platform/index.js';
import type { StoredOf } from '@nexus/shared';
/** The write interface implemented by DeploymentWriter (registered by telemetry/register-writers.ts). */
export type DeploymentsWriter = EventWriter<StoredOf<'deployment'>>;
