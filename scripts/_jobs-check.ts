import assert from 'node:assert/strict';
import { Worker, type Job } from 'bullmq';

// _jobs-check.ts — the admin jobs page's service against a real Postgres and
// Redis. It DELETES pending match-fetch jobs, so it only runs against the test
// services (or CI's throwaway ones). Not part of `npm test`.
//
//   DATABASE_URL=postgres://…:55432/… REDIS_URL=redis://localhost:56380/ npx tsx scripts/_jobs-check.ts

const portOf = (value: string | undefined) => (value ? new URL(value).port : '');
if (process.env.CI !== 'true' &&
    (portOf(process.env.DATABASE_URL) !== '55432' || portOf(process.env.REDIS_URL) !== '56380')) {
  console.error('refusing to run: DATABASE_URL must use port 55432 and REDIS_URL port 56380 (or CI=true)');
  process.exit(1);
}
// The Riot client is exercised with a stubbed fetch; no real key is ever needed.
process.env.RIOT_API_KEY = 'RGAPI-jobs-check';
// Pinned so the release checks know the delay and the window an override must beat.
process.env.CRAWL_FAILED_RETRY_MINUTES = '15';
process.env.CRAWL_RECRAWL_HOURS = '12';

const { query, pool } = await import('@/lib/db');
const { redis } = await import('@/lib/redis');
const { riot } = await import('@/lib/riot');
const { withJobTracking } = await import('@/server/queue/job-tracking');
const { bullConnection } = await import('@/server/queue/connection');
const { makeQueue, QUEUE } = await import('@/server/queue/queues');
const service = await import('@/server/jobs-service');
const { getCrawlSettings, saveCrawlSettings } = await import('@/server/crawl-settings');

const RUN = `jobscheck${Date.now()}`;
const SCHEDULER_ID = `sched:${RUN}`;
const players = ['waiting', 'prioritized', 'delayed', 'active', 'bystander'].map((n) => `${RUN}-${n}`);
const crawlQ = makeQueue(QUEUE.ladderCrawl);
const matchQ = makeQueue(QUEUE.matchFetch);
const workers: { close(): Promise<void> }[] = [];
const jobIds: number[] = [];
let failedJob: Job | undefined;
let finish = () => {};

