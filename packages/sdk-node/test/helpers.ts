import http from 'node:http';
import zlib from 'node:zlib';

export interface Received { url: string; headers: http.IncomingHttpHeaders; json: { schema_version: number; events: Record<string, any>[] }; raw: Buffer }
export type Responder = (req: http.IncomingMessage, res: http.ServerResponse, n: number, body: Received['json']) => void | Promise<void>;

export async function startServer(responder: Responder): Promise<{ url: string; received: Received[]; close: () => Promise<void> }> {
  const received: Received[] = [];
  const sockets = new Set<import('node:net').Socket>();
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    let raw = Buffer.concat(chunks);
    if (req.headers['content-encoding'] === 'gzip') raw = zlib.gunzipSync(raw);
    const json = JSON.parse(raw.toString('utf8'));
    received.push({ url: req.url ?? '', headers: req.headers, json, raw });
    await responder(req, res, received.length, json);
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  return { url, received, close: () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }) };
}

export const accept: Responder = (_req, res, _n, body) => {
  res.writeHead(202, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ request_id: 'req_1', accepted: body.events.length, rejected: [] }));
};

export const status = (code: number, headers: Record<string, string> = {}, body: unknown = {}): Responder => (_req, res) => {
  res.writeHead(code, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};
