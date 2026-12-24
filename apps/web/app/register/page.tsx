import Link from 'next/link';
import { ActionForm } from '../../components/action-form';
import { registerAction } from '../actions/auth';

export default function RegisterPage() {
  return (
    <div className="narrow">
      <h1>Create account</h1>
      <ActionForm action={registerAction} submit="Create account">
        <label>Name<input name="name" autoComplete="name" required maxLength={100} /></label>
        <label>Email<input name="email" type="email" autoComplete="username" required /></label>
        <label>Password (10 to 128 characters)<input name="password" type="password" autoComplete="new-password" required minLength={10} maxLength={128} /></label>
      </ActionForm>
      <p className="muted">Already registered? <Link href="/login">Sign in</Link></p>
    </div>
  );
}
