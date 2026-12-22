import type { JobTypeHealth, OpsOverview } from './ops-service';

// "Is anything wrong, why, and where do I fix it" for the admin overview.
// detectProblems is pure, and the service behind the loader is imported lazily,
// so the rules are testable without a database or Redis.
//
// A root cause suppresses what follows from it: a dead key also stalls ingest
// and staleness-flags three stages, and five notices would bury the one to act on.

export type Severity = 'error' | 'warn' | 'info';

export interface Problem {
  id: string;
  severity: Severity;
  title: string;
  detail: string;
  href?: string;
  linkLabel?: string;
  command?: string;
}

export type ProblemInput = OpsOverview;

export const INGEST_STAGES: readonly string[] = ['ladder-crawl', 'match-fetch', 'rank-resolve'];

export const AUTH_WINDOW_MINUTES = 15;
export const STALL_MIN_MINUTES = 20;
/** How far back the loader looks for a crawler run that stored a match. */
export const STORED_LOOKBACK_DAYS = 7;
/** A stall this many times over its threshold stops being a slow patch. */
export const STALL_ERROR_FACTOR = 3;
export const BAD_REQUEST_MIN = 20;
export const BAD_REQUEST_SHARE = 0.2;
export const RATE_LIMIT_MIN = 10;
export const RATE_LIMIT_SHARE = 0.1;

const SEVERITY_ORDER: Record<Severity, number> = { error: 0, warn: 1, info: 2 };
const MINUTE = 60_000;

export async function loadProblemInput(): Promise<ProblemInput> {
  const { getOpsOverview } = await import('./ops-service');
  return getOpsOverview();
}

export function stageStatus(
  stage: JobTypeHealth,
  pause: ProblemInput['pause'],
  now: number,
): 'fresh' | 'stale' | 'paused' {
  const group = INGEST_STAGES.includes(stage.jobType) ? 'ingest' : 'compute';
  if (pause.status === 'ok' && pause[group]) return 'paused';
  const late = !stage.lastSuccess ||
    now - Date.parse(stage.lastSuccess) > stage.staleAfterMinutes * MINUTE;
  return late ? 'stale' : 'fresh';
}

function keyProblem({ usage }: ProblemInput): Problem | null {
  const rejected = usage?.series.slice(-AUTH_WINDOW_MINUTES).reduce((n, m) => n + m.errAuth, 0) ?? 0;
  if (rejected === 0) return null;
  return {
    id: 'riot-key',
    severity: 'error',
    title: 'Riot API key rejected',
    detail: `${rejected} request(s) were refused as unauthorised in the last ${AUTH_WINDOW_MINUTES} minutes. ` +
      'Replace RIOT_API_KEY in .env and restart the worker (and the web server, which also calls Riot). ' +
      'Development keys expire every 24 hours.',
  };
}

function patchProblem({ currentPatches, calendar }: ProblemInput, now: number): Problem | null {
  const problem = (detail: string): Problem => ({
    id: 'current-patch',
    severity: 'error',
    title: 'No usable current patch',
    detail,
    href: '/admin/patches',
    linkLabel: 'Patches',
  });
  if (calendar.invalidSet) {
    return problem('SET_NUMBER in .env is missing or not a positive whole number, so the worker cannot crawl.');
  }
  if (!currentPatches) return null;
  if (currentPatches.length === 0) return problem('No patch is flagged as current.');
  const { setNumber, requireCalendar } = calendar;
  const current = currentPatches.find((p) => p.setNumber === setNumber) ?? currentPatches[0];
  if (setNumber !== undefined && current.setNumber !== setNumber) {
    return problem(`The current patch ${current.patch} belongs to set ${current.setNumber}, ` +
      `but SET_NUMBER is ${setNumber}.`);
  }
  if (!requireCalendar) return null;
  if (!current.releasedAt) return problem(`The current patch ${current.patch} has no start boundary.`);
  if (Date.parse(current.releasedAt) > now) {
    return problem(`The current patch ${current.patch} starts in the future.`);
  }
  return null;
}

