// Safety rules of the failure lab (skill nexus-failure-lab: "never run destructive failure simulations against production or real customer data").
// Pure functions so they are testable without a network. The runner (later milestone) must call them before it sends a single event.

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** Host allow-list: loopback always; any other host only when named explicitly in NEXUS_LAB_ALLOWED_HOSTS (comma separated, exact match). */
export function assertLabTarget(apiUrl, env = process.env) {
  let u;
  try { u = new URL(apiUrl); } catch { throw new Error(`lab refuses to run: NEXUS_API_URL is not a valid URL (${String(apiUrl).slice(0, 80)})`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`lab refuses to run: unsupported protocol ${u.protocol}`);
  if (u.username || u.password) throw new Error('lab refuses to run: credentials in the target URL are not allowed');
  if ((env.NODE_ENV ?? '') === 'production') throw new Error('lab refuses to run when NODE_ENV=production');
  const host = u.hostname.toLowerCase();
  const allowed = new Set((env.NEXUS_LAB_ALLOWED_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean));
  if (!LOOPBACK_HOSTS.has(host) && !allowed.has(host)) throw new Error(`lab refuses to run against host "${host}": only loopback or a host listed in NEXUS_LAB_ALLOWED_HOSTS is allowed`);
  return u;
}

/** The lab only ever creates and uses organizations whose name starts with "lab-", so it can never be confused with a customer organization. */
export function assertLabOrganization(name) {
  if (typeof name !== 'string' || !/^lab-[a-z0-9][a-z0-9-]{2,60}$/.test(name)) throw new Error(`lab refuses to use organization "${String(name).slice(0, 60)}": lab organizations are named lab-<id>`);
  return name;
}

/** Guard of the demo services' `/__lab/fault` endpoint: loopback callers only and a matching LAB_TOKEN (constant-time compare). */
export function checkFaultRequest({ remoteAddress, token }, expectedToken) {
  const loop = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remoteAddress);
  if (!loop) return { ok: false, status: 403, reason: 'not_loopback' };
  if (typeof expectedToken !== 'string' || expectedToken.length < 16) return { ok: false, status: 500, reason: 'lab_token_not_configured' };
  if (typeof token !== 'string' || token.length !== expectedToken.length) return { ok: false, status: 401, reason: 'bad_token' };
  let diff = 0;
  for (let i = 0; i < token.length; i++) diff |= token.charCodeAt(i) ^ expectedToken.charCodeAt(i);
  return diff === 0 ? { ok: true } : { ok: false, status: 401, reason: 'bad_token' };
}
