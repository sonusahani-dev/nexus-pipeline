import Link from 'next/link';
import { ActionForm } from '../../components/action-form';
import { resetPasswordAction } from '../actions/auth';

export default async function ResetPasswordPage({ searchParams }: { searchParams: Promise<{ token?: string }> }) {
  const { token } = await searchParams;
  if (!token) return <div className="narrow"><h1>Reset password</h1><div className="error" role="alert">The reset link is missing its token. <Link href="/forgot-password">Request a new one</Link>.</div></div>;
  return (
    <div className="narrow">
      <h1>Choose a new password</h1>
      <ActionForm action={resetPasswordAction} submit="Set password">
        <input type="hidden" name="token" value={token} />
        <label>New password (10 to 128 characters)<input name="password" type="password" autoComplete="new-password" required minLength={10} maxLength={128} /></label>
      </ActionForm>
    </div>
  );
}
