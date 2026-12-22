import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL = 'postgres://u:p@127.0.0.1:1/none';
const { pool } = await import('@/lib/db');
const { withJobTracking, reconcileStuckJobs } = await import('./job-tracking');

type Call = { sql: string; values: unknown[] };

function mockDb(t: test.TestContext, failOn?: RegExp): Call[] {
  const calls: Call[] = [];
  t.mock.method(pool, 'query', async (sql: string, values: unknown[]) => {
    calls.push({ sql, values });
    if (failOn?.test(sql)) throw new Error('database gone');
    return { rows: [{ id: '7' }] };
  });
  return calls;
}

test('a failure stores its trimmed reason and rethrows the original error', async (t) => {
  const calls = mockDb(t);
  const original = new Error(`Riot API 403 RGAPI-abc-123 ${'x'.repeat(900)}`);
  await assert.rejects(withJobTracking('cluster', null, async () => { throw original; }), (e) => e === original);
  const stored = String(calls[1].values[2]);
  assert.equal(stored.length, 500);
  assert.match(stored, /^Riot API 403 RGAPI-\[redacted\] x/);
});

test('failing to record never replaces the job error', async (t) => {
  mockDb(t, /status = 'failed'/);
  t.mock.method(console, 'error', () => {});
  await assert.rejects(withJobTracking('cluster', null, async () => { throw new Error('real cause'); }), /real cause/);
});

test('success clears a reason left by reconciliation', async (t) => {
  const calls = mockDb(t);
  await reconcileStuckJobs(30);
  await withJobTracking('cluster', null, async () => {});
  assert.match(calls[0].sql, /error = 'Worker stopped before this run finished'/);
  assert.match(calls[2].sql, /status = 'success'[\s\S]*error = NULL/);
});
