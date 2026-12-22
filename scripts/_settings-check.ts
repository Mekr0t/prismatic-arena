import { pool, query } from '@/lib/db';
import { redis } from '@/lib/redis';
import {
  envDefaults, getCrawlSettings, resetCrawlSetting, saveCrawlSettings,
} from '@/server/crawl-settings';
import { applyCrawlSettings } from '@/server/crawl-settings-apply';
import { makeQueue, QUEUE } from '@/server/queue/queues';
import { clearSchedules, registerSchedules, schedulesRegistered } from '@/server/queue/scheduler';

// _settings-check.ts — saves a narrower scope against a real database and Redis
// and looks at what is left in the queues, which `npm test` (offline) cannot.
//
// DESTRUCTIVE: it wipes the crawl queues and crawl_settings, so it only runs
// against the disposable test services or CI.
//
//   DATABASE_URL=postgres://…:55432/… REDIS_URL=redis://localhost:56379 npx tsx scripts/_settings-check.ts

function assertDisposable() {
  if (process.env.CI === 'true') return;
  let port = '';
  try {
    port = new URL(process.env.DATABASE_URL ?? '').port;
  } catch {
    // Unset or unparsable: refused below.
  }
  if (port !== '55432') throw new Error('Refusing to run: DATABASE_URL is not the test database (port 55432) and CI is not set.');
  // The database guard says nothing about Redis, which is where this deletes.
  if (!process.env.REDIS_URL?.includes(':56379')) throw new Error('Refusing to run: REDIS_URL is not the test Redis (port 56379).');
}

function check(ok: boolean, label: string) {
  if (!ok) throw new Error(`FAILED: ${label}`);
  console.log(`ok - ${label}`);
}

async function main() {
  assertDisposable();
  const matchQ = makeQueue(QUEUE.matchFetch);
  const crawlQ = makeQueue(QUEUE.ladderCrawl);
  const others = [QUEUE.rankResolve, QUEUE.cluster].map((n) => makeQueue(n));
  const queues = [matchQ, crawlQ, ...others];

  const clean = async () => {
    await clearSchedules();
    await Promise.all(queues.map((q) => q.obliterate({ force: true })));
    await query('DELETE FROM crawl_settings');
  };
  const schedulers = async () => (await crawlQ.getJobSchedulers()).map((s) => s.key).sort().join();
  const jobIds = async () =>
    (await matchQ.getJobs(['waiting', 'prioritized', 'delayed', 'paused'])).map((j) => j.id).sort().join();
  const add = (platform: string, suffix: string, opts: { priority?: number; delay?: number } = {}) =>
    matchQ.add('fetch', { platform, puuid: suffix, matchIds: [], bucket: 'master_plus' },
      { jobId: `mf:${platform}:${suffix}`, ...opts });

  try {
    await clean();
    await saveCrawlSettings({ platforms: ['euw1', 'kr'], tiers: ['all'] });

    await applyCrawlSettings();
    check(!(await schedulesRegistered()), 'applying does not create schedules where none exist');

    await registerSchedules();
    check((await schedulers()) === 'sched:ladder-crawl:euw1,sched:ladder-crawl:kr', 'both platforms scheduled');

    for (const platform of ['euw1', 'kr']) {
      await add(platform, 'wait');
      await add(platform, 'prio', { priority: 5 });
      await add(platform, 'later', { delay: 3_600_000 });
    }

    await saveCrawlSettings({ platforms: ['euw1'], crawlMin: 7 });
    console.log(await applyCrawlSettings());
    check((await schedulers()) === 'sched:ladder-crawl:euw1', 'kr scheduler removed, euw1 kept');
    const [euw] = await crawlQ.getJobSchedulers();
    check(euw.every === 7 * 60_000, 'new cadence applied');
    check((await jobIds()) === 'mf:euw1:later,mf:euw1:prio,mf:euw1:wait',
      'out-of-scope waiting, prioritized and delayed jobs gone; in-scope ones remain');

    await resetCrawlSetting('platforms');
    await resetCrawlSetting('crawlMin');
    const effective = await getCrawlSettings();
    const env = envDefaults();
    check(effective.platforms.join() === env.platforms.join() && effective.crawlMin === env.crawlMin,
      'reset restores the .env values');

    await clearSchedules();
    check(!(await schedulesRegistered()), 'clearSchedules leaves no scheduler behind');
  } finally {
    await clean().catch((e) => console.error('cleanup failed:', e));
    await Promise.all(queues.map((q) => q.close()));
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
    redis.disconnect();
  });
