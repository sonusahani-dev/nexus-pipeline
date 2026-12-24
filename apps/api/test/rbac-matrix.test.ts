// RBAC consistency (task 3.1, owner decision Q8): the permission and role mapping documented in docs/SECURITY.md section 4.1 is
// PARSED from the file and compared with ROLE_PERMISSIONS. Nothing here is a hard-coded copy of the matrix: editing either side
// without the other fails this test. Pure unit test (no database, no HTTP).
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PERMISSIONS, ROLES, ROLE_PERMISSIONS, can, type Permission, type Role } from '@nexus/shared';

const SECURITY_MD = fileURLToPath(new URL('../../../docs/SECURITY.md', import.meta.url));

interface Parsed { heading: string; rows: Array<{ perms: string[]; roles: Record<Role, boolean>; line: number }> }

function parseSection41(): Parsed {
  const lines = fs.readFileSync(SECURITY_MD, 'utf8').split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith('### 4.1'));
  expect(start, 'SECURITY.md has no "### 4.1" section').toBeGreaterThanOrEqual(0);
  let end = lines.findIndex((l, i) => i > start && l.startsWith('### '));
  if (end < 0) end = lines.length;
  const rows: Parsed['rows'] = [];
  let sawHeader = false;
  for (let i = start + 1; i < end; i++) {
    const line = lines[i]!;
    if (!line.trim().startsWith('|')) continue;
    const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    if (cells.length !== 1 + ROLES.length) continue;
    if (/^-+$/.test(cells[0]!.replace(/[:\s]/g, ''))) continue; // separator row
    if (!sawHeader) { // header row: Permission | Viewer | Engineer | Admin | Owner
      expect(cells.map((c) => c.toLowerCase()), 'table header').toEqual(['permission', 'viewer', 'engineer', 'admin', 'owner']);
      sawHeader = true;
      continue;
    }
    const perms = [...cells[0]!.matchAll(/`([a-z]+(?:\.[a-z]+)+)`/g)].map((m) => m[1]!);
    expect(perms.length, `row ${i + 1} lists no permission ids`).toBeGreaterThan(0);
    const roles = {} as Record<Role, boolean>;
    (['viewer', 'engineer', 'admin', 'owner'] as const).forEach((r, idx) => {
      const v = cells[1 + idx]!.toLowerCase();
      expect(['yes', 'no'], `row ${i + 1} role cell "${v}"`).toContain(v);
      roles[r] = v === 'yes';
    });
    rows.push({ perms, roles, line: i + 1 });
  }
  expect(sawHeader, 'section 4.1 table header not found').toBe(true);
  return { heading: lines[start]!, rows };
}

describe('SECURITY.md 4.1 equals ROLE_PERMISSIONS (parsed, not hard-coded)', () => {
  const doc = parseSection41();

  it('every permission is documented exactly once and the document lists nothing that the code does not know', () => {
    const documented = doc.rows.flatMap((r) => r.perms);
    expect(new Set(documented).size, 'a permission appears in two rows').toBe(documented.length);
    expect([...documented].sort()).toEqual([...PERMISSIONS].sort());
  });

  it('every documented role cell equals can(role, permission)', () => {
    for (const row of doc.rows) for (const p of row.perms) for (const r of ROLES) {
      expect(can(r, p as Permission), `${r} ${p} (SECURITY.md line ${row.line})`).toBe(row.roles[r]);
    }
  });

  it('the heading states the real permission count', () => {
    expect(doc.heading).toContain(`${PERMISSIONS.length} permissions`);
    expect(PERMISSIONS.length).toBe(24);
  });

  it('ROLE_PERMISSIONS sizes are strictly nested viewer < engineer < admin < owner and each role is a superset of the previous', () => {
    for (let i = 1; i < ROLES.length; i++) {
      for (const p of ROLE_PERMISSIONS[ROLES[i - 1]!]) expect(ROLE_PERMISSIONS[ROLES[i]!].has(p), `${ROLES[i]} lacks ${p}`).toBe(true);
      expect(ROLE_PERMISSIONS[ROLES[i]!].size).toBeGreaterThan(ROLE_PERMISSIONS[ROLES[i - 1]!].size);
    }
  });
});

describe('owner decisions of 18 November 2026 (task 3.1)', () => {
  const only = (p: Permission, roles: Role[]) => { for (const r of ROLES) expect(can(r, p), `${r} ${p}`).toBe(roles.includes(r)); };

  it('the six approved permissions have exactly the approved role placement', () => {
    only('rule.read', ['viewer', 'engineer', 'admin', 'owner']);
    only('deployment.read', ['viewer', 'engineer', 'admin', 'owner']);
    only('channel.read', ['engineer', 'admin', 'owner']);
    only('rule.manage', ['admin', 'owner']);
    only('channel.manage', ['admin', 'owner']);
    only('incident.moderate', ['admin', 'owner']);
  });

  it('deployment.record is NOT a permission (deployment ingestion stays the supported path) and the 16 ungrounded candidates stay deferred', () => {
    const forbidden = ['deployment.record', 'error.manage', 'log.read', 'metric.read', 'service.manage', 'environment.manage', 'apikey.rotate', 'incident.create', 'incident.assign',
      'incident.suppress', 'incident.comment', 'rule.test', 'rule.delete', 'channel.test', 'deployment.manage', 'notification.read', 'audit.export'];
    for (const p of forbidden) expect((PERMISSIONS as readonly string[]).includes(p), p).toBe(false);
  });

  it('ownership is not an additional ability of the owner for the new permissions (owner has them only through the admin set)', () => {
    for (const p of ['rule.read', 'deployment.read', 'channel.read', 'rule.manage', 'channel.manage', 'incident.moderate'] as Permission[]) {
      expect(can('owner', p)).toBe(can('admin', p) || can('engineer', p) || can('viewer', p));
    }
  });
});
