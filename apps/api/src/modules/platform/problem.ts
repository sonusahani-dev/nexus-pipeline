import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';

/** Error envelope: application/problem+json (RFC 9457 shape) with a stable `code` and the `request_id` (ARCHITECTURE 10). */
export class ProblemException extends HttpException {
  constructor(readonly httpStatus: number, readonly code: string, message: string, readonly headers: Record<string, string> = {}, readonly extra: Record<string, unknown> = {}) {
    super(message, httpStatus);
  }
}

export const REQUEST_ID_HEADER = 'x-request-id';

@Catch()
export class ProblemFilter implements ExceptionFilter {
  private readonly log = new Logger('ProblemFilter');

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const res = http.getResponse<Response>();
    const req = http.getRequest<Request & { requestId?: string }>();
    let status = 500;
    let code = 'internal_error';
    let detail = 'Internal server error';
    let headers: Record<string, string> = {};
    let extra: Record<string, unknown> = {};
    if (exception instanceof ProblemException) {
      ({ httpStatus: status, code, headers, extra } = exception);
      detail = exception.message;
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      code = status === 404 ? 'not_found' : status === 405 ? 'method_not_allowed' : `http_${status}`;
      detail = exception.message;
    } else {
      this.log.error(`unhandled error on ${req.method} ${req.url} [${req.requestId}]: ${(exception as Error)?.stack ?? String(exception)}`);
    }
    // Ingestion rejects early, frequently BEFORE the request body was read: close the connection so the client cannot
    // keep uploading into a dead pipe or reuse a half-read keep-alive socket (spike S-2 finding F-S2-2).
    if (status >= 400 && req.url?.startsWith('/api/v1/ingest')) res.setHeader('connection', 'close');
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    res.status(status).type('application/problem+json').send({ type: 'about:blank', title: code, status, code, detail, request_id: req.requestId, ...extra });
  }
}
