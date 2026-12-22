import test from 'node:test';
import assert from 'node:assert/strict';
import { staleLimits, workerHealth, OFFLINE_SECONDS } from './worker-health';

test('job limits follow scheduler intervals and allow time for downstream stages', () => {
  const limits = staleLimits({ crawlMin: 5, pipelineMin: 60, rankMin: 5 });
  assert.deepEqual(Object.values(limits), [15, 20, 15, 70, 75, 80, 85, 90]);
  const faster = staleLimits({ crawlMin: 2, pipelineMin: 15, rankMin: 3 });
  assert.equal(faster['rank-resolve'], 11);
  assert.equal(faster.cluster, 25);
  assert.equal(faster['match-fetch'], 14);
});

test('heartbeat distinguishes a live process, stale data and unreadable Redis', async () => {
  const beat = { pid: 123, at: Date.now(), restarts: 2 };
  assert.deepEqual(await workerHealth(async () => JSON.stringify(beat)), { status: 'Online', beat });
  beat.at -= OFFLINE_SECONDS * 1000;
  assert.equal((await workerHealth(async () => JSON.stringify(beat))).status, 'Offline');
  assert.equal((await workerHealth(async () => null)).status, 'Offline');
  assert.equal((await workerHealth(async () => 'bad')).status, 'Unknown');
  assert.equal((await workerHealth(async () => { throw Error('unavailable'); })).status, 'Unknown');
  assert.equal((await workerHealth(() => new Promise(() => {}), 5)).status, 'Unknown');
});
