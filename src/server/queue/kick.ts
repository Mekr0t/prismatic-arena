import Redis from 'ioredis';
import { makeQueue, QUEUE } from './queues';
import { anyStagePaused, CHAIN_HEAD, closeChain, downstreamBusy } from './chain';

// Running the derived-stats pipeline on demand, for admin actions that change
// what the stats are computed from.

export type KickResult = { queued: true } | { queued: false; reason: 'busy' | 'paused' | 'unavailable' };

/** BullMQ's connection waits forever for an unreachable Redis (that is what a
 *  worker wants), so a request needs one of its own that gives up. */
export async function withShortRedis<T>(fn: (redis: Redis) => Promise<T>): Promise<T> {
  const client = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
    lazyConnect: true,
    connectTimeout: 2_000,
    commandTimeout: 2_000,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
  });
  client.on('error', () => {});
  try {
    await client.connect();
    return await fn(client);
  } finally {
    client.disconnect();
  }
}

/** Throws when Redis is unreachable; call before touching a BullMQ queue. */
export async function assertRedis(): Promise<void> {
  await withShortRedis((client) => client.ping());
}

/**
 * True while a pipeline pass is queued or running. Delayed cluster jobs are not
 * counted: that is the scheduler's next tick, which is always there.
 *
 * Throws when Redis is unreachable.
 */
export async function pipelineBusy(): Promise<boolean> {
  await assertRedis();
  const head = makeQueue(CHAIN_HEAD);
  try {
    const c = await head.getJobCounts('active', 'waiting', 'prioritized', 'paused');
    if ((c.active ?? 0) + (c.waiting ?? 0) + (c.prioritized ?? 0) + (c.paused ?? 0) > 0) return true;
    return await downstreamBusy();
  } finally {
    await head.close();
  }
}

/** Queue one pipeline pass from the head, unless one is already on its way. */
export async function kickPipeline(setNumber?: number): Promise<KickResult> {
  try {
    await assertRedis();
    // Before the busy check: a paused pipeline with a pending tick is not
    // "busy", nothing in it will move until someone resumes it.
    if (await anyStagePaused()) return { queued: false, reason: 'paused' };
    if (await pipelineBusy()) return { queued: false, reason: 'busy' };
    const head = makeQueue(QUEUE.cluster);
    try {
      // Stable id, so two admins pressing at once queue one pass. Retention off
      // on both outcomes for the reason chain.ts gives.
      await head.add(
        QUEUE.cluster,
        { setNumber },
        { jobId: 'manual-cluster', removeOnComplete: true, removeOnFail: true },
      );
    } finally {
      await head.close();
    }
    return { queued: true };
  } catch (err) {
    console.error('[kick] could not queue a pipeline pass:', err);
    return { queued: false, reason: 'unavailable' };
  }
}

/** For short-lived processes: releases the connections the busy check keeps
 *  open. A server or worker leaves them for the next call, since closing them
 *  under a concurrent check or chain advance would fail it. */
export async function closeKick(): Promise<void> {
  await closeChain();
}