async function until(done: () => Promise<boolean>, what: string) {
  for (let i = 0; i < 100; i += 1) {
    if (await done()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Which test players the drain would select `minutes` from now: the re-crawl
 *  condition of the seed query in stages/ladder-crawl.ts, with its clock moved. */
async function eligibleIn(minutes: number): Promise<string[]> {
  const { recrawlHours } = await getCrawlSettings();
  const rows = await query<{ puuid: string }>(
    `SELECT puuid FROM accounts
      WHERE puuid = ANY($1::text[])
        AND (last_crawled_at IS NULL
         OR last_crawled_at < now() + make_interval(mins => $3::int) - make_interval(hours => $2::int))`,
    [players, recrawlHours, minutes]);
  return rows.map((r) => r.puuid).sort();
}

const savedWindow = await query<{ value: unknown }>(`SELECT value FROM crawl_settings WHERE key = 'recrawlHours'`);
const [{ max: before }] = await query<{ max: number }>('SELECT COALESCE(MAX(id), 0)::int AS max FROM ingestion_jobs');
const [{ now: startedAt }] = await query<{ now: Date }>(`SELECT date_trunc('minute', now()) AS now`);

try {
  // ── tracked failures, grouping ──────────────────────────────────────────
  for (let i = 0; i < 12; i += 1) {
    const status = i === 11 ? 403 : 400;
    const id = `${RUN}-Player${i}`.padEnd(78, 'x');
    await assert.rejects(withJobTracking('rank-resolve', 'kr', async () => {
      throw new Error(`Riot API ${status}: https://asia.api.riotgames.com/tft/match/v1/matches/by-puuid/${id}/ids?start=0`);
    }));
  }
  const base = { type: 'rank-resolve', status: null, region: 'kr', window: '1h', page: 1 } as const;
  const failed = await service.getJobs({ ...base, status: 'failed' });
  assert.equal(failed.rows.length, 12);
  assert.match(failed.rows[0].error ?? '', /^Riot API 403: https:/);
  assert.ok((failed.rows[0].durationMs ?? -1) >= 0);
  const { groups } = await service.errorGroups('1h');
  const mine = groups.filter((g) => g.jobType === 'rank-resolve' && g.message.includes('by-puuid/{id}/ids'));
  assert.deepEqual(mine.map((g) => [g.count, g.message.slice(0, 12)]), [[11, 'Riot API 400'], [1, 'Riot API 403']]);
  console.log('ok  failure reasons stored; PUUIDs collapse into one group, 403 separate');

  // ── filters and paging ──────────────────────────────────────────────────
  await query(
    `INSERT INTO ingestion_jobs (job_type, region, status, created_at)
     SELECT 'rank-resolve', 'jp1', 'success', now() FROM generate_series(1, 60)`,
  );
  await query(
    `INSERT INTO ingestion_jobs (job_type, region, status, created_at)
     VALUES ('rank-resolve', 'jp1', 'success', now() - interval '3 days')`,
  );
  const jp = { ...base, region: 'jp1' } as const;
  const first = await service.getJobs(jp);
  const second = await service.getJobs({ ...jp, page: 2 });
  assert.deepEqual([first.rows.length, first.hasNext, second.rows.length, second.hasNext], [50, true, 10, false]);
  assert.ok(first.rows[49].id > second.rows[0].id, 'pages are ordered by id and do not overlap');
  assert.equal((await service.getJobs({ ...jp, window: '7d', page: 2 })).rows.length, 11);
  assert.equal((await service.getJobs({ ...jp, status: 'failed' })).rows.length, 0);
  assert.equal((await service.getJobs({ ...jp, type: 'cluster' })).rows.length, 0);
  console.log('ok  type / status / region / window filters and paging');

  // ── usage error columns ─────────────────────────────────────────────────
  const realFetch = globalThis.fetch;
  for (const code of [400, 403]) {
    globalThis.fetch = (async () => new Response('', { status: code })) as typeof fetch;
    await assert.rejects(riot.match.byId('sea', `SG2_${Date.now()}${code}`));
  }
  globalThis.fetch = realFetch;
  await until(async () => {
    const [row] = await query<{ a: number; b: number; n: number }>(
      `SELECT COALESCE(SUM(err_400), 0)::int AS a, COALESCE(SUM(err_auth), 0)::int AS b,
              COALESCE(SUM(request_count), 0)::int AS n
         FROM api_usage WHERE region = 'sea' AND window_start >= $1`, [startedAt]);
    return row.a === 1 && row.b === 1 && row.n === 2;
  }, 'api_usage counters');
  console.log('ok  api_usage counts 400 and 403 in their own columns');

  // ── retry / discard ─────────────────────────────────────────────────────
  const failer = new Worker(QUEUE.ladderCrawl, async () => { throw new Error('boom'); },
    { connection: bullConnection });
  workers.push(failer);
  failedJob = await crawlQ.add('crawl', { platform: 'kr' });
  await until(async () => (await failedJob!.getState()) === 'failed', 'the job to fail');
  await failer.close();

  const states = await service.queueStates();
  assert.ok(states.available);
  const ladder = states.queues.find((q) => q.name === QUEUE.ladderCrawl)!;
  assert.equal(states.queues.length, service.QUEUE_NAMES.length);
  assert.ok(ladder.failedJobs.some((j) => j.id === failedJob!.id && j.reason === 'boom' && j.attempts === 1));
  assert.ok((await service.retryFailedJobs(QUEUE.ladderCrawl)) >= 1);
  assert.equal(await failedJob.getState(), 'waiting');
  console.log('ok  queue states list the failure; retry moves it back to waiting');
  await failedJob.remove();

  const failer2 = new Worker(QUEUE.ladderCrawl, async () => { throw new Error('boom'); },
    { connection: bullConnection });
  workers.push(failer2);
  failedJob = await crawlQ.add('crawl', { platform: 'kr' });
  await until(async () => (await failedJob!.getState()) === 'failed', 'the job to fail again');
  await failer2.close();
  assert.ok((await service.discardFailedJobs(QUEUE.ladderCrawl)) >= 1);
  assert.equal(await failedJob.getState(), 'unknown');
  console.log('ok  discard removes failed jobs');

  // ── clear pending match-fetch ───────────────────────────────────────────
  await query(
    `INSERT INTO accounts (puuid, routing, last_crawled_at)
     SELECT unnest($1::text[]), 'europe', now()`,
    [players],
  );
  await crawlQ.upsertJobScheduler(SCHEDULER_ID, { every: 3_600_000 }, { name: 'crawl', data: { platform: 'kr' } });
  const tick = async () => (await crawlQ.getJobCounts('waiting', 'delayed', 'prioritized'));
  const ladderBefore = await tick();

  const hold = new Promise<void>((resolve) => { finish = resolve; });
  const holder = new Worker(QUEUE.matchFetch, () => hold, { connection: bullConnection });
  workers.push(holder);
  const [waiting, prioritized, delayed, active] = players;
  await query(`DELETE FROM crawl_settings WHERE key = 'recrawlHours'`);
  const add = (puuid: string, opts = {}) =>
    matchQ.add('fetch', { puuid }, { jobId: puuid, removeOnComplete: true, ...opts });
  const running = await add(active);
  await until(async () => (await running.getState()) === 'active', 'a job to become active');
  await add(waiting);
  await add(prioritized, { priority: 5 });
  await add(delayed, { delay: 600_000 });

  assert.deepEqual(await service.clearPendingMatchFetch(), { removed: 3, released: 3 });
  assert.equal(await running.getState(), 'active');
  const counts = await matchQ.getJobCounts('waiting', 'prioritized', 'delayed');
  assert.deepEqual([counts.waiting, counts.prioritized, counts.delayed], [0, 0, 0]);
  assert.deepEqual(await eligibleIn(14), []);
  assert.deepEqual(await eligibleIn(16), [waiting, prioritized, delayed].sort());
  assert.deepEqual(await tick(), ladderBefore);
  assert.ok((await crawlQ.getJobSchedulers()).some((s) => s.key === SCHEDULER_ID));
  console.log('ok  clear removes waiting/prioritized/delayed only, releases exactly those, leaves ladder-crawl');

  // ── the release follows the admin's re-crawl window, longer or shorter ──
  for (const recrawlHours of [48, 2]) {
    await saveCrawlSettings({ recrawlHours });
    await query('UPDATE accounts SET last_crawled_at = now() WHERE puuid = ANY($1::text[])', [players]);
    await add(waiting);
    assert.deepEqual(await service.clearPendingMatchFetch(), { removed: 1, released: 1 });
    assert.deepEqual(await eligibleIn(14), [], `${recrawlHours} h window: not before the retry delay`);
    assert.deepEqual(await eligibleIn(16), [waiting], `${recrawlHours} h window: eligible after the retry delay`);
  }
  console.log('ok  released players become eligible after the retry delay under a saved 48 h and 2 h window');

  // ── a failed settings read leaves the queue alone ───────────────────────
  const pending = await add(waiting);
  const realQuery = pool.query;
  pool.query = ((text: string, params?: unknown[]) => (text.includes('crawl_settings')
    ? Promise.reject(new Error('settings unavailable'))
    : Reflect.apply(realQuery, pool, [text, params]))) as typeof pool.query;
  try {
    await assert.rejects(service.clearPendingMatchFetch(), /settings unavailable/);
  } finally {
    pool.query = realQuery;
  }
  assert.equal(await pending.getState(), 'waiting');
  await pending.remove();
  finish();
  console.log('ok  a failed settings read removes nothing');

  console.log('jobs check passed');
} finally {
  finish(); // a held job would keep its worker from closing after a failed assertion
  await Promise.all(workers.map((w) => w.close()));
  await crawlQ.removeJobScheduler(SCHEDULER_ID);
  if (failedJob && (await failedJob.getState()) !== 'unknown') await failedJob.remove();
  for (const puuid of players) await matchQ.remove(puuid);
  await query(`DELETE FROM accounts WHERE puuid = ANY($1::text[])`, [players]);
  await query(`DELETE FROM crawl_settings WHERE key = 'recrawlHours'`);
  if (savedWindow.length > 0) {
    await query(`INSERT INTO crawl_settings (key, value) VALUES ('recrawlHours', $1::jsonb)`,
      [JSON.stringify(savedWindow[0].value)]);
  }
  const mine = await query<{ id: number }>(
    `DELETE FROM ingestion_jobs WHERE id > $1 AND job_type = 'rank-resolve' AND region IN ('kr', 'jp1')
     RETURNING id::int AS id`, [before]);
  jobIds.push(...mine.map((r) => r.id));
  await query(`DELETE FROM api_usage WHERE region = 'sea' AND window_start >= $1`, [startedAt]);
  console.log(`cleanup: removed ${jobIds.length} ingestion_jobs rows`);
  await Promise.all([crawlQ.close(), matchQ.close()]);
  await redis.quit();
  await pool.end();
}
