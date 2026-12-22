// scheduler.ts — repeatable-job plumbing. Registers the two things that need a
// cadence, and nothing else:
//
//   • ladder-crawl — the producer. Independent of the derived stages; it just
//     keeps the frontier draining and matches arriving.
//   • the PIPELINE HEAD (cluster) — everything downstream advances from it via
//     ./chain.ts, on success only.
//
// It used to register cluster, rollup, merge and trend-tier as four independent
// repeatables, on the theory that idempotent full-recompute stages converge on
// their own. They don't: cluster PRUNES board-less comps and deletes their
// comp_stats / tier_list_entries rows, which rollup and trend-tier are
// concurrently rebuilding. Overlapping runs left the read path serving
// comp_stats for comps that no longer existed. Chaining removes the overlap
// rather than guarding it — see the header of ./chain.ts.
//
// IMPORTANT — this is SUPERVISED plumbing, not an unattended production firehose.
// The dev Riot key expires every 24h and caps ~20 rps / 100 per 2 min, so the
// "crawl continuously" the roadmap envisions needs a production key. Leave the
// worker process running to accumulate data over a session; the conservative
// default cadences keep it within dev limits.
//
// Schedulers persist in Redis (idempotent by id, survive restart) and keep firing
// as long as a worker process is alive to consume them. To stop them, remove the
// schedulers with SCHED_CLEAR=1 (re-running RUN_SCHEDULER only updates cadences).

import type { Queue } from 'bullmq';
import { makeQueue, QUEUE } from './queues';
import { CHAIN_HEAD } from './chain';
import { workerSet } from './crawl-window';
import { getCrawlSettings } from '@/server/crawl-settings';
import type { LadderCrawlJob } from './stages/ladder-crawl';
import type { ClusterJob } from './stages/cluster';

const MIN_MS = 60_000;

// Retention for the REPEATABLE jobs. They set none before, so both their
// completed and their failed sets grew without limit — five platforms every five
// minutes is 60 crawl jobs an hour, and a bug that throws on every pass banks
// them forever: a single afternoon's make_interval fault left 124 dead
// ladder-crawl jobs that nothing would ever have cleared. A COUNT rather than
// `true`, because the recent failures are the diagnostic and only the old ones
// are litter — which is the same choice the per-PUUID match-fetch jobs already
// made with removeOnFail: { count: 500 }.
const RETAIN = {
  removeOnComplete: { count: 50 },
  removeOnFail: { count: 50 },
} as const;

// Stable scheduler ids — re-running upsert updates the cadence in place rather
// than creating a duplicate schedule.
const SCHED_ID = {
  crawl: 'sched:ladder-crawl',
  rank: 'sched:rank-resolve',
  pipeline: 'sched:cluster', // kept: the head still runs on the cluster queue
} as const;

// Ids registered by the pre-chain scheduler. clearSchedules removes these too so
// upgrading doesn't strand orphan repeatables in Redis that would re-introduce
// exactly the overlap the chain exists to prevent.
const LEGACY = [
  { queue: QUEUE.rollup, id: 'sched:rollup' },
  { queue: QUEUE.merge, id: 'sched:merge' },
  { queue: QUEUE.trendTier, id: 'sched:trend-tier' },
] as const;

/** Ids of per-platform crawl schedulers (and the old single one) that no
 *  platform in `platforms` owns. With no platforms, every crawl scheduler. */
export function orphanedCrawlSchedulers(ids: readonly string[], platforms: readonly string[]): string[] {
  const wanted = new Set(platforms.map((p) => `${SCHED_ID.crawl}:${p}`));
  return ids.filter((id) => id.startsWith(SCHED_ID.crawl) && !wanted.has(id));
}

// Asks Redis rather than the config: a platform dropped from the config is
// exactly the one whose scheduler would otherwise keep firing forever.
async function removeCrawlSchedulers(queue: Queue, keep: readonly string[]): Promise<void> {
  const registered = (await queue.getJobSchedulers()).filter(Boolean).map((s) => s.key);
  for (const id of orphanedCrawlSchedulers(registered, keep)) {
    await queue.removeJobScheduler(id);
  }
}

