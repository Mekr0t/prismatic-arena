import { redis } from '@/lib/redis';
import { registerSchedules, schedulesRegistered } from '@/server/queue/scheduler';
import { reconcileCrawlScope } from '@/server/queue/scope-reconcile';

// Pushes saved settings into the state that lives in Redis. Jobs read the
// database themselves; schedulers and already-queued work do not.
//
// Apart from crawl-settings.ts because the producers imported here read that one.

const DEPS = {
  ping: () => redis.ping(),
  schedulesRegistered,
  // The cluster job's set number comes from the WORKER's environment, which the
  // web process may not share, so re-registering keeps what is already there.
  registerSchedules: () => registerSchedules({ keepClusterData: true }),
  reconcile: reconcileCrawlScope,
};

// BullMQ retries forever (maxRetriesPerRequest: null), so without a deadline an
// unreachable Redis would leave the save button spinning instead of failing.
function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer from Redis in ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Never throws: the settings are already saved by the time this runs. */
export async function applyCrawlSettings(deps: typeof DEPS = DEPS): Promise<string> {
  try {
    // Checked first so no BullMQ connection is opened against a dead server.
    await within(2_000, deps.ping());
    return await within(20_000, (async () => {
      // A worker started without RUN_SCHEDULER must not suddenly get schedules.
      const scheduled = await deps.schedulesRegistered();
      if (scheduled) await deps.registerSchedules();
      const r = await deps.reconcile();
      return `${scheduled ? 'Schedules updated' : 'No schedules are registered, so none were added'}. ` +
        `Queue: dropped ${r.droppedWaiting} queued and ${r.droppedFailed} failed job(s), ` +
        `retried ${r.retriedFailed}.`;
    })());
  } catch (err) {
    console.error('[crawl-settings] queue update failed:', err);
    return 'The queue was not updated (Redis error); the next worker start applies the change.';
  }
}
