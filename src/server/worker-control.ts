import { PLATFORMS, type Platform } from '@/config/regions';
import { one } from '@/lib/db';
import { AdminInputError } from '@/server/admin-action';
import { getCrawlSettings } from '@/server/crawl-settings';
import { queueStates } from '@/server/jobs-service';
import { CHAIN_STAGES, chainJobOptions } from '@/server/queue/chain';
import { workerSet } from '@/server/queue/crawl-window';
import { assertRedis, kickPipeline, pipelineBusy, withShortRedis } from '@/server/queue/kick';
import { makeQueue, QUEUE, type QueueName } from '@/server/queue/queues';
import {
  HEARTBEAT_KEY, RESTART_KEY, RESTART_TTL_SECONDS, RESTARTING_KEY, workerHealth,
} from '@/server/queue/worker-health';

// What the admin may do to the worker. Everything goes through Redis: the web
// process cannot reach the worker process any other way, and cannot start one.

export type WorkerGroup = 'ingest' | 'compute';

export const WORKER_GROUPS: Record<WorkerGroup, readonly QueueName[]> = {
  ingest: [QUEUE.ladderCrawl, QUEUE.matchFetch, QUEUE.rankResolve],
  compute: CHAIN_STAGES,
};

/** The stages a run may start from; the head is the 'pipeline' target. */
export const RUN_STAGES: readonly QueueName[] = CHAIN_STAGES.slice(1);

export type RunTarget =
  | { kind: 'crawl'; platform: Platform }
  | { kind: 'rank-resolve' }
  | { kind: 'pipeline' }
  | { kind: 'stage'; stage: QueueName };

export type PauseState =
  | { status: 'ok'; ingest: boolean; compute: boolean }
  | { status: 'unavailable' };

const REDIS_DOWN = 'Redis is unavailable; nothing was changed.';
const COMMAND_TIMEOUT_MS = 10_000;

export function parsePauseGroup(value: unknown): WorkerGroup | 'all' {
  if (value === 'ingest' || value === 'compute' || value === 'all') return value;
  throw new AdminInputError('Unknown worker group');
}

export function groupQueues(group: WorkerGroup | 'all'): readonly QueueName[] {
  return group === 'all' ? [...WORKER_GROUPS.ingest, ...WORKER_GROUPS.compute] : WORKER_GROUPS[group];
}

/** ANY paused queue marks the group, or a half-applied pause would read as
 *  Running and offer no way to resume it. */
export function groupPauseState(
  queues: readonly { name: QueueName; isPaused: boolean }[],
): { ingest: boolean; compute: boolean } {
  const paused = (group: WorkerGroup) =>
    queues.some((q) => q.isPaused && WORKER_GROUPS[group].includes(q.name));
  return { ingest: paused('ingest'), compute: paused('compute') };
}

export function parseRunTarget(value: unknown): RunTarget {
  const text = typeof value === 'string' ? value : '';
  if (text === 'rank-resolve' || text === 'pipeline') return { kind: text };
  const stage = RUN_STAGES.find((s) => s === text);
  if (stage) return { kind: 'stage', stage };
  const platform = PLATFORMS.find((p) => text === `crawl:${p}`);
  if (platform) return { kind: 'crawl', platform };
  throw new AdminInputError('Unknown job');
}

/** Stable per target so a second press finds the first. No ':' (see chain.ts). */
export function runJobId(target: RunTarget): string {
  switch (target.kind) {
    case 'crawl': return `manual-crawl-${target.platform}`;
    case 'rank-resolve': return 'manual-rank-resolve';
    case 'pipeline': return 'manual-cluster';
    case 'stage': return chainJobOptions(target.stage).jobId;
  }
}

export async function getPauseState(): Promise<PauseState> {
  const states = await queueStates();
  return states.available
    ? { status: 'ok', ...groupPauseState(states.queues) }
    : { status: 'unavailable' };
}

export function readWorkerHealth() {
  return workerHealth(() => withShortRedis((client) => client.mget(HEARTBEAT_KEY, RESTARTING_KEY)));
}

async function requireRedis(): Promise<void> {
  try {
    await assertRedis();
  } catch {
    throw new AdminInputError(REDIS_DOWN);
  }
}

// Redis can still drop after the probe, and BullMQ would then wait forever.
function within<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new AdminInputError('Redis did not answer; check the state before retrying.')),
        COMMAND_TIMEOUT_MS,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

async function withQueues<T>(
  names: readonly QueueName[],
  fn: (queues: ReturnType<typeof makeQueue>[]) => Promise<T>,
): Promise<T> {
  await requireRedis();
  const queues = names.map((name) => {
    const queue = makeQueue(name);
    queue.on('error', () => {}); // the awaited command reports the failure
    return queue;
  });
  try {
    return await within(fn(queues));
  } finally {
    // Not awaited: closing a connection that lost Redis does not return.
    for (const queue of queues) void queue.close().catch(() => {});
  }
}

