'use client';
import { useState, useTransition } from 'react';
import { can, type Role } from '../lib/rbac';
import { timeAgo } from '../lib/format';
import { canDeleteComment, canEditComment, commentText } from '../app/orgs/[orgId]/incidents/logic';
import type { IncidentComment } from '../app/orgs/[orgId]/incidents/api';
import type { IncidentActionState } from '../app/actions/incidents';

export interface CommentActions {
  add: (body: string) => Promise<IncidentActionState>;
  edit: (commentId: string, body: string) => Promise<IncidentActionState>;
  remove: (commentId: string) => Promise<IncidentActionState>;
}

/** Comments. Bodies are text nodes (white-space preserved by CSS only). Deleted comments show the tombstone; the API never returns their body. */
export function IncidentComments({ comments, role, userId, actions, now }: { comments: IncidentComment[]; role: Role; userId?: string; actions: CommentActions; now?: number }) {
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [editBody, setEditBody] = useState('');
  const [state, setState] = useState<IncidentActionState>({});
  const [pending, start] = useTransition();
  const run = (fn: () => Promise<IncidentActionState>, after?: () => void) => start(async () => { const r = await fn(); setState(r); if (r.ok) after?.(); });
  return (
    <div>
      {comments.length === 0 && <div className="empty">No comments yet.</div>}
      <ul>
        {comments.map((c) => (
          <li key={c.id}>
            <strong>{c.author_name || 'Unknown'}</strong> <span className="muted">{timeAgo(c.created_at, now)}{c.edited_at ? ' (edited)' : ''}</span>
            {editing === c.id ? (
              <form onSubmit={(e) => { e.preventDefault(); run(() => actions.edit(c.id, editBody), () => setEditing(null)); }}>
                <textarea value={editBody} maxLength={10000} onChange={(e) => setEditBody(e.target.value)} aria-label="Edit comment" />
                <button type="submit" disabled={pending}>Save</button> <button type="button" onClick={() => setEditing(null)}>Cancel</button>
              </form>
            ) : (
              <div className={c.deleted ? 'muted' : undefined} style={{ whiteSpace: 'pre-wrap' }}>{commentText(c)}</div>
            )}
            {editing !== c.id && (
              <div>
                {canEditComment(c, userId, role) && <button type="button" onClick={() => { setEditing(c.id); setEditBody(c.body); }}>Edit</button>}
                {canDeleteComment(c, userId, role) && <button type="button" className="danger" disabled={pending} onClick={() => run(() => actions.remove(c.id))}>Delete</button>}
              </div>
            )}
          </li>
        ))}
      </ul>
      {can(role, 'incident.manage') ? (
        <form onSubmit={(e) => { e.preventDefault(); run(() => actions.add(draft), () => setDraft('')); }}>
          <textarea value={draft} maxLength={10000} required onChange={(e) => setDraft(e.target.value)} aria-label="New comment" placeholder="Add a comment" />
          <button type="submit" disabled={pending}>Post comment</button>
        </form>
      ) : <p className="muted">Viewers can read comments but not post.</p>}
      {state.error && <div className="error" role="alert">{state.error}{state.conflict && ' Reload the page.'}</div>}
    </div>
  );
}
