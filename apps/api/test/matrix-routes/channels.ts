import type { Route } from './types.js';
import { org } from './types.js';

/** Notification channel routes (task 3.13). Path params like :ruleId are filled with random ids by the generated matrix. */
export const ROUTES: Route[] = [
  org('GET', '/orgs/:orgId/channels', 'channel.read'),
  org('POST', '/orgs/:orgId/channels', 'channel.manage'),
  org('GET', '/orgs/:orgId/channels/:channelId', 'channel.read'),
  org('PATCH', '/orgs/:orgId/channels/:channelId', 'channel.manage'),
  org('DELETE', '/orgs/:orgId/channels/:channelId', 'channel.manage'),
  org('POST', '/orgs/:orgId/channels/:channelId/test', 'channel.manage'),
  org('POST', '/orgs/:orgId/channels/:channelId/rotate-secret', 'channel.manage'),
  org('GET', '/orgs/:orgId/channels/:channelId/deliveries', 'channel.read'),
  org('GET', '/orgs/:orgId/rules/:ruleId/channels', 'rule.read'),
  org('PUT', '/orgs/:orgId/rules/:ruleId/channels', 'channel.manage'),
];
