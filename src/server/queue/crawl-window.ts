import { one } from '@/lib/db';

export function workerSet(): number | undefined {
  if (!process.env.SET_NUMBER && process.env.CRAWL_REQUIRE_CALENDAR !== 'true') return;
  const set = Number(process.env.SET_NUMBER);
  if (!Number.isSafeInteger(set) || set < 1) throw new Error('Invalid SET_NUMBER');
  return set;
}

export async function crawlWindow() {
  const set = workerSet();
  if (process.env.CRAWL_REQUIRE_CALENDAR !== 'true') return { set, since: undefined };
  const row = await one<{ released_at: Date }>(
    'SELECT released_at FROM patches WHERE set_number = $1 AND is_current AND released_at <= now()',
    [set],
  );
  if (!row) throw new Error('No current patch boundary for Set ' + set + '. Check patch:open.');
  return { set, since: row.released_at.getTime() };
}

export function inWindow(info: { tft_set_number: number; game_datetime: number },
  scope: { set?: number; since?: number }) {
  return (scope.set === undefined || info.tft_set_number === scope.set) &&
    (scope.since === undefined || (Number.isFinite(info.game_datetime) && info.game_datetime >= scope.since));
}
