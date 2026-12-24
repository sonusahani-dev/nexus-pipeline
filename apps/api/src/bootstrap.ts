import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { resolveClientIp } from './modules/platform/client-ip.js';
import { loadConfig } from './modules/platform/config.js';
import { ProblemFilter, REQUEST_ID_HEADER } from './modules/platform/problem.js';

const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;

/** Shared by main.ts and the tests so both run the same HTTP pipeline. */
export function configureApp(app: INestApplication): void {
  app.setGlobalPrefix('api/v1');
  // Client address (D1): Express honors X-Forwarded-For only for NEXUS_TRUST_PROXY hops; the dashboard server vouches for its own
  // callers with X-Nexus-Proxy-Auth. Handlers read req.clientIp / req.clientIpSource, never req.ip or raw headers.
  const config = loadConfig();
  if (config.trustProxyHops > 0) (app.getHttpAdapter().getInstance() as { set: (k: string, v: unknown) => void }).set('trust proxy', config.trustProxyHops);
  app.useGlobalFilters(new ProblemFilter());
  app.use((req: Request & { requestId?: string; clientIp?: string | undefined; clientIpSource?: string }, res: Response, next: NextFunction) => {
    const inbound = req.headers[REQUEST_ID_HEADER];
    const c = resolveClientIp(req, config.proxySecret);
    req.clientIp = c.ip;
    req.clientIpSource = c.source;
    req.requestId = typeof inbound === 'string' && SAFE_REQUEST_ID.test(inbound) ? inbound : randomUUID();
    res.setHeader('X-Request-Id', req.requestId);
    res.setHeader('X-Nexus-Server-Time', new Date().toISOString());
    next();
  });
  app.enableShutdownHooks();
}
