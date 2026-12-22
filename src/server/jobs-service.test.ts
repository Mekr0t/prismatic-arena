import test from 'node:test';
import assert from 'node:assert/strict';
import { jobDurationMs, normaliseError, parseJobFilters, parseQueueName } from './jobs-service';

const puuid = (seed: string) => `${seed}-AbC_dEf`.padEnd(78, 'x');
const idsError = (id: string, host = 'europe') =>
  `Riot API 400: https://${host}.api.riotgames.com/tft/match/v1/matches/by-puuid/${id}/ids?start=0&count=4&startTime=1766000000`;

test('the same fault for different players normalises to one message', () => {
  const messages = [idsError(puuid('a')), idsError(puuid('b'), 'americas'), idsError('short-id')];
  assert.deepEqual([...new Set(messages.map(normaliseError))], [
    'Riot API 400: /tft/match/v1/matches/by-puuid/{id}/ids',
  ]);
});

test('a different status stays a different message', () => {
  const forbidden = idsError(puuid('a')).replace('400', '403');
  assert.notEqual(normaliseError(forbidden), normaliseError(idsError(puuid('a'))));
  assert.match(normaliseError(forbidden), /403/);
});

test('match ids, batch sizes and bare PUUIDs are stripped; constraint names are not', () => {
  const batch = (n: number, id: string) => `all ${n} match fetches failed — first: ${id}: ` +
    `Riot API 503: https://europe.api.riotgames.com/tft/match/v1/matches/${id}`;
  assert.equal(normaliseError(batch(4, 'EUW1_7412345678')), normaliseError(batch(12, 'KR_7000000001')));
  assert.equal(normaliseError(`no account for ${puuid('z')}`), 'no account for {id}');
  const constraint = 'duplicate key violates "match_participants_match_id_participant_puuid_key"';
  assert.equal(normaliseError(constraint), constraint);
});

test('unknown filter values are ignored', () => {
  assert.deepEqual(
    parseJobFilters({ type: "x'; DROP TABLE", status: 'done', region: 'moon', window: '1y', page: '-3' }),
    { type: null, status: null, region: null, window: '24h', page: 1 },
  );
  assert.deepEqual(
    parseJobFilters({ type: ['match-fetch', 'cluster'], status: 'failed', region: 'euw1', window: 'all', page: '3' }),
    { type: 'match-fetch', status: 'failed', region: 'euw1', window: 'all', page: 3 },
  );
});

test('only allowlisted queue names are accepted', () => {
  assert.equal(parseQueueName('ladder-crawl'), 'ladder-crawl');
  for (const bad of ['bull:ladder-crawl', '', null]) assert.throws(() => parseQueueName(bad), /Unknown queue/);
});

test('duration runs to now only while a job is running', () => {
  const start = new Date(1_000);
  assert.equal(jobDurationMs('success', start, new Date(4_000), 99_000), 3_000);
  assert.equal(jobDurationMs('running', start, null, 6_000), 5_000);
  assert.equal(jobDurationMs('failed', start, null, 6_000), null);
  assert.equal(jobDurationMs('queued', null, null, 6_000), null);
});
