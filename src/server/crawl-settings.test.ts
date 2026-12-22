import test from 'node:test';
import assert from 'node:assert/strict';

process.env.REDIS_URL = 'redis://127.0.0.1:1';
process.env.DATABASE_URL = 'postgres://u:p@127.0.0.1:1/none';
const { redis } = await import('@/lib/redis');
redis.disconnect();
const { pool } = await import('@/lib/db');
const {
  envDefaults, getCrawlSettings, mergeSettings, parseSetting, planSave, saveCrawlSettings,
  resetCrawlSetting, CrawlSettingsError,
} = await import('./crawl-settings');
const { applyCrawlSettings } = await import('./crawl-settings-apply');
const { wantsMatchFetch } = await import('./queue/scope-reconcile');
const { orphanedCrawlSchedulers } = await import('./queue/scheduler');

const defaults = { ...envDefaults(), platforms: ['euw1'], tiers: ['challenger'], maxPuuidsPerRun: 25 };
const value = (key: Parameters<typeof parseSetting>[0], raw: unknown) => {
  const r = parseSetting(key, raw);
  return r.ok ? r.value : null;
};

test('regions and ranks are validated and canonicalised', () => {
  assert.deepEqual(value('platforms', ['KR', 'euw1', 'kr']), ['euw1', 'kr']);
  assert.equal(value('platforms', []), null);
  assert.equal(value('platforms', ['euw1', 'xx']), null);
  assert.equal(value('platforms', 'euw1'), null);
  assert.deepEqual(value('tiers', ['unranked', 'master', 'CHALLENGER']), ['challenger', 'master', 'unranked']);
  assert.deepEqual(value('tiers', ['ALL']), ['all']);
  assert.equal(value('tiers', ['all', 'master']), null);
  assert.equal(value('tiers', ['mythic']), null);
  assert.equal(value('tiers', []), null);
});

test('numbers must be whole and inside their range', () => {
  assert.equal(value('recrawlHours', '24'), 24);
  assert.equal(value('maxWaiting', 0), 0);
  for (const bad of ['', ' ', '1.5', 1.5, '-1', 'x', null, 0, 721]) {
    assert.equal(value('recrawlHours', bad), null, String(bad));
  }
});

test('a stored value overrides .env; an invalid or unknown one falls back with a warning', () => {
  const warnings: string[] = [];
  const merged = mergeSettings(defaults, [
    { key: 'platforms', value: ['kr'] },
    { key: 'maxPuuidsPerRun', value: -5 },
    { key: 'nonsense', value: 1 },
  ], (m) => warnings.push(m));
  assert.deepEqual(merged.values.platforms, ['kr']);
  assert.equal(merged.sources.platforms, 'admin');
  assert.equal(merged.values.maxPuuidsPerRun, 25);
  assert.equal(merged.sources.maxPuuidsPerRun, 'env');
  assert.deepEqual(merged.values.tiers, ['challenger']);
  assert.equal(warnings.length, 2);
});

test('only fields that differ from the default keep a row', () => {
  const plan = planSave(
    { platforms: ['EUW1'], tiers: ['master', 'challenger'], maxPuuidsPerRun: '25', recrawlHours: '48' },
    { ...defaults, recrawlHours: 12 },
  );
  assert.deepEqual(plan.upsert, { tiers: ['challenger', 'master'], recrawlHours: 48 });
  assert.deepEqual(plan.remove, ['platforms', 'maxPuuidsPerRun']);
  assert.deepEqual(plan.errors, []);
});

test('an out-of-range .env default does not block saving the form', () => {
  const plan = planSave({ maxPuuidsPerRun: '5000' }, { ...defaults, maxPuuidsPerRun: 5000 });
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.remove, ['maxPuuidsPerRun']);
});

test('reads go to the database every time', async (t) => {
  let stored = 40;
  t.mock.method(pool, 'query', async () => ({ rows: [{ key: 'maxPuuidsPerRun', value: stored }] }));
  assert.equal((await getCrawlSettings()).maxPuuidsPerRun, 40);
  stored = 41;
  assert.equal((await getCrawlSettings()).maxPuuidsPerRun, 41);
});

test('one bad field writes nothing; an unknown key cannot be reset', async (t) => {
  const db = t.mock.method(pool, 'query', async () => ({ rows: [] }));
  await assert.rejects(saveCrawlSettings({ recrawlHours: '48', tiers: [] }), CrawlSettingsError);
  await assert.rejects(resetCrawlSetting('nonsense'), CrawlSettingsError);
  assert.equal(db.mock.callCount(), 0);
});

test('queued work is dropped for a removed platform even when every rank is admitted', () => {
  const job = { platform: 'kr', bucket: 'master_plus' as const };
  assert.equal(wantsMatchFetch(job, null, ['euw1']), false);
  assert.equal(wantsMatchFetch(job, null, ['euw1', 'kr']), true);
  assert.equal(wantsMatchFetch(job, new Set(['master_plus']), ['kr']), true);
  assert.equal(wantsMatchFetch(job, new Set(['unknown']), ['kr']), false);
  assert.equal(wantsMatchFetch({ platform: 'kr' }, new Set(['master_plus']), ['kr']), false);
});

test('crawl schedulers without a current platform are orphans', () => {
  const ids = ['sched:ladder-crawl', 'sched:ladder-crawl:euw1', 'sched:ladder-crawl:kr', 'sched:cluster'];
  assert.deepEqual(orphanedCrawlSchedulers(ids, ['euw1']), ['sched:ladder-crawl', 'sched:ladder-crawl:kr']);
  assert.deepEqual(orphanedCrawlSchedulers(ids, []), ids.slice(0, 3));
});

const applyDeps = (scheduled: boolean, calls: string[]) => ({
  ping: async () => 'PONG' as const,
  schedulesRegistered: async () => scheduled,
  registerSchedules: async () => { calls.push('register'); },
  reconcile: async () => {
    calls.push('reconcile');
    return { droppedWaiting: 1, droppedFailed: 0, retriedFailed: 0, inScopeBuckets: null };
  },
});

test('applying never adds schedules to a worker that has none', async () => {
  const calls: string[] = [];
  await applyCrawlSettings(applyDeps(false, calls));
  assert.deepEqual(calls, ['reconcile']);
  await applyCrawlSettings(applyDeps(true, calls));
  assert.deepEqual(calls, ['reconcile', 'register', 'reconcile']);
});

test('a Redis failure is reported in the message, not thrown', async (t) => {
  t.mock.method(console, 'error', () => {});
  const message = await applyCrawlSettings({
    ...applyDeps(true, []),
    ping: async () => { throw new Error('ECONNREFUSED'); },
  });
  assert.match(message, /queue was not updated.*next worker start/);
});
