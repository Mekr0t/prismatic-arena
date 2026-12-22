'use server';

import { adminAction, type ActionResult } from '@/server/admin-action';
import {
  clearPendingMatchFetch,
  discardFailedJobs,
  parseQueueName,
  retryFailedJobs,
} from '@/server/jobs-service';

// The audit row keeps what was asked for even when it is refused; the slice
// keeps a hand-crafted POST from writing an arbitrarily large one.
const asked = (form: FormData) => ({ queue: String(form.get('queue')).slice(0, 40) });

export async function retryFailedAction(_prev: ActionResult | null, form: FormData): Promise<ActionResult> {
  return adminAction('jobs.retry-failed', asked(form), async () => {
    const queue = parseQueueName(form.get('queue'));
    return `Retried ${await retryFailedJobs(queue)} failed job(s) on ${queue}.`;
  });
}

export async function discardFailedAction(_prev: ActionResult | null, form: FormData): Promise<ActionResult> {
  return adminAction('jobs.discard-failed', asked(form), async () => {
    const queue = parseQueueName(form.get('queue'));
    return `Discarded ${await discardFailedJobs(queue)} failed job(s) on ${queue}.`;
  });
}

export async function clearPendingMatchFetchAction(): Promise<ActionResult> {
  return adminAction('jobs.clear-pending', { queue: 'match-fetch' }, async () => {
    const { removed, released } = await clearPendingMatchFetch();
    return `Removed ${removed} pending match-fetch job(s) and released ${released} player(s).`;
  });
}
