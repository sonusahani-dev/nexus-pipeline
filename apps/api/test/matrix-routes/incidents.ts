import type { Route } from './types.js';
import { org } from './types.js';

/** Incident routes (tasks 3.9, 3.11). One `org(method, path, permission)` row per route (path params like :id are filled with random ids by the generated matrix). */
export const ROUTES: Route[] = [
  org('GET', '/orgs/:orgId/incidents', 'incident.read'),
  org('POST', '/orgs/:orgId/incidents', 'incident.manage'),
  org('GET', '/orgs/:orgId/incidents/summary', 'incident.read'),
  org('GET', '/orgs/:orgId/incidents/:id', 'incident.read'),
  org('PATCH', '/orgs/:orgId/incidents/:id', 'incident.manage'),
  org('POST', '/orgs/:orgId/incidents/:id/transitions', 'incident.manage'),
  org('PUT', '/orgs/:orgId/incidents/:id/assignee', 'incident.manage'),
  org('POST', '/orgs/:orgId/incidents/:id/suppression', 'incident.manage'),
  org('DELETE', '/orgs/:orgId/incidents/:id/suppression', 'incident.manage'),
  org('GET', '/orgs/:orgId/incidents/:id/timeline', 'incident.read'),
  org('GET', '/orgs/:orgId/incidents/:id/links', 'incident.read'),
  org('POST', '/orgs/:orgId/incidents/:id/links', 'incident.manage'),
  org('DELETE', '/orgs/:orgId/incidents/:id/links/:linkId', 'incident.manage'),
  org('GET', '/orgs/:orgId/incidents/:id/related-candidates', 'incident.read'),
  org('GET', '/orgs/:orgId/incidents/:id/comments', 'incident.read'),
  org('POST', '/orgs/:orgId/incidents/:id/comments', 'incident.manage'),
  org('PATCH', '/orgs/:orgId/incidents/:id/comments/:commentId', 'incident.manage'),
  org('DELETE', '/orgs/:orgId/incidents/:id/comments/:commentId', 'incident.manage'), // extra in-test rule: deleting another member's comment needs incident.moderate (engineer 403)
];
