export interface AppConfig {
  port: number;
  nodeEnv: string;
  databaseUrlApp: string;
  databaseUrlWorker: string;
  /** HMAC key for per-session CSRF values. Required (>= 32 chars, not the dev default) in production. */
  sessionSecret: string;
  /** Origin of the dashboard (the only browser origin allowed to send state-changing requests; also used in email links). */
  webOrigin: string;
  /** `Secure` + `__Host-` cookie in production; plain host-only cookie on http://localhost in development. */
  secureCookies: boolean;
  /** Shared secret the dashboard server presents so the API believes its X-Nexus-Client-IP header (client-ip.ts). Required (>= 32 chars, not the dev default) in production. */
  proxySecret: string;
  /** Trusted reverse-proxy hops in front of the API for X-Forwarded-For (NEXUS_TRUST_PROXY, default 0 = socket address only). */
  trustProxyHops: number;
}

export const DEV_PROXY_SECRET = 'dev-only-proxy-secret-do-not-use-in-production-0123456789';
export const DEV_SESSION_SECRET = 'dev-only-session-secret-do-not-use-in-production-0123456789';

/**
 * Safety (ARCHITECTURE 11, SECURITY 9). Phase 2 REMOVED the Phase 1 no-auth dashboard bypass entirely: there is no code path that
 * serves tenant data without a session, so it cannot be enabled in production by construction. A leftover NEXUS_DEV_NO_AUTH in
 * the environment is ignored in development and is a startup ERROR in production (so a stale deployment variable is noticed).
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const need = (k: string): string => { const v = env[k]; if (!v) throw new Error(`Missing required environment variable ${k}`); return v; };
  const nodeEnv = env.NODE_ENV ?? 'development';
  const production = nodeEnv === 'production';
  if (production && env.NEXUS_DEV_NO_AUTH !== undefined) throw new Error('NEXUS_DEV_NO_AUTH is not supported and must not be set when NODE_ENV=production');
  const sessionSecret = env.NEXUS_SESSION_SECRET ?? (production ? '' : DEV_SESSION_SECRET);
  if (production && (sessionSecret.length < 32 || sessionSecret === DEV_SESSION_SECRET)) throw new Error('NEXUS_SESSION_SECRET must be set to a random value of at least 32 characters in production');
  const proxySecret = env.NEXUS_PROXY_SECRET ?? (production ? '' : DEV_PROXY_SECRET);
  if (production && (proxySecret.length < 32 || proxySecret === DEV_PROXY_SECRET)) throw new Error('NEXUS_PROXY_SECRET must be set to a random value of at least 32 characters in production');
  const hopsRaw = env.NEXUS_TRUST_PROXY ?? '0';
  const trustProxyHops = Number(hopsRaw);
  if (!Number.isInteger(trustProxyHops) || trustProxyHops < 0 || trustProxyHops > 5) throw new Error('NEXUS_TRUST_PROXY must be an integer between 0 and 5');
  const webOrigin = (env.NEXUS_WEB_ORIGIN ?? `http://localhost:${env.WEB_PORT ?? 3000}`).replace(/\/+$/, '');
  if (production && !webOrigin.startsWith('https://')) throw new Error('NEXUS_WEB_ORIGIN must be an https:// origin in production');
  return { port: Number(env.API_PORT ?? 3001), nodeEnv, databaseUrlApp: need('DATABASE_URL_APP'), databaseUrlWorker: env.DATABASE_URL_WORKER ?? '', sessionSecret, webOrigin, secureCookies: production, proxySecret, trustProxyHops };
}
