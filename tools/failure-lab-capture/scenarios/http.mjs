import http from 'node:http';
import net from 'node:net';
import * as up from '../services/http-gateway/upstream.mjs';

async function closedPort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

export default {
  id: 'http-failures',
  family: 'http',
  service: 'http-gateway',
  root_cause: 'Faults on the gateway HTTP client paths: 5xx from a local upstream, refused/reset connections, deadlines and cancellation, DNS failures on .invalid names.',
  groups: {
    'http.inventory-5xx': 'fetchInventory: upstream answers 5xx, thrown as UpstreamError at the same line (status and sku vary)',
    'http.pricing-5xx': 'fetchPricing: upstream answers 5xx; same error class and message shape as inventory but a DIFFERENT function and root cause',
    'http.fetch-refused': 'fetchInventory: the upstream port is closed (fetch failed, cause ECONNREFUSED)',
    'http.fetch-dns': 'fetchInventory: upstream host name does not resolve (fetch failed, cause ENOTFOUND); different root cause from refused but the same throw site',
    'http.stream-reset': 'streamReport: the upstream destroys the socket before answering (ECONNRESET, socket hang up)',
    'http.deadline': 'fetchWithDeadline: AbortSignal.timeout fires before the slow upstream answers (TimeoutError)',
    'http.shutdown-abort': 'cancelOnShutdown: controller.abort() cancels the in-flight request (AbortError)',
    'http.dns-lookup': 'resolveHost: dns.lookup of an unresolvable .invalid name (ENOTFOUND)',
  },
  notes: 'The upstream is an http server on 127.0.0.1 started by the script. All names under .invalid are unresolvable by RFC 6761.',
  async setup() {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://upstream.local');
      if (u.pathname === '/inventory' || u.pathname === '/pricing') {
        res.writeHead(Number(u.searchParams.get('status') ?? 500), { 'content-type': 'application/json' });
        res.end('{"error":"upstream failure"}');
      } else if (u.pathname === '/slow') {
        setTimeout(() => res.end('late'), 800).unref();
      } else if (u.pathname === '/reset') {
        req.socket.destroy();
      } else { res.writeHead(404); res.end(); }
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { server, base: `http://127.0.0.1:${server.address().port}` };
  },
  async teardown(env) { env.server.closeAllConnections(); await new Promise((r) => env.server.close(r)); },
  cases: [
    ...[[500, 'sku-101'], [502, 'sku-202'], [503, 'sku-303'], [500, 'sku-404']].map(([s, sku]) => ({ key: `inventory-${s}-${sku}`, group: 'http.inventory-5xx', run: (e) => up.fetchInventory(e.base, sku, `/inventory?status=${s}&x=1`) })),
    ...[[500, 'sku-9'], [504, 'sku-10']].map(([s, sku]) => ({ key: `pricing-${s}-${sku}`, group: 'http.pricing-5xx', run: (e) => up.fetchPricing(e.base, sku, `/pricing?status=${s}&x=1`) })),
    ...[0, 1, 2].map((i) => ({ key: `fetch-refused-${i}`, group: 'http.fetch-refused', run: async () => up.fetchInventory(`http://127.0.0.1:${await closedPort()}`, `sku-${i}`) })),
    ...['inventory.invalid', 'stock.cap-test.invalid'].map((h, i) => ({
      key: `fetch-dns-${i}`, group: 'http.fetch-dns', run: () => up.fetchInventory(`http://${h}`, `sku-${i}`),
      limitation: { kind: 'over_merge', with_group: 'http.fetch-refused', note: 'the undici TypeError "fetch failed" carries NO stack frames, so v1 falls back to the message template, which is identical for refused and DNS failures; the real cause is only in error.cause (the SDK attribute cause_chain), which v1 does not read' },
    })),
    ...[0, 1, 2].map((i) => ({ key: `stream-reset-${i}`, group: 'http.stream-reset', run: (e) => up.streamReport(e.base) })),
    ...[30, 60, 90].map((ms) => ({ key: `deadline-${ms}ms`, group: 'http.deadline', run: (e) => up.fetchWithDeadline(`${e.base}/slow`, ms) })),
    ...[20, 50].map((ms) => ({ key: `shutdown-abort-${ms}ms`, group: 'http.shutdown-abort', run: (e) => up.cancelOnShutdown(`${e.base}/slow`, ms) })),
    ...['a.invalid', 'b-service.invalid', 'c.internal.invalid'].map((h, i) => ({ key: `dns-lookup-${i}`, group: 'http.dns-lookup', run: () => up.resolveHost(h) })),
  ],
};
