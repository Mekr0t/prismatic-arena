import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';

// _worker-control-check.ts — the admin's worker controls against a real Postgres
// and Redis, then a real supervisor restarting a real worker. It WIPES every
// queue, so it only runs against the test services (or CI's throwaway ones).
// Not part of `npm test`.
//
//   DATABASE_URL=postgres://…:55432/… REDIS_URL=redis://localhost:56381 npx tsx scripts/_worker-control-check.ts

// The child below points at a dead Redis on purpose and touches no data.
const DEAD_REDIS = process.argv.includes('--dead-redis');
const portOf = (value: string | undefined) => (value ? new URL(value).port : '');
if (!DEAD_REDIS && process.env.CI !== 'true' &&
    (portOf(process.env.DATABASE_URL) !== '55432' || portOf(process.env.REDIS_URL) !== '56381')) {
  console.error('refusing to run: DATABASE_URL must use port 55432 and REDIS_URL port 56381 (or CI=true)');
  process.exit(1);
}
// The set comes from the patches row, as it does for an unscoped worker.
delete process.env.SET_NUMBER;
delete process.env.CRAWL_REQUIRE_CALENDAR;

const { query, one, pool } = await import('@/lib/db');
const control = await import('@/server/worker-control');
const { kickPipeline, withShortRedis, closeKick } = await import('@/server/queue/kick');
const { downstreamBusy } = await import('@/server/queue/chain');
const { makeQueue, QUEUE } = await import('@/server/queue/queues');
const { HEARTBEAT_KEY, RESTART_KEY, RESTARTING_KEY, RESTARTING_TTL_SECONDS } = await import('@/server/queue/worker-health');
const { getCrawlSettings } = await import('@/server/crawl-settings');
const { PLATFORMS } = await import('@/config/regions');

