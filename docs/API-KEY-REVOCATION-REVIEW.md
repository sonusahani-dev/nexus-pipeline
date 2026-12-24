# API key cache and revocation review (Phase 2, workstream B2)

Scope: `apps/api/src/modules/catalog/api-key.service.ts` (`ApiKeyService`), the management endpoints in `catalog.controller.ts`, and the ingestion path that calls `authenticate()`.
Tests: `apps/api/test/catalog-api-keys.test.ts` (plus `ingest.test.ts` for the pre-existing TTL test).

## How authentication works

1. `Authorization: Bearer nxs_<env>_<prefix>_<secret>` is parsed; malformed input costs one dummy hash (no timing oracle on format).
2. `lookup(prefix)` reads the in-process cache; on a miss it calls the SECURITY DEFINER function `auth_lookup_api_key(prefix)` (pre-tenant, ADR-003 3.4) and then, **tenant-scoped**, loads the environment name and `projects.archived_at`. The result (positive or negative) is cached.
3. The secret is compared in constant time against the cached SHA-256 hash, then status / `revoke_at` / archived project / environment are evaluated **on every request** against the injected clock.

## Behavior by revocation cause

| Cause | Mechanism | Same API process | Other API instances |
|---|---|---|---|
| `status = 'revoked'` (revoke endpoint) | cached `status` | **Immediate**: `revoke` calls `ApiKeyService.invalidate(prefix)` after the transaction commits | Within `KEY_CACHE_TTL_MS` (30 s) |
| `revoke_at` passes (rotation overlap, 24 h) | `revoke_at` is cached but compared with `clock.now()` on every request | Immediate at the instant | Immediate at the instant (the time check is not cached); only a `revoke_at` set while an entry is cached waits up to 30 s to be noticed, which is irrelevant for a 24 h overlap |
| Project archived | `projects.archived_at` loaded in the tenant-scoped follow-up query (the pre-tenant function does not return it); `archive` invalidates all the project's key prefixes | Immediate | Within 30 s |
| Key created | prefix invalidated on create | Immediate | A prefix negatively cached on another instance starts working within `KEY_NEGATIVE_TTL_MS` (5 s) |

Archived and revoked keys give the same 401 detail ("project key revoked") so the response is not an oracle about project state.
A project row that cannot be found fails closed (treated as archived).

## Changes made in this review

- `invalidate(...prefixes)` hook, called after the revoke / archive / rotate / create transactions commit (never before: a failed transaction must not drop good cache entries).
- Bounded cache: LRU by insertion order with a hard cap of `KEY_CACHE_MAX_ENTRIES = 10_000` prefixes (a hit refreshes recency, overflow evicts the oldest). A flood of random prefixes can therefore never hold more than 10k small entries.
- Negative results (unknown prefix) cached for `KEY_NEGATIVE_TTL_MS = 5 s` instead of 30 s: they still absorb a key-guessing flood (one DB lookup per prefix per 5 s) but a legitimately created key is not hidden for long.
- Archived projects now revoke their keys (`projectArchived` in the cache entry; the check happens in `authenticate`, after the secret comparison).
- Database errors are not cached (503 with `Retry-After`, unchanged).

## Multi-instance caveat (documented limit)

There is no cross-instance invalidation (no pub/sub, no polling). With N API instances a revocation made through instance A is enforced on instance B within at most `KEY_CACHE_TTL_MS` = **30 s** (worst case: B cached the key just before the revoke). This is the accepted SLO; it is asserted with a second `ApiKeyService` instance and a fake clock. If a stricter bound is needed later, options are: lower the TTL (more DB lookups; the lookup is a single indexed read), or `LISTEN/NOTIFY` on revoke to call `invalidate()` on every instance. Not needed for the MVP.
`touch()` (last_used_at) is unchanged: at most one write per key per minute per instance.

## Residual risks and notes

- A revoked key remains usable for up to 30 s on other instances. Rotate-with-overlap is the recommended way to retire a key; "revoke now" is for compromise and is immediate on the instance that served the request.
- The cache is per process and keyed by prefix only; a prefix collision across tenants is impossible by design (`api_keys.prefix` is globally unique).
- `last_used_at` is visible to admins in the key list; the secret and hash are never returned by any endpoint (`list`, `revoke`), and the full key appears only in the `create` and `rotate` responses (`Cache-Control: no-store`). Audit rows (`api_key.created|revoked|rotated`) contain ids, prefix, environment and name only.
- At most 50 non-revoked keys per project (`key_limit_reached`, 409) bounds table growth by a compromised admin account.

## Test coverage

- revoke -> ingestion 401 immediately in-process although the key was cached; revoke idempotent and audited once.
- archive -> ingestion 401 immediately in-process; no new keys or rotations on archived projects.
- Second instance with injected clock (`CLOCK` shape `{ now }`): still accepts at `TTL - 1 ms`, rejects at `TTL + 1 ms`, for revoked keys and for archived projects.
- Rotation: old key works inside the overlap, a clock past `revoke_at` rejects it, explicit revoke of a rotating key is immediate.
- Negative-cache expiry and `invalidate()`; LRU bound (cap shrunk through `cacheLimit` in the test; the production constant is asserted to be 10 000).

## Addendum (18 November 2026, Phase 3 task 3.0b): organization deletion

Deleting an organization now revokes every API key of the organization inside the deletion transaction and, after commit, drops the in-process cache entries of that organization (`ApiKeyService.invalidateOrganization`). On the instance that processed the request the keys stop ingesting at once; on other instances the 30 s cache TTL still applies, bounded further by the `organizations.deleted_at` check on every cache miss. A per-organization tombstone prevents a lookup that was already in flight from re-caching a live entry after the invalidation, and key create/rotate take a shared lock on the organization row so no active key can be created in an organization being deleted. Evidence: `apps/api/test/org-deletion.test.ts`.
