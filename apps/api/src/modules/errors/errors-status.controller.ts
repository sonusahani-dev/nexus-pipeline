import { Controller, Inject, Param, Patch, Req } from '@nestjs/common';
import type { Request } from 'express';
import { OrgScoped, ProblemException, auditRequestInfo, type AuthedRequest } from '../platform/index.js';
import { ErrorStatusService, statusBodySchema } from './errors-status.service.js';

const MAX_BODY = 4 * 1024;

/** Small JSON body reader (the app runs with bodyParser off). Hard size cap, JSON content-type required. */
async function readBody(req: Request): Promise<unknown> {
  const pre = (req as Request & { body?: unknown }).body;
  if (pre !== undefined && pre !== null && typeof pre === 'object' && Object.keys(pre).length > 0) return pre;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new ProblemException(413, 'payload_too_large', 'request body too large', { connection: 'close' });
    chunks.push(c as Buffer);
  }
  if (size === 0) return undefined;
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) throw new ProblemException(415, 'unsupported_media_type', 'content-type must be application/json');
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new ProblemException(400, 'invalid_json', 'request body is not valid JSON'); }
}

/** `PATCH /orgs/:orgId/errors/:id` (task 3.7): status change, `incident.manage` (owner decision Q2). Tenant and actor come ONLY from the validated session/membership. */
@Controller('orgs/:orgId/errors')
export class ErrorStatusController {
  constructor(@Inject(ErrorStatusService) private readonly status: ErrorStatusService) {}

  @Patch(':id') @OrgScoped('incident.manage')
  async change(@Req() req: AuthedRequest, @Param('id') id: string) {
    const parsed = statusBodySchema.safeParse((await readBody(req as Request)) ?? {});
    if (!parsed.success) throw new ProblemException(400, 'validation_failed', 'request body is invalid', {}, { errors: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
    return this.status.change({ userId: req.auth!.userId, organizationId: req.org!.organizationId, audit: auditRequestInfo(req) }, id, parsed.data);
  }
}
