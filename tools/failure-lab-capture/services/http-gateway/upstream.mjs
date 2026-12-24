// HTTP gateway client code paths against a local upstream server started by the capture script.
import dns from 'node:dns/promises';
import http from 'node:http';
import { logger } from '../_log.mjs';

const log = logger('http-gateway');

export class UpstreamError extends Error {
  constructor(message, status) { super(message); this.name = 'UpstreamError'; this.status = status; }
}

export async function fetchInventory(base, sku, path = '/inventory') {
  log.info(`inventory lookup sku=${sku}`);
  const res = await fetch(`${base}${path}?sku=${sku}`);
  if (!res.ok) throw new UpstreamError(`inventory service returned ${res.status} for ${sku}`, res.status);
  return res.json();
}

export async function fetchPricing(base, sku, path = '/pricing') {
  log.info(`pricing lookup sku=${sku}`);
  const res = await fetch(`${base}${path}?sku=${sku}`);
  if (!res.ok) throw new UpstreamError(`pricing service returned ${res.status} for ${sku}`, res.status);
  return res.json();
}

export function streamReport(base) {
  return new Promise((resolve, reject) => {
    log.info('streaming nightly report');
    const req = http.get(`${base}/reset`, (res) => res.on('data', () => undefined).on('end', resolve));
    req.on('error', reject);
  });
}

export async function fetchWithDeadline(url, ms) {
  log.info(`deadline fetch ${ms}ms`);
  const res = await fetch(url, { signal: AbortSignal.timeout(ms) });
  return res.text();
}

export async function cancelOnShutdown(url, afterMs) {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), afterMs);
  log.warn(`in-flight request will be cancelled in ${afterMs}ms (shutdown)`);
  const res = await fetch(url, { signal: controller.signal });
  return res.text();
}

export async function resolveHost(host) {
  log.info(`resolving ${host}`);
  return dns.lookup(host);
}
