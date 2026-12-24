import http from 'node:http';
import * as p from '../services/ingest-parser/parsers.mjs';

export default {
  id: 'json-parse-failures',
  family: 'json-parse',
  service: 'ingest-parser',
  root_cause: 'Malformed bodies reaching JSON.parse / Response.json in the ingest-parser service without a guard; the SyntaxError message differs with every bad input.',
  groups: {
    'json.webhook-body': 'parseWebhookBody calls JSON.parse on an invalid webhook body (different bad inputs, different SyntaxError messages)',
    'json.config-blob': 'parseConfigBlob calls JSON.parse on an invalid config blob: another function, another bug',
    'json.response-body': 'readJsonResponse calls Response.json() on an HTML error page returned by the upstream',
  },
  notes: 'The V8 SyntaxError text depends on the input and the Node version; the labels do not.',
  async setup() {
    const server = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html><body>Bad gateway</body></html>'); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { server, base: `http://127.0.0.1:${server.address().port}` };
  },
  async teardown(env) { env.server.closeAllConnections(); await new Promise((r) => env.server.close(r)); },
  cases: [
    ...['', '{bad', '{"a":', '<html>', 'undefined', '{"a":1,}'].map((t, i) => ({ key: `webhook-${i}`, group: 'json.webhook-body', run: () => p.parseWebhookBody(t) })),
    ...['{"settings":', 'not json', "{'a':1}"].map((t, i) => ({ key: `config-${i}`, group: 'json.config-blob', run: () => p.parseConfigBlob(t) })),
    ...[0, 1].map((i) => ({ key: `response-${i}`, group: 'json.response-body', run: (e) => p.readJsonResponse(e.base) })),
  ],
};
