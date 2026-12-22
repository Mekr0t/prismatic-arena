import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fetchTencent, lookup, splitIds, thresholds, unitStats } from './tencent';
import { resolveCurves } from './curve-values';

// Riot owns IDs, names, prices and artwork. Join supplementary game facts
// by ID. Never substitute an older set on a partial fetch.
const host = 'https://ddragon.leagueoflegends.com';

interface Supplement {
  apiName: string;
  name?: string;
  type?: string;
  trait?: string;
  set: number;
  traitContributions?: Record<string, number>;
  breakpoints?: number[];
  colors?: number[];
  composition?: string[];
  role?: string;
  tier?: number;
  abilityName?: string;
  ability?: string;
  description?: string;
  effects?: string[];
  stats?: Record<string, number>;
}

async function supplement(kind: string, set: number, cache: string | undefined, raw: Record<string, unknown>, warnings: string[]) {
  let file;
  try {
    file = await json('https://tftacademy.com/api/assets/' + kind + '?set=' + set);
  } catch (error) {
    if (!cache) throw error;
    const saved = await readFile(cache + '/academy-' + kind + '.json', 'utf8').catch(() => null);
    if (!saved) throw error;
    file = JSON.parse(saved);
    warnings.push('Using cached Academy ' + kind + ' for this patch');
  }
  raw['academy-' + kind] = structuredClone(file);
  const rows: Supplement[] = file[kind];
  if (!Array.isArray(rows) || !rows.length || rows.some(r => r.set !== set || !r.apiName))
    throw new Error('Invalid TFT Academy export: ' + kind);
  return new Map(rows.map(r => [r.apiName, r]));
}

interface Entry {
  id: string;
  name: string;
  cost?: number;
  description?: string;
  image?: { full?: string; icon?: string; group: string };
}

async function json(url: string) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

