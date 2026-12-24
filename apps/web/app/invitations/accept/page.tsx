import { ActionForm } from '../../../components/action-form';
import { acceptInvitationAction } from '../../actions/orgs';

export default async function AcceptInvitationPage({ searchParams }: { searchParams: Promise<{ token?: string }> }) {
  const { token } = await searchParams; // unauthenticated visitors were redirected to /login?next=<this URL incl. token> by middleware
  if (!token) return <div className="narrow"><h1>Invitation</h1><div className="error" role="alert">The invitation link is missing its token.</div></div>;
  return (
    <div className="narrow">
      <h1>Accept invitation</h1>
      <p className="muted">You were invited to join an organization. Accepting adds it to your account.</p>
      <ActionForm action={acceptInvitationAction} submit="Accept invitation">
        <input type="hidden" name="token" value={token} />
      </ActionForm>
    </div>
  );
}
