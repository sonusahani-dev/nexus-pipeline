import type { Route } from './types.js';
import { org } from './types.js';

/** Error group status routes (task 3.7). Add one `org(method, path, permission)` row per route (path params like :ruleId are filled with random ids by the generated matrix). */
export const ROUTES: Route[] = [org('PATCH', '/orgs/:orgId/errors/:id', 'incident.manage')];