/** True when any repeatable schedule is registered in Redis. */
export async function schedulesRegistered(): Promise<boolean> {
  const queues = [QUEUE.ladderCrawl, QUEUE.rankResolve, CHAIN_HEAD].map((n) => makeQueue(n));
  try {
    const counts = await Promise.all(queues.map((q) => q.getJobSchedulersCount()));
    return counts.some((n) => n > 0);
  } finally {
    await Promise.all(queues.map((q) => q.close()));
  }
}

/** Register (or update) the crawl + pipeline-head schedules, drop any legacy
 *  per-stage ones, then release the producer connections — the long-running
 *  workers carry the schedule forward. `keepClusterData` preserves the payload
 *  of an already registered pipeline head instead of rebuilding it from this
 *  process's environment. */
export async function registerSchedules(options: { keepClusterData?: boolean } = {}): Promise<void> {
  const { platforms, crawlMin, rankMin, pipelineMin } = await getCrawlSettings();
  const crawlQ = makeQueue(QUEUE.ladderCrawl);
  const rankQ = makeQueue(QUEUE.rankResolve);
  const headQ = makeQueue(CHAIN_HEAD);
  const legacyQs = LEGACY.map((l) => ({ ...l, q: makeQueue(l.queue) }));
  try {
    // ONE SCHEDULER PER PLATFORM. A single job carrying a list would serialise
    // every platform behind one ladder-crawl lock and one shared fetch budget;
    // separate schedulers let each platform's own TFT-LEAGUE-V1 limiter work in
    // parallel, which is the half of the crawl that actually scales per platform
    // (match fetches share their regional route's budget either way).
    for (const platform of platforms) {
      await crawlQ.upsertJobScheduler(
        `${SCHED_ID.crawl}:${platform}`,
        { every: crawlMin * MIN_MS },
        { name: 'crawl', data: { platform } satisfies LadderCrawlJob, opts: RETAIN },
      );
    }
    await rankQ.upsertJobScheduler(SCHED_ID.rank, { every: rankMin * MIN_MS },
      { name: QUEUE.rankResolve, data: {}, opts: RETAIN });
    const kept = options.keepClusterData
      ? (await headQ.getJobScheduler(SCHED_ID.pipeline))?.template?.data as ClusterJob | undefined
      : undefined;
    await headQ.upsertJobScheduler(
      SCHED_ID.pipeline,
      { every: pipelineMin * MIN_MS },
      { name: 'cluster', data: kept ?? ({ setNumber: workerSet() } satisfies ClusterJob), opts: RETAIN },
    );

    // Also takes out the single un-suffixed id the crawl scheduler used to have.
    await removeCrawlSchedulers(crawlQ, platforms);

    // Remove any schedulers left over from the pre-chain layout.
    for (const { q, id } of legacyQs) {
      try {
        await q.removeJobScheduler(id);
      } catch {
        // Never registered on this install — nothing to remove.
      }
    }

    console.log(
      `[scheduler] registered — crawl ${crawlMin}m on ${platforms.join(', ')} · ` +
        `pipeline ${pipelineMin}m (cluster → rollup → merge → trend-tier → elect)`,
    );
  } finally {
    await Promise.all([crawlQ.close(), rankQ.close(), headQ.close(), ...legacyQs.map(({ q }) => q.close())]);
  }
}

/** Remove every schedule, current and legacy (the workers then sit idle as consumers). */
export async function clearSchedules(): Promise<void> {
  const crawlQueue = makeQueue(QUEUE.ladderCrawl);
  const entries = [
    { q: makeQueue(CHAIN_HEAD), id: SCHED_ID.pipeline },
    { q: makeQueue(QUEUE.rankResolve), id: SCHED_ID.rank },
    ...LEGACY.map((l) => ({ q: makeQueue(l.queue), id: l.id })),
  ];
  try {
    await removeCrawlSchedulers(crawlQueue, []);
    for (const { q, id } of entries) {
      try {
        await q.removeJobScheduler(id);
      } catch {
        // Already absent.
      }
    }
    console.log('[scheduler] cleared all schedules (including legacy per-stage ones)');
  } finally {
    await Promise.all([crawlQueue.close(), ...entries.map(({ q }) => q.close())]);
  }
}