function stallProblem({ worker, pause, ingest, crawlMin }: ProblemInput, now: number): Problem | null {
  if (worker.status !== 'Online' || (pause.status === 'ok' && pause.ingest)) return null;
  if (!ingest) return null;
  const threshold = Math.max(STALL_MIN_MINUTES, crawlMin * 2);
  // No timestamp means nothing within the loader's window, so at least that old.
  const age = ingest.lastStoredAt
    ? (now - Date.parse(ingest.lastStoredAt)) / MINUTE
    : STORED_LOOKBACK_DAYS * 24 * 60;
  if (age <= threshold) return null;
  return {
    id: 'ingest-stalled',
    severity: age > threshold * STALL_ERROR_FACTOR ? 'error' : 'warn',
    title: 'No new matches',
    detail: 'The worker is online, but ' +
      (ingest.lastStoredAt
        ? `no new match has been stored for ${Math.floor(age)} minutes`
        : `the crawler has stored none in the last ${STORED_LOOKBACK_DAYS} days`) +
      ` (expected within ${threshold} minutes).`,
    href: '/admin/crawl',
    linkLabel: 'Crawl health',
  };
}

export function detectProblems(input: ProblemInput, now: number): Problem[] {
  const { worker, pause, usage, ingest, stages, unavailable } = input;
  const found: (Problem | null)[] = [];

  if (worker.status === 'Restarting') {
    found.push({
      id: 'worker-restarting',
      severity: 'info',
      title: 'Worker is restarting',
      detail: 'A restart was requested. Running jobs finish first, then the new worker takes over; ' +
        'do not start a second one.',
    });
  } else if (worker.status === 'Offline') {
    found.push({
      id: 'worker-offline',
      severity: 'error',
      title: 'Worker offline',
      detail: 'No heartbeat from the worker, so nothing is being crawled or computed. Start it:',
      command: 'npm run worker',
    });
  } else if (worker.status === 'Unknown') {
    found.push({
      id: 'worker-unknown',
      severity: 'error',
      title: 'Worker state unknown',
      detail: 'The heartbeat could not be read; Redis is unreachable or holds a bad value. ' +
        'Check that Redis is running and REDIS_URL is correct.',
    });
  }
  if (unavailable.length > 0) {
    found.push({
      id: 'data-unavailable',
      severity: 'error',
      title: 'Some checks could not run',
      detail: `Could not read: ${[...unavailable].sort().join(', ')}. Check Postgres and the server log.`,
    });
  }

  const key = keyProblem(input);
  const patch = patchProblem(input, now);
  found.push(key, patch);
  if (ingest && !ingest.hasMatches) {
    found.push({
      id: 'no-matches',
      severity: 'info',
      title: 'No matches stored yet',
      detail: 'Nothing has been ingested. This fills in after the first crawl pass.',
    });
  } else if (!key && !patch) {
    found.push(stallProblem(input, now));
  }

  if (pause.status === 'ok') {
    for (const [group, label] of [['ingest', 'Ingest'], ['compute', 'Compute']] as const) {
      if (!pause[group]) continue;
      found.push({
        id: `${group}-paused`,
        severity: 'warn',
        title: `${label} is paused`,
        detail: group === 'ingest'
          ? 'No new matches are fetched until ingest is resumed.'
          : 'Comps, stats and tier lists are not recomputed until compute is resumed.',
        href: '/admin#worker-controls',
        linkLabel: 'Worker controls',
      });
    }
  }

  if (usage) {
    const { requests, err400, err429 } = usage.totals;
    if (err400 >= BAD_REQUEST_MIN && err400 >= requests * BAD_REQUEST_SHARE) {
      found.push({
        id: 'bad-requests',
        severity: 'warn',
        title: 'Many requests rejected as bad (HTTP 400)',
        detail: `${err400} of ${requests} requests in the last ${usage.windowMinutes} minutes. ` +
          'Riot encrypts player IDs per API key, so IDs stored under another key fail this way.',
        href: '/admin/jobs',
        linkLabel: 'Failed jobs',
      });
    }
    if (err429 >= RATE_LIMIT_MIN && err429 >= requests * RATE_LIMIT_SHARE) {
      found.push({
        id: 'rate-limited',
        severity: 'warn',
        title: 'Heavily rate limited',
        detail: `${err429} of ${requests} requests in the last ${usage.windowMinutes} minutes got HTTP 429.`,
      });
    }
  }

  // An offline or unreachable worker already explains every late stage.
  if (stages && worker.status === 'Online') {
    const late = stages
      .filter((s) => stageStatus(s, pause, now) === 'stale')
      .filter((s) => !((key || patch) && INGEST_STAGES.includes(s.jobType)))
      .map((s) => s.jobType);
    if (late.length > 0) {
      found.push({
        id: 'stale-stages',
        severity: 'warn',
        title: 'Stages without a recent success',
        detail: `Past their time limit: ${late.join(', ')}.`,
        href: '/admin/jobs',
        linkLabel: 'Jobs',
      });
    }
  }

  // Stable sort: within a severity the order above (causes first) is kept.
  return found
    .filter((p): p is Problem => p !== null)
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
}
