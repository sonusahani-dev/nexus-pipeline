// Organization sub-navigation (Phase 3). One entry per feature page; a workstream flips its own `enabled` to true when its page exists, so the
// navigation never links to a missing page. `permission` hides the link for roles that cannot use the page (the API enforces the permission anyway).
import type { Permission } from './rbac';

export interface NavItem { href: string; label: string; permission: Permission; enabled: boolean }

export const ORG_NAV: NavItem[] = [
  { href: 'errors', label: 'Errors', permission: 'error.read', enabled: true },
  { href: 'incidents', label: 'Incidents', permission: 'incident.read', enabled: true },
  { href: 'rules', label: 'Rules', permission: 'rule.read', enabled: true },
  { href: 'logs', label: 'Logs', permission: 'event.read', enabled: true },
  { href: 'metrics', label: 'Metrics', permission: 'event.read', enabled: true },
  { href: 'deployments', label: 'Deployments', permission: 'deployment.read', enabled: true },
  { href: 'channels', label: 'Channels', permission: 'channel.read', enabled: true },
  { href: 'projects', label: 'Projects', permission: 'project.read', enabled: true }, // service graph entry (task 3.10)
  { href: 'members', label: 'Members', permission: 'member.read', enabled: true },
];
