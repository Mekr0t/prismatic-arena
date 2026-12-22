import { RANKED_TFT_QUEUE_ID } from '@/config/queue-ids';
import { TIER_ORDER } from '@/config/rank-buckets';
import { isPlatform } from '@/config/regions';
import { query } from '@/lib/db';
import { getCrawlSettings } from '@/server/crawl-settings';
import { Priority, riot, RiotApiError, routeForPlatform } from '@/lib/riot';
import { workerSet } from '../crawl-window';
import type { JobContext } from '../job-tracking';

interface Candidate {
  puuid: string;
  platform: string;
  patch_id: number;
}

// This stage only enriches existing boards. It never requests match histories
// or changes the seed's rank_bucket or last_crawled_at.
export async function runRankResolve(ctx: JobContext) {
  const { platforms } = await getCrawlSettings();
  const candidates = await query<Candidate>(
    `SELECT mp.puuid, m.patch_id, lower(m.region) AS platform
       FROM patches p
       JOIN matches m ON m.patch_id = p.id AND m.set_number = p.set_number
       JOIN match_participants mp USING (match_id)
       LEFT JOIN accounts a ON a.puuid = mp.puuid
      WHERE p.is_current AND ($1::int IS NULL OR p.set_number = $1)
        AND m.queue_id = $2 AND m.player_count = 8 AND lower(m.region) = ANY($3::text[])
        AND mp.tier IS NULL AND mp.puuid <> 'BOT' AND a.tier IS NULL
        AND (a.tier_checked_at IS NULL OR a.tier_checked_at < now() - interval '24 hours')
      GROUP BY mp.puuid, m.patch_id, lower(m.region)
      ORDER BY count(*) DESC, max(m.game_datetime) DESC, mp.puuid
      LIMIT 25`,
    [workerSet() ?? null, RANKED_TFT_QUEUE_ID, platforms],
  );
  let boards = 0;
  let resolved = 0;
  for (const { puuid, platform, patch_id } of candidates) {
    if (!isPlatform(platform)) continue;
    let tier: string | null = null;
    try {
      const entries = await riot.league.byPuuid(platform, puuid, Priority.BACKGROUND);
      tier = entries.find(e => e.queueType === 'RANKED_TFT')?.tier?.toUpperCase() ?? null;
      if (tier && !TIER_ORDER.some(t => t === tier)) throw new Error('Unexpected TFT tier');
    } catch (error) {
      // Cache empty and malformed IDs for a day. Never mark an outage as unranked.
      if (!(error instanceof RiotApiError && error.status === 400)) throw error;
    }
    // Recheck the patch after the network round trip. A concurrent ladder
    // refresh wins. Stamp only missing tiers, atomically with the account.
    const [result] = await query<{ n: number }>(
      `WITH resolved AS (
         INSERT INTO accounts (puuid, routing, tier, tier_checked_at)
         SELECT $1, $2, $3, now() FROM patches WHERE id = $4 AND is_current
         ON CONFLICT (puuid) DO UPDATE SET tier = EXCLUDED.tier, tier_checked_at = now()
         WHERE accounts.tier IS NULL
         RETURNING puuid, tier
       ), stamped AS (
         UPDATE match_participants mp SET tier = r.tier
           FROM matches m, resolved r
          WHERE m.match_id = mp.match_id AND m.patch_id = $4 AND lower(m.region) = $5
            AND m.queue_id = $6 AND m.player_count = 8
            AND mp.puuid = r.puuid AND mp.tier IS NULL AND r.tier IS NOT NULL
         RETURNING mp.id
       ) SELECT count(*)::int AS n FROM stamped`,
      [puuid, routeForPlatform(platform), tier, patch_id, platform, RANKED_TFT_QUEUE_ID],
    );
    if (result.n) resolved++;
    boards += result.n;
    ctx.setItems(boards);
  }
  console.log('[rank-resolve] checked', candidates.length, 'resolved', resolved, 'boards', boards);
  return { checked: candidates.length, resolved, boards };
}
