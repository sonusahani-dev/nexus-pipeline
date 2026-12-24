import Link from 'next/link';
import { ActionForm } from '../../components/action-form';
import { loginAction, resendVerificationAction } from '../actions/auth';
import { safeNext } from '../../lib/origin';

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string; reset?: string }> }) {
  const sp = await searchParams;
  return (
    <div className="narrow">
      <h1>Sign in</h1>
      {sp.reset && <p className="ok" role="status">Password updated. Sign in with the new password.</p>}
      <ActionForm action={loginAction} submit="Sign in">
        <input type="hidden" name="next" value={safeNext(sp.next)} />
        <label>Email<input name="email" type="email" autoComplete="username" required /></label>
        <label>Password<input name="password" type="password" autoComplete="current-password" required /></label>
      </ActionForm>
      <p className="muted"><Link href="/forgot-password">Forgot password?</Link> &middot; <Link href="/register">Create account</Link></p>
      <details><summary className="muted">Did not get the verification email?</summary>
        <ActionForm action={resendVerificationAction} submit="Resend verification">
          <label>Email<input name="email" type="email" required /></label>
        </ActionForm>
      </details>
    </div>
  );
}
