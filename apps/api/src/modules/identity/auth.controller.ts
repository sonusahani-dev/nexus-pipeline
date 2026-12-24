import { Controller, Delete, Get, HttpCode, Inject, Param, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { isUuid } from '@nexus/database';
import { Authenticated, ProblemException, type AuthedRequest } from '../platform/index.js';
import { AuthService, type ReqMeta } from './auth.service.js';
import { readJson } from './body.js';
import { PASSWORD_MAX } from './password.js';

const email = z.string().max(254).trim().toLowerCase().pipe(z.email());
const newPassword = z.string().max(PASSWORD_MAX);
const token = z.string().min(20).max(200);

const registerBody = z.object({ email, password: newPassword, name: z.string().trim().min(1).max(200) }).strict();
const verifyBody = z.object({ token, password: z.string().min(1).max(PASSWORD_MAX) }).strict();
const emailBody = z.object({ email }).strict();
const loginBody = z.object({ email, password: z.string().min(1).max(1024) }).strict();
const resetBody = z.object({ token, password: newPassword }).strict();
const changeBody = z.object({ currentPassword: z.string().min(1).max(1024), newPassword }).strict();

const ACCEPTED = { status: 'accepted' } as const;

const metaOf = (req: Request & { requestId?: string; clientIp?: string | undefined }): ReqMeta => ({
  ip: req.clientIp, // vouched address (platform/client-ip.ts); undefined when unattributed. Never req.ip (D1)
  userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 400) : undefined,
  requestId: req.requestId,
});

/** Authentication endpoints under /api/v1/auth. Public ones answer uniformly (no account enumeration); the rest need a session + CSRF. */
@Controller('auth')
export class AuthController {
  constructor(@Inject(AuthService) private readonly auth: AuthService) {}

  @Post('register') @HttpCode(202)
  async register(@Req() req: Request) {
    await this.auth.register(await readJson(req, registerBody), metaOf(req));
    return ACCEPTED;
  }

  @Post('verify-email') @HttpCode(200)
  async verifyEmail(@Req() req: Request) {
    const b = await readJson(req, verifyBody);
    await this.auth.verifyEmail(b.token, b.password, metaOf(req));
    return { status: 'verified' };
  }

  @Post('resend-verification') @HttpCode(202)
  async resend(@Req() req: Request) {
    await this.auth.resendVerification((await readJson(req, emailBody)).email, metaOf(req));
    return ACCEPTED;
  }

  @Post('login') @HttpCode(200)
  async login(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const s = await this.auth.login(await readJson(req, loginBody), metaOf(req));
    res.setHeader('Set-Cookie', s.setCookie);
    res.setHeader('Cache-Control', 'no-store');
    return { user: s.user, csrfToken: s.csrfToken };
  }

  @Post('logout') @Authenticated() @HttpCode(204)
  async logout(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response): Promise<void> {
    await this.auth.logout(req.auth!.userId, req.auth!.sessionId, metaOf(req));
    res.setHeader('Set-Cookie', this.auth.clearCookie());
  }

  @Post('logout-all') @Authenticated() @HttpCode(204)
  async logoutAll(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response): Promise<void> {
    await this.auth.logoutAll(req.auth!.userId, metaOf(req));
    res.setHeader('Set-Cookie', this.auth.clearCookie());
  }

  @Get('me') @Authenticated()
  me(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    const a = req.auth!;
    res.setHeader('Cache-Control', 'no-store');
    return { user: { id: a.userId, email: a.email, name: a.name }, csrfToken: a.csrfToken };
  }

  @Get('sessions') @Authenticated()
  async sessions(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    return { sessions: await this.auth.listSessions(req.auth!.userId, req.auth!.sessionId) };
  }

  @Delete('sessions/:id') @Authenticated() @HttpCode(204)
  async revoke(@Req() req: AuthedRequest, @Param('id') id: string, @Res({ passthrough: true }) res: Response): Promise<void> {
    if (!isUuid(id)) throw new ProblemException(404, 'not_found', 'resource not found');
    await this.auth.revokeSession(req.auth!.userId, id, metaOf(req));
    if (id === req.auth!.sessionId) res.setHeader('Set-Cookie', this.auth.clearCookie());
  }

  @Post('forgot-password') @HttpCode(202)
  async forgot(@Req() req: Request) {
    await this.auth.forgotPassword((await readJson(req, emailBody)).email, metaOf(req));
    return ACCEPTED;
  }

  @Post('reset-password') @HttpCode(200)
  async reset(@Req() req: Request) {
    const b = await readJson(req, resetBody);
    await this.auth.resetPassword(b.token, b.password, metaOf(req));
    return { status: 'password_reset' };
  }

  @Post('change-password') @Authenticated() @HttpCode(200)
  async change(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    const b = await readJson(req, changeBody);
    const s = await this.auth.changePassword(req.auth!, b.currentPassword, b.newPassword, metaOf(req));
    res.setHeader('Set-Cookie', s.setCookie);
    res.setHeader('Cache-Control', 'no-store');
    return { user: s.user, csrfToken: s.csrfToken };
  }
}
