import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';

/**
 * Envelope encryption for application secrets (channel webhook URLs and signing secrets; SECURITY.md section 7). node:crypto only, no dependency.
 *
 * Format of a sealed blob: `version(1) || nonce(12) || ciphertext || tag(16)`; AES-256-GCM with a FRESH random 96-bit nonce per seal and
 * additional authenticated data (AAD) supplied by the caller. The AAD binds a blob to its context (organization, channel, purpose): a blob copied to
 * another row, tenant or column fails authentication. The key id is stored NEXT TO the blob (a column), not inside it, so a rotation job can find
 * rows by key id with an index.
 *
 * Keyring (env):
 *   NEXUS_ENCRYPTION_KEYS              `id:base64,id2:base64` (each key decodes to >= 32 bytes; ids match [A-Za-z0-9_-]{1,32})
 *   NEXUS_ENCRYPTION_CURRENT_KEY_ID    id used to seal new data (defaults to the only key; REQUIRED when several keys are configured)
 * Production refuses to start without a valid keyring. Development derives ONE clearly-labelled insecure key (id `dev-insecure`) when none is set.
 * The AES key actually used is HKDF-SHA256(master, info = 'nexus-aes-256-gcm'), so master keys longer than 32 bytes are fine.
 * Rotation: add the new key, set it current, run the `rotate-channel-keys` job per organization, then retire the old key.
 * Errors NEVER contain key material, plaintext or ciphertext (key ids are the only identifiers that appear).
 */
export type CryptoErrorCode = 'config_invalid' | 'unknown_key' | 'malformed' | 'decrypt_failed';

export class CryptoError extends Error {
  constructor(readonly code: CryptoErrorCode, message: string) { super(message); this.name = 'CryptoError'; }
}

export const DEV_KEY_ID = 'dev-insecure';
const KEY_ID = /^[A-Za-z0-9_-]{1,32}$/;
const VERSION = 1;
const NONCE_LEN = 12;
const TAG_LEN = 16;
const MIN_MASTER_BYTES = 32;

export interface Sealed { blob: Buffer; keyId: string }

export class Keyring {
  private readonly keys = new Map<string, Buffer>();

  constructor(masters: ReadonlyMap<string, Buffer>, readonly currentKeyId: string, readonly insecureDevKey = false) {
    for (const [id, master] of masters) this.keys.set(id, Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), 'nexus-aes-256-gcm', 32)));
    if (!this.keys.has(currentKeyId)) throw new CryptoError('config_invalid', `current encryption key id '${currentKeyId}' is not in the keyring`);
  }

  has(keyId: string): boolean { return this.keys.has(keyId); }
  keyIds(): string[] { return [...this.keys.keys()]; }

  /** Seals `plain` under the current key. `aad` must be rebuilt identically to open it. */
  seal(plain: Buffer | string, aad: string | Buffer): Sealed {
    const key = this.keys.get(this.currentKeyId)!;
    const nonce = randomBytes(NONCE_LEN);
    const c = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_LEN });
    c.setAAD(Buffer.isBuffer(aad) ? aad : Buffer.from(aad, 'utf8'));
    const ct = Buffer.concat([c.update(typeof plain === 'string' ? Buffer.from(plain, 'utf8') : plain), c.final()]);
    return { blob: Buffer.concat([Buffer.from([VERSION]), nonce, ct, c.getAuthTag()]), keyId: this.currentKeyId };
  }

  /** Opens a blob sealed under `keyId`. Throws CryptoError('unknown_key' | 'malformed' | 'decrypt_failed'); wrong AAD, wrong key and tampering are all `decrypt_failed`. */
  open(blob: Buffer, keyId: string, aad: string | Buffer): Buffer {
    const key = this.keys.get(keyId);
    if (!key) throw new CryptoError('unknown_key', `encryption key '${keyId}' is not available`);
    if (!Buffer.isBuffer(blob) || blob.length < 1 + NONCE_LEN + TAG_LEN || blob[0] !== VERSION) throw new CryptoError('malformed', 'sealed value is malformed');
    const nonce = blob.subarray(1, 1 + NONCE_LEN);
    const tag = blob.subarray(blob.length - TAG_LEN);
    const ct = blob.subarray(1 + NONCE_LEN, blob.length - TAG_LEN);
    try {
      const d = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_LEN });
      d.setAAD(Buffer.isBuffer(aad) ? aad : Buffer.from(aad, 'utf8'));
      d.setAuthTag(tag);
      return Buffer.concat([d.update(ct), d.final()]);
    } catch {
      throw new CryptoError('decrypt_failed', 'sealed value failed authentication');
    }
  }

  /** Re-seals under the current key when `keyId` is not current (rotation). Returns null when the blob is already current. */
  reseal(blob: Buffer, keyId: string, aad: string | Buffer): Sealed | null {
    if (keyId === this.currentKeyId) return null;
    return this.seal(this.open(blob, keyId, aad), aad);
  }
}

