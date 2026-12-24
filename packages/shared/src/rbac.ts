// Role and permission matrix (SECURITY.md 4, ADR-008). The single source of truth: backend guards, services and tests import
// it; the frontend may import it ONLY to hide controls (the backend enforces everything).
export const ROLES = ['viewer', 'engineer', 'admin', 'owner'] as const;
export type Role = (typeof ROLES)[number];

/** Strictly increasing privilege: viewer < engineer < admin < owner. */
export const ROLE_RANK: Record<Role, number> = { viewer: 1, engineer: 2, admin: 3, owner: 4 };
export const isRole = (v: unknown): v is Role => typeof v === 'string' && (ROLES as readonly string[]).includes(v);

/** Roles that can be granted through an invitation (ownership is transferred explicitly, never invited). */
export const INVITABLE_ROLES = ['viewer', 'engineer', 'admin'] as const satisfies readonly Role[];

export const PERMISSIONS = [
  'org.read',
  'org.settings.update',
  'org.delete',
  'org.ownership.transfer',
  'member.read',
  'member.invite',
  'member.role.update',
  'member.remove',
  'project.read',
  'project.manage',
  'apikey.read',
  'apikey.create',
  'apikey.revoke',
  'error.read',
  'event.read',
  'incident.read',
  'incident.manage',
  'incident.moderate',
  'rule.read',
  'rule.manage',
  'deployment.read',
  'channel.read',
  'channel.manage',
  'audit.read',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const VIEWER: Permission[] = ['org.read', 'member.read', 'project.read', 'error.read', 'event.read', 'incident.read', 'rule.read', 'deployment.read'];
const ENGINEER: Permission[] = [...VIEWER, 'incident.manage', 'channel.read'];
const ADMIN: Permission[] = [...ENGINEER, 'org.settings.update', 'member.invite', 'member.role.update', 'member.remove', 'project.manage', 'apikey.read', 'apikey.create', 'apikey.revoke', 'audit.read', 'rule.manage', 'channel.manage', 'incident.moderate'];
const OWNER: Permission[] = [...ADMIN, 'org.delete', 'org.ownership.transfer'];

export const ROLE_PERMISSIONS: Record<Role, ReadonlySet<Permission>> = {
  viewer: new Set(VIEWER),
  engineer: new Set(ENGINEER),
  admin: new Set(ADMIN),
  owner: new Set(OWNER),
};

export const can = (role: Role, permission: Permission): boolean => ROLE_PERMISSIONS[role].has(permission);

/**
 * Hierarchy rule for member management. An actor may touch (invite to / change / remove) a member only if the actor strictly
 * outranks the member's CURRENT role, or is the owner; and may grant a role only up to (never above) its own, never `owner`
 * (ownership moves only through the explicit transfer operation). Owners are never touched by non-owners; an owner may demote or remove another owner (the last owner is protected by the membership service).
 */
export function canManageMember(actor: Role, target: Role, newRole?: Role): boolean {
  if (newRole === 'owner') return false;
  if (actor === 'owner') return true; // last-owner protection is enforced by the membership service
  if (ROLE_RANK[actor] <= ROLE_RANK[target]) return false;
  if (newRole && ROLE_RANK[newRole] > ROLE_RANK[actor]) return false;
  return can(actor, 'member.role.update');
}
