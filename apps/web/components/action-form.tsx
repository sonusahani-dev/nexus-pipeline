'use client';
import { useActionState, type ReactNode } from 'react';
import type { FormAction, FormState } from '../lib/form-state';

/** Form bound to a server action; shows the action's error/ok message. No tokens are ever placed in the client. */
export function ActionForm({ action, children, submit, inline, danger }: { action: FormAction; children?: ReactNode; submit: string; inline?: boolean; danger?: boolean }) {
  const [state, formAction, pending] = useActionState<FormState, FormData>(action, {});
  return (
    <form action={formAction} className={inline ? 'form inline' : 'form'}>
      {children}
      <button type="submit" disabled={pending} className={danger ? 'danger' : undefined}>{pending ? 'Working...' : submit}</button>
      {state.error && <div className="error" role="alert">{state.error}</div>}
      {state.ok && <p className="ok" role="status">{state.ok}</p>}
    </form>
  );
}