/** Context binding for channel secrets: organization, channel and purpose (`config` | `secret`) and channel type. Pure string, versioned. */
export const channelAad = (organizationId: string, channelId: string, type: string, purpose: 'config' | 'secret'): string => `nexus:v1:${purpose}:${organizationId}:${channelId}:${type}`;

function decodeKey(id: string, b64: string): Buffer {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(b64)) throw new CryptoError('config_invalid', `NEXUS_ENCRYPTION_KEYS: key '${id}' is not valid base64`);
  const buf = Buffer.from(b64, 'base64');
  if (buf.length < MIN_MASTER_BYTES) throw new CryptoError('config_invalid', `NEXUS_ENCRYPTION_KEYS: key '${id}' must decode to at least ${MIN_MASTER_BYTES} bytes`);
  return buf;
}

/** Startup validation. Throws CryptoError('config_invalid') with a message that names ids and rules, never values. */
export function loadKeyring(env: NodeJS.ProcessEnv = process.env, nodeEnv: string = env.NODE_ENV ?? 'development'): Keyring {
  const production = nodeEnv === 'production';
  const raw = env.NEXUS_ENCRYPTION_KEYS?.trim() ?? '';
  if (raw === '') {
    if (production) throw new CryptoError('config_invalid', 'NEXUS_ENCRYPTION_KEYS must be set (id:base64 with >= 32 bytes per key) when NODE_ENV=production');
    // Development only: a deterministic, public, clearly-labelled key. Anything sealed with it is NOT confidential.
    const dev = createHash('sha256').update('nexus-dev-only-encryption-key-not-secret').digest();
    return new Keyring(new Map([[DEV_KEY_ID, dev]]), DEV_KEY_ID, true);
  }
  const masters = new Map<string, Buffer>();
  for (const part of raw.split(',')) {
    const p = part.trim();
    if (p === '') continue;
    const i = p.indexOf(':');
    if (i < 1) throw new CryptoError('config_invalid', 'NEXUS_ENCRYPTION_KEYS entries must look like id:base64');
    const id = p.slice(0, i);
    if (!KEY_ID.test(id)) throw new CryptoError('config_invalid', 'NEXUS_ENCRYPTION_KEYS: key ids must match [A-Za-z0-9_-]{1,32}');
    if (masters.has(id)) throw new CryptoError('config_invalid', `NEXUS_ENCRYPTION_KEYS: duplicate key id '${id}'`);
    masters.set(id, decodeKey(id, p.slice(i + 1)));
  }
  if (masters.size === 0) throw new CryptoError('config_invalid', 'NEXUS_ENCRYPTION_KEYS contains no key');
  if (production && masters.has(DEV_KEY_ID)) throw new CryptoError('config_invalid', `the key id '${DEV_KEY_ID}' is reserved and must not be used in production`);
  const cur = env.NEXUS_ENCRYPTION_CURRENT_KEY_ID?.trim() || (masters.size === 1 ? [...masters.keys()][0]! : '');
  if (!cur) throw new CryptoError('config_invalid', 'NEXUS_ENCRYPTION_CURRENT_KEY_ID is required when several keys are configured');
  if (!masters.has(cur)) throw new CryptoError('config_invalid', `NEXUS_ENCRYPTION_CURRENT_KEY_ID '${cur}' is not in NEXUS_ENCRYPTION_KEYS`);
  return new Keyring(masters, cur);
}

export const KEYRING = Symbol('KEYRING');