export async function loadDataDragon(set: number, archive = false) {
  const version = process.env.TFT_DDRAGON_VERSION ?? (await json(host + '/api/versions.json'))[0];
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid Data Dragon version');
  console.log('Riot TFT Data Dragon CDN', version);
  const cache = archive ? '.tft-data/' + set + '/' + version : undefined;
  const raw: Record<string, unknown> = {};
  const warnings: string[] = [];
  const sources: Record<string, string> = {};
  const [[champs, synergies, equipment, augments], [units, traits, items, tiers], cn] = await Promise.all([
    Promise.all(['champion', 'trait', 'item', 'augments'].map(async kind => {
      const file = await json(`${host}/cdn/${version}/data/en_US/tft-${kind}.json`);
      raw['riot-' + kind] = file;
      const rows = Object.values<Entry>(file.data);
      if (!rows.length || rows.some(r => !r.id || !r.name) || new Set(rows.map(r => r.id)).size !== rows.length)
        throw new Error('Invalid TFT export: ' + kind);
      return rows;
    })),
    Promise.all(['champions', 'traits', 'items', 'augments'].map(kind => supplement(kind, set, cache, raw, warnings))),
    fetchTencent(set, version, raw, warnings),
  ]);
  const ids = new Set(synergies.map(t => t.id));
  const roster = champs.map(c => {
    const meta = units.get(c.id);
    let row = lookup(cn.chess, set, c.id);
    if (row && Number(row.price) !== c.cost) {
      warnings.push(c.id + ' price mismatch, ignoring Tencent row');
      row = undefined;
    }
    const fallback = Object.keys(meta?.traitContributions ?? {});
    const members = [...new Set([...splitIds(row?.raceIds), ...splitIds(row?.jobIds)])];
    const valid = members.length && members.every(id => ids.has(id)) && fallback.every(id => !ids.has(id) || members.includes(id));
    if (members.length && !valid) warnings.push(c.id + ' inconsistent membership');
    sources[c.id + '.traits'] = valid ? 'tencent' : 'academy';
    // Keep established display order if both sources agree.
    const traits = valid && members.length === fallback.length
      ? members.sort((a, b) => fallback.indexOf(a) - fallback.indexOf(b)) : valid ? members : fallback;
    if (!traits.length || !Number.isInteger(c.cost) || (c.cost ?? 0) <= 0 || traits.some(t => !ids.has(t)))
      throw new Error('Missing Set ' + set + ' metadata for ' + c.id);
    return { c, meta, traits, stats: unitStats(c.id, row, meta?.stats, sources, warnings) };
  });
  function rarity(a: Entry) {
    let tier = tiers.get(a.id)?.tier;
    // Renamed IDs (e.g. VIPAccess vs BlindBox). Only borrow the tier if
    // every same-name variant agrees, never change the underlying Riot ID.
    if (!tier) {
      const candidates = new Set([...tiers.values()].filter(t => t.name === a.name).map(t => t.tier));
      if (candidates.size === 1) tier = [...candidates][0];
    }
    const n = Number(cn.hex.get(a.id)?.type);
    if ([1, 2, 3].includes(n)) {
      if (tier && n !== tier) warnings.push(a.id + ' tier mismatch');
      tier = n;
      sources[a.id + '.tier'] = 'tencent';
    } else sources[a.id + '.tier'] = tier ? 'academy' : 'missing';
    return ['Silver', 'Gold', 'Prismatic'][(tier ?? 0) - 1];
  }
  // Match-v1 can ship an emblem before Data Dragon's item list does.
  // Use its own trait's icon until the official item entry is published.
  for (const trait of synergies) {
    const id = trait.id + '_Emblem';
    if (equipment.some(i => i.id === id || lookup(cn.equip, set, i.id)?.englishName === id)) continue;
    const row = cn.equip.get(id);
    const extra = items.get(id);
    if (row && (row.raceId === trait.id || row.jobId === trait.id)) sources[id + '.emblem'] = 'tencent';
    else if (extra?.type === 'emblems' && extra.trait === trait.id) sources[id + '.emblem'] = 'academy';
    else continue;
    equipment.push({ id, name: trait.name + ' Emblem', image: trait.image });
    console.warn('[data:load] supplementary emblem', id);
  }
  const itemIds = new Set(equipment.map(i => i.id));
  function recipe(id: string) {
    const parts = splitIds(lookup(cn.equip, set, id)?.formula);
    if (parts.length === 2 && parts.every(p => p !== id && itemIds.has(p))) {
      sources[id + '.recipe'] = 'tencent';
      return parts;
    }
    if (parts.length) warnings.push(id + ' invalid formula');
    const fallback = items.get(id)?.composition;
    if (fallback?.length) sources[id + '.recipe'] = 'academy';
    return fallback;
  }
  for (const t of synergies) {
    let meta = traits.get(t.id);
    const cnTrait = thresholds(cn.race.get(t.id) ?? cn.job.get(t.id));
    const steps = meta?.breakpoints ?? [];
    const repeated = new Set(steps).size !== steps.length;
    const placeholder = steps.includes(0);
    if (cnTrait && !repeated) {
      meta ??= { apiName: t.id, set };
      if (steps.join() !== cnTrait.breakpoints.join()) {
        if (steps.length && !placeholder) warnings.push(t.id + ' thresholds changed, skipping unmatched effects');
        meta.effects = [];
      }
      Object.assign(meta, cnTrait);
      traits.set(t.id, meta);
      sources[t.id + '.thresholds'] = 'tencent';
    } else sources[t.id + '.thresholds'] = placeholder ? 'none' : 'academy';
    if (!meta?.breakpoints?.length || meta.breakpoints.length !== meta.colors?.length ||
        meta.breakpoints.some((n, i) => !Number.isInteger(n) || n < 0 || !Number.isInteger(meta.colors?.[i])))
      throw new Error('Invalid trait ' + t.id);
    // Some non-combat traits and unfinished entries publish [0] and dummy text.
    if (meta.breakpoints.includes(0)) {
      meta.breakpoints = [];
      meta.effects = [];
    }
  }
  const entry = (r: Entry) => {
    const file = r.image?.icon || r.image?.full;
    return {
      apiName: r.id, name: r.name,
      icon: file ? `${host}/cdn/${version}/img/${r.image!.group}/${file}` : undefined,
      desc: r.description?.replace(/<img\s+id="Icon\.([^"]+)"\s*\/?>/gi, ' $1 '),
    };
  };
  await Promise.all([...synergies, ...equipment].map(async r => {
    const isTrait = ids.has(r.id);
    const meta = (isTrait ? traits : items).get(r.id);
    if (!meta) return;
    try {
      if (await resolveCurves(set, isTrait ? 'traits' : 'items', r, meta))
        sources[r.id + '.curves'] = 'lum';
    } catch (error) {
      warnings.push('keeping previous text for ' + r.id + ': ' + (error as Error).message);
    }
  }));
  const data = {
    setData: [{
      number: set, mutator: 'TFTSet' + set,
      champions: roster.map(({ c, meta, traits, stats }) => ({
        ...entry(c), cost: c.cost, traits, role: meta?.role,
        ability: { name: meta?.abilityName, desc: meta?.ability }, stats,
      })),
      traits: synergies.map(t => {
        const meta = traits.get(t.id)!;
        return {
          ...entry(t), desc: (meta.description ?? '') + (meta.effects ?? []).map(e => '<row>' + e + '</row>').join(''),
          effects: meta.breakpoints!.map((minUnits, i) => ({ minUnits, style: meta.colors![i] })),
        };
      }),
      augments: augments.map(a => a.id),
    }],
    items: [...equipment.map(r => ({
      ...entry(r), desc: r.description ?? items.get(r.id)?.description, composition: recipe(r.id),
    })), ...augments.map(a => ({
      ...entry(a), rarity: rarity(a),
    }))],
  };
  for (const warning of warnings) console.warn('[data:load]', warning);
  const counts: Record<string, number> = {};
  for (const [path, source] of Object.entries(sources)) {
    const key = source + '.' + path.split('.').at(-1);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  console.log('[data:load] source coverage', counts);
  if (cache) {
    await mkdir(cache, { recursive: true });
    await Promise.all(Object.entries(raw).map(([name, file]) =>
      writeFile(cache + '/' + name + '.json', JSON.stringify(file))));
    await writeFile(cache + '/report.json', JSON.stringify({ version, set, counts, warnings, sources, feeds: Object.keys(raw) }, null, 2));
  }
  return data;
}
