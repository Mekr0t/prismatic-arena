import { Queue, type Job, type RedisOptions } from 'bullmq';
import { query } from '@/lib/db';
import { PLATFORMS, type Platform } from '@/config/regions';
import { AdminInputError } from '@/server/admin-action';
import { getCrawlSettings } from '@/server/crawl-settings';
import { bullConnection } from '@/server/queue/connection';
import { QUEUE, type QueueName } from '@/server/queue/queues';

// Service for the admin jobs page: why runs failed (ingestion_jobs), what is
// sitting in BullMQ, and the few queue operations an admin may perform.

export const QUEUE_NAMES: readonly QueueName[] = Object.values(QUEUE);
export const JOB_STATUSES = ['queued', 'running', 'success', 'failed'] as const;
export const TIME_WINDOWS = ['1h', '24h', '7d', 'all'] as const;
export const JOBS_PAGE_SIZE = 50;

export type JobStatus = (typeof JOB_STATUSES)[number];
export type TimeWindow = (typeof TIME_WINDOWS)[number];

const WINDOW_HOURS: Record<TimeWindow, number | null> = { '1h': 1, '24h': 24, '7d': 168, all: null };

export interface JobFilters {
  type: QueueName | null;
  status: JobStatus | null;
  region: Platform | null;
  window: TimeWindow;
  page: number;
}

export interface JobListRow {
  id: number;
  jobType: string;
  region: string | null;
  status: string;
  createdAt: string;
  startedAt: string | null;
  durationMs: number | null;
  itemsDone: number;
  errorCount: number;
  error: string | null;
}

function known<T extends string>(value: string | undefined, list: readonly T[]): T | null {
  return list.find((item) => item === value) ?? null;
}

/** URL search params to filters. Anything not on a known list is ignored. */
export function parseJobFilters(params: Record<string, string | string[] | undefined>): JobFilters {
  const first = (key: string) => {
    const value = params[key];
    return Array.isArray(value) ? value[0] : value;
  };
  const page = Number(first('page'));
  return {
    type: known(first('type'), QUEUE_NAMES),
    status: known(first('status'), JOB_STATUSES),
    region: known(first('region'), PLATFORMS),
    window: known(first('window'), TIME_WINDOWS) ?? '24h',
    page: Number.isInteger(page) && page > 0 && page <= 100_000 ? page : 1,
  };
}

/** Run time in ms; a running row counts up to `now`. Null when there is nothing
 *  honest to report (never started, or ended without a finish stamp). */
export function jobDurationMs(
  status: string,
  startedAt: Date | null,
  finishedAt: Date | null,
  now: number = Date.now(),
): number | null {
  const end = finishedAt?.getTime() ?? (status === 'running' ? now : null);
  return startedAt && end !== null ? Math.max(0, end - startedAt.getTime()) : null;
}

export async function getJobs(
  filters: JobFilters,
): Promise<{ rows: JobListRow[]; page: number; hasNext: boolean }> {
  const rows = await query<{
    id: number; job_type: string; region: string | null; status: string;
    created_at: Date; started_at: Date | null; finished_at: Date | null;
    items_done: number; error_count: number; error: string | null;
  }>(
    // One row past the page answers "is there a next one" without a COUNT.
    `SELECT id::int AS id, job_type, region, status, created_at, started_at, finished_at,
            items_done, error_count, error
       FROM ingestion_jobs
      WHERE ($1::text IS NULL OR job_type = $1)
        AND ($2::text IS NULL OR status = $2)
        AND ($3::text IS NULL OR region = $3)
        AND ($4::int IS NULL OR created_at >= now() - make_interval(hours => $4::int))
      ORDER BY id DESC
      LIMIT $5 OFFSET $6`,
    [filters.type, filters.status, filters.region, WINDOW_HOURS[filters.window],
      JOBS_PAGE_SIZE + 1, (filters.page - 1) * JOBS_PAGE_SIZE],
  );
  const now = Date.now();
  return {
    page: filters.page,
    hasNext: rows.length > JOBS_PAGE_SIZE,
    rows: rows.slice(0, JOBS_PAGE_SIZE).map((r) => ({
      id: r.id,
      jobType: r.job_type,
      region: r.region,
      status: r.status,
      createdAt: r.created_at.toISOString(),
      startedAt: r.started_at?.toISOString() ?? null,
      durationMs: jobDurationMs(r.status, r.started_at, r.finished_at, now),
      itemsDone: r.items_done,
      errorCount: r.error_count,
      error: r.error,
    })),
  };
}

// ── error grouping ──────────────────────────────────────────────────────────

export const NO_REASON = 'No reason recorded';

/** Upper bound on failed rows read per page render. */
const ERROR_SCAN_LIMIT = 5000;

/**
 * Strip what differs between two occurrences of the same fault, so hundreds of
 * per-player failures read as one. Status codes survive on purpose: only runs of
 * five or more digits are treated as identifiers.
 */
