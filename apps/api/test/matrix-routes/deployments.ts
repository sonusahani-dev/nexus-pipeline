import type { Route } from './types.js';
import { credential, org } from './types.js';

/** Deployment routes (task 3.12): the read API (deployment.read, viewer+) and the credential-scoped CI adapter. There is NO human-session write route (FD-12). */
export const ROUTES: Route[] = [
  org('GET', '/orgs/:orgId/deployments', 'deployment.read'),
  org('GET', '/orgs/:orgId/deployments/:id', 'deployment.read'),
  org('GET', '/orgs/:orgId/deployments/:id/impact', 'deployment.read'),
  credential('POST', '/ingest/deployments'),
];