export async function setPaused(group: WorkerGroup | 'all', paused: boolean): Promise<string> {
  await withQueues(groupQueues(group), (queues) =>
    Promise.all(queues.map((q) => (paused ? q.pause() : q.resume()))));
  const what = group === 'all' ? 'everything' : group;
  return paused
    ? `Paused ${what}. Jobs already running will finish; the pause survives worker restarts until you resume.`
    : `Resumed ${what}. Queued jobs start as soon as a worker is free.`;
}

export async function requestRestart(): Promise<string> {
  const health = await readWorkerHealth();
  if (health.status === 'Unknown') {
    throw new AdminInputError('Could not read the worker heartbeat; nothing was requested.');
  }
  if (health.status === 'Restarting') {
    throw new AdminInputError('The worker is already restarting.');
  }
  if (health.status === 'Offline') {
    throw new AdminInputError(
      'No worker is online, and the web app cannot start one. Run `npm run worker`.',
    );
  }
  if (health.beat.restarts === null) {
    throw new AdminInputError(
      'The worker runs without the supervisor, so nothing would start it again. ' +
        'Stop it and use `npm run worker`.',
    );
  }
  try {
    await withShortRedis((client) => client.set(RESTART_KEY, 'restart', 'EX', RESTART_TTL_SECONDS));
  } catch {
    throw new AdminInputError(REDIS_DOWN);
  }
  return (
    'Restart requested. The worker picks it up within 15 s and finishes its running jobs first, ' +
    'which can take several minutes. It shows Restarting meanwhile; do not start a second one.'
  );
}

/** The set a manual pass covers. Without one, a stage would sweep every set. */
async function runSet(): Promise<number> {
  const set = workerSet() ??
    (await one<{ set_number: number }>('SELECT set_number FROM patches WHERE is_current'))?.set_number;
  if (set === undefined) throw new AdminInputError('There is no current patch to scope the run to.');
  return set;
}

async function requireRunning(group: WorkerGroup): Promise<void> {
  const state = await getPauseState();
  if (state.status === 'unavailable') throw new AdminInputError(REDIS_DOWN);
  if (state[group]) throw new AdminInputError(`The ${group} group is paused. Resume it first.`);
}

async function offlineNote(): Promise<string> {
  const { status } = await readWorkerHealth();
  if (status === 'Online') return '';
  if (status === 'Restarting') return ' The worker is restarting; it will run when it is back.';
  return ' No worker is online; it will run when one starts (`npm run worker`).';
}

/** Add under a stable id. False when that job is already queued or running. */
async function addOnce(
  name: QueueName,
  data: object,
  options: { jobId: string },
): Promise<boolean> {
  return withQueues([name], async ([queue]) => {
    if (await queue.getJob(options.jobId)) return false;
    await queue.add(name, data, options);
    return true;
  });
}

export async function runNow(value: string): Promise<string> {
  const target = parseRunTarget(value);
  const once = { jobId: runJobId(target), removeOnComplete: true, removeOnFail: true };

  if (target.kind === 'crawl' || target.kind === 'rank-resolve') {
    const platform = target.kind === 'crawl' ? target.platform : undefined;
    if (platform && !(await getCrawlSettings()).platforms.includes(platform)) {
      throw new AdminInputError(`${platform} is not one of the crawled regions.`);
    }
    await requireRunning('ingest');
    const label = platform ? `Crawl of ${platform}` : 'Rank resolve';
    const added = platform
      ? await addOnce(QUEUE.ladderCrawl, { platform }, once)
      : await addOnce(QUEUE.rankResolve, {}, once);
    return `${label} ${added ? 'queued' : 'is already queued or running'}.${await offlineNote()}`;
  }

  await requireRunning('compute');
  if (target.kind === 'pipeline') {
    const kick = await kickPipeline(await runSet());
    if (kick.queued) return `Pipeline pass queued.${await offlineNote()}`;
    if (kick.reason === 'busy') {
      return `The pipeline is already queued or running; nothing was added.${await offlineNote()}`;
    }
    throw new AdminInputError(
      kick.reason === 'paused' ? 'The compute group is paused. Resume it first.' : REDIS_DOWN,
    );
  }

  const { stage } = target;
  const queued = await withQueues([stage], async ([queue]) => Boolean(await queue.getJob(once.jobId)));
  if (queued) return `${stage} is already queued or running.${await offlineNote()}`;
  if (await within(pipelineBusy())) {
    throw new AdminInputError('The pipeline is busy. Wait for the current pass to finish.');
  }
  const added = await addOnce(stage, { setNumber: await runSet() }, chainJobOptions(stage));
  return added
    ? `Queued the pipeline from ${stage} onwards.${await offlineNote()}`
    : `${stage} is already queued or running.${await offlineNote()}`;
}
