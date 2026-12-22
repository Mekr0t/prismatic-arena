import 'dotenv/config';
import assert from 'node:assert/strict';

// _patch-admin-check.ts — boundary preview/apply and the re-election that
// follows, against a disposable database. It writes, moves the global current
// flag and runs elect, so it refuses anything but the test port or CI.
//
//   DATABASE_URL=postgres://postgres:postgres@localhost:55432/tft_c npx tsx scripts/_patch-admin-check.ts

const url = process.env.DATABASE_URL;
if (process.env.CI !== 'true' && (!url || new URL(url).port !== '55432')) {
  console.error('refusing to run: DATABASE_URL must use port 55432 (or CI=true)');
  process.exit(1);
}
// Read by elect.ts at import: low enough that a handful of boards elects, high
// enough that a patch with one match is refused.
process.env.ELECT_MIN_BOARDS = '3';
process.env.ELECT_TIER_FLOOR = 'MASTER';

const SET = 97;
const DAY = 86_400_000;
const ago = (days: number) => new Date(Math.floor(Date.now() / 1000) * 1000 - days * DAY);
const UNITS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].map((u) => `TFT97_${u}`);

async function main() {
  const { pool, query } = await import('@/lib/db');
  const { applyBoundary, previewBoundary } = await import('@/server/patch-admin');
  const { runElect } = await import('@/server/queue/stages/elect');
  const { AdminInputError } = await import('@/server/admin-action');
  const ctx = { setItems: () => {} };

  const flaggedBefore = await query<{ id: number }>(`SELECT id FROM patches WHERE is_current`);

  const cleanup = async () => {
    const ids = `(SELECT id FROM patches WHERE set_number = ${SET})`;
    await query(`DELETE FROM line_stats WHERE patch_id IN ${ids}`);
    await query(`DELETE FROM comp_lines WHERE set_number = $1`, [SET]);
    await query(`DELETE FROM matches WHERE set_number = $1`, [SET]);
    await query(`DELETE FROM patches WHERE set_number = $1`, [SET]);
    await query(`DELETE FROM units WHERE set_number = $1`, [SET]);
  };

  const match = async (id: string, days: number) => {
    await query(
      `INSERT INTO matches (match_id, region, game_version, queue_id, set_number, game_datetime, player_count)
       VALUES ($1, 'EUW1', 'TFT Unreal Version ?.?.?.?', 1100, $2, $3, 8)`,
      [id, SET, ago(days)],
    );
    for (const placement of [1, 2]) {
      const [p] = await query<{ id: string }>(
        `INSERT INTO match_participants (match_id, puuid, placement, tier)
         VALUES ($1, $2, $3, 'MASTER') RETURNING id`,
        [id, `${id}-${placement}`, placement],
      );
      await query(
        `INSERT INTO participant_units (participant_id, character_id, star_tier)
         SELECT $1, u, 2 FROM unnest($2::text[]) AS u`,
        [p.id, UNITS],
      );
    }
  };

  const layout = async () =>
    Object.fromEntries(
      (
        await query<{ match_id: string; patch: string }>(
          `SELECT m.match_id, p.patch FROM matches m JOIN patches p ON p.id = m.patch_id
            WHERE m.set_number = $1`,
          [SET],
        )
      ).map((r) => [r.match_id.replace('CHK97_', ''), r.patch]),
    );

  const current = async () =>
    (await query<{ patch: string }>(`SELECT patch FROM patches WHERE is_current`)).map((r) => r.patch);

  /** Apply and hold it to what the preview promised. */
  const move = async (patch: string, days: number) => {
    const input = { patch, setNumber: SET, at: ago(days) };
    const preview = await previewBoundary(input);
    const result = await applyBoundary(input);
    assert.equal(result.moved, preview.moveCount, `${patch}: preview count != applied count`);
    return result;
  };

  try {
    await cleanup();
    for (const u of UNITS) {
      await query(`INSERT INTO units (set_number, character_id, name, cost) VALUES ($1, $2, $2, 3)`, [SET, u]);
    }
    const days = { pre: 40, a: 20, b: 15, c: 8, d: 5 };
    for (const [name, n] of Object.entries(days)) await match(`CHK97_${name}`, n);

    await move('97.1', 30);
    await move('97.2', 10);
    assert.deepEqual(await layout(), { pre: '97.0', a: '97.1', b: '97.1', c: '97.2', d: '97.2' });
    assert.deepEqual(await current(), ['97.2']);

    // Earlier.
    const earlier = await move('97.2', 18);
    assert.equal(earlier.moved, 1);
    assert.deepEqual(await layout(), { pre: '97.0', a: '97.1', b: '97.2', c: '97.2', d: '97.2' });
    assert.deepEqual(earlier.flagged, ['97.1']);

    // Later.
    const later = await move('97.2', 7);
    assert.equal(later.moved, 2);
    assert.deepEqual(await layout(), { pre: '97.0', a: '97.1', b: '97.1', c: '97.1', d: '97.2' });

    assert.equal((await move('97.2', 7)).moved, 0, 'second apply must move nothing');

    // Correcting the older patch, in both directions across the pre-boundary match.
    await move('97.1', 45);
    assert.equal((await layout()).pre, '97.1');
    await move('97.1', 18);
    assert.deepEqual(await layout(), { pre: '97.0', a: '97.0', b: '97.1', c: '97.1', d: '97.2' });
    assert.deepEqual(await current(), ['97.2'], 'an older patch must not take the current flag');

    await assert.rejects(
      applyBoundary({ patch: '97.3', setNumber: SET, at: new Date(Date.now() + DAY) }),
      AdminInputError,
    );
    assert.equal((await query(`SELECT 1 FROM patches WHERE set_number = $1 AND patch = '97.3'`, [SET])).length, 0);

    // Re-election. Elect both declared patches, then move a boundary so the old
    // one keeps stamps and counts that are no longer its own.
    await move('97.1', 30);
    await move('97.2', 10);
    await query(`UPDATE patches SET needs_elect = true WHERE set_number = $1 AND patch IN ('97.1', '97.2')`, [SET]);
    await runElect({ setNumber: SET }, ctx);

    const assertRecounted = async (patch: string, boards: number) => {
      const [r] = await query<{ stats: number; stamped: number; foreign: number; needs_elect: boolean }>(
        `SELECT p.needs_elect,
                (SELECT COALESCE(SUM(n), 0)::int FROM line_stats s WHERE s.patch_id = p.id) AS stats,
                COUNT(mp.id) FILTER (WHERE mp.line_id IS NOT NULL)::int AS stamped,
                COUNT(mp.id) FILTER (WHERE mp.line_id IS NOT NULL AND cl.patch_id IS DISTINCT FROM p.id)::int
                  AS foreign
           FROM patches p
           LEFT JOIN matches m ON m.patch_id = p.id
           LEFT JOIN match_participants mp ON mp.match_id = m.match_id
           LEFT JOIN comp_lines cl ON cl.id = mp.line_id
          WHERE p.set_number = $1 AND p.patch = $2
          GROUP BY p.id`,
        [SET, patch],
      );
      assert.deepEqual(r, { needs_elect: false, stats: boards, stamped: boards, foreign: 0 }, patch);
    };
    await assertRecounted('97.1', 4);
    await assertRecounted('97.2', 4);

    // Above the floor: 97.1 keeps a and b, loses c to 97.2 — re-elected.
    assert.deepEqual((await move('97.2', 9)).flagged, []);
    assert.deepEqual((await move('97.2', 18)).flagged, ['97.1']);
    await move('97.2', 12);
    await runElect({ setNumber: SET }, ctx);
    await assertRecounted('97.1', 4);
    await assertRecounted('97.2', 4);

    // Below the floor: 97.1 is left with one match (2 boards) and stale numbers.
    await move('97.2', 17);
    await query(
      `UPDATE line_stats SET n = 8477 WHERE patch_id = (SELECT id FROM patches WHERE set_number = $1 AND patch = '97.1')`,
      [SET],
    );
    await runElect({ setNumber: SET }, ctx);
    await assertRecounted('97.1', 2);
    await assertRecounted('97.2', 6);

    console.log('\nOK — boundaries, current flag and re-election behave');
  } finally {
    await cleanup();
    if (flaggedBefore[0]) await query(`UPDATE patches SET is_current = true WHERE id = $1`, [flaggedBefore[0].id]);
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
