'use client';

import { startTransition, useActionState, useState, type FormEvent, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import type { ActionResult } from '@/server/admin-action';

type Action = (prev: ActionResult | null, form: FormData) => Promise<ActionResult>;

interface Props {
  action: Action;
  submitLabel: string;
  /** When set, the first press asks this question and only the second one submits. */
  confirm?: string;
  tone?: 'default' | 'primary' | 'danger';
  disabled?: boolean;
  className?: string;
  children?: ReactNode;
}

/**
 * Form for one admin Server Action: pending state, inline result, optional
 * two-step confirmation.
 *
 * Submits through onSubmit rather than <form action>, because React 19 resets
 * uncontrolled fields after a form action settles, and a rejected settings form
 * that throws away what was typed is worse than the mistake it reports.
 */
export function ActionForm({
  action, submitLabel, confirm, tone = 'default', disabled, className, children,
}: Props) {
  const router = useRouter();
  // Holds the QUESTION that was asked, not a flag: if the confirm text changes
  // underneath (a new preview, a new job count), the earlier yes no longer counts.
  const [asked, setAsked] = useState<string | null>(null);
  const asking = confirm !== undefined && asked === confirm;
  const [result, dispatch, pending] = useActionState(async (prev: ActionResult | null, form: FormData) => {
    const next = await action(prev, form);
    router.refresh();
    return next;
  }, null);

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (confirm && !asking) {
      setAsked(confirm);
      return;
    }
    setAsked(null);
    const form = new FormData(e.currentTarget);
    startTransition(() => dispatch(form));
  }

  return (
    <form className={`act-form${className ? ` ${className}` : ''}`} onSubmit={onSubmit}>
      {children}
      <div className="act-row">
        {asking ? <span className="act-ask">{confirm}</span> : null}
        <button type="submit" className={`act-btn act-${asking ? 'danger' : tone}`} disabled={disabled || pending}>
          {pending ? 'Working…' : asking ? 'Confirm' : submitLabel}
        </button>
        {asking ? (
          <button type="button" className="act-btn" onClick={() => setAsked(null)}>Cancel</button>
        ) : null}
      </div>
      <p className={`act-msg${result && !result.ok ? ' is-error' : ''}`} role="status">
        {pending ? '' : result?.message}
      </p>
    </form>
  );
}
