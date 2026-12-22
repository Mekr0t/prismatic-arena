import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chooseCurrent,
  resolveMatchPatch,
  utcFromInput,
  validateBoundary,
  type CalendarEntry,
} from './patch-admin';
import { AdminInputError } from './admin-action';

// The DB half (preview/apply/re-election) is scripts/_patch-admin-check.ts.

const d = (s: string) => new Date(`${s}T00:00:00Z`);
const NOW = d('2026-09-30');
const calendar = (second: string): CalendarEntry[] => [
  { patch: '18.1', releasedAt: d('2026-09-01') },
  { patch: '18.2', releasedAt: d(second) },
];
const resolve = (second: string, played: string) =>
  resolveMatchPatch(calendar(second), 18, d(played), 'TFT Unreal Version ?.?.?.?');

test('moving a boundary earlier takes matches from the previous patch', () => {
  assert.equal(resolve('2026-09-15', '2026-09-12'), '18.1');
  assert.equal(resolve('2026-09-10', '2026-09-12'), '18.2');
});

test('moving a boundary later hands matches back', () => {
  assert.equal(resolve('2026-09-20', '2026-09-12'), '18.1');
  assert.equal(resolve('2026-09-20', '2026-09-20'), '18.2');
});

test('before the first boundary, and with no date, the version decides', () => {
  assert.equal(resolve('2026-09-15', '2026-08-30'), '18.0');
  assert.equal(resolveMatchPatch(calendar('2026-09-15'), 17, d('2026-08-30'), 'Version 16.13.1 (x)'), '16.13');
  assert.equal(resolveMatchPatch(calendar('2026-09-15'), 18, null, null), '18.0');
});

test('current is the latest released declared patch across sets', () => {
  const declared = [
    { setNumber: 19, patch: '19.1', releasedAt: d('2026-09-20') },
    { setNumber: 18, patch: '18.3', releasedAt: d('2026-09-10') },
    { setNumber: 19, patch: '19.2', releasedAt: d('2026-10-20') },
  ];
  assert.equal(chooseCurrent(declared, NOW)?.patch, '19.1');
  assert.equal(chooseCurrent([], NOW), null);
});

test('validation refuses bad input and defaults the set', () => {
  assert.deepEqual(validateBoundary({ patch: ' 18.1A ', at: d('2026-09-01') }, NOW), {
    patch: '18.1a', setNumber: 18, at: d('2026-09-01'),
  });
  assert.equal(validateBoundary({ patch: '18.1', setNumber: 19, at: d('2026-09-01') }, NOW).setNumber, 19);
  for (const bad of [
    { patch: '18', at: d('2026-09-01') },
    { patch: '18.1', at: new Date('nope') },
    { patch: '18.1', at: d('2026-10-01') },
    { patch: '18.1', setNumber: 0, at: d('2026-09-01') },
    { patch: '18.1', setNumber: 1.5, at: d('2026-09-01') },
    { patch: '18.1', setNumber: Number.NaN, at: d('2026-09-01') },
    { patch: '0.1', at: d('2026-09-01') },
  ]) {
    assert.throws(() => validateBoundary(bad, NOW), AdminInputError);
  }
});

test('a zoneless form value is read as UTC', () => {
  assert.equal(utcFromInput('2026-09-10T11:00').toISOString(), '2026-09-10T11:00:00.000Z');
  assert.equal(utcFromInput('2026-09-10T13:00:00+02:00').toISOString(), '2026-09-10T11:00:00.000Z');
});
