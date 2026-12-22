// Tencent publishes JSON despite the .js extension. Never evaluate these files.
type Row = Record<string, unknown>;
const keys = { chess: 'hero_EN_name', race: 'characterid', job: 'characterid', equip: 'englishName', hex: 'augments' };
type Kind = keyof typeof keys;

export async function fetchTencent(set: number, version: string, raw: Row, warnings: string[]) {
  const feeds = {} as Record<Kind, Map<string, Row>>;
  await Promise.all((Object.keys(keys) as Kind[]).map(async kind => {
    const url = 'https://game.gtimg.cn/images/lol/act/img/tft/js/' + kind + '.js';
    feeds[kind] = new Map();
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const file = await response.json();
      if (typeof file.season !== 'string' || !file.season.endsWith('.S' + set) ||
          file.version !== version.split('.').slice(0, 2).join('.') ||
          !file.data || typeof file.data !== 'object' || Array.isArray(file.data) === (kind === 'hex'))
        throw new Error('unexpected season, patch or format');
      const rows = new Map<string, Row>();
      for (const row of Object.values<Row>(file.data)) {
        const id = row[keys[kind]];
        if (typeof id !== 'string' || !id || rows.has(id)) throw new Error('missing or duplicate ID');
        rows.set(id, row);
      }
      if (!rows.size) throw new Error('empty export');
      feeds[kind] = rows;
      raw['tencent-' + kind] = file;
    } catch (error) {
      warnings.push('Tencent ' + kind + ' unavailable: ' + (error as Error).message);
    }
  }));
  return feeds;
}

const aliases19: Record<string, string> = {
  DA_19_Ahri: 'DA_Ahri19',
  DA_Seraphine19_Indie: 'DA_SeraphineIndie19',
  TFT_Emblem_CHANGEME: 'DA_Prodigy19_Emblem',
};
export function lookup(rows: Map<string, Row>, set: number, id: string) {
  return rows.get(id) ?? (set === 19 ? rows.get(aliases19[id]) : undefined);
}

export function splitIds(value: unknown) {
  return typeof value === 'string' ? value.split(',').map(s => s.trim()).filter(Boolean) : [];
}

export function thresholds(row?: Row) {
  const styles: Record<number, number> = { 1: 1, 2: 3, 3: 5, 4: 6, 5: 4 };
  const pairs = splitIds(row?.race_color_list || row?.job_color_list);
  if (!pairs.length || !row?.level || typeof row.level !== 'object') return;
  const breakpoints: number[] = [], colors: number[] = [];
  for (const pair of pairs) {
    if (!/^[1-9]\d*:[1-5]$/.test(pair)) return;
    const [n, color] = pair.split(':').map(Number);
    if (n <= (breakpoints.at(-1) ?? 0) || !Object.hasOwn(row.level, n)) return;
    breakpoints.push(n);
    colors.push(styles[color]);
  }
  if (Object.keys(row.level).length === pairs.length) return { breakpoints, colors };
}

const fields = [
  ['hp', 'life', 'hp'], ['attackDamage', 'attack', 'ad'], ['armor', 'armor', 'ar'],
  ['magicResist', 'spellBlock', 'mr'], ['attackSpeed', 'attackSpeed', 'as'], ['range', 'attackRange', 'range'],
  ['mana', 'magic', 'mana'], ['initialMana', 'startMagic', 'manaStart'], ['critChance', 'crit'], ['critMultiplier', 'crit_damage'],
] as const;

export function unitStats(id: string, row: Row | undefined, academy: Record<string, number> | undefined,
  sources: Record<string, string>, warnings: string[]) {
  const stats: Record<string, number> = {};
  for (const [key, field, fallback] of fields) {
    const value = row?.[field];
    const n = typeof value === 'number' || (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value))
      ? Number(value) / (key.startsWith('crit') ? 100 : 1) : NaN;
    const alt = fallback && academy?.[fallback];
    const path = id + '.' + key;
    const allowsZero = key === 'mana' || key === 'initialMana' || key === 'attackDamage';
    const valid = Number.isFinite(n) && (n > 0 || (n === 0 && allowsZero));
    if (alt != null && Number.isFinite(alt) && (alt > 0 || (alt === 0 && allowsZero)) && (!valid || n !== alt)) {
      if (valid) warnings.push(path + ' Tencent=' + n + ' Academy=' + alt + ', keeping Academy');
      stats[key] = alt;
      sources[path] = 'academy';
    } else if (valid) {
      stats[key] = n;
      sources[path] = 'tencent';
    } else sources[path] = 'missing';
  }
  return stats;
}
