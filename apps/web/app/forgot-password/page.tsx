import Link from 'next/link';
import { ActionForm } from '../../components/action-form';
import { forgotPasswordAction } from '../actions/auth';

export default function ForgotPasswordPage() {
  return (
    <div className="narrow">
      <h1>Reset password</h1>
      <ActionForm action={forgotPasswordAction} submit="Send reset link">
        <label>Email<input name="email" type="email" autoComplete="username" required /></label>
      </ActionForm>
      <p className="muted"><Link href="/login">Back to sign in</Link></p>
    </div>
  );
}
