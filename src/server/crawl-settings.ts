import { CRAWL } from '@/config/crawl';
import { TIER_ORDER } from '@/config/rank-buckets';
import { PLATFORMS } from '@/config/regions';
import { query } from '@/lib/db';
import { SCHEDULE } from '@/server/queue/worker-health';

// The crawler's scope and limits: .env supplies the default, a row in
// crawl_settings overrides it. Jobs read this once as they start, never from a
// process-wide cache, so a save in the panel reaches a running worker without a
// restart and no job changes scope halfway through.
//
// No import from the admin guard or the queue producers: the worker loads this
// module, and the producers load it in turn.

export interface CrawlSettings {
  platforms: string[];
  tiers: string[];
  maxPuuidsPerRun: number;
  matchIdsPerPuuid: number;
  maxMatchFetchesPerPass: number;
  exploreUnknownPerPass: number;
  recrawlHours: number;
  maxWaiting: number;
  crawlMin: number;
  rankMin: number;
  pipelineMin: number;
}

export type SettingKey = keyof CrawlSettings;
export type NumberSettingKey = Exclude<SettingKey, 'platforms' | 'tiers'>;
export type SettingSource = 'admin' | 'env';

/** What the panel accepts. They bound typing mistakes, not Riot's quota; a
 *  value .env already holds outside them keeps working. */
export const NUMBER_RANGES: Record<NumberSettingKey, { min: number; max: number }> = {
  maxPuuidsPerRun: { min: 1, max: 1000 },
  matchIdsPerPuuid: { min: 1, max: 100 },
  maxMatchFetchesPerPass: { min: 1, max: 10_000 },
  exploreUnknownPerPass: { min: 0, max: 1000 },
  recrawlHours: { min: 1, max: 720 },
  maxWaiting: { min: 0, max: 10_000 },
  crawlMin: { min: 1, max: 1440 },
  rankMin: { min: 1, max: 1440 },
  pipelineMin: { min: 5, max: 1440 },
};

export const RANK_OPTIONS: string[] = [
  'all',
  ...[...TIER_ORDER].reverse().map((t) => t.toLowerCase()),
  'unranked',
];

export const SETTING_KEYS: SettingKey[] = [
  'platforms',
  'tiers',
  ...(Object.keys(NUMBER_RANGES) as NumberSettingKey[]),
];

export function isSettingKey(key: string): key is SettingKey {
  return (SETTING_KEYS as string[]).includes(key);
}

export function envDefaults(): CrawlSettings {
  return {
    platforms: [...CRAWL.platforms],
    tiers: [...CRAWL.tiers],
    maxPuuidsPerRun: CRAWL.maxPuuidsPerRun,
    matchIdsPerPuuid: CRAWL.matchIdsPerPuuid,
    maxMatchFetchesPerPass: CRAWL.maxMatchFetchesPerPass,
    exploreUnknownPerPass: CRAWL.exploreUnknownPerPass,
    recrawlHours: CRAWL.recrawlHours,
    maxWaiting: CRAWL.maxWaiting,
    crawlMin: SCHEDULE.crawlMin,
    rankMin: SCHEDULE.rankMin,
    pipelineMin: SCHEDULE.pipelineMin,
  };
}

export type Parsed = { ok: true; value: string[] | number } | { ok: false; error: string };

function tokens(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || !raw.every((v) => typeof v === 'string')) return null;
  return [...new Set((raw as string[]).map((v) => v.trim().toLowerCase()).filter(Boolean))];
}

function integer(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isInteger(raw) ? raw : null;
  // Number('') is 0, so an emptied input would otherwise save as zero.
  return typeof raw === 'string' && /^\s*\d+\s*$/.test(raw) ? Number(raw) : null;
}

/** Validate one value, from the form or from a stored row, into its canonical shape. */
export function parseSetting(key: SettingKey, raw: unknown): Parsed {
  if (key === 'platforms') {
    const list = tokens(raw);
    if (!list?.length) return { ok: false, error: 'Regions: pick at least one.' };
    const unknown = list.filter((p) => !(PLATFORMS as string[]).includes(p));
    if (unknown.length) return { ok: false, error: `Regions: unknown ${unknown.join(', ')}.` };
    return { ok: true, value: PLATFORMS.filter((p) => list.includes(p)) };
  }
  if (key === 'tiers') {
    const list = tokens(raw);
    if (!list?.length) return { ok: false, error: 'Ranks: pick at least one.' };
    const unknown = list.filter((t) => !RANK_OPTIONS.includes(t));
    if (unknown.length) return { ok: false, error: `Ranks: unknown ${unknown.join(', ')}.` };
    if (list.includes('all') && list.length > 1) {
      return { ok: false, error: 'Ranks: "all" cannot be combined with other ranks.' };
    }
    return { ok: true, value: RANK_OPTIONS.filter((t) => list.includes(t)) };
  }
  const { min, max } = NUMBER_RANGES[key];
  const n = integer(raw);
  if (n === null || n < min || n > max) {
    return { ok: false, error: `${key}: enter a whole number from ${min} to ${max}.` };
  }
  return { ok: true, value: n };
}

