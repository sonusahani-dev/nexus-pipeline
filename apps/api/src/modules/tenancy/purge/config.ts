/**
 * Organization purge configuration (task 3.17). The retention duration is a PENDING OWNER DECISION (3.17a, FD-6): there is deliberately NO default.
 * `NEXUS_ORG_PURGE_RETENTION_DAYS` unset or empty = the mechanism is DISABLED and no organization data is ever purged. A set value must be an integer
 * number of days within [ORG_PURGE_MIN_DAYS, ORG_PURGE_MAX_DAYS]; anything else (0, negative, fractional, text) is a startup error, never clamped,
 * so a typo can never turn into "purge immediately". Enabling the purge is therefore always an explicit operator act.
 */
export const ORG_PURGE_ENV = 'NEXUS_ORG_PURGE_RETENTION_DAYS';
/** Safety floor: at least one full day between deletion and purge (also enforced by the database function list_purgeable_organizations). */
export const ORG_PURGE_MIN_DAYS = 1;
export const ORG_PURGE_MAX_DAYS = 3650;

export type OrgPurgeConfig = { enabled: false } | { enabled: true; retentionDays: number };
export const ORG_PURGE_CONFIG = Symbol('ORG_PURGE_CONFIG');

export function resolveOrgPurgeConfig(env: NodeJS.ProcessEnv = process.env): OrgPurgeConfig {
  const raw = env[ORG_PURGE_ENV];
  if (raw === undefined || raw.trim() === '') return { enabled: false };
  const s = raw.trim();
  const n = /^[0-9]+$/.test(s) ? Number(s) : NaN; // digits only: rejects negatives, fractions, exponents, hex, text
  if (!Number.isInteger(n) || n < ORG_PURGE_MIN_DAYS || n > ORG_PURGE_MAX_DAYS) {
    throw new Error(`${ORG_PURGE_ENV} must be an integer between ${ORG_PURGE_MIN_DAYS} and ${ORG_PURGE_MAX_DAYS} (days), or unset to disable the organization purge; got '${s.slice(0, 40)}'`);
  }
  return { enabled: true, retentionDays: n };
}
