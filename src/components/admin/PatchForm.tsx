'use client';

import { useRef, useState, useSyncExternalStore, useTransition, type FormEvent } from 'react';
import { ActionForm } from './ActionForm';
import { applyPatchAction, previewPatchAction, type PreviewState } from '@/app/admin/(panel)/patches/actions';
import type { ActionResult } from '@/server/admin-action';
import type { PatchRow } from '@/server/patch-admin';

const utc = (iso: string): string => `${iso.slice(0, 19).replace('T', ' ')} UTC`;

const local = (iso: string): string =>
  new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });

const subscribe = () => () => {};

/** The server does not know the viewer's time zone, so local times render only
 *  after hydration. */
const useHydrated = () => useSyncExternalStore(subscribe, () => true, () => false);

const EMPTY = { patch: '', set: '', at: '' };
type Fields = typeof EMPTY;

/** Patch table and the boundary form it feeds: preview first, then apply
 *  exactly what was previewed. */
export function PatchForm({ patches }: { patches: PatchRow[] }) {
  const hydrated = useHydrated();
  const formRef = useRef<HTMLFormElement>(null);
  const [fields, setFields] = useState<Fields>(EMPTY);
  const [result, setResult] = useState<{ key: string; state: PreviewState } | null>(null);
  const [pending, startTransition] = useTransition();

  const key = JSON.stringify(fields);
  // A preview that answers after the fields changed carries the old key.
  const shown = result?.key === key ? result.state : null;
  const preview = shown?.ok ? shown.preview : null;

  const atDate = fields.at ? new Date(`${fields.at}Z`) : null;
  const atLocal = hydrated && atDate && !Number.isNaN(atDate.getTime()) ? local(atDate.toISOString()) : null;

  function change(next: Partial<Fields>) {
    setFields((f) => ({ ...f, ...next }));
    setResult(null);
  }

  function edit(p: PatchRow) {
    change({ patch: p.patch, set: String(p.setNumber), at: p.releasedAt?.slice(0, 19) ?? '' });
    formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function onPreview(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    startTransition(async () => {
      const state = await previewPatchAction(form);
      setResult({ key, state });
    });
  }

  async function apply(prev: ActionResult | null, form: FormData): Promise<ActionResult> {
    const next = await applyPatchAction(prev, form);
    if (next.ok) setResult(null);
    return next;
  }

  return (
    <>
      <div className="ops-section">
        <h2>Declared and observed patches</h2>
        {patches.length === 0 ? (
          <p className="ops-empty">No patches yet. Declare the first boundary below.</p>
        ) : (
          <div className="ops-scroll">
            <table className="ops-table">
              <thead>
                <tr>
                  <th className="num">Set</th>
                  <th>Patch</th>
                  <th>Starts (UTC)</th>
                  <th>Starts (your time)</th>
                  <th className="num">Matches</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {patches.map((p) => (
                  <tr key={p.id}>
                    <td className="num">{p.setNumber}</td>
                    <td>
                      <span className="mono">{p.patch}</span>
                      {p.isCurrent ? <b> · Current</b> : null}
                      {p.label ? <span className="dim"> · {p.label}</span> : null}
                      {p.needsElect ? <span className="warn"> · re-election pending</span> : null}
                    </td>
                    <td className="mono">{p.releasedAt ? utc(p.releasedAt) : '—'}</td>
                    <td className="dim">{p.releasedAt && hydrated ? local(p.releasedAt) : '—'}</td>
                    <td className="num">{p.matches.toLocaleString('en-US')}</td>
                    <td>
                      <button type="button" className="act-btn" onClick={() => edit(p)}>Edit</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {patches.some((p) => p.needsElect) ? (
          <p className="ops-foot">
            Re-election pending clears after the next pipeline pass; reload the page to check.
          </p>
        ) : null}
      </div>

      <div className="ops-section">
        <h2>Declare or move a boundary</h2>
        <form ref={formRef} className="act-form" onSubmit={onPreview}>
          <div className="act-fields">
            <div className="act-field">
              <label htmlFor="patch-name">Patch</label>
              <input id="patch-name" name="patch" className="act-input" required placeholder="18.1a"
                value={fields.patch} onChange={(e) => change({ patch: e.target.value })} />
            </div>
            <div className="act-field">
              <label htmlFor="patch-set">Set (optional)</label>
              <input id="patch-set" name="set" type="number" min={1} step={1} className="act-input"
                value={fields.set} onChange={(e) => change({ set: e.target.value })} />
              <span className="act-help">Defaults to the patch&apos;s major number.</span>
            </div>
            <div className="act-field">
              <label htmlFor="patch-at">Starts at (UTC)</label>
              <input id="patch-at" name="at" type="datetime-local" step={1} className="act-input" required
                value={fields.at} onChange={(e) => change({ at: e.target.value })} />
              <span className="act-help">
                Enter the time in UTC.{atLocal ? ` That is ${atLocal} your time.` : ''}
              </span>
            </div>
          </div>
          <div className="act-row">
            <button type="submit" className="act-btn" disabled={pending}>
              {pending ? 'Working…' : 'Preview'}
            </button>
          </div>
        </form>

        {shown && !shown.ok ? <p className="act-msg is-error" role="alert">{shown.message}</p> : null}

        {preview ? (
          <div className={`ops-notice${preview.warnings.length > 0 ? ' is-warn' : ''}`} role="status">
            <div>
              <b>{preview.exists ? 'Move' : 'Open'} {preview.patch}</b> (set {preview.setNumber}):{' '}
              {preview.oldReleasedAt ? utc(preview.oldReleasedAt) : 'no boundary'} → {utc(preview.at)}
            </div>
            <div>{preview.moveCount.toLocaleString('en-US')} match(es) move.</div>
            {preview.moves.map((m) => (
              <div key={`${m.from}-${m.to}`} className="mono">
                {m.from ?? '(none)'} → {m.to}: {m.count.toLocaleString('en-US')}
              </div>
            ))}
            <div>
              Current patch afterwards: {preview.currentAfter.patch} (set {preview.currentAfter.setNumber})
            </div>
            {preview.warnings.map((w) => <div key={w}>Warning: {w}</div>)}
          </div>
        ) : null}

        <ActionForm
          className="patch-apply"
          action={apply}
          submitLabel="Apply"
          tone="primary"
          confirm={preview ? `Move ${preview.moveCount.toLocaleString('en-US')} match(es)?` : 'Apply?'}
          disabled={!preview || pending}
        >
          <input type="hidden" name="patch" value={fields.patch} />
          <input type="hidden" name="set" value={fields.set} />
          <input type="hidden" name="at" value={fields.at} />
        </ActionForm>
      </div>
    </>
  );
}
