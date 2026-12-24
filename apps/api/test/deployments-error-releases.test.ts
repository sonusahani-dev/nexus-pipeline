// Task 3.12, FD-5 edit 2: error_groups.first_seen_release / last_seen_release set by ErrorGroupingService; everything else about grouping is unchanged.
// Events go through the real ingestion endpoint and the real worker handler (no job sender: the fast path is not under test here).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootApp, pools, tenant, type Booted } from './helpers.js';
import { groupRow, ingestAndProcess, mk, telemetryWith } from './fast-path-util.js';

let api: Booted;
beforeAll(async () => { api = await bootApp(); });
afterAll(async () => { await api.close(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const telemetry = telemetryWith();
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const at = (t: Awaited<ReturnType<typeof tenant>>, evs: unknown[]) => ingestAndProcess(api, t, evs, telemetry).then((x) => x.run());

describe('release columns on error groups', () => {
  it('first_seen_release is fixed at insert (earliest event of the first batch); last_seen_release follows the newest occurrence', async () => {
    const t = await tenant('rel-basic');
    await at(t, [mk('TypeError', 'fn', { occurred_at: ago(30), release: 'v1' }), mk('TypeError', 'fn', { occurred_at: ago(20), release: 'v1' })]);
    let [g] = await groupRow(t.organizationId);
    expect(g).toMatchObject({ first_seen_release: 'v1', last_seen_release: 'v1', occurrence_count: '2' });
    await at(t, [mk('TypeError', 'fn', { occurred_at: ago(10), release: 'v2' })]);
    [g] = await groupRow(t.organizationId);
    expect(g).toMatchObject({ first_seen_release: 'v1', last_seen_release: 'v2', occurrence_count: '3' });
  });

  it('a batch spanning two releases: first = release of the earliest event, last = release of the newest, regardless of arrival order', async () => {
    const t = await tenant('rel-batch');
    await at(t, [mk('Err', 'f2', { occurred_at: ago(5), release: 'new' }), mk('Err', 'f2', { occurred_at: ago(50), release: 'old' }), mk('Err', 'f2', { occurred_at: ago(25), release: 'mid' })]);
    const [g] = await groupRow(t.organizationId);
    expect(g).toMatchObject({ first_seen_release: 'old', last_seen_release: 'new' });
  });

  it('a late (older) event with another release changes neither column; a newer event WITHOUT a release keeps last_seen_release', async () => {
    const t = await tenant('rel-late');
    await at(t, [mk('Err', 'f3', { occurred_at: ago(30), release: 'v1' })]);
    await at(t, [mk('Err', 'f3', { occurred_at: ago(20), release: 'v2' })]);
    await at(t, [mk('Err', 'f3', { occurred_at: ago(60), release: 'v0' })]); // older than everything: arrives late
    let [g] = await groupRow(t.organizationId);
    expect(g).toMatchObject({ first_seen_release: 'v1', last_seen_release: 'v2', occurrence_count: '3' });
    const noRelease = mk('Err', 'f3', { occurred_at: ago(5) }); delete (noRelease as { release?: unknown }).release;
    await at(t, [noRelease]);
    [g] = await groupRow(t.organizationId);
    expect(g).toMatchObject({ first_seen_release: 'v1', last_seen_release: 'v2', occurrence_count: '4' });
  });

  it('a group first seen without a release stays NULL for first_seen_release but picks up last_seen_release later; duplicates never change anything', async () => {
    const t = await tenant('rel-null');
    const first = mk('Err', 'f4', { occurred_at: ago(30) }); delete (first as { release?: unknown }).release;
    await at(t, [first]);
    let [g] = await groupRow(t.organizationId);
    expect(g).toMatchObject({ first_seen_release: null, last_seen_release: null });
    const second = mk('Err', 'f4', { occurred_at: ago(10), release: 'v5' });
    await at(t, [second]);
    [g] = await groupRow(t.organizationId);
    expect(g).toMatchObject({ first_seen_release: null, last_seen_release: 'v5', occurrence_count: '2' });
    await at(t, [second, { ...second, release: 'v6', occurred_at: ago(1) }].slice(0, 1)); // same event_id again: a duplicate, nothing advances
    [g] = await groupRow(t.organizationId);
    expect(g).toMatchObject({ last_seen_release: 'v5', occurrence_count: '2' });
  });

  it('grouping and fingerprints are unchanged: the same (type, function) lands in one group per service regardless of release; different frames split groups', async () => {
    const t = await tenant('rel-group');
    await at(t, [mk('Boom', 'same', { release: 'a' }), mk('Boom', 'same', { release: 'b' }), mk('Boom', 'other', { release: 'a' }), mk('Boom', 'same', { release: 'a' }, 'second-service')]);
    const groups = await groupRow(t.organizationId);
    expect(groups).toHaveLength(3);
    expect(groups.map((g: any) => g.fp_version)).toEqual(['v1', 'v1', 'v1']);
    expect(new Set(groups.map((g: any) => g.fingerprint)).size).toBe(2); // two distinct fingerprints across three (service, fingerprint) groups
  });
});
