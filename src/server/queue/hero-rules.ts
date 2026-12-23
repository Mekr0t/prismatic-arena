import type { PoolClient } from 'pg';

export interface HeroRules {
  champions: ReadonlySet<string>;
  damage: ReadonlySet<string>;
}

// Keep this broader item pool local to hero inference. An artifact on a
// regular tank should not change the generic carry agreement in merge.
const standard = new Set([
  'AdaptiveHelm', 'ArchangelsStaff', 'Bloodthirster', 'BlueBuff',
  'Deathblade', 'EdgeOfNight', 'GiantSlayer', 'GuinsoosRageblade',
  'HandOfJustice', 'HextechGunblade', 'InfinityEdge', 'KrakensFury',
  'JeweledGauntlet', 'LastWhisper', 'Morellonomicon', 'NashorsTooth',
  'Quicksilver', 'RabadonsDeathcap', 'RedBuff', 'SpearOfShojin',
  'SteraksGage', 'StrikersFlail', 'TitansResolve', 'VoidStaff',
].map(name => 'DA_' + name));

export function set19HeroRules(augmentIds: string[], itemIds: string[], costs: ReadonlyMap<string, number>): HeroRules {
  const champions = new Set<string>();
  for (const id of augmentIds) {
    if (!id.endsWith('_HeroAugment')) continue;
    const unit = id.slice(0, -'_HeroAugment'.length);
    if (costs.get(unit) === 1 || costs.get(unit) === 2) champions.add(unit);
  }
  const damage = new Set(standard);
  for (const id of itemIds) {
    if (/^DA_(?:Item_)?Artifact_/.test(id) || standard.has(id.replace(/_?Radiant$/, ''))) damage.add(id);
  }
  return { champions, damage };
}

// Read the loader's catalog once per run so a refresh needs no worker restart.
export async function loadSet19HeroRules(client: PoolClient): Promise<HeroRules> {
  const { rows } = await client.query<{ augment_id: string; character_id: string; cost: number }>(
    `SELECT a.augment_id, u.character_id, u.cost
       FROM augments a JOIN units u ON u.set_number = a.set_number
        AND a.augment_id = u.character_id || '_HeroAugment'
      WHERE a.set_number = 19`,
  );
  const items = await client.query<{ item_id: string }>('SELECT item_id FROM items WHERE set_number = 19');
  return set19HeroRules(rows.map(r => r.augment_id), items.rows.map(r => r.item_id),
    new Map(rows.map(r => [r.character_id, r.cost])));
}
