import assert from 'node:assert/strict';
import test from 'node:test';
import type { MatchFetchJob } from './match-fetch';

process.env.REDIS_URL = 'redis://127.0.0.1:1';
process.env.CRAWL_REQUIRE_CALENDAR = 'false';
process.env.SET_NUMBER = '19';
process.env.DATABASE_URL = 'postgres://u:p@127.0.0.1:1/none';
const { redis } = await import('@/lib/redis');
redis.disconnect();
const { pool } = await import('@/lib/db');
const { riot } = await import('@/lib/riot');
const { MatchFetchError, runMatchFetch } = await import('./match-fetch');

const job: MatchFetchJob = {
  platform: 'euw1', puuid: 'seed', bucket: 'master_plus', matchIds: ['one', 'two', 'one'],
};
const ctx = { setItems: () => {} };

test('refreshes old queued IDs and rejects older games and other sets before storage', async t => {
  process.env.CRAWL_REQUIRE_CALENDAR = 'true';
  t.after(() => { process.env.CRAWL_REQUIRE_CALENDAR = 'false'; });
  t.mock.method(pool, 'query', async (sql: string) => {
    if (sql.includes('FROM patches')) return { rows: [{ released_at: new Date(5000) }] };
    assert.match(sql, /SELECT .*FROM matches/);
    return { rows: [] };
  });
  const list = t.mock.method(riot.match, 'idsByPuuid', async () => ['old', 'other']);
  const api = t.mock.method(riot.match, 'byId', async (_route: string, id: string) => ({
    info: { tft_set_number: id === 'other' ? 18 : 19, game_datetime: id === 'old' ? 4999 : 5000 },
  }));
  await runMatchFetch(job, ctx);
  assert.deepEqual(list.mock.calls[0].arguments[2], { count: 3, startTime: 5 });
  assert.equal(api.mock.callCount(), 2);
});

test('cached match batches need one lookup and no Riot calls', async t => {
  const db = t.mock.method(pool, 'query', async () => ({ rows: [{ match_id: 'one' }, { match_id: 'two' }] }));
  const api = t.mock.method(riot.match, 'byId', async () => null);
  await runMatchFetch(job, ctx);
  assert.equal(db.mock.callCount(), 1);
  assert.equal(api.mock.callCount(), 0);
});

test('cached IDs cannot mask an outage for the remaining matches', async t => {
  t.mock.method(pool, 'query', async () => ({ rows: [{ match_id: 'one' }] }));
  const api = t.mock.method(riot.match, 'byId', async () => { throw new Error('offline'); });
  await assert.rejects(runMatchFetch(job, ctx), e => e instanceof MatchFetchError && e.retryable);
  assert.equal(api.mock.callCount(), 1);
});

test('rechecks uncached IDs after another consumer has had time to persist them', async t => {
  let first = true;
  t.mock.method(pool, 'query', async () => {
    const rows = first ? [] : [{ match_id: 'two' }];
    first = false;
    return { rows };
  });
  const api = t.mock.method(riot.match, 'byId', async () => null);
  await runMatchFetch(job, ctx);
  assert.equal(api.mock.callCount(), 1);
});
