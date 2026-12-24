import type { Route } from './types.js';
import { org } from './types.js';

/** Log routes (task 3.14). No histogram route: it is blocked on the S-4 decision (FD-4). */
export const ROUTES: Route[] = [
  org('GET', '/orgs/:orgId/logs', 'event.read'),
  org('GET', '/orgs/:orgId/logs/:id', 'event.read'),
];
