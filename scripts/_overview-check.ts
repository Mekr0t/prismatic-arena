import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// _overview-check.ts — the admin overview's loader and problem rules against a
// real Postgres and Redis. It fakes a worker heartbeat, so on the live services
// it would report a worker that is not there: test services only. Not part of
// `npm test`.
//
//   DATABASE_URL=postgres://…:55432/… REDIS_URL=redis://localhost:56379 npx tsx scripts/_overview-check.ts

const CLOSED_PORT_RUN = process.argv.includes('--closed-port');
const portOf = (value: string | undefined) => (value ? new URL(value).port : '');
if (process.env.CI !== 'true' && portOf(process.env.DATABASE_URL) !== '55432') {
  console.error('refusing to run: DATABASE_URL must use port 55432 (or CI=true)');
  process.exit(1);
}
if (!process.env.REDIS_URL || (process.env.CI !== 'true' && !CLOSED_PORT_RUN &&
    ['', '6379'].includes(portOf(process.env.REDIS_URL)))) {
  console.error('refusing to run: REDIS_URL must name a test Redis, not the default port');
  process.exit(1);
}
process.env.SET_NUMBER = '19';
process.env.CRAWL_REQUIRE_CALENDAR = 'true';

const { query, pool } = await import('@/lib/db');
const { redis } = await import('@/lib/redis');
const { loadProblemInput, detectProblems } = await import('@/server/admin-problems');

async function problems() {
  const input = await loadProblemInput();
  return { input, ids: detectProblems(input, Date.now()).map((p) => p.id) };
}

if (CLOSED_PORT_RUN) {
  const started = Date.now();
  const { input, ids } = await problems();
  const took = Date.now() - started;
  assert.ok(took < 3_000, `loader took ${took} ms without Redis`);
  assert.equal(input.worker.status, 'Unknown');
  assert.equal(input.pause.status, 'unavailable');
  assert.deepEqual(input.unavailable, []);
  // The database half is still judged, and nothing derived from "no worker" shows.
  assert.deepEqual(ids, ['worker-unknown', 'riot-key']);
  console.log(`ok  Redis unreachable: reported in ${took} ms, database checks still run`);
  redis.disconnect();
  await pool.end();
} else {
  await main();
}

async function main() {
  const { HEARTBEAT_KEY, staleLimits } = await import('@/server/queue/worker-health');
  const RUN = `overviewcheck${Date.now()}`;
  const jobs: number[] = [];
  const previousCurrent = (await query<{ id: number }>('SELECT id FROM patches WHERE is_current')).map((r) => r.id);
  let patchId: number | undefined;

  async function job(type: string, status: string, minutesAgo: number, items = 0, error: string | null = null) {
    const [row] = await query<{ id: number }>(
      `INSERT INTO ingestion_jobs (job_type, status, items_done, error, started_at, finished_at, created_at)
       SELECT $1, $2, $3, $4, at, at, at FROM (SELECT now() - make_interval(mins => $5::int) AS at) t
       RETURNING id::int AS id`,
      [type, status, items, error, minutesAgo],
    );
    jobs.push(row.id);
    return row.id;
  }

  try {
    await redis.set(HEARTBEAT_KEY, JSON.stringify({ pid: 1, restarts: 0, at: Date.now() }), 'EX', 40);
    await query('UPDATE patches SET is_current = false WHERE is_current');
    [{ id: patchId }] = await query<{ id: number }>(
      `INSERT INTO patches (set_number, patch, released_at, is_current)
       VALUES (19, '99.1', now() - interval '1 day', true) RETURNING id`,
    );
    await query('INSERT INTO matches (match_id, region, set_number) VALUES ($1, $2, 19)', [RUN, 'EUW1']);
    await query(
      `INSERT INTO api_usage (window_start, region, method, request_count)
       VALUES (date_trunc('minute', now()), $1, 'match.byId', 40)`,
      [RUN],
    );
    for (const type of Object.keys(staleLimits())) await job(type, 'success', 1);
    const stored = await job('match-fetch', 'success', 1, 7);
    await job('cluster', 'failed', 2, 0, `${RUN} boom`);

    const healthy = await problems();
    assert.deepEqual(healthy.ids, []);
    assert.equal(healthy.input.ingest?.storedLastHour, 7);
    assert.equal(healthy.input.usage?.totals.requests, 40);
    // RUN's digits are normalised away, as identifiers are.
    assert.ok(healthy.input.failures?.some((f) => f.jobType === 'cluster' && f.message === 'overviewcheckN boom'));
    console.log('ok  healthy');

    await query('UPDATE api_usage SET err_auth = 2 WHERE region = $1', [RUN]);
    assert.deepEqual((await problems()).ids, ['riot-key']);
    console.log('ok  key rejected');

    const child = spawnSync(process.execPath,
      ['--import', 'tsx', fileURLToPath(import.meta.url), '--closed-port'],
      { env: { ...process.env, REDIS_URL: 'redis://localhost:1' }, encoding: 'utf8', timeout: 20_000 });
    assert.equal(child.status, 0, `closed-port run failed:\n${child.stdout}\n${child.stderr}`);
    process.stdout.write(child.stdout);

    await query('UPDATE api_usage SET err_auth = 0 WHERE region = $1', [RUN]);
    await query(
      `UPDATE ingestion_jobs
          SET finished_at = now() - interval '2 hours', created_at = now() - interval '2 hours'
        WHERE id = $1`,
      [stored],
    );
    const stalled = await problems();
    assert.deepEqual(stalled.ids, ['ingest-stalled']);
    assert.equal(stalled.input.ingest?.storedLastHour, 0);
    console.log('ok  stalled ingest');

    await query(
      `UPDATE ingestion_jobs
          SET finished_at = now() - interval '8 days', created_at = now() - interval '8 days'
        WHERE id = $1`,
      [stored],
    );
    const old = await problems();
    assert.deepEqual(old.ids, ['ingest-stalled']);
    assert.equal(old.input.ingest?.lastStoredAt, null);
    assert.equal(old.input.ingest?.hasMatches, true);
    console.log('ok  nothing stored in the window, matches not empty');
  } finally {
    await query('DELETE FROM ingestion_jobs WHERE id = ANY($1::bigint[])', [jobs]);
    await query('DELETE FROM api_usage WHERE region = $1', [RUN]);
    await query('DELETE FROM matches WHERE match_id = $1', [RUN]);
    if (patchId !== undefined) await query('DELETE FROM patches WHERE id = $1', [patchId]);
    await query('UPDATE patches SET is_current = true WHERE id = ANY($1::int[])', [previousCurrent]);
    await redis.del(HEARTBEAT_KEY);
    await redis.quit();
    await pool.end();
  }
  console.log('overview check passed');
}
