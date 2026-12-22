import test from 'node:test';
import assert from 'node:assert/strict';
import { adminAction, AdminInputError, type ActionResult } from './admin-action';

const harness = (requireAdmin: () => Promise<void> = async () => {}) => {
  const recorded: { action: string; result: ActionResult }[] = [];
  return {
    recorded,
    deps: {
      requireAdmin,
      record: async (action: string, _detail: Record<string, unknown>, result: ActionResult) => {
        recorded.push({ action, result });
      },
    },
  };
};

test('an unauthenticated call never reaches the work, and the redirect escapes', async () => {
  const h = harness(async () => { throw new Error('NEXT_REDIRECT'); });
  let ran = false;
  await assert.rejects(adminAction('x', {}, async () => { ran = true; return 'done'; }, h.deps), /NEXT_REDIRECT/);
  assert.equal(ran, false);
  assert.equal(h.recorded.length, 0);
});

test('success and refusal are both recorded', async () => {
  const h = harness();
  assert.deepEqual(await adminAction('a', {}, async () => 'done', h.deps), { ok: true, message: 'done' });
  const refused = await adminAction('b', {}, async () => { throw new AdminInputError('no such region'); }, h.deps);
  assert.deepEqual(refused, { ok: false, message: 'no such region' });
  assert.deepEqual(h.recorded.map((r) => [r.action, r.result.ok]), [['a', true], ['b', false]]);
});

test('a failed audit write does not turn completed work into a failure', async () => {
  const h = harness();
  const quiet = console.error;
  console.error = () => {};
  try {
    const r = await adminAction('a', {}, async () => 'done', {
      ...h.deps, record: async () => { throw new Error('db down'); },
    });
    assert.equal(r.ok, true);
  } finally {
    console.error = quiet;
  }
});