/** Scope lists are sets: order and case are how .env was typed, not a difference. */
function matchesDefault(raw: unknown, fallback: string[] | number): boolean {
  if (typeof fallback === 'number') return integer(raw) === fallback;
  const a = tokens(raw);
  const b = tokens(fallback)!;
  return a !== null && a.length > 0 && a.length === b.length && b.every((t) => a.includes(t));
}

export function mergeSettings(
  defaults: CrawlSettings,
  rows: readonly { key: string; value: unknown }[],
  warn: (message: string) => void = console.warn,
): { values: CrawlSettings; sources: Record<SettingKey, SettingSource> } {
  const values: Record<string, unknown> = { ...defaults };
  const sources = Object.fromEntries(SETTING_KEYS.map((k) => [k, 'env'])) as Record<SettingKey, SettingSource>;
  for (const { key, value } of rows) {
    if (!isSettingKey(key)) {
      warn(`[crawl-settings] ignoring unknown stored setting "${key}"`);
      continue;
    }
    const parsed = parseSetting(key, value);
    if (!parsed.ok) {
      // A row edited by hand must not stop every job; .env still works.
      warn(`[crawl-settings] ignoring stored ${key}, using .env: ${parsed.error}`);
      continue;
    }
    values[key] = parsed.value;
    sources[key] = 'admin';
  }
  return { values: values as unknown as CrawlSettings, sources };
}

export interface SavePlan {
  upsert: Partial<CrawlSettings>;
  /** Fields that equal the default again, so they follow .env from now on. */
  remove: SettingKey[];
  errors: string[];
}

export function planSave(input: Partial<Record<SettingKey, unknown>>, defaults: CrawlSettings): SavePlan {
  const upsert: Record<string, unknown> = {};
  const remove: SettingKey[] = [];
  const errors: string[] = [];
  for (const key of SETTING_KEYS) {
    const raw = input[key];
    if (raw === undefined) continue;
    // Compared before validating, so an unusual .env value cannot block a save
    // of the other fields.
    if (matchesDefault(raw, defaults[key])) {
      remove.push(key);
      continue;
    }
    const parsed = parseSetting(key, raw);
    if (parsed.ok) upsert[key] = parsed.value;
    else errors.push(parsed.error);
  }
  return { upsert: upsert as Partial<CrawlSettings>, remove, errors };
}

async function load() {
  const rows = await query<{ key: string; value: unknown }>('SELECT key, value FROM crawl_settings');
  const defaults = envDefaults();
  return { defaults, ...mergeSettings(defaults, rows) };
}

/** Effective values, read fresh. */
export async function getCrawlSettings(): Promise<CrawlSettings> {
  return (await load()).values;
}

export type CrawlSettingsView = {
  [K in SettingKey]: { value: CrawlSettings[K]; default: CrawlSettings[K]; source: SettingSource };
};

export async function getCrawlSettingsView(): Promise<CrawlSettingsView> {
  const { defaults, values, sources } = await load();
  return Object.fromEntries(
    SETTING_KEYS.map((k) => [k, { value: values[k], default: defaults[k], source: sources[k] }]),
  ) as unknown as CrawlSettingsView;
}

export class CrawlSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CrawlSettingsError';
  }
}

/** All or nothing: any invalid field rejects the whole submission. */
export async function saveCrawlSettings(input: Partial<Record<SettingKey, unknown>>): Promise<void> {
  const { upsert, remove, errors } = planSave(input, envDefaults());
  if (errors.length) throw new CrawlSettingsError(errors.join(' '));
  // One statement, so no job can read half of a save.
  await query(
    `WITH removed AS (DELETE FROM crawl_settings WHERE key = ANY($1::text[]))
     INSERT INTO crawl_settings (key, value)
     SELECT key, value FROM jsonb_each($2::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [remove, JSON.stringify(upsert)],
  );
}

export async function resetCrawlSetting(key: string): Promise<void> {
  if (!isSettingKey(key)) throw new CrawlSettingsError(`Unknown setting "${key}".`);
  await query('DELETE FROM crawl_settings WHERE key = $1', [key]);
}
