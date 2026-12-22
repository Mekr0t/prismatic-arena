import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectProblems, stageStatus, type ProblemInput } from './admin-problems';

const NOW = Date.parse('2026-12-22T12:00:00Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

type Counts = { requests?: number; err400?: number; errAuth?: number; err429?: number };

/** `authAt` is how many minutes back the rejected requests sit (0 = this minute). */
function usage(totals: Counts = {}, authAt = 0): ProblemInput['usage'] {
  const zero = { requests: 0, err400: 0, errAuth: 0, err429: 0, err5xx: 0 };
  const series = Array.from({ length: 60 }, (_, i) => ({
    ...zero, minute: ago(59 - i), errAuth: 59 - i === authAt ? totals.errAuth ?? 0 : 0,
  }));
  return { windowMinutes: 60, totals: { ...zero, ...totals }, peakPerMinute: 0, series, byMethod: [] };
}

const STAGES = ['ladder-crawl', 'match-fetch', 'rank-resolve', 'cluster'];
const stages = (late: string[] = []) =>
  STAGES.map((jobType) => ({ jobType, staleAfterMinutes: 30, lastSuccess: ago(late.includes(jobType) ? 31 : 30) }));

function input(over: Partial<ProblemInput> = {}): ProblemInput {
  return {
    worker: { status: 'Online', beat: { pid: 1, restarts: 0, at: NOW } },
    pause: { status: 'ok', ingest: false, compute: false },
    crawlMin: 30,
    calendar: { requireCalendar: true, setNumber: 19, invalidSet: false },
    usage: usage(),
    ingest: { lastStoredAt: ago(1), hasMatches: true, storedLastHour: 10 },
    currentPatches: [{ patch: '18.1', setNumber: 19, releasedAt: ago(1000) }],
    stages: stages(),
    failures: [],
    unavailable: [],
    ...over,
  };
}
const ids = (over: Partial<ProblemInput> = {}) => detectProblems(input(over), NOW).map((p) => p.id);
const stored = (minutes: number) => ({ lastStoredAt: ago(minutes), hasMatches: true, storedLastHour: 0 });
const EMPTY_INGEST = { lastStoredAt: null, hasMatches: false, storedLastHour: 0 };

test('healthy input has no problems', () => {
  assert.deepEqual(ids(), []);
});

test('offline worker: one error with the command, derived stall and staleness suppressed', () => {
  const problems = detectProblems(
    input({ worker: { status: 'Offline' }, ingest: stored(999), stages: stages(STAGES) }), NOW);
  assert.deepEqual(problems.map((p) => [p.id, p.severity, p.command]),
    [['worker-offline', 'error', 'npm run worker']]);
});

test('restarting worker: a calm note without a command, derived notices suppressed', () => {
  const problems = detectProblems(
    input({ worker: { status: 'Restarting' }, ingest: stored(999), stages: stages(STAGES) }), NOW);
  assert.deepEqual(problems.map((p) => [p.id, p.severity, p.command]),
    [['worker-restarting', 'info', undefined]]);
});

test('unknown worker state is an error and suppresses the same', () => {
  assert.deepEqual(ids({
    worker: { status: 'Unknown' }, pause: { status: 'unavailable' }, ingest: stored(999), stages: stages(STAGES),
  }), ['worker-unknown']);
});

test('paused groups warn and are not reported as stale or stalled', () => {
  assert.deepEqual(ids({
    pause: { status: 'ok', ingest: true, compute: false }, ingest: stored(999),
    stages: stages(['ladder-crawl', 'match-fetch', 'rank-resolve']),
  }), ['ingest-paused']);
  assert.deepEqual(ids({
    pause: { status: 'ok', ingest: false, compute: true }, stages: stages(['cluster']),
  }), ['compute-paused']);
});

test('stall threshold is twice the crawl interval, at least 20 minutes, error beyond 3x', () => {
  const severity = (crawlMin: number, minutes: number) =>
    detectProblems(input({ crawlMin, ingest: stored(minutes) }), NOW)[0]?.severity;
  assert.equal(severity(5, 20), undefined);
  assert.equal(severity(5, 21), 'warn');
  assert.equal(severity(30, 60), undefined);
  assert.equal(severity(30, 61), 'warn');
  assert.equal(severity(30, 180), 'warn');
  assert.equal(severity(30, 181), 'error');
});

test('no matches at all is a calm note, not a stall', () => {
  const problems = detectProblems(input({ ingest: EMPTY_INGEST }), NOW);
  assert.deepEqual(problems.map((p) => [p.id, p.severity]), [['no-matches', 'info']]);
});

test('matches exist but none stored by the crawler within the window is a stall', () => {
  const ingest = { lastStoredAt: null, hasMatches: true, storedLastHour: 0 };
  const [problem] = detectProblems(input({ ingest }), NOW);
  assert.deepEqual([problem.id, problem.severity], ['ingest-stalled', 'error']);
  assert.match(problem.detail, /none in the last 7 days/);
});

test('rejected key: only the last 15 minutes count, and it absorbs stall and ingest staleness', () => {
  assert.deepEqual(ids({ usage: usage({ errAuth: 1 }, 14) }), ['riot-key']);
  assert.deepEqual(ids({ usage: usage({ errAuth: 1 }, 15) }), []);
  const problems = detectProblems(
    input({ usage: usage({ errAuth: 3 }), ingest: stored(999), stages: stages(STAGES) }), NOW);
  assert.deepEqual(problems.map((p) => p.id), ['riot-key', 'stale-stages']);
  assert.equal(problems[1].detail, 'Past their time limit: cluster.');
});

test('400 spike needs both 20 requests and a 20% share', () => {
  assert.deepEqual(ids({ usage: usage({ requests: 100, err400: 20 }) }), ['bad-requests']);
  assert.deepEqual(ids({ usage: usage({ requests: 50, err400: 19 }) }), []);
  assert.deepEqual(ids({ usage: usage({ requests: 101, err400: 20 }) }), []);
});

test('429 share needs 10 responses and 10%', () => {
  assert.deepEqual(ids({ usage: usage({ requests: 100, err429: 10 }) }), ['rate-limited']);
  assert.deepEqual(ids({ usage: usage({ requests: 50, err429: 9 }) }), []);
  assert.deepEqual(ids({ usage: usage({ requests: 101, err429: 10 }) }), []);
});

test('current patch rules', () => {
  const patch = (setNumber: number, releasedAt: string | null) => [{ patch: '18.1', setNumber, releasedAt }];
  const calendar = (requireCalendar: boolean, setNumber: number | undefined) =>
    ({ requireCalendar, setNumber, invalidSet: false });
  assert.deepEqual(ids({ currentPatches: [] }), ['current-patch']);
  assert.deepEqual(ids({ currentPatches: patch(19, null) }), ['current-patch']);
  assert.deepEqual(ids({ currentPatches: patch(19, ago(-1)) }), ['current-patch']);
  assert.deepEqual(ids({ currentPatches: patch(19, ago(0)) }), []);
  assert.deepEqual(ids({ currentPatches: patch(18, ago(1)) }), ['current-patch']);
  assert.deepEqual(ids({ currentPatches: patch(18, null), calendar: calendar(false, undefined) }), []);
  assert.deepEqual(ids({ calendar: { requireCalendar: true, setNumber: undefined, invalidSet: true } }),
    ['current-patch']);
  // It explains a stall and late ingest stages.
  assert.deepEqual(ids({ currentPatches: [], ingest: stored(999), stages: stages(['ladder-crawl']) }),
    ['current-patch']);
});

test('late stages are combined; exactly at the limit is fresh; never succeeded is late', () => {
  const problems = detectProblems(input({ stages: stages(['match-fetch', 'cluster']) }), NOW);
  assert.deepEqual(problems.map((p) => [p.id, p.detail]),
    [['stale-stages', 'Past their time limit: match-fetch, cluster.']]);
  const never = { jobType: 'rollup', staleAfterMinutes: 30, lastSuccess: null };
  assert.equal(stageStatus(never, input().pause, NOW), 'stale');
  assert.equal(stageStatus(never, { status: 'ok', ingest: false, compute: true }, NOW), 'paused');
});

test('failed reads are reported and the other sources still are', () => {
  assert.deepEqual(ids({
    usage: null, ingest: null, unavailable: ['stored matches', 'Riot request counters'],
    currentPatches: [],
  }), ['data-unavailable', 'current-patch']);
});

test('errors sort before warnings before notes', () => {
  const problems = detectProblems(input({
    ingest: EMPTY_INGEST,
    pause: { status: 'ok', ingest: true, compute: false },
    currentPatches: [],
  }), NOW);
  assert.deepEqual(problems.map((p) => p.severity), ['error', 'warn', 'info']);
});
