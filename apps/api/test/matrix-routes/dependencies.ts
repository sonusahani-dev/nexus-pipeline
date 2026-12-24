import type { Route } from './types.js';
import { org } from './types.js';

/** Service dependency routes (task 3.10, plan A4.7 case 8): project.read to read the graph, project.manage to change it. */
export const ROUTES: Route[] = [
  org('GET', '/orgs/:orgId/projects/:projectId/service-graph', 'project.read'),
  org('POST', '/orgs/:orgId/projects/:projectId/service-dependencies', 'project.manage'),
  org('PATCH', '/orgs/:orgId/projects/:projectId/service-dependencies/:depId', 'project.manage'),
  org('DELETE', '/orgs/:orgId/projects/:projectId/service-dependencies/:depId', 'project.manage'),
  org('GET', '/orgs/:orgId/projects/:projectId/services/:serviceId/dependencies', 'project.read'),
];
