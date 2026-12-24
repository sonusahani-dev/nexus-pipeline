import { notFound } from 'next/navigation';
import { ActionForm } from '../../../../components/action-form';
import { ApiError, getMe, listInvitations, listMembers, listOrgs } from '../../../../lib/api';
import { INVITABLE_ROLES, ROLES, can, canManageMember } from '../../../../lib/rbac';
import { changeRoleAction, inviteAction, leaveOrgAction, removeMemberAction, revokeInvitationAction, transferOwnershipAction } from '../../../actions/orgs';

export const dynamic = 'force-dynamic';

export default async function MembersPage({ params }: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await params;
  const [{ items: orgs }, me] = await Promise.all([listOrgs(), getMe()]);
  const org = orgs.find((o) => o.id === orgId);
  if (!org) notFound();
  const mine = org.role;
  let members, invitations;
  try {
    members = await listMembers(orgId);
    invitations = can(mine, 'member.invite') ? await listInvitations(orgId) : [];
  } catch (e) {
    if (e instanceof ApiError && e.notFound) notFound();
    return <><h1>Members</h1><div className="error" role="alert">{e instanceof ApiError ? e.message : 'Could not load members.'}</div></>;
  }
  const hidden = (userId?: string) => (
    <>
      <input type="hidden" name="orgId" value={orgId} />
      {userId && <input type="hidden" name="userId" value={userId} />}
    </>
  );
  return (
    <>
      <h1>Members of {org.name}</h1>
      <p className="muted">Your role: <span className="pill">{mine}</span></p>
      <table>
        <thead><tr><th>Member</th><th>Role</th><th>Actions</th></tr></thead>
        <tbody>
          {members.map((m) => {
            const manage = m.userId !== me.id && canManageMember(mine, m.role);
            const roles = ROLES.filter((r) => canManageMember(mine, m.role, r));
            return (
              <tr key={m.userId}>
                <td><div className="title">{m.name}</div><div className="muted">{m.email}</div></td>
                <td><span className="pill">{m.role}</span></td>
                <td>
                  {manage && roles.length > 0 && (
                    <ActionForm action={changeRoleAction} submit="Change" inline>
                      {hidden(m.userId)}
                      <select name="role" defaultValue={m.role} aria-label={`Role for ${m.email}`}>{roles.map((r) => <option key={r} value={r}>{r}</option>)}</select>
                    </ActionForm>
                  )}
                  {manage && <ActionForm action={removeMemberAction} submit="Remove" inline danger>{hidden(m.userId)}</ActionForm>}
                  {m.userId === me.id && <ActionForm action={leaveOrgAction} submit="Leave organization" inline danger>{hidden()}</ActionForm>}
                  {m.userId !== me.id && can(mine, 'org.ownership.transfer') && (
                    <ActionForm action={transferOwnershipAction} submit="Make owner" inline danger>{hidden(m.userId)}</ActionForm>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {can(mine, 'member.invite') && (
        <>
          <h2>Invite</h2>
          <ActionForm action={inviteAction} submit="Send invitation" inline>
            {hidden()}
            <input name="email" type="email" placeholder="email@example.com" required aria-label="Email" />
            <select name="role" aria-label="Role" defaultValue="viewer">{INVITABLE_ROLES.filter((r) => mine === 'owner' || canManageMember(mine, 'viewer', r)).map((r) => <option key={r} value={r}>{r}</option>)}</select>
          </ActionForm>
          {invitations && invitations.length > 0 && (
            <table>
              <thead><tr><th>Pending invitation</th><th>Role</th><th /></tr></thead>
              <tbody>
                {invitations.map((i) => (
                  <tr key={i.id}>
                    <td>{i.email}</td><td><span className="pill">{i.role}</span></td>
                    <td><ActionForm action={revokeInvitationAction} submit="Revoke" inline danger>{hidden()}<input type="hidden" name="id" value={i.id} /></ActionForm></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </>
  );
}
