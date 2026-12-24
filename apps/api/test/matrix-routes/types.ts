// Route table row types shared by security-matrix.test.ts and the per-feature route files (Phase 3). One file per feature owner keeps parallel
// work conflict-free. A row is REQUIRED for every route the application registers: the completeness test fails for a missing or stale row.
import type { Permission } from '@nexus/shared';

export type Kind = 'public' | 'credential' | 'authed' | 'org';
export interface Route { m: string; p: string; kind: Kind; perm?: Permission }
export const org = (m: string, p: string, perm: Permission): Route => ({ m, p, kind: 'org', perm });
export const credential = (m: string, p: string): Route => ({ m, p, kind: 'credential' });
