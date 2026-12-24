import { isIP } from 'node:net';

/**
 * Outbound mail configuration (docs/EMAIL-DELIVERY.md). Parsed and validated strictly; a bad value is a startup error, never a silent default.
 *
 *   NEXUS_MAIL_TRANSPORT  'dev' | 'smtp'. Default 'dev' outside production. MUST be 'smtp' in production.
 *   NEXUS_SMTP_HOST       relay hostname (no scheme, no port).
 *   NEXUS_SMTP_PORT       default 465 when NEXUS_SMTP_SECURE=true, otherwise 587.
 *   NEXUS_SMTP_SECURE     'true' = implicit TLS (SMTPS). Default 'false' = STARTTLS, REQUIRED (the session aborts if the relay cannot upgrade).
 *   NEXUS_SMTP_USER / NEXUS_SMTP_PASSWORD   both or neither; both are mandatory in production.
 *   NEXUS_MAIL_FROM       sender, `user@host` or `Display Name <user@host>`.
 *   NEXUS_SMTP_DEV_INSECURE  'true' = plaintext SMTP to a loopback relay. Test/development only: a startup error in production and for non-loopback hosts.
 */
export type MailConfig = { transport: 'dev' } | SmtpConfig;

export interface SmtpConfig {
  transport: 'smtp';
  host: string;
  port: number;
  /** Implicit TLS. When false, STARTTLS is required. */
  secure: boolean;
  user?: string;
  password?: string;
  /** Full From header value (validated). */
  from: string;
  /** Bare address of `from` (SMTP envelope sender). */
  fromAddress: string;
  /** Plaintext to loopback; never true in production. */
  insecureLoopback: boolean;
}

export const MAIL_CONFIG = Symbol('MAIL_CONFIG');

export class MailConfigError extends Error {
  constructor(message: string) { super(message); this.name = 'MailConfigError'; }
}

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const NAMED = /^([A-Za-z0-9][A-Za-z0-9 ._-]{0,63}) <([^<>\s]+)>$/;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);

/** Splits a validated From value; returns undefined when it is not a plain or `Name <addr>` address. */
export function parseFrom(value: string): { from: string; address: string } | undefined {
  if (value.length > 254 || value !== value.trim()) return undefined;
  if (ADDRESS.test(value)) return { from: value, address: value };
  const m = NAMED.exec(value);
  if (m && ADDRESS.test(m[2]!)) return { from: value, address: m[2]! };
  return undefined;
}

export function isPlainAddress(value: string): boolean { return value.length <= 254 && ADDRESS.test(value); }

function parseBool(env: NodeJS.ProcessEnv, key: string, dflt: boolean): boolean {
  const v = env[key];
  if (v === undefined || v === '') return dflt;
  if (v === 'true') return true;
  if (v === 'false') return false;
  throw new MailConfigError(`${key} must be 'true' or 'false'`);
}

export function loadMailConfig(env: NodeJS.ProcessEnv = process.env, nodeEnv: string = env.NODE_ENV ?? 'development'): MailConfig {
  const production = nodeEnv === 'production';
  const raw = env.NEXUS_MAIL_TRANSPORT;
  if (raw !== undefined && raw !== '' && raw !== 'dev' && raw !== 'smtp') throw new MailConfigError(`NEXUS_MAIL_TRANSPORT must be 'dev' or 'smtp'`);
  const transport = raw === 'smtp' ? 'smtp' : raw === 'dev' ? 'dev' : production ? undefined : 'dev';
  if (production && transport !== 'smtp') throw new MailConfigError(`NEXUS_MAIL_TRANSPORT must be 'smtp' when NODE_ENV=production (the dev mailer must never run in production)`);
  if (transport === 'dev') return { transport: 'dev' };

  const host = env.NEXUS_SMTP_HOST?.trim() ?? '';
  if (!host) throw new MailConfigError('NEXUS_SMTP_HOST is required for the smtp transport');
  if (!(HOSTNAME.test(host) || isIP(host))) throw new MailConfigError('NEXUS_SMTP_HOST is not a valid hostname or IP address');

  const secure = parseBool(env, 'NEXUS_SMTP_SECURE', false);
  const portRaw = env.NEXUS_SMTP_PORT;
  const portGiven = portRaw !== undefined && portRaw !== '';
  const port = portGiven ? Number(portRaw) : secure ? 465 : 587;
  if ((portGiven && !/^\d+$/.test(portRaw!)) || !Number.isInteger(port) || port < 1 || port > 65535) throw new MailConfigError('NEXUS_SMTP_PORT must be an integer between 1 and 65535');

  const insecureLoopback = parseBool(env, 'NEXUS_SMTP_DEV_INSECURE', false);
  if (insecureLoopback) {
    if (production) throw new MailConfigError('NEXUS_SMTP_DEV_INSECURE must not be set when NODE_ENV=production (plaintext SMTP is never allowed)');
    if (!LOOPBACK.has(host.toLowerCase())) throw new MailConfigError('NEXUS_SMTP_DEV_INSECURE is only allowed for a loopback host');
  }

  const user = env.NEXUS_SMTP_USER || undefined;
  const password = env.NEXUS_SMTP_PASSWORD || undefined;
  if ((user === undefined) !== (password === undefined)) throw new MailConfigError('NEXUS_SMTP_USER and NEXUS_SMTP_PASSWORD must be set together');
  if (production && !user) throw new MailConfigError('NEXUS_SMTP_USER and NEXUS_SMTP_PASSWORD are required in production');
  for (const [k, v] of [['NEXUS_SMTP_USER', user], ['NEXUS_SMTP_PASSWORD', password]] as const) {
    if (v !== undefined && (/[\r\n\0]/.test(v) || v.length > 512)) throw new MailConfigError(`${k} contains forbidden characters or is too long`);
  }

  const fromRaw = env.NEXUS_MAIL_FROM ?? '';
  if (!fromRaw) throw new MailConfigError('NEXUS_MAIL_FROM is required for the smtp transport');
  const from = parseFrom(fromRaw);
  if (!from) throw new MailConfigError('NEXUS_MAIL_FROM must be an address (user@host) or "Display Name <user@host>"');

  return { transport: 'smtp', host, port, secure, ...(user !== undefined ? { user } : {}), ...(password !== undefined ? { password } : {}), from: from.from, fromAddress: from.address, insecureLoopback };
}
