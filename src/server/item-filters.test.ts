import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GLOVES_DISPLAY_SHARE,
  THIEVES_GLOVES_RE,
  completedBuild,
  displayBuild,
  isThievesGloves,
} from './item-filters';

// What counts as a BUILD is now one ruling shared by four callers: the elect
// stage's canonical board, the comp detail page (which mirrors it in SQL), the
// legacy example board, and anything that asks whether a unit is itemised. Two
// display bugs came out of the places it used to be restated.

test("Thief's Gloves is matched by PATTERN, across every set's spelling", () => {
  // The constant pinned to `TFT_Item_ThiefsGloves` matched NOTHING in set 18,
  // which ships the item as `DA_ThiefsGloves` — so a Kennen displayed the
  // gloves beside two items nobody equipped.
  assert.ok(isThievesGloves('DA_ThiefsGloves'));
  assert.ok(isThievesGloves('TFT_Item_ThiefsGloves'));
  assert.ok(isThievesGloves('TFT5_Item_ThiefsGlovesRadiant'));
  assert.ok(isThievesGloves('TFT11_Item_ThiefsGlovesSupport'));
  // A component that merely shares the word.
  assert.equal(isThievesGloves('TFT_Item_SpellThiefsEdge'), false);
  assert.equal(isThievesGloves('DA_BlueBuff'), false);
});

test('the gloves pattern stays a valid POSIX ARE, because SQL runs it too', () => {
  // comp-line-detail-service passes `.source` straight to Postgres `~*`. A
  // JS-only construct (lookahead, \\d, a named group) would compile here and
  // throw there, at query time, on the read path.
  assert.match(THIEVES_GLOVES_RE.source, /^[A-Za-z()?:|]+$/);
});

test('Thief’s Gloves collapses to itself — the rest of the board is randoms', () => {
  assert.deepEqual(
    completedBuild(['DA_ThiefsGloves', 'DA_Evenshroud', 'DA_EdgeOfNight']),
    ['DA_ThiefsGloves'],
  );
  // And it is a complete build alone: it occupies all three slots.
  assert.deepEqual(completedBuild(['DA_ThiefsGloves']), ['DA_ThiefsGloves']);
});

test('a partial build is not a build', () => {
  // Grouping by exact set fragments three-item builds across many variants
  // while two-item sets stay few, so one two-item combination outvoted every
  // individual full build: measured on `Hunter Sivir Tristana`, Sivir is fully
  // itemised on 77% of the boards fielding her and displayed two items.
  assert.equal(completedBuild(['DA_BlueBuff', 'DA_JeweledGauntlet']), null);
  assert.deepEqual(completedBuild(['DA_JeweledGauntlet', 'DA_BlueBuff', 'DA_Morellonomicon']), [
    'DA_BlueBuff',
    'DA_JeweledGauntlet',
    'DA_Morellonomicon',
  ]);
});

test('components do not count toward a build, and cannot complete one', () => {
  assert.equal(
    completedBuild(['DA_BlueBuff', 'TFT_Item_BFSword', 'TFT_Item_ChainVest']),
    null,
  );
  // EmptyBag is a filler slot in match data, not a component the player holds.
  assert.equal(completedBuild(['DA_BlueBuff', 'DA_Morellonomicon', 'TFT_Item_EmptyBag']), null);
});

test('the returned build is SORTED, so item order never splits one build in two', () => {
  const a = completedBuild(['DA_Morellonomicon', 'DA_BlueBuff', 'DA_VoidStaff']);
  const b = completedBuild(['DA_VoidStaff', 'DA_Morellonomicon', 'DA_BlueBuff']);
  assert.deepEqual(a, b);
});

// ── which build is SHOWN ─────────────────────────────────────────────────────

const build = (boards: number, ...items: string[]) => ({ items, boards });
const GLOVES = 'DA_ThiefsGloves';

test('Thief’s Gloves need a MAJORITY of a unit’s builds to be shown as one', () => {
  // Collapsing the gloves to one bucket is right, but it makes the vote unfair:
  // real builds fragment across variants and the gloves cannot. Measured on set
  // 18, a collapsed bucket won the tile on Kog'Maw at 7% of complete builds
  // while the best real build had 15 boards.
  const builds = [build(35, GLOVES), build(15, 'a', 'b', 'c'), build(12, 'd', 'e', 'f')];
  assert.deepEqual(displayBuild(builds, 499)?.items, ['a', 'b', 'c']);

  // A unit whose players really do mostly run them still shows them.
  assert.deepEqual(displayBuild(builds, 60)?.items, [GLOVES]);
  // The bar is the exported knob, not a literal.
  assert.ok(35 / 60 > GLOVES_DISPLAY_SHARE && 35 / 499 < GLOVES_DISPLAY_SHARE);
});

test('gloves are shown when they are the ONLY complete build', () => {
  assert.deepEqual(displayBuild([build(20, GLOVES)], 20)?.items, [GLOVES]);
});

test('an RNG drop loses to a real build outright, however many boards it has', () => {
  // An artifact is not something the reader can plan to build.
  const builds = [build(40, 'TFT_Item_Artifact_TalismanOfAscension', 'a', 'b'), build(9, 'a', 'b', 'c')];
  assert.deepEqual(displayBuild(builds, 49)?.items, ['a', 'b', 'c']);
});

test('with nothing to show, there is nothing to show', () => {
  assert.equal(displayBuild([], 0), null);
});
