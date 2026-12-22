import { query } from '@/lib/db';
import { redis } from '@/lib/redis';
import { HEARTBEAT_KEY, staleLimits, workerHealth } from './queue/worker-health';
import { workerSet } from './queue/crawl-window';
import { envDefaults, getCrawlSettings } from './crawl-settings';
import { getPauseState } from '@/server/worker-control';

// Read-side service for the admin overview: everything the page shows and
// everything admin-problems.ts judges. Each source is read on its own and may
// come back null, because the page is opened precisely when something is broken
// and one failed read must not blank the rest.

const WINDOW_MINUTES = 60;
const PAUSE_TIMEOUT_MS = 2_000;
const FAILURES_SHOWN = 5;

export interface UsageCounts {
  requests: number;
  err400: number;
  errAuth: number;
  err429: number;
  err5xx: number;
}
export interface UsageMinute extends UsageCounts {
  minute: string; // ISO timestamp of the minute bucket
}
export interface MethodUsage extends UsageCounts {
  method: string;
  lastSeen: string; // ISO
}
export interface UsageOverview {
  windowMinutes: number;
  totals: UsageCounts;
  peakPerMinute: number;
  series: UsageMinute[]; // exactly WINDOW_MINUTES buckets, oldest → newest (gapless)
  byMethod: MethodUsage[];
}
export interface IngestOverview {
  /** When a match was last stored, ISO; null when there are none at all. */
  lastStoredAt: string | null;
  storedLastHour: number;
}
export interface CurrentPatch {
  patch: string;
  setNumber: number;
  releasedAt: string | null;
}
export interface JobTypeHealth {
  jobType: string;
  lastSuccess: string | null;
  staleAfterMinutes: number;
}
export interface JobFailure {
  id: number;
  jobType: string;
  region: string | null;
  at: string;
  error: string | null;
}
export interface OpsOverview {
  worker: Awaited<ReturnType<typeof workerHealth>>;
  pause: Awaited<ReturnType<typeof getPauseState>>;
  /** Effective crawl interval; .env's when the stored settings cannot be read. */
  crawlMin: number;
  calendar: { requireCalendar: boolean; setNumber: number | undefined; invalidSet: boolean };
  usage: UsageOverview | null;
  ingest: IngestOverview | null;
  currentPatches: CurrentPatch[] | null;
  stages: JobTypeHealth[] | null;
  failures: JobFailure[] | null;
  /** Names of the database reads that failed. */
  unavailable: string[];
}

