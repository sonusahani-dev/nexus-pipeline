// Re-export of the shared permission matrix. Used ONLY to hide controls; the API enforces everything.
export { can, canManageMember, INVITABLE_ROLES, ROLES, isRole } from '../../../packages/shared/src/rbac';
export type { Role, Permission } from '../../../packages/shared/src/rbac';
