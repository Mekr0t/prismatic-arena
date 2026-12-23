import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyHeroAugments, type RawUnitItem } from './carry-classify';
import { set19HeroRules } from './hero-rules';
import { buildCompProfile } from './comp-profile';

const renekton = 'DA_Renekton19';
const kennen = 'DA_Kennen19';
const helm = 'DA_AdaptiveHelm';
const hoj = 'DA_HandOfJustice';
const armor = 'DA_BrambleVest';
const artifact = 'DA_Artifact_MogulsMail';
const talisman = 'DA_Item_Artifact_TalismanOfAscension';
const rules = set19HeroRules(
  [renekton, kennen, 'Expensive', 'Missing'].map(id => id + '_HeroAugment').concat('Other'),
  [artifact, talisman, helm + '_Radiant', hoj + 'Radiant', armor + 'Radiant', 'DA_RadiantLuckyItemChest'],
  new Map([[renekton, 2], [kennen, 1], ['Expensive', 3], ['Other', 1]]),
);
const row = (items: string[], overrides: Partial<RawUnitItem> = {}): RawUnitItem => ({
  boardId: 1, star: 3, patch: '19.2b', characterId: renekton, items, ...overrides,
});
const classify = (rows: RawUnitItem[], total = 1) =>
  classifyHeroAugments(rows, total, rules.champions, rules.damage, 19)[0];

test('hero catalog restricts champions by cost and includes only carry radiants and all artifacts', () => {
  assert.deepEqual([...rules.champions], [renekton, kennen]);
  assert.equal(rules.damage.size, 24 + 2 + 2);
  assert.ok(classify([row([helm + '_Radiant', hoj + 'Radiant'])]).isHeroAugment);
  assert.ok(classify([row([talisman, artifact])]).isHeroAugment);
  assert.ok(!classify([row([armor + 'Radiant', artifact])]).isHeroAugment);
  assert.ok(!classify([row([hoj, 'DA_Component_BFSword'])]).isHeroAugment);
});

test('only exact double Helm + HoJ on Renekton on 19.2b is exempt, regardless of item order', () => {
  const items = [helm, hoj, helm];
  assert.equal(classify([row(items)]).damageItemRate, 0);
  assert.ok(classify([row(items, { characterId: kennen })]).isHeroAugment);
  assert.ok(classify([row([helm, helm, artifact])]).isHeroAugment);
  assert.ok(classify([row(items, { patch: '19.3' })]).isHeroAugment);
  assert.equal(classify([row(items), row(items, { patch: '19.2', boardId: 2 })], 2).damageItemRate, 0.5);
});

test('neither random glove items nor stars on a different copy qualify', () => {
  for (const glove of ['DA_ThiefsGloves', 'DA_ThiefsGlovesRadiant']) {
    assert.ok(!classify([row([hoj, glove, helm])]).isHeroAugment);
  }
  assert.ok(!classify([row([hoj]), row([helm, hoj], { star: 2 })]).isHeroAugment);
  assert.ok(!classify([row([helm, hoj], { star: null })]).isHeroAugment);
});

test('count each board once against all members including missed rerolls', () => {
  const sameBoard = [row([helm, hoj]), row([artifact, hoj])];
  assert.equal(classify(sameBoard, 2).damageItemRate, 0.5);
  assert.ok(classify(sameBoard, 2).isHeroAugment);
  assert.ok(!classify(sameBoard, 3).isHeroAugment);
  assert.equal(classify([], 0), undefined);
});

test('merge builds a hero signature from qualifying set 19 boards only', () => {
  const profile = (items: string[]) => buildCompProfile({
    compId: 1, setNumber: 19, heroRules: rules, coreUnits: [renekton],
    threeStars: [renekton], statTotal: 1, rawRows: [row(items)], costOf: () => 2,
  });
  assert.equal(profile([artifact, hoj]).heroAugmentSig, renekton);
  assert.equal(profile([helm, helm, hoj]).heroAugmentSig, '');
});
