import { riot, Priority, routeForPlatform, RiotApiError } from '@/lib/riot';
import { isRetryableStatus } from '@/lib/riot/types';
import type { Platform } from '@/config/regions';
import { query } from '@/lib/db';
import { persistMatch } from '@/server/match-persist';
import type { RankBucket } from '@/config/rank-buckets';
import type { JobContext } from '../job-tracking';
import { crawlWindow, inWindow } from '../crawl-window';

// Stage 2 (consumer). Processes one PUUID's batch of match IDs: an existence
// check skips the Riot call for matches already stored (the real dedup boundary),
// then persistMatch idempotently stores new ones. items_done = matches stored.
//
// It also REGISTERS every player seen in these matches as an uncrawled crawl
// candidate (accounts, ON CONFLICT DO NOTHING). That feedback is what expands the
// frontier: the ~7 other players in each lobby become future seeds for the
// ladder-crawl drain. The seed itself is marked crawled by ladder-crawl at enqueue.

/**
 * Thrown when EVERY id in a batch failed. `retryable` separates the two causes
 * that need opposite handling downstream:
 *
 *   retryable  — an outage, a rate limit, or an expired key. Says nothing about
 *                this player, so the batch is worth another attempt and the
 *                account must NOT stay burned for the re-crawl window.
 *   permanent  — a malformed or deleted id. Retrying re-spends the budget on a
 *                request that will fail identically every time.
 *
 * The same distinction ladder-crawl already draws for its tier lookups; it was
 * simply never available on this side, so an expired-key window burned apex
 * accounts for 12 h having fetched nothing.
 */
export class MatchFetchError extends Error {
  constructor(
    message: string,
    public readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'MatchFetchError';
  }
}

export interface MatchFetchJob {
  platform: string;
  puuid: string;
  matchIds: string[];
  since?: number;
  // Rank bucket this batch was crawled from, resolved by ladder-crawl's rank
  // gate and written per board by persistMatch (R1).
  bucket: RankBucket;
}

export async function runMatchFetch(data: MatchFetchJob, ctx: JobContext): Promise<void> {
  const route = routeForPlatform(data.platform as Platform);
  let stored = 0;
  let skipped = 0;
  let metaOnly = 0; // non-ranked: matches row written, boards deliberately not

  const discovered = new Map<string, string>();

  // One match id must not sink the batch. The client already retries transport
  // failures, so anything still throwing here is either persistent (a bad id, a
  // sustained network outage) or an expired key — none of which is a reason to
  // discard the other 20-odd ids in this job. Cached IDs are not API successes.
  const errors: string[] = [];
  // Tracked alongside the messages so the all-failed throw can say WHY, rather
  // than leaving the caller to parse it back out of the text.
  let retryableFailures = 0;

  const scope = await crawlWindow();
  // Batches queued before a patch change carry IDs from the old window.
  const refresh = scope.since !== undefined && scope.since !== data.since;
  const ids = [...new Set(refresh ? await riot.match.idsByPuuid(route, data.puuid,
    { count: data.matchIds.length, startTime: Math.floor(scope.since! / 1000) }, Priority.BATCH) : data.matchIds)];
  const known = new Set((await query<{ match_id: string }>(
    'SELECT match_id FROM matches WHERE match_id = ANY($1::text[])', [ids],
  )).map(row => row.match_id));
  let fetched = 0;
  for (const matchId of ids) {
    try {
      // Dedup boundary: a match we already have skips the Riot fetch outright.
      // Other consumers may have stored a match while we waited on Riot.
      if (known.has(matchId) || (fetched > 0 && (await query(
        'SELECT 1 FROM matches WHERE match_id = $1', [matchId],
      )).length > 0)) {
        skipped += 1;
        continue;
      }

      fetched++;
      const match = await riot.match.byId(route, matchId, Priority.BATCH);
      if (!match) continue;
      if (!inWindow(match.info, scope) ||
          (scope.since !== undefined && !inWindow(match.info, await crawlWindow()))) {
        skipped++;
        continue;
      }

      // The seed player's tier buckets every board in the match (TFT lobbies are
      // rank-homogeneous). This is what finally makes rank_bucket real instead
      // of the 0009 column default.
      const outcome = await persistMatch(match, data.bucket); // idempotent — re-checks existence
      if (outcome === 'meta-only') metaOnly += 1;
      // AI-filled lobbies report bot participants with the literal puuid "BOT" —
      // not a real account, and Riot 400s any match/league call made with it.
      for (const p of match.info.participants) {
        if (p.puuid !== 'BOT' && !discovered.has(p.puuid))
          discovered.set(p.puuid, match.metadata.match_id.split('_')[0].toLowerCase());
      }
      stored += 1;
      ctx.setItems(stored);
    } catch (err) {
      const status = err instanceof RiotApiError ? err.status : 0;
      if (isRetryableStatus(status)) retryableFailures += 1;
      errors.push(`${matchId}: ${(err as Error).message}`);
      console.warn(`[match-fetch] skipping ${matchId}: ${(err as Error).message}`);
    }
  }

  // Expand the frontier: every player seen here becomes an uncrawled candidate.
  // Only reactivate an old identity when Riot actually returned it for this set.
  if (discovered.size > 0) {
    await query(
      `INSERT INTO accounts (puuid, routing, crawl_set, crawl_platform)
       SELECT id, $2, $3, platform FROM unnest($1::text[], $4::text[]) AS v(id, platform)
       ORDER BY id
       ON CONFLICT (puuid) DO UPDATE
         SET crawl_set = EXCLUDED.crawl_set, crawl_platform = EXCLUDED.crawl_platform,
             routing = EXCLUDED.routing
       WHERE EXCLUDED.crawl_set IS NOT NULL AND accounts.crawl_set IS DISTINCT FROM EXCLUDED.crawl_set`,
      [[...discovered.keys()], route, scope.set ?? null, [...discovered.values()]],
    );
  }

  console.log(
    `[match-fetch] ${data.puuid}: stored=${stored} (meta-only=${metaOnly}) ` +
      `skipped=${skipped} failed=${errors.length} ` +
      `total=${ids.length} discovered=${discovered.size}`,
  );

  // Everything failed — that's an outage or a dead key, not a batch of bad ids.
  // Throw so BullMQ retries and ingestion_jobs records it, instead of reporting
  // a successful pass that stored nothing.
  if (errors.length > 0 && stored === 0) {
    throw new MatchFetchError(
      `all ${errors.length} match fetches failed — first: ${errors[0]}`,
      retryableFailures > 0,
    );
  }
}
