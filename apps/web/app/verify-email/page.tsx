import Link from 'next/link';
import { ActionForm } from '../../components/action-form';
import { verifyEmailAction } from '../actions/auth';

export const dynamic = 'force-dynamic';

/**
 * Rendering this page has NO side effects: mail scanners and link prefetchers that GET the link must not consume the token.
 * The token is only submitted by the explicit form (server action, POST) together with the password chosen at registration.
 */
export default async function VerifyEmailPage({ searchParams }: { searchParams: Promise<{ token?: string }> }) {
  const { token } = await searchParams;
  if (!token) return <div className="narrow"><h1>Email verification</h1><div className="error" role="alert">This link is invalid, expired or the password does not match.</div><p><Link href="/login">Go to sign in</Link></p></div>;
  return (
    <div className="narrow">
      <h1>Confirm your email</h1>
      <p className="muted">To finish verifying your email address, enter the password you chose when you registered, then confirm.</p>
      <ActionForm action={verifyEmailAction} submit="Confirm email">
        <input type="hidden" name="token" value={token} />
        <label>Password<input name="password" type="password" autoComplete="current-password" required maxLength={128} /></label>
      </ActionForm>
      <p><Link href="/login">Go to sign in</Link></p>
    </div>
  );
}