const ok = (label: string) => console.log(`ok - ${label}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until<T>(read: () => Promise<T | false>, ms: number, what: string): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== false) return value;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function deadRedis() {
  const started = Date.now();
  assert.deepEqual(await control.getPauseState(), { status: 'unavailable' });
  assert.equal((await control.readWorkerHealth()).status, 'Unknown');
  await assert.rejects(control.setPaused('all', true), /Redis is unavailable/);
  await assert.rejects(control.requestRestart(), /heartbeat/);
  await assert.rejects(control.runNow('pipeline'), /Redis is unavailable/);
  assert.deepEqual(await kickPipeline(1), { queued: false, reason: 'unavailable' });
  assert.ok(Date.now() - started < 15_000);
  // Late connection errors would surface now and fail the process.
  await sleep(1_000);
  await pool.end();
  ok('a dead Redis is reported, quickly and without unhandled errors');
}

if (DEAD_REDIS) {
  await deadRedis();
  process.exit(0);
}

const queues = Object.values(QUEUE).map((name) => makeQueue(name));
const queue = (name: string) => queues.find((q) => q.name === name)!;
const wipe = async () => {
  for (const q of queues) await q.obliterate({ force: true });
  await withShortRedis((r) => r.del(HEARTBEAT_KEY, RESTART_KEY, RESTARTING_KEY));
};
const pausedFlags = () => Promise.all(queues.map((q) => q.isPaused()));
const jobCount = async (name: string) => {
  const c = await queue(name).getJobCounts('waiting', 'paused', 'prioritized', 'delayed', 'active');
  return Object.values(c).reduce((a, b) => a + b, 0);
};

async function pauseChecks() {
  for (const group of ['ingest', 'compute'] as const) {
    await control.setPaused(group, true);
    assert.deepEqual(await control.getPauseState(),
      { status: 'ok', ingest: group === 'ingest', compute: group === 'compute' });
    // Read back over fresh connections: the flag lives in Redis, not a process.
    for (const name of control.groupQueues(group)) {
      const fresh = makeQueue(name);
      assert.equal(await fresh.isPaused(), true, name);
      await fresh.close();
    }
    await control.setPaused(group, false);
    assert.ok((await pausedFlags()).every((p) => !p));
    ok(`pause and resume ${group}, persisted in Redis`);
  }
  await control.setPaused('all', true);
  assert.ok((await pausedFlags()).every(Boolean));
  await control.setPaused('all', false);
  assert.ok((await pausedFlags()).every((p) => !p));
  await queue(QUEUE.merge).pause();
  assert.deepEqual(await control.getPauseState(), { status: 'ok', ingest: false, compute: true });
  await control.setPaused('compute', false);
  ok('pause everything; a single paused queue shows and can be resumed');
}

async function restartChecks() {
  const beat = (restarts: number | null) => withShortRedis((r) => r.set(
    HEARTBEAT_KEY, JSON.stringify({ pid: process.pid, restarts, at: Date.now() }), 'EX', 45));
  const command = () => withShortRedis((r) => r.get(RESTART_KEY));

  await assert.rejects(control.requestRestart(), /npm run worker/);
  await beat(null);
  await assert.rejects(control.requestRestart(), /without the supervisor/);
  assert.equal(await command(), null);
  await beat(0);
  assert.match(await control.requestRestart(), /Restart requested/);
  assert.notEqual(await command(), null);
  const ttl = await withShortRedis((r) => r.ttl(RESTART_KEY));
  assert.ok(ttl > 0 && ttl <= 60, `ttl ${ttl}`);
  await withShortRedis((r) => r.del(HEARTBEAT_KEY, RESTART_KEY));
  ok('restart refused offline and unsupervised, accepted and expiring when supervised');
}

async function runChecks(set: number) {
  const [platform] = (await getCrawlSettings()).platforms;
  const other = PLATFORMS.find((p) => p !== platform)!;

  await control.setPaused('all', true);
  for (const target of [`crawl:${platform}`, 'rank-resolve', 'pipeline', 'rollup']) {
    await assert.rejects(control.runNow(target), /paused/, target);
  }
  await control.setPaused('all', false);
  ok('run-now refused while paused');

  if (!(await getCrawlSettings()).platforms.includes(other)) {
    await assert.rejects(control.runNow(`crawl:${other}`), /not one of the crawled regions/);
  }
  for (const [target, name] of [[`crawl:${platform}`, QUEUE.ladderCrawl], ['rank-resolve', QUEUE.rankResolve]]) {
    assert.match(await control.runNow(target!), /queued\. No worker is online/);
    assert.match(await control.runNow(target!), /already queued/);
    assert.equal(await jobCount(name!), 1);
  }
  ok('crawl and rank resolve queue once, and say no worker is online');

  assert.match(await control.runNow('pipeline'), /Pipeline pass queued/);
  assert.match(await control.runNow('pipeline'), /already queued or running/);
  assert.equal(await jobCount(QUEUE.cluster), 1);
  assert.equal((await queue(QUEUE.cluster).getJob('manual-cluster'))?.data.setNumber, set);
  await assert.rejects(control.runNow('rollup'), /busy/);
  assert.equal(await jobCount(QUEUE.rollup), 0);
  await queue(QUEUE.cluster).obliterate({ force: true });
  ok('pipeline queues once for the current set; a stage is refused while busy');

  assert.match(await control.runNow('rollup'), /from rollup onwards/);
  assert.match(await control.runNow('rollup'), /already queued/);
  assert.equal(await jobCount(QUEUE.rollup), 1);
  assert.equal((await queue(QUEUE.rollup).getJob('chain-rollup'))?.data.setNumber, set);
  await assert.rejects(control.runNow('merge'), /busy/);
  ok('a stage queues once under the chain id');

  await control.setPaused('compute', true);
  assert.equal(await downstreamBusy(), true);
  assert.deepEqual(await kickPipeline(set), { queued: false, reason: 'paused' });
  assert.equal(await jobCount(QUEUE.cluster), 0);
  await control.setPaused('compute', false);
  await queue(QUEUE.rollup).obliterate({ force: true });
  assert.equal(await downstreamBusy(), false);
  await queue(QUEUE.elect).add('elect', {}, { priority: 1 });
  assert.equal(await downstreamBusy(), true);
  await queue(QUEUE.elect).obliterate({ force: true });
  ok('paused and prioritized stage jobs count as busy; a paused pipeline is reported');
}

async function supervisorCheck() {
  await wipe();
  // Paused throughout: the boot job from --now stays visible, nothing runs, and
  // the heartbeat has to survive globally paused queues.
  await control.setPaused('all', true);
  const supervisor: ChildProcess = spawn(process.execPath, ['scripts/worker-supervisor.mjs', '--now'], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    windowsHide: true,
    env: {
      ...process.env,
      DATABASE_URL: process.env.DATABASE_URL,
      REDIS_URL: process.env.REDIS_URL,
      RIOT_API_KEY: 'RGAPI-worker-control-check',
      // Defined but empty, so the worker's .env cannot switch any of them on.
      RUN_SCHEDULER: '', RUN_CRAWL: '', RUN_CLUSTER: '', RUN_ELECT: '', SCHED_CLEAR: '',
      SET_NUMBER: '', CRAWL_REQUIRE_CALENDAR: '', CLUSTER_SET: '', PIPELINE_SET: '',
    },
  });
  const exited = new Promise<number | null>((resolve) => supervisor.once('exit', resolve));
  const pids = new Set<number>();
  const online = async () => {
    const health = await control.readWorkerHealth();
    if (health.status !== 'Online') return false as const;
    pids.add(health.beat.pid);
    return health.beat;
  };
  try {
    const first = await until(online, 30_000, 'the first heartbeat');
    assert.equal(first.restarts, 0);
    await until(async () => Boolean(await queue(QUEUE.cluster).getJob('boot-cluster')), 10_000, 'the --now job');
    await queue(QUEUE.cluster).obliterate({ force: true });
    await queue(QUEUE.cluster).pause();
    ok(`supervised worker ${first.pid} is online with every queue paused`);

    const asked = Date.now();
    await control.requestRestart();
    await until(async () => (await control.readWorkerHealth()).status === 'Restarting',
      30_000, 'the restarting state');
    const markerTtl = await withShortRedis((r) => r.ttl(RESTARTING_KEY));
    assert.ok(markerTtl > 0 && markerTtl <= RESTARTING_TTL_SECONDS, `marker ttl ${markerTtl}`);
    await assert.rejects(control.requestRestart(), /already restarting/);
    ok('the worker reports restarting while it has no heartbeat');
    const second = await until(async () => {
      const beat = await online();
      return beat && beat.pid !== first.pid ? beat : false;
    }, 45_000, 'the restarted worker');
    assert.equal(second.restarts, 1);
    assert.equal(alive(first.pid), false);
    assert.equal(await withShortRedis((r) => r.get(RESTART_KEY)), null);
    await until(async () => (await withShortRedis((r) => r.get(RESTARTING_KEY))) === null,
      5_000, 'the restart marker to clear');
    await sleep(2_000);
    assert.equal(await queue(QUEUE.cluster).getJob('boot-cluster'), undefined);
    ok(`restarted as ${second.pid} after ${Math.round((Date.now() - asked) / 1000)} s, without repeating --now`);

    supervisor.send('shutdown');
    const code = await Promise.race([exited, sleep(30_000).then(() => 'timeout')]);
    assert.equal(code, 0);
    await until(async () => [...pids].every((pid) => !alive(pid)), 10_000, 'the workers to exit');
    assert.equal(await withShortRedis((r) => r.get(HEARTBEAT_KEY)), null);
    ok(`supervisor ${supervisor.pid} and workers ${[...pids].join(', ')} are gone`);
  } finally {
    if (supervisor.exitCode === null && supervisor.signalCode === null) {
      if (supervisor.connected) supervisor.send('shutdown');
      await Promise.race([exited, sleep(10_000)]);
      supervisor.kill();
    }
    for (const pid of pids) if (alive(pid)) process.kill(pid);
  }
}

let insertedPatch: number | undefined;
try {
  const current = await one<{ set_number: number }>('SELECT set_number FROM patches WHERE is_current');
  let set = current?.set_number;
  if (set === undefined) {
    set = 999;
    insertedPatch = (await one<{ id: number }>(
      `INSERT INTO patches (set_number, patch, is_current) VALUES (999, '999.1', true) RETURNING id`))!.id;
  }
  await wipe();
  await pauseChecks();
  await restartChecks();
  await runChecks(set);
  const dead = spawn(process.execPath, ['--import', 'tsx', 'scripts/_worker-control-check.ts', '--dead-redis'], {
    stdio: 'inherit',
    env: { ...process.env, REDIS_URL: 'redis://127.0.0.1:1' },
  });
  assert.equal(await new Promise((resolve) => dead.once('exit', resolve)), 0);
  await supervisorCheck();
  console.log('all worker-control checks passed');
} finally {
  await wipe();
  if (insertedPatch !== undefined) await query('DELETE FROM patches WHERE id = $1', [insertedPatch]);
  await Promise.all(queues.map((q) => q.close()));
  await closeKick();
  await pool.end();
}
