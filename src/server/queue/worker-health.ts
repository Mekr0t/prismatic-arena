export const HEARTBEAT_SECONDS = 15;
export const OFFLINE_SECONDS = HEARTBEAT_SECONDS * 3;
export const HEARTBEAT_KEY = 'tft:worker:heartbeat';

/** The admin's restart request. It expires, so one nobody consumed cannot
 *  restart a worker that is started later. */
export const RESTART_KEY = 'tft:worker:restart';
export const RESTART_TTL_SECONDS = 60;
/** Exit code for "start me again". The supervisor cannot import TS, so
 *  scripts/worker-supervisor.mjs repeats it. */
export const RESTART_EXIT_CODE = 75;
/** Set while a requested restart is under way: the old worker drops its
 *  heartbeat before its running jobs finish, and "offline" would tell the admin
 *  to start a second one. The next worker clears it; the TTL stops it from
 *  hiding a worker that never came back. */
export const RESTARTING_KEY = 'tft:worker:restarting';
export const RESTARTING_TTL_SECONDS = 3 * 60;

/** Draining has no upper bound (a rate-limited crawl pass has taken ~18 min), so
 *  no fixed TTL covers it: the old worker rewrites the marker until it is done,
 *  and the TTL only has to outlive the gap to the next worker. Returns the stop. */
export function keepRestartMarker(
  write: () => Promise<unknown>,
  everyMs = HEARTBEAT_SECONDS * 1000,
): () => void {
  const timer = setInterval(() => {
    void write().catch((err: Error) => console.error('[worker] refreshing the restart marker failed', err.message));
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

export interface Heartbeat {
  pid: number;
  restarts: number | null;
  at: number;
}

/** `read` returns [HEARTBEAT_KEY, RESTARTING_KEY] as one snapshot. */
export async function workerHealth(read: () => Promise<(string | null)[]>, timeout = 1500) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const [raw, restarting] = await Promise.race([
      read(),
      new Promise<never>((_, reject) => { timer = setTimeout(reject, timeout); }),
    ]);
    const down = restarting ? { status: 'Restarting' as const } : { status: 'Offline' as const };
    if (raw === null) return down;
    const beat: Heartbeat = JSON.parse(raw);
    if (!Number.isSafeInteger(beat.pid) || !Number.isFinite(beat.at)) throw new Error('Bad heartbeat');
    if (Date.now() - beat.at >= OFFLINE_SECONDS * 1000) return down;
    return { status: 'Online' as const, beat };
  } catch {
    return { status: 'Unknown' as const };
  } finally {
    clearTimeout(timer);
  }
}

const minutes = (v: string | undefined, fallback: number): number => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export const SCHEDULE = {
  rankMin: minutes(process.env.SCHED_RANK_MIN, 5),
  crawlMin: minutes(process.env.SCHED_CRAWL_MIN, 30),
  pipelineMin: minutes(process.env.SCHED_PIPELINE_MIN ?? process.env.SCHED_CLUSTER_MIN, 60),
};

export function staleLimits(schedule = SCHEDULE): Record<string, number> {
  const { crawlMin, pipelineMin } = schedule;
  return {
    'ladder-crawl': Math.ceil(crawlMin * 2 + 5),
    'match-fetch': Math.ceil(crawlMin * 2 + 10),
    'rank-resolve': Math.ceil(schedule.rankMin * 2 + 5),
    cluster: Math.ceil(pipelineMin + 10),
    rollup: Math.ceil(pipelineMin + 15),
    merge: Math.ceil(pipelineMin + 20),
    'trend-tier': Math.ceil(pipelineMin + 25),
    elect: Math.ceil(pipelineMin + 30),
  };
}