async function readPause(): Promise<OpsOverview['pause']> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      getPauseState(),
      new Promise<OpsOverview['pause']>((resolve) => {
        timer = setTimeout(() => resolve({ status: 'unavailable' }), PAUSE_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return { status: 'unavailable' };
  } finally {
    clearTimeout(timer);
  }
}

interface UsageRow {
  requests: number;
  err400: number;
  err_auth: number;
  err429: number;
  err5xx: number;
}

const USAGE_SUMS = `
  COALESCE(SUM(u.request_count), 0)::int AS requests,
  COALESCE(SUM(u.err_400), 0)::int       AS err400,
  COALESCE(SUM(u.err_auth), 0)::int      AS err_auth,
  COALESCE(SUM(u.rate_429), 0)::int      AS err429,
  COALESCE(SUM(u.err_5xx), 0)::int       AS err5xx`;

const counts = (r: UsageRow): UsageCounts => ({
  requests: r.requests,
  err400: r.err400,
  errAuth: r.err_auth,
  err429: r.err429,
  err5xx: r.err5xx,
});

async function readUsage(): Promise<UsageOverview> {
  const [minutes, methods] = await Promise.all([
    // Gapless per-minute series over the window (minutes with no traffic = 0).
    query<UsageRow & { minute: Date }>(
      `SELECT gs AS minute, ${USAGE_SUMS}
       FROM generate_series(
              date_trunc('minute', now()) - make_interval(mins => $1 - 1),
              date_trunc('minute', now()),
              interval '1 minute'
            ) AS gs
       LEFT JOIN api_usage u ON u.window_start = gs
       GROUP BY gs
       ORDER BY gs ASC`,
      [WINDOW_MINUTES],
    ),
    query<UsageRow & { method: string; last_seen: Date }>(
      `SELECT u.method, ${USAGE_SUMS}, MAX(u.window_start) AS last_seen
       FROM api_usage u
       WHERE u.window_start >= date_trunc('minute', now()) - make_interval(mins => $1 - 1)
       GROUP BY u.method
       ORDER BY requests DESC, u.method ASC`,
      [WINDOW_MINUTES],
    ),
  ]);

  const series = minutes.map((m) => ({ minute: m.minute.toISOString(), ...counts(m) }));
  const totals: UsageCounts = { requests: 0, err400: 0, errAuth: 0, err429: 0, err5xx: 0 };
  for (const m of series) {
    for (const key of Object.keys(totals) as (keyof UsageCounts)[]) totals[key] += m[key];
  }
  return {
    windowMinutes: WINDOW_MINUTES,
    totals,
    peakPerMinute: series.reduce((mx, m) => Math.max(mx, m.requests), 0),
    series,
    byMethod: methods.map((m) => ({ method: m.method, lastSeen: m.last_seen.toISOString(), ...counts(m) })),
  };
}

// matches.ingested_at has no index, and this runs on every 15-second refresh, so
// the crawler's own job rows answer instead: they are indexed by type and time,
// and a profile page storing a match cannot hide a stalled crawl behind them.
// matches is only scanned when no run in the last week stored anything, which is
// also how "no matches at all" is told apart from a long stall.
async function readIngest(): Promise<IngestOverview> {
  const [row] = await query<{ last: Date | null; hour: number }>(
    `SELECT COALESCE(
              (SELECT finished_at FROM ingestion_jobs
                WHERE job_type = 'match-fetch' AND items_done > 0 AND finished_at IS NOT NULL
                  AND created_at > now() - interval '7 days'
                ORDER BY created_at DESC LIMIT 1),
              (SELECT MAX(ingested_at) FROM matches)
            ) AS last,
            (SELECT COALESCE(SUM(items_done), 0)::int FROM ingestion_jobs
              WHERE job_type = 'match-fetch' AND created_at > now() - interval '3 hours'
                AND finished_at > now() - interval '1 hour') AS hour`,
  );
  return { lastStoredAt: row.last?.toISOString() ?? null, storedLastHour: row.hour };
}

async function readCurrentPatches(): Promise<CurrentPatch[]> {
  const rows = await query<{ patch: string; set_number: number; released_at: Date | null }>(
    'SELECT patch, set_number, released_at FROM patches WHERE is_current',
  );
  return rows.map((r) => ({
    patch: r.patch,
    setNumber: r.set_number,
    releasedAt: r.released_at?.toISOString() ?? null,
  }));
}

async function readStages(schedule: Parameters<typeof staleLimits>[0], platforms: string[]): Promise<JobTypeHealth[]> {
  // A ladder-crawl job for a region no longer in scope exits early and is still
  // recorded as a success; counting it would make the crawl look fresher than it is.
  const successes = await query<{ job_type: string; last_success: Date | null }>(
    `SELECT job_type, MAX(finished_at) AS last_success
     FROM ingestion_jobs
     WHERE status = 'success'
       AND (job_type <> 'ladder-crawl' OR region IS NULL OR region = ANY($1::text[]))
     GROUP BY job_type`,
    [platforms],
  );
  return Object.entries(staleLimits(schedule)).map(([jobType, staleAfterMinutes]) => ({
    jobType,
    staleAfterMinutes,
    lastSuccess: successes.find((s) => s.job_type === jobType)?.last_success?.toISOString() ?? null,
  }));
}

async function readFailures(): Promise<JobFailure[]> {
  const rows = await query<{ id: number; job_type: string; region: string | null; at: Date; error: string | null }>(
    `SELECT id::int AS id, job_type, region, COALESCE(finished_at, created_at) AS at, error
       FROM ingestion_jobs
      WHERE status = 'failed'
      ORDER BY id DESC
      LIMIT $1`,
    [FAILURES_SHOWN],
  );
  return rows.map((r) => ({
    id: r.id,
    jobType: r.job_type,
    region: r.region,
    at: r.at.toISOString(),
    error: r.error,
  }));
}

function readCalendar(): OpsOverview['calendar'] {
  const requireCalendar = process.env.CRAWL_REQUIRE_CALENDAR === 'true';
  try {
    return { requireCalendar, setNumber: workerSet(), invalidSet: false };
  } catch {
    return { requireCalendar, setNumber: undefined, invalidSet: true };
  }
}

export async function getOpsOverview(): Promise<OpsOverview> {
  const unavailable: string[] = [];
  const attempt = async <T>(name: string, work: Promise<T>): Promise<T | null> => {
    try {
      return await work;
    } catch (err) {
      console.error(`[ops] could not read ${name}:`, err);
      unavailable.push(name);
      return null;
    }
  };

  const settings = attempt('crawler settings', getCrawlSettings());
  const [effective, worker, pause, usage, ingest, currentPatches, stages, failures] = await Promise.all([
    settings,
    workerHealth(() => redis.get(HEARTBEAT_KEY)),
    readPause(),
    attempt('Riot request counters', readUsage()),
    attempt('stored matches', readIngest()),
    attempt('patches', readCurrentPatches()),
    attempt('job freshness', settings.then((s) => {
      const schedule = s ?? envDefaults();
      return readStages(schedule, schedule.platforms);
    })),
    attempt('failed jobs', readFailures()),
  ]);

  return {
    worker,
    pause,
    crawlMin: (effective ?? envDefaults()).crawlMin,
    calendar: readCalendar(),
    usage,
    ingest,
    currentPatches,
    stages,
    failures,
    unavailable,
  };
}
