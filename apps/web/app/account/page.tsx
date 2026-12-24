import { ActionForm } from '../../components/action-form';
import { getMe, listSessions } from '../../lib/api';
import { timeAgo } from '../../lib/format';
import { changePasswordAction, logoutAllAction, revokeSessionAction } from '../actions/auth';

export const dynamic = 'force-dynamic';

export default async function AccountPage() {
  const [me, sessions] = await Promise.all([getMe(), listSessions()]);
  return (
    <>
      <h1>Account</h1>
      <p>{me.name} <span className="muted">{me.email}</span></p>
      <h2>Sessions</h2>
      <table>
        <thead><tr><th>Device</th><th>Last active</th><th /></tr></thead>
        <tbody>
          {sessions.map((s) => (
            <tr key={s.id}>
              <td>{s.userAgent ?? 'Unknown device'}{s.ip ? <span className="muted"> {s.ip}</span> : null} {s.current && <span className="pill">this session</span>}</td>
              <td>{s.lastSeenAt ? timeAgo(s.lastSeenAt) : ''}</td>
              <td>{!s.current && <ActionForm action={revokeSessionAction} submit="Revoke" inline danger><input type="hidden" name="id" value={s.id} /></ActionForm>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <form action={logoutAllAction}><button type="submit" className="danger">Log out everywhere</button></form>
      <h2>Change password</h2>
      <div className="narrow">
        <ActionForm action={changePasswordAction} submit="Change password">
          <label>Current password<input name="currentPassword" type="password" autoComplete="current-password" required /></label>
          <label>New password (10 to 128 characters)<input name="newPassword" type="password" autoComplete="new-password" required minLength={10} maxLength={128} /></label>
        </ActionForm>
      </div>
    </>
  );
}
