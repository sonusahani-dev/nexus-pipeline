import type { Route } from './types.js';
import { org } from './types.js';

/** Metric routes (task 3.15). Both reuse `event.read` (owner decision Q5). */
export const ROUTES: Route[] = [
  org('GET', '/orgs/:orgId/metrics/series', 'event.read'),
  org('GET', '/orgs/:orgId/metrics/query', 'event.read'),
];
