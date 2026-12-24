import { ROUTES as errorsStatus } from './errors-status.js';
import { ROUTES as rules } from './rules.js';
import { ROUTES as incidents } from './incidents.js';
import { ROUTES as dependencies } from './dependencies.js';
import { ROUTES as deployments } from './deployments.js';
import { ROUTES as channels } from './channels.js';
import { ROUTES as logs } from './logs.js';
import { ROUTES as metrics } from './metrics.js';
import { ROUTES as otlp } from './otlp.js';
import type { Route } from './types.js';

export type { Route, Kind } from './types.js';
export { org, credential } from './types.js';
/** Every Phase 3 route row, aggregated. */
export const PHASE3_ROUTES: Route[] = [...errorsStatus, ...rules, ...incidents, ...dependencies, ...deployments, ...channels, ...logs, ...metrics, ...otlp];
