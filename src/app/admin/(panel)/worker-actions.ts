'use server';

import { adminAction, type ActionResult } from '@/server/admin-action';
import { parsePauseGroup, requestRestart, runNow, setPaused } from '@/server/worker-control';

// The audit row keeps what was asked for even when it is refused; the slice
// keeps a hand-crafted POST from writing an arbitrarily large one.
const field = (form: FormData, name: string) => String(form.get(name) ?? '').slice(0, 40);

export async function pauseWorkerAction(_prev: ActionResult | null, form: FormData): Promise<ActionResult> {
  const group = field(form, 'group');
  return adminAction('worker.pause', { group }, () => setPaused(parsePauseGroup(group), true));
}

export async function resumeWorkerAction(_prev: ActionResult | null, form: FormData): Promise<ActionResult> {
  const group = field(form, 'group');
  return adminAction('worker.resume', { group }, () => setPaused(parsePauseGroup(group), false));
}

export async function restartWorkerAction(): Promise<ActionResult> {
  return adminAction('worker.restart', {}, requestRestart);
}

export async function runWorkerAction(_prev: ActionResult | null, form: FormData): Promise<ActionResult> {
  const target = field(form, 'target');
  return adminAction('worker.run', { target }, () => runNow(target));
}
