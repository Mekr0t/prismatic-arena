import test from 'node:test';
import assert from 'node:assert/strict';
import { lookup, thresholds, unitStats } from '../../scripts/tencent';

test('Tencent aliases are scoped to set 19 and direct IDs take precedence', () => {
  const row = { price: '4' };
  const rows = new Map([['DA_Ahri19', row]]);
  assert.equal(lookup(rows, 19, 'DA_19_Ahri'), row);
  assert.equal(lookup(rows, 20, 'DA_19_Ahri'), undefined);
  rows.set('DA_19_Ahri', { price: '5' });
  assert.equal(lookup(rows, 19, 'DA_19_Ahri')?.price, '5');
});

test('partial stats preserve legitimate zeros and report conflicting defenses', () => {
  const sources: Record<string, string> = {}, warnings: string[] = [];
  const stats = unitStats('A', { armor: '65', life: '0', attack: '0', crit_damage: '140', magic: '', startMagic: '0' },
    { ar: 60, as: 0.6, mana: 50 }, sources, warnings);
  assert.deepEqual(stats, { armor: 60, attackSpeed: 0.6, attackDamage: 0, critMultiplier: 1.4, mana: 50, initialMana: 0 });
  assert.equal(warnings.length, 1);
  assert.equal(sources['A.hp'], 'missing');
  assert.equal(sources['A.armor'], 'academy');
});

test('Tencent trait thresholds require consistent levels and known colors', () => {
  const level = { 2: 'a', 3: 'b' };
  for (const race_color_list of ['2:1', '2:1,4:3', '2:1,3:9', '3:1,2:1'])
    assert.equal(thresholds({ race_color_list, level }), undefined);
  assert.deepEqual(thresholds({ race_color_list: '2:2,3:4', level }), { breakpoints: [2, 3], colors: [3, 6] });
});
