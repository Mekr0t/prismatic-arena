import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { QUEUE } from '@/server/queue/queues';
import { RESTART_EXIT_CODE } from '@/server/queue/worker-health';
import {
  groupPauseState, groupQueues, parsePauseGroup, parseRunTarget, runJobId, RUN_STAGES,
} from './worker-control';

test('the two groups cover every queue exactly once', () => {
  assert.deepEqual([...groupQueues('all')].sort(), Object.values(QUEUE).sort());
  assert.deepEqual(groupQueues('ingest'), ['ladder-crawl', 'match-fetch', 'rank-resolve']);
  assert.deepEqual(groupQueues('compute'), ['cluster', 'rollup', 'merge', 'trend-tier', 'elect']);
});

test('one paused queue marks its whole group as paused', () => {
  const queues = groupQueues('all').map((name) => ({ name, isPaused: name === 'merge' }));
  assert.deepEqual(groupPauseState(queues), { ingest: false, compute: true });
});

test('unknown groups and jobs are refused', () => {
  assert.equal(parsePauseGroup('all'), 'all');
  assert.throws(() => parsePauseGroup('cluster'), /Unknown worker group/);
  for (const bad of ['cluster', 'crawl:', 'crawl:mars1', 'match-fetch', '', null]) {
    assert.throws(() => parseRunTarget(bad), /Unknown job/, String(bad));
  }
});

test('run targets get stable colon-free ids, and stages share the chain id', () => {
  const targets = ['crawl:euw1', 'rank-resolve', 'pipeline', ...RUN_STAGES].map(parseRunTarget);
  assert.deepEqual(targets.map(runJobId), [
    'manual-crawl-euw1', 'manual-rank-resolve', 'manual-cluster',
    'chain-rollup', 'chain-merge', 'chain-trend-tier', 'chain-elect',
  ]);
});

test('the supervisor agrees with the worker on the restart exit code', () => {
  const source = readFileSync('scripts/worker-supervisor.mjs', 'utf8');
  assert.match(source, new RegExp(`const RESTART_EXIT_CODE = ${RESTART_EXIT_CODE};`));
});