export function normaliseError(message: string): string {
  return message
    .replace(/(https?:\/\/[^\s?]+)\?\S*/g, '$1')
    // The host only says which platform or route was called.
    .replace(/https?:\/\/[a-z0-9]+\.api\.riotgames\.com/gi, '')
    .replace(/\/by-riot-id\/[^/\s]+\/[^/\s]+/g, '/by-riot-id/{name}/{tag}')
    .replace(/\/(by-puuid|by-summoner|summoners(?!\/by-)|matches(?!\/by-))\/[^/\s:]+/g, '/$1/{id}')
    .replace(/\b[A-Z]{2,4}\d?_\d{4,}\b/g, '{match}')
    // A bare PUUID. Requiring a capital spares long snake_case constraint names.
    .replace(/(?<![\w-])(?=[\w-]*[A-Z])[\w-]{40,}(?![\w-])/g, '{id}')
    .replace(/\b[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, '{id}')
    .replace(/\ball \d+ /g, 'all N ')
    .replace(/\d{5,}/g, 'N')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface ErrorGroup {
  key: string;
  /** Null for the "No reason recorded" group, which spans job types. */
  jobType: string | null;
  message: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  /** One unnormalised message, newest occurrence. */
  example: string | null;
}

export async function errorGroups(
  window: TimeWindow,
): Promise<{ groups: ErrorGroup[]; truncated: boolean }> {
  const rows = await query<{ job_type: string; error: string | null; at: Date }>(
    `SELECT job_type, error, COALESCE(finished_at, created_at) AS at
       FROM ingestion_jobs
      WHERE status = 'failed'
        AND ($1::int IS NULL OR created_at >= now() - make_interval(hours => $1::int))
      ORDER BY id DESC
      LIMIT $2`,
    [WINDOW_HOURS[window], ERROR_SCAN_LIMIT + 1],
  );

  const groups = new Map<string, ErrorGroup>();
  for (const row of rows.slice(0, ERROR_SCAN_LIMIT)) {
    const jobType = row.error ? row.job_type : null;
    const message = row.error ? normaliseError(row.error) : NO_REASON;
    const key = JSON.stringify([jobType, message]);
    const at = row.at.toISOString();
    const group = groups.get(key);
    if (!group) {
      groups.set(key, { key, jobType, message, count: 1, firstSeen: at, lastSeen: at, example: row.error });
      continue;
    }
    group.count += 1;
    if (at < group.firstSeen) group.firstSeen = at;
    if (at > group.lastSeen) group.lastSeen = at;
  }
  return {
    groups: [...groups.values()].sort((a, b) => b.count - a.count || b.lastSeen.localeCompare(a.lastSeen)),
    truncated: rows.length > ERROR_SCAN_LIMIT,
  };
}

// ── queues ──────────────────────────────────────────────────────────────────

const READ_TIMEOUT_MS = 2_000;
const ACTION_TIMEOUT_MS = 30_000;
const CLOSE_TIMEOUT_MS = 500;
const FAILED_SHOWN = 20;

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Redis did not answer within ${ms} ms`)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

// close() strips every listener from the underlying connection, and a connect
// still in flight then fails into an 'error' event nobody hears, which Node
// turns into an uncaught exception. Only a subclass can reach the connection.
class AdminQueue extends Queue {
  ignoreLateErrors(): void {
    this.connection.on('error', () => {});
  }
}

// NOT makeQueue: the shared options retry forever (workers need that), which
// here would leave a page render or an action hanging for as long as Redis is
// down. These connections fail on the first refusal and are thrown away.
function openQueue(name: QueueName): AdminQueue {
  const queue = new AdminQueue(name, {
    // bullConnection is always the plain-options member of the union.
    connection: { ...(bullConnection as RedisOptions), maxRetriesPerRequest: 1, connectTimeout: 1_500, retryStrategy: () => null },
  });
  queue.on('error', () => {}); // the awaited command reports the failure
  return queue;
}

async function closeQueue(queue: AdminQueue): Promise<void> {
  const closing = queue.close();
  queue.ignoreLateErrors();
  try {
    await withTimeout(closing, CLOSE_TIMEOUT_MS);
  } catch {
    // A server that accepts but never answers also never answers QUIT.
    void queue.disconnect().catch(() => {});
  }
  queue.ignoreLateErrors();
}

export interface FailedJob {
  id: string;
  name: string;
  reason: string;
  attempts: number;
  failedAt: string | null;
}

export interface QueueState {
  name: QueueName;
  waiting: number;
  prioritized: number;
  active: number;
  delayed: number;
  paused: number;
  failed: number;
  isPaused: boolean;
  /** Newest first, at most 20. Empty for queues that drop failed jobs. */
  failedJobs: FailedJob[];
}

export type QueueStates =
  | { available: true; queues: QueueState[] }
  | { available: false; reason: string };

async function readQueue(queue: Queue): Promise<QueueState> {
  const [counts, isPaused, failed] = await Promise.all([
    queue.getJobCounts('waiting', 'prioritized', 'active', 'delayed', 'paused', 'failed'),
    queue.isPaused(),
    queue.getFailed(0, FAILED_SHOWN - 1),
  ]);
  return {
    name: queue.name as QueueName,
    waiting: counts.waiting ?? 0,
    prioritized: counts.prioritized ?? 0,
    active: counts.active ?? 0,
    delayed: counts.delayed ?? 0,
    paused: counts.paused ?? 0,
    failed: counts.failed ?? 0,
    isPaused,
    // A job removed between the id read and the body read comes back undefined.
    failedJobs: failed.filter(Boolean).map((job) => ({
      id: String(job.id),
      name: job.name,
      reason: job.failedReason ?? NO_REASON,
      attempts: job.attemptsMade,
      failedAt: job.finishedOn ? new Date(job.finishedOn).toISOString() : null,
    })),
  };
}

/** Every queue's counts, or "unavailable" — never a throw or an open-ended wait. */
export async function queueStates(): Promise<QueueStates> {
  const queues = QUEUE_NAMES.map(openQueue);
  try {
    return { available: true, queues: await withTimeout(Promise.all(queues.map(readQueue)), READ_TIMEOUT_MS) };
  } catch (err) {
    // A refused connection arrives as an AggregateError with an empty message.
    return { available: false, reason: (err instanceof Error && err.message) || 'Redis is unreachable' };
  } finally {
    await Promise.all(queues.map(closeQueue));
  }
}

export function parseQueueName(value: unknown): QueueName {
  const name = QUEUE_NAMES.find((q) => q === value);
  if (!name) throw new AdminInputError('Unknown queue');
  return name;
}

async function withQueue<T>(name: QueueName, fn: (queue: Queue) => Promise<T>): Promise<T> {
  const queue = openQueue(name);
  try {
    try {
      await withTimeout(queue.waitUntilReady(), READ_TIMEOUT_MS);
    } catch {
      throw new AdminInputError('Redis is unavailable; nothing was changed.');
    }
    return await withTimeout(fn(queue), ACTION_TIMEOUT_MS);
  } finally {
    await closeQueue(queue);
  }
}

/** Put every failed job of a queue back in line with a fresh attempt budget.
 *  Returns how many were moved. */
export async function retryFailedJobs(name: QueueName): Promise<number> {
  return withQueue(name, async (queue) => {
    let retried = 0;
    for (const job of (await queue.getFailed(0, -1)).filter(Boolean)) {
      try {
        await job.retry('failed', { resetAttemptsMade: true });
        retried += 1;
      } catch (err) {
        // -1 the job is gone, -3 it is no longer failed: someone got there first.
        const code = (err as { code?: number }).code;
        if (code !== -1 && code !== -3) throw err;
      }
    }
    return retried;
  });
}

/** Remove one job unless it has left the expected states since it was listed. */
async function removeIfStill(job: Job, states: string[]): Promise<boolean> {
  // BullMQ reports success for a job that no longer exists, so ask first.
  if (!states.includes(await job.getState())) return false;
  try {
    await job.remove();
    return true;
  } catch (err) {
    // Picked up by a worker in the meantime.
    if (await job.isActive()) return false;
    throw err;
  }
}

/** Delete every failed job of a queue. Returns how many were removed. */
export async function discardFailedJobs(name: QueueName): Promise<number> {
  return withQueue(name, async (queue) => {
    let removed = 0;
    for (const job of (await queue.getFailed(0, -1)).filter(Boolean)) {
      if (await removeIfStill(job, ['failed'])) removed += 1;
    }
    return removed;
  });
}

const PENDING_STATES = ['waiting', 'prioritized', 'delayed', 'paused'] as const;

/**
 * Drop match-fetch work that has not started, and hand the players their crawl
 * slot back: the drain marks them crawled at enqueue, so without the release
 * they would sit out the whole re-crawl window.
 *
 * match-fetch only, deliberately. Elsewhere a delayed job is the scheduler's
 * next tick or a chain link, and removing it stops the pipeline.
 */
export async function clearPendingMatchFetch(): Promise<{ removed: number; released: number }> {
  // Everything the release needs is loaded before the first removal: failing
  // here changes nothing, failing afterwards would strand the players.
  const { recrawlHours } = await getCrawlSettings();
  // Imported on demand: the stage loads the Riot client, which throws in
  // production without a key, and this page is where that gets diagnosed.
  const { releaseCrawlCandidates } = await import('@/server/queue/stages/ladder-crawl');
  const puuids = new Set<string>();
  let removed = 0;
  let released = 0;
  await withQueue(QUEUE.matchFetch, async (queue) => {
    try {
      const jobs = await queue.getJobs([...PENDING_STATES], 0, -1);
      for (const job of jobs.filter(Boolean)) {
        if (!(await removeIfStill(job, [...PENDING_STATES, 'waiting-children']))) continue;
        removed += 1;
        const puuid = (job.data as { puuid?: unknown } | undefined)?.puuid;
        if (typeof puuid === 'string') puuids.add(puuid);
      }
    } finally {
      // Also on a half-finished clear: what was removed must still be released.
      released = await releaseCrawlCandidates([...puuids], recrawlHours);
    }
  });
  return { removed, released };
}
