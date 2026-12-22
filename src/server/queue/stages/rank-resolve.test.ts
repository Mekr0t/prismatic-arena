import test from 'node:test';
import assert from 'node:assert/strict';

process.env.REDIS_URL = 'redis://127.0.0.1:1';
process.env.DATABASE_URL = 'postgres://u:p@127.0.0.1:1/none';
process.env.SET_NUMBER = '19';
const { redis } = await import('@/lib/redis');
redis.disconnect();
const { pool } = await import('@/lib/db');
const { riot, Priority, RiotApiError } = await import('@/lib/riot');
const { runRankResolve } = await import('./rank-resolve');

const candidate = { puuid: 'example', platform: 'eun1', patch_id: 123 };

test('resolves ranked TFT on the match platform without crawling the account', async t => {
  const rows = [candidate, { ...candidate, puuid: 'unranked' }];
  const writes: unknown[][] = [];
  t.mock.method(pool, 'query', async (sql: string, values: unknown[]) => {
    if (sql.includes('crawl_settings')) return { rows: [] };
    if (sql.includes('LIMIT 25')) return { rows };
    writes.push(values);
    return { rows: [{ n: values[2] ? 8 : 0 }] };
  });
  const crawl = t.mock.method(riot.match, 'idsByPuuid', async () => []);
  t.mock.method(riot.league, 'byPuuid', async (platform: string, id: string, priority: number) => {
    assert.equal(platform, 'eun1');
    assert.ok(priority < Priority.BATCH);
    return id === 'unranked' ? [] : [
      { queueType: 'RANKED_TFT_DOUBLE_UP', tier: 'MASTER' },
      { queueType: 'RANKED_TFT', tier: 'DIAMOND' },
    ];
  });
  const result = await runRankResolve({ setItems: () => {} });
  assert.deepEqual(result, { checked: 2, resolved: 1, boards: 8 });
  assert.deepEqual(writes[0], ['example', 'europe', 'DIAMOND', 123, 'eun1', 1100]);
  assert.equal(writes[1][2], null);
  assert.equal(crawl.mock.callCount(), 0);
});

test('rate limit aborts the pass without saving a negative rank result', async t => {
  const db = t.mock.method(pool, 'query', async (sql: string) =>
    ({ rows: sql.includes('crawl_settings') ? [] : [candidate] }));
  t.mock.method(riot.league, 'byPuuid', async () => { throw new RiotApiError(429, 'limited'); });
  await assert.rejects(runRankResolve({ setItems: () => {} }), /limited/);
  assert.equal(db.mock.calls.filter(c => !String(c.arguments[0]).includes('crawl_settings')).length, 1);
});

test('looks for players only on the platforms saved in the panel', async t => {
  let platforms: unknown;
  t.mock.method(pool, 'query', async (sql: string, values: unknown[]) => {
    if (sql.includes('crawl_settings')) return { rows: [{ key: 'platforms', value: ['kr'] }] };
    platforms = values[2];
    return { rows: [] };
  });
  await runRankResolve({ setItems: () => {} });
  assert.deepEqual(platforms, ['kr']);
});
