import test from 'node:test';
import assert from 'node:assert/strict';

process.env.REDIS_URL = 'redis://127.0.0.1:1';
process.env.DATABASE_URL = 'postgres://u:p@127.0.0.1:1/none';
const { redis } = await import('@/lib/redis');
redis.disconnect();
const { pool } = await import('@/lib/db');
const { riot } = await import('@/lib/riot');
const { runLadderCrawl } = await import('./ladder-crawl');

test('a queued job for a platform removed from scope exits without crawling', async t => {
  const db = t.mock.method(pool, 'query', async () => ({ rows: [{ key: 'platforms', value: ['euw1'] }] }));
  const apex = t.mock.method(riot.league, 'apex', async () => null);
  await runLadderCrawl({ platform: 'kr' }, { setItems: () => {} });
  assert.equal(db.mock.callCount(), 1);
  assert.equal(apex.mock.callCount(), 0);
});
