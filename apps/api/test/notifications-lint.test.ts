// Task 3.13: static guards for the notifications module. (1) Code that runs as nexus_app must use explicit column lists (the role has no SELECT on the ciphertext columns,
// so `select *` would fail in production and, worse, tempt a future change to widen the grant). (2) No logging calls in the module that could carry channel config or response data.
// (3) Only the worker-side files may read ciphertext columns.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const dir = path.resolve(import.meta.dirname, '../src/modules/notifications');
const read = (f: string) => fs.readFileSync(path.join(dir, f), 'utf8');
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.ts'));

const APP_ROLE_FILES = ['channels.service.ts', 'rule-channels.service.ts', 'channel-existence.impl.ts', 'org-deletion.ts', 'channels.controller.ts'];
const WORKER_ONLY_FILES = ['deliver.handler.ts', 'maintenance.ts', 'routing.ts'];

describe('column-level privileges are respected by construction', () => {
  for (const f of APP_ROLE_FILES) {
    it(`${f}: no wildcard select/returning on the channel or delivery tables`, () => {
      const src = read(f);
      expect(src, 'tx.select() with no column list').not.toMatch(/\.select\(\s*\)/);
      expect(src, '.returning() with no column list').not.toMatch(/\.returning\(\s*\)/);
      expect(src, 'raw select *').not.toMatch(/select\s+\*\s+from\s+notification_/i);
    });
    it(`${f}: never names the ciphertext columns in a SELECT or RETURNING position`, () => {
      const src = read(f);
      // Writing them (set({ configEncrypted: ... })) is allowed; reading them is not. Reading needs a select list or a returning list that mentions them.
      expect(src).not.toMatch(/select\(\{[^}]*(configEncrypted|secretEncrypted|keyId|secretKeyId)/);
      expect(src).not.toMatch(/returning\(\{[^}]*(configEncrypted|secretEncrypted|keyId|secretKeyId)/);
    });
  }

  it('the metadata column list pinned in the schema file matches the migration SELECT grant (no ciphertext column among them)', () => {
    const schema = fs.readFileSync(path.resolve(import.meta.dirname, '../../../packages/database/src/schema-notifications.ts'), 'utf8');
    const block = /export const channelMetadataColumns = \{([\s\S]*?)\} as const;/.exec(schema)![1]!;
    for (const forbidden of ['configEncrypted', 'secretEncrypted', 'keyId', 'secretKeyId']) expect(block).not.toContain(forbidden);
    const hist = /export const deliveryHistoryColumns = \{([\s\S]*?)\} as const;/.exec(schema)![1]!;
    expect(hist).not.toContain('payload');
  });

  it('only worker-side files import the keyring-open path (decrypt); the API services only seal', () => {
    for (const f of APP_ROLE_FILES) expect(read(f), f).not.toMatch(/\.open\(|\.reseal\(/);
    expect(WORKER_ONLY_FILES.some((f) => /\.open\(|\.reseal\(/.test(read(f)))).toBe(true);
  });
});

describe('no accidental disclosure', () => {
  for (const f of files) {
    it(`${f}: no console output and no logger call that could carry a URL, body or secret`, () => {
      const src = read(f);
      expect(src).not.toMatch(/console\.(log|info|warn|error|debug)/);
      expect(src).not.toMatch(/\b(log|logger)\.(log|warn|error|debug|verbose)\(/);
    });
  }

  it('the module imports only allowed neighbours (platform, tenancy, catalog, incidents public index); never rules or telemetry internals', () => {
    for (const f of files) {
      const imports = [...read(f).matchAll(/from '(\.\.\/[^']+)'/g)].map((m) => m[1]!);
      for (const i of imports) expect(i, `${f} imports ${i}`).toMatch(/^\.\.\/(platform|tenancy|catalog|incidents)\/index\.js$|^\.\.\/platform\/index\.js$/);
    }
  });
});
