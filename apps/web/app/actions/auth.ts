'use server';
import { redirect } from 'next/navigation';
import { ApiError, describeError } from '../../lib/api-core';
import type { FormState } from '../../lib/form-state';
import { safeNext } from '../../lib/origin';
import { clearSessionCookie, publicPost, relaySessionCookie, run, sessionMutate } from '../../lib/server';

const str = (d: FormData, k: string): string => String(d.get(k) ?? '');

export async function loginAction(_p: FormState, d: FormData): Promise<FormState> {
  const r = await run(async () => {
    const { res } = await publicPost('/auth/login', { email: str(d, 'email'), password: str(d, 'password') });
    await relaySessionCookie(res);
  });
  if (r.error) return r;
  redirect(safeNext(d.get('next')));
}

export async function registerAction(_p: FormState, d: FormData): Promise<FormState> {
  return run(async () => {
    await publicPost('/auth/register', { email: str(d, 'email'), password: str(d, 'password'), name: str(d, 'name') });
    return { ok: 'Account created. Check your email for the verification link.' };
  });
}

export async function resendVerificationAction(_p: FormState, d: FormData): Promise<FormState> {
  return run(async () => {
    await publicPost('/auth/resend-verification', { email: str(d, 'email') });
    return { ok: 'If that account exists and is unverified, a new link was sent.' };
  });
}

export async function forgotPasswordAction(_p: FormState, d: FormData): Promise<FormState> {
  return run(async () => {
    await publicPost('/auth/forgot-password', { email: str(d, 'email') });
    return { ok: 'If that account exists, a reset link was sent.' };
  });
}

export async function resetPasswordAction(_p: FormState, d: FormData): Promise<FormState> {
  const r = await run(async () => {
    await publicPost('/auth/reset-password', { token: str(d, 'token'), password: str(d, 'password') });
  });
  if (r.error) return r;
  redirect('/login?reset=1');
}

export async function logoutAction(): Promise<void> {
  try {
    await sessionMutate('/auth/logout', 'POST');
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
  }
  await clearSessionCookie();
  redirect('/login');
}

export async function logoutAllAction(): Promise<void> {
  try {
    await sessionMutate('/auth/logout-all', 'POST');
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
  }
  await clearSessionCookie();
  redirect('/login');
}

export async function changePasswordAction(_p: FormState, d: FormData): Promise<FormState> {
  return run(async () => {
    const { res } = await sessionMutate('/auth/change-password', 'POST', { currentPassword: str(d, 'currentPassword'), newPassword: str(d, 'newPassword') });
    await relaySessionCookie(res); // the API rotates the session
    return { ok: 'Password changed. Other sessions were signed out.' };
  });
}

export async function revokeSessionAction(_p: FormState, d: FormData): Promise<FormState> {
  return run(async () => {
    await sessionMutate(`/auth/sessions/${encodeURIComponent(str(d, 'id'))}`, 'DELETE');
    return { ok: 'Session revoked.' };
  });
}

/** Confirms an email address. Only reachable via an explicit POST (the page never consumes the token on render); the API requires the password chosen at registration. */
export async function verifyEmailAction(_p: FormState, d: FormData): Promise<FormState> {
  try {
    await publicPost('/auth/verify-email', { token: str(d, 'token'), password: str(d, 'password') });
    return { ok: 'Your email address is verified. You can sign in now.' };
  } catch (e) {
    if (e instanceof ApiError && (e.status === 429 || e.code === 'origin_mismatch')) return { error: describeError(e) };
    if (e instanceof ApiError || e instanceof TypeError) return { error: 'This link is invalid, expired or the password does not match.' };
    throw e;
  }
}
