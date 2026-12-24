// Task 3.13: platform/crypto.ts (AES-256-GCM envelope with key id and AAD binding), keyring startup validation, key rotation of channel ciphertext.
import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { schema, withTenant } from '@nexus/database';
import { eq } from 'drizzle-orm';
import { uuidv7 } from '@nexus/shared';
import { CryptoError, Keyring, channelAad, loadKeyring } from '../src/modules/platform/crypto.js';
import { RotateChannelKeysHandler } from '../src/modules/notifications/maintenance.js';
import { JobHandlerRegistry } from '../src/modules/platform/index.js';
import { Test } from '@nestjs/testing';
import { keyringProvider } from '../src/modules/notifications/config.js';
import { KEYRING } from '../src/modules/platform/index.js';
import { dbs, pools, tenant } from './helpers.js';

afterAll(async () => { await Promise.all(Object.values(pools).map((p) => p.end())); });

const k = (n = 32) => randomBytes(n).toString('base64');
const ring = (keys: Record<string, string>, current: string, nodeEnv = 'test') =>
  loadKeyring({ NEXUS_ENCRYPTION_KEYS: Object.entries(keys).map(([i, v]) => `${i}:${v}`).join(','), NEXUS_ENCRYPTION_CURRENT_KEY_ID: current } as NodeJS.ProcessEnv, nodeEnv);

describe('envelope round trip and binding', () => {
  const aad = channelAad('org-1', 'ch-1', 'webhook', 'secret');
  const kr = ring({ k1: k() }, 'k1');

  it('round-trips and uses a fresh nonce per seal (same plaintext, different blobs)', () => {
    const a = kr.seal('whsec_super_secret', aad);
    const b = kr.seal('whsec_super_secret', aad);
    expect(a.keyId).toBe('k1');
    expect(a.blob.equals(b.blob)).toBe(false);
    expect(kr.open(a.blob, 'k1', aad).toString()).toBe('whsec_super_secret');
    expect(a.blob.includes(Buffer.from('whsec_super_secret'))).toBe(false); // ciphertext does not contain the plaintext
  });

  it('a wrong organization, channel, type or purpose in the AAD fails authentication (blob copied to another row or tenant)', () => {
    const { blob } = kr.seal('x', aad);
    for (const bad of [channelAad('org-2', 'ch-1', 'webhook', 'secret'), channelAad('org-1', 'ch-2', 'webhook', 'secret'), channelAad('org-1', 'ch-1', 'email', 'secret'), channelAad('org-1', 'ch-1', 'webhook', 'config')]) {
      expect(() => kr.open(blob, 'k1', bad)).toThrowError(expect.objectContaining({ code: 'decrypt_failed' }));
    }
  });

  it('tampering with any byte (version, nonce, ciphertext, tag) is detected', () => {
    const { blob } = kr.seal('payload-to-protect', aad);
    for (const i of [0, 1, 5, 13, blob.length - 17, blob.length - 1]) {
      const t = Buffer.from(blob); t[i] = t[i]! ^ 0x01;
      expect(() => kr.open(t, 'k1', aad), `byte ${i}`).toThrow(CryptoError);
    }
    expect(() => kr.open(blob.subarray(0, 20), 'k1', aad)).toThrowError(expect.objectContaining({ code: 'malformed' }));
  });

  it('the wrong key and an unknown key id fail; errors carry no key material, plaintext or ciphertext', () => {
    const other = ring({ k1: k() }, 'k1');
    const { blob } = kr.seal('top-secret-plaintext', aad);
    let msg = '';
    try { other.open(blob, 'k1', aad); } catch (e) { msg = (e as Error).message; expect((e as CryptoError).code).toBe('decrypt_failed'); }
    try { kr.open(blob, 'nope', aad); } catch (e) { msg += (e as Error).message; expect((e as CryptoError).code).toBe('unknown_key'); }
    expect(msg).not.toContain('top-secret-plaintext');
    expect(msg).not.toContain(blob.toString('base64'));
    expect(msg).not.toContain(blob.toString('hex'));
  });
});

