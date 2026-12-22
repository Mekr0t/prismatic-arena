import test from 'node:test';
import assert from 'node:assert/strict';
import { loadDataDragon } from '../../scripts/ddragon';
import { fillCurves, resolveCurves } from '../../scripts/curve-values';

test('curve references respect breakpoint, percent format, stat and decimal values', () => {
  const row = '(4) <TFTCurveTable row="Speed" icon="icon.AS" format="percent"/>, <TFTCurveTable row="Boost"/>x Hype';
  const html = '<p>(4) 20%<img alt="Attack Speed"/>, 2.5x Hype</p>';
  assert.equal(fillCurves(row, html), '(4) 20%«icon:as», 2.5x Hype');
  for (const bad of [html.replace('(4)', '(3)'), html.replace('Attack Speed', 'Health'),
    html.replace('%', ''), html + html.replace('20%', '25%'), '<script>' + html + '</script>']) {
    assert.throws(() => fillCurves(row, bad), /ambiguous/);
  }
});

test('curve descriptions require matching identity and all rows before replacing values', async t => {
  const template = 'Gain <TFTCurveTable row="A"/>/<TFTCurveTable row="B"/> points.';
  const meta = { description: template, effects: ['(2) <TFTCurveTable row="Value"/>'] };
  const entry = { id: 'DA_A', name: 'A' };
  let html = '<p>Gain 3/6 points.\n\nExtra info</p>';
  t.mock.method(globalThis, 'fetch', async () => new Response(html));
  const load = () => resolveCurves(19, 'traits', entry, meta);
  await assert.rejects(load(), /identity/);
  html += '{"id":"DA_A","slug":"a","set":19,"name":"A"}';
  await assert.rejects(load(), /ambiguous/);
  assert.equal(meta.description, template);
  html += '<p>(2) 53</p>';
  await load();
  assert.deepEqual(meta, { description: 'Gain 3/6 points.', effects: ['(2) 53'] });
});
import { iconUrl } from './icon-url';
import { completedBuild, isArtifactItem } from '../server/item-filters';

test('Unreal catalog joins by ID and keeps Riot prices and case-sensitive square icons', async t => {
  const c = { id: 'DA_A', name: 'A', cost: 7, image: { group: 'tft-champion', full: 'A_Splash.png', icon: 'A.png' } };
  const trait = { id: 'DA_T', name: 'T', image: { group: 'tft-trait', full: '' } };
  const meta = { apiName: c.id, cost: 1, set: 19, traitContributions: { DA_T: 1 } };
  const files: Record<string, unknown> = {
    'versions.json': ['16.24.1'],
    'tft-champion.json': { data: { a: c } },
    'tft-trait.json': { data: { t: trait } },
    'tft-item.json': { data: { i: { id: 'I', name: 'Item' } } },
    'tft-augments.json': { data: { a: { id: 'Aug', name: 'Aug', description: '<img id="Icon.TrueDamage"/>' } } },
    champions: { champions: [meta] },
    traits: { traits: [{ apiName: trait.id, set: 19, breakpoints: [0], colors: [1], effects: ['Placeholder'] }] },
    items: { items: [{ apiName: 'I', set: 19, composition: ['B','C'] }] },
    augments: { augments: [{ apiName: 'Renamed', name: 'Aug', set: 19, tier: 2 }] },
  };
  t.mock.method(globalThis, 'fetch', async (url: string) =>
    Response.json(files[new URL(url).pathname.split('/').pop()!]));
  const data = await loadDataDragon(19);
  const unit = data.setData[0].champions[0];
  assert.equal(unit.cost, 7);
  assert.deepEqual(unit.traits, ['DA_T']);
  assert.ok(iconUrl(unit.icon)?.endsWith('/tft-champion/A.png'));
  assert.equal(iconUrl(data.setData[0].traits[0].icon), null);
  const plus = 'https://ddragon.leagueoflegends.com/cdn/16.24.1/img/tft-augment/A+.png';
  assert.equal(iconUrl(plus), plus);
  assert.equal(iconUrl(plus.replace('leagueoflegends.com', 'example.com')), null);
  assert.deepEqual(data.setData[0].traits[0].effects, []);
  assert.equal(data.setData[0].traits[0].desc, '');
  assert.equal(data.items[1].desc?.trim(), 'TrueDamage');
  assert.equal(data.items[1].apiName, 'Aug');
  assert.ok('rarity' in data.items[1] && data.items[1].rarity === 'Gold');
  meta.set = 18;
  await assert.rejects(loadDataDragon(19), /Invalid TFT Academy export/);
  meta.set = 19;
  meta.apiName = 'wrong';
  await assert.rejects(loadDataDragon(19), /Missing Set 19 metadata/);
  const feed = (data: unknown) => ({ season: '2026.S19', version: '16.24', data });
  const champion = { hero_EN_name: 'DA_A', price: '7', jobIds: 'DA_T', raceIds: '', life: '800', crit: '25' };
  const chess = feed([champion]);
  const traitMeta = { apiName: trait.id, set: 19, breakpoints: [0], colors: [1], effects: ['Placeholder'] };
  Object.assign(files, {
    'chess.js': chess,
    'job.js': feed([{ characterid: 'DA_T', job_color_list: '2:1,4:3', level: { 2: 'a', 4: 'b' } }]),
    'race.js': feed([{ characterid: 'unused' }]),
    'hex.js': feed({ one: { augments: 'Aug', type: '3' } }),
    'equip.js': feed([{ englishName: 'I', formula: 'B,B' }]),
    'tft-item.json': { data: { i: { id: 'I', name: 'Item' }, b: { id: 'B', name: 'B' } } },
    traits: { traits: [traitMeta] },
  });
  const live = await loadDataDragon(19);
  assert.deepEqual(live.setData[0].champions[0].stats, { hp: 800, critChance: 0.25 });
  assert.deepEqual(live.setData[0].traits[0].effects, [{ minUnits: 2, style: 1 }, { minUnits: 4, style: 5 }]);
  assert.equal(live.setData[0].traits[0].desc, '');
  assert.ok('rarity' in live.items[2] && live.items[2].rarity === 'Prismatic');
  assert.ok('composition' in live.items[0] && live.items[0].composition?.join() === 'B,B');
  traitMeta.breakpoints = [2, 2, 4];
  traitMeta.colors = [1, 1, 5];
  assert.equal((await loadDataDragon(19)).setData[0].traits[0].effects.length, 3);
  for (const change of [{ version: '16.23' }, { season: '2026.S18' }, { data: [champion, champion] },
    { data: [{ ...champion, price: '9' }] }]) {
    files['chess.js'] = { ...chess, ...change };
    await assert.rejects(loadDataDragon(19), /Missing Set 19 metadata/);
  }
});

test('DA components cannot complete builds and artifacts are recognized', () => {
  assert.equal(completedBuild(['A', 'B', 'DA_Component_BFSword']), null);
  assert.ok(isArtifactItem('DA_Artifact_AegisOfDawn'));
});
