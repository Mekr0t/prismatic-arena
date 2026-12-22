import assert from 'node:assert/strict';
import test from 'node:test';
import { inWindow } from './crawl-window';

test('patch cutover is inclusive and requires the configured set and a valid timestamp', () => {
  const accepts = (game_datetime: number, tft_set_number = 19) =>
    inWindow({ tft_set_number, game_datetime }, { set: 19, since: 5000 });
  assert.equal(accepts(5000), true);
  assert.equal(accepts(4999), false);
  assert.equal(accepts(5001, 18), false);
  assert.equal(accepts(NaN), false);
});