describe('keyring startup validation', () => {
  it('production refuses to start without a key, with a short key, with bad base64, a duplicate id, a missing current id or the reserved dev id', () => {
    expect(() => loadKeyring({} as NodeJS.ProcessEnv, 'production')).toThrow(/NEXUS_ENCRYPTION_KEYS must be set/);
    expect(() => ring({ a: k(31) }, 'a', 'production')).toThrow(/at least 32 bytes/);
    expect(() => loadKeyring({ NEXUS_ENCRYPTION_KEYS: 'a:!!!notbase64' } as NodeJS.ProcessEnv, 'production')).toThrow(/not valid base64/);
    expect(() => loadKeyring({ NEXUS_ENCRYPTION_KEYS: `a:${k()},a:${k()}` } as NodeJS.ProcessEnv, 'production')).toThrow(/duplicate/);
    expect(() => loadKeyring({ NEXUS_ENCRYPTION_KEYS: `a:${k()},b:${k()}` } as NodeJS.ProcessEnv, 'production')).toThrow(/CURRENT_KEY_ID is required/);
    expect(() => loadKeyring({ NEXUS_ENCRYPTION_KEYS: `a:${k()}`, NEXUS_ENCRYPTION_CURRENT_KEY_ID: 'zz' } as NodeJS.ProcessEnv, 'production')).toThrow(/not in NEXUS_ENCRYPTION_KEYS/);
    expect(() => loadKeyring({ NEXUS_ENCRYPTION_KEYS: `dev-insecure:${k()}` } as NodeJS.ProcessEnv, 'production')).toThrow(/reserved/);
    expect(() => loadKeyring({ NEXUS_ENCRYPTION_KEYS: 'bad id!:AAAA' } as NodeJS.ProcessEnv, 'production')).toThrow(/key ids/);
  });

  it('a valid production keyring starts; an invalid configuration error never contains the key value', () => {
    const secret = k(40);
    expect(loadKeyring({ NEXUS_ENCRYPTION_KEYS: `prod1:${secret}` } as NodeJS.ProcessEnv, 'production').currentKeyId).toBe('prod1');
    try { loadKeyring({ NEXUS_ENCRYPTION_KEYS: `a:${k(8)}` } as NodeJS.ProcessEnv, 'production'); } catch (e) { expect((e as Error).message).not.toMatch(/[A-Za-z0-9+/]{10,}={0,2}$/); }
    try { ring({ a: k(31) }, 'a', 'production'); } catch (e) { expect((e as Error).message).not.toContain(secret); }
  });

  it('development derives ONE clearly labelled insecure key; two processes derive the same one', () => {
    const a = loadKeyring({} as NodeJS.ProcessEnv, 'development');
    const b = loadKeyring({} as NodeJS.ProcessEnv, 'development');
    expect(a.currentKeyId).toBe('dev-insecure');
    expect(a.insecureDevKey).toBe(true);
    expect(b.open(a.seal('x', 'aad').blob, 'dev-insecure', 'aad').toString()).toBe('x');
  });
});

