import type { Route } from './types.js';
import { org } from './types.js';

/** Rules routes (task 3.8). Path params like :ruleId are filled with random ids by the generated matrix. Channel routes belong to task 3.13. */
export const ROUTES: Route[] = [
  org('GET', '/orgs/:orgId/rules', 'rule.read'),
  org('POST', '/orgs/:orgId/rules', 'rule.manage'),
  org('GET', '/orgs/:orgId/rules/:ruleId', 'rule.read'),
  org('PATCH', '/orgs/:orgId/rules/:ruleId', 'rule.manage'),
  org('DELETE', '/orgs/:orgId/rules/:ruleId', 'rule.manage'),
  org('POST', '/orgs/:orgId/rules/:ruleId/test', 'rule.manage'),
  org('GET', '/orgs/:orgId/rules/:ruleId/firings', 'rule.read'),
];