describe('application startup', () => {
  const withEnv = async (env: Record<string, string | undefined>, fn: () => Promise<void>) => {
    const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { await fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
  };
  it('the keyring provider (loaded by both the API and the worker composition) makes a production application REFUSE TO START without a valid key, and starts with one', async () => {
    await withEnv({ NODE_ENV: 'production', NEXUS_ENCRYPTION_KEYS: undefined }, async () => {
      await expect(Test.createTestingModule({ providers: [keyringProvider] }).compile()).rejects.toThrow(/NEXUS_ENCRYPTION_KEYS must be set/);
    });
    await withEnv({ NODE_ENV: 'production', NEXUS_ENCRYPTION_KEYS: 'a:' + k(16) }, async () => {
      await expect(Test.createTestingModule({ providers: [keyringProvider] }).compile()).rejects.toThrow(/at least 32 bytes/);
    });
    await withEnv({ NODE_ENV: 'production', NEXUS_ENCRYPTION_KEYS: 'prod:' + k(32) }, async () => {
      const m = await Test.createTestingModule({ providers: [keyringProvider] }).compile();
      expect(m.get<Keyring>(KEYRING).currentKeyId).toBe('prod');
    });
    await withEnv({ NODE_ENV: 'development', NEXUS_ENCRYPTION_KEYS: undefined }, async () => {
      expect((await Test.createTestingModule({ providers: [keyringProvider] }).compile()).get<Keyring>(KEYRING).insecureDevKey).toBe(true);
    });
  });
});

describe('key rotation', () => {
  it('reseal moves a blob to the current key and only then; the old key is no longer needed afterwards', () => {
    const k1 = k(); const k2 = k();
    const old = ring({ k1 }, 'k1');
    const sealed = old.seal('s', 'aad');
    const rotated = ring({ k1, k2 }, 'k2');
    const re = rotated.reseal(sealed.blob, 'k1', 'aad');
    expect(re!.keyId).toBe('k2');
    expect(rotated.reseal(re!.blob, 'k2', 'aad')).toBeNull();
    const retired = ring({ k2 }, 'k2');
    expect(retired.open(re!.blob, 'k2', 'aad').toString()).toBe('s');
    expect(() => retired.open(sealed.blob, 'k1', 'aad')).toThrowError(expect.objectContaining({ code: 'unknown_key' }));
  });

  it('rotate-channel-keys re-encrypts rows whose key id differs, is idempotent, and reports rows it cannot open', async () => {
    const t = await tenant('rotate');
    const org = t.organizationId;
    const k1 = k(); const k2 = k();
    const oldRing = ring({ k1 }, 'k1');
    const mk = async (type: 'webhook' | 'email', ring_: Keyring = oldRing) => {
      const id = uuidv7();
      const cfg = ring_.seal(JSON.stringify({ url: 'https://93.184.216.34/hook' }), channelAad(org, id, type, 'config'));
      const sec = type === 'webhook' ? ring_.seal('whsec_abc', channelAad(org, id, type, 'secret')) : undefined;
      await withTenant(dbs.owner, org, (tx) => tx.insert(schema.notificationChannels).values({
        id, organizationId: org, type, name: `c-${id.slice(-8)}`, configEncrypted: cfg.blob, keyId: cfg.keyId, secretEncrypted: sec?.blob ?? null, secretKeyId: sec?.keyId ?? null, displayHint: 'x',
      }));
      return id;
    };
    const a = await mk('webhook'); const b = await mk('email');
    const newRing = ring({ k1, k2 }, 'k2');
    const handler = new RotateChannelKeysHandler(new JobHandlerRegistry(), newRing);
    const r1 = await handler.run({ organizationId: org }, { db: dbs.worker });
    expect(r1).toEqual({ rotated: 2, failed: 0 });
    const rows = await withTenant(dbs.worker, org, (tx) => tx.select().from(schema.notificationChannels).where(eq(schema.notificationChannels.organizationId, org)));
    for (const row of rows) {
      expect(row.keyId).toBe('k2');
      expect(newRing.open(row.configEncrypted!, 'k2', channelAad(org, row.id, row.type, 'config')).toString()).toContain('https://');
      if (row.type === 'webhook') { expect(row.secretKeyId).toBe('k2'); expect(newRing.open(row.secretEncrypted!, 'k2', channelAad(org, row.id, row.type, 'secret')).toString()).toBe('whsec_abc'); }
    }
    expect(rows.map((x) => x.id).sort()).toEqual([a, b].sort());
    expect(await handler.run({ organizationId: org }, { db: dbs.worker })).toEqual({ rotated: 0, failed: 0 }); // idempotent

    // a row sealed under a key that was retired cannot be opened: counted, left untouched, job dead-letters
    const c = await mk('webhook', ring({ gone: k() }, 'gone'));
    const r3 = await handler.run({ organizationId: org }, { db: dbs.worker });
    expect(r3).toEqual({ rotated: 0, failed: 1 });
    await expect(handler.handle({ organizationId: org }, { db: dbs.worker } as never)).rejects.toThrowError(expect.objectContaining({ name: 'PoisonError' }));
    const [still] = await withTenant(dbs.worker, org, (tx) => tx.select().from(schema.notificationChannels).where(eq(schema.notificationChannels.id, c)));
    expect(still!.keyId).toBe('gone');
  });
});
