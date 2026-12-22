import type { PoolClient } from 'pg';
import { pool, query } from '@/lib/db';
import { AdminInputError } from './admin-action';
import {
  PATCH_RE,
  UNVERSIONED_LABEL,
  comparePatch,
  parsePatch,
  patchFromVersion,
  placeholderPatch,
} from './patch';
import { workerSet } from './queue/crawl-window';

// Declaring patch boundaries, shared by the admin panel and `npm run patch:open`.
//
// TFT payloads carry no usable version, so a boundary is a fact someone states
// (patches.released_at) and every stored match of the set is re-resolved against
// the resulting calendar. Re-resolving the whole set, not just the matches past
// the new boundary, is what makes moving a boundary LATER work.

export interface BoundaryInput {
  patch: string;
  /** Default: the patch's major number (18.1 → 18). */
  setNumber?: number | null;
  at: Date;
}

export interface CalendarEntry {
  patch: string;
  releasedAt: Date;
}

export interface DeclaredPatch extends CalendarEntry {
  setNumber: number;
}

export interface PatchRow {
  id: number;
  setNumber: number;
  patch: string;
  label: string | null;
  releasedAt: string | null;
  isCurrent: boolean;
  /** Waiting for an elect pass to recount it. */
  needsElect: boolean;
  matches: number;
}

export interface PatchMove {
  from: string | null;
  to: string;
  count: number;
}

export interface BoundaryPreview {
  patch: string;
  setNumber: number;
  at: string;
  exists: boolean;
  oldReleasedAt: string | null;
  moveCount: number;
  moves: PatchMove[];
  currentAfter: { setNumber: number; patch: string };
  warnings: string[];
}

export interface BoundaryResult extends BoundaryPreview {
  moved: number;
  /** Patches flagged for re-election. */
  flagged: string[];
}

/** A `datetime-local` value has no zone and is defined here as UTC; anything
 *  else is left to Date. */
export function utcFromInput(value: string): Date {
  const v = value.trim();
  return new Date(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(v) ? `${v}Z` : v);
}

export function validateBoundary(input: BoundaryInput, now = new Date()): { patch: string; setNumber: number; at: Date } {
  const patch = input.patch.trim().toLowerCase();
  if (!PATCH_RE.test(patch)) {
    throw new AdminInputError(`Expected a patch like 18.1, 18.1a or 18.2 — got ${JSON.stringify(input.patch)}`);
  }
  if (Number.isNaN(input.at.getTime())) throw new AdminInputError('The boundary is not a valid date');
  // A boundary is something that has been observed. A future one would claim the
  // current flag for a patch nobody is playing yet.
  if (input.at.getTime() > now.getTime()) throw new AdminInputError('The boundary is in the future');
  const setNumber = input.setNumber ?? parsePatch(patch)!.major;
  if (!Number.isSafeInteger(setNumber) || setNumber < 1) {
    throw new AdminInputError('The set number must be a positive integer');
  }
  return { patch, setNumber, at: input.at };
}

/**
 * The patch a match of this set belongs to — the same rule resolvePatchId
 * applies on ingest: the latest declared boundary at or before the game, else
 * whatever game_version says, else the set's placeholder.
 */
export function resolveMatchPatch(
  calendar: readonly CalendarEntry[],
  setNumber: number,
  playedAt: Date | null,
  gameVersion: string | null,
): string {
  let hit: CalendarEntry | null = null;
  if (playedAt) {
    for (const e of calendar) {
      if (e.releasedAt <= playedAt && (!hit || e.releasedAt > hit.releasedAt)) hit = e;
    }
  }
  return hit?.patch ?? patchFromVersion(gameVersion ?? '') ?? placeholderPatch(setNumber);
}

/** The current patch is the most recently released declared one, across sets. */
export function chooseCurrent(declared: readonly DeclaredPatch[], now = new Date()): DeclaredPatch | null {
  let best: DeclaredPatch | null = null;
  for (const d of declared) {
    if (d.releasedAt > now) continue;
    const later =
      !best ||
      d.releasedAt > best.releasedAt ||
      (d.releasedAt.getTime() === best.releasedAt.getTime() && d.setNumber > best.setNumber);
    if (later) best = d;
  }
  return best;
}

export async function listPatches(): Promise<PatchRow[]> {
  const rows = await query<{
    id: number; set_number: number; patch: string; label: string | null;
    released_at: Date | null; is_current: boolean; needs_elect: boolean; matches: number;
  }>(
    `SELECT p.id, p.set_number, p.patch, p.label, p.released_at, p.is_current, p.needs_elect,
            COALESCE(c.n, 0)::int AS matches
       FROM patches p
       LEFT JOIN (SELECT patch_id, COUNT(*) AS n FROM matches GROUP BY patch_id) c
         ON c.patch_id = p.id`,
  );
  return rows
    .sort((a, b) => b.set_number - a.set_number || comparePatch(b.patch, a.patch))
    .map((r) => ({
      id: r.id,
      setNumber: r.set_number,
      patch: r.patch,
      label: r.label,
      releasedAt: r.released_at?.toISOString() ?? null,
      isCurrent: r.is_current,
      needsElect: r.needs_elect,
      matches: r.matches,
    }));
}

interface PatchDbRow {
  id: number;
  set_number: number;
  patch: string;
  released_at: Date | null;
}

interface Plan {
  preview: BoundaryPreview;
  rows: PatchDbRow[];
  /** Ascending declared boundaries of the set, as they will be. */
  thresholds: Date[];
  /** (calendar slot, game_version) → target patch, for the groups that move. */
  targets: { slot: number; gameVersion: string; patch: string }[];
}

async function warningsFor(
  client: PoolClient,
  { patch, setNumber, at }: { patch: string; setNumber: number; at: Date },
  setRows: readonly PatchDbRow[],
): Promise<string[]> {
  const warnings: string[] = [];
  const others = setRows.filter((r) => r.patch !== patch);

  const newer = others.filter((r) => comparePatch(r.patch, patch) > 0).map((r) => r.patch);
  if (newer.length > 0) {
    warnings.push(`${newer.sort(comparePatch).join(', ')} already exist(s) and sort(s) after ${patch}.`);
  }

  const outOfOrder = others
    .filter((r) => r.released_at !== null)
    .filter((r) => (comparePatch(r.patch, patch) < 0 ? r.released_at! >= at : r.released_at! <= at));
  for (const r of outOfOrder) {
    warnings.push(
      `Boundary is out of order: ${r.patch} starts at ${r.released_at!.toISOString()}, ` +
        `${comparePatch(r.patch, patch) < 0 ? 'not before' : 'not after'} this one.`,
    );
  }

  const catalog = await client.query(`SELECT 1 FROM units WHERE set_number = $1 LIMIT 1`, [setNumber]);
  if (catalog.rows.length === 0) warnings.push(`No units catalog is loaded for set ${setNumber}.`);

  // An unparseable SET_NUMBER is the worker's startup error, not a reason to
  // block declaring a boundary.
  let configured: number | undefined;
  try {
    configured = workerSet();
  } catch {
    warnings.push('SET_NUMBER is invalid; the worker cannot start with it.');
  }
  if (configured !== undefined && configured !== setNumber) {
    warnings.push(
      `The worker is configured for set ${configured}, not set ${setNumber}. ` +
        `If the current patch moves off set ${configured}, the crawl stops.`,
    );
  }
  return warnings;
}

/** Everything preview and apply agree on. Reads only. */
async function planBoundary(
  client: PoolClient,
  input: { patch: string; setNumber: number; at: Date },
  now: Date,
): Promise<Plan> {
  const { patch, setNumber, at } = input;
  const rows = (
    await client.query<PatchDbRow>(`SELECT id, set_number, patch, released_at FROM patches`)
  ).rows;
  const setRows = rows.filter((r) => r.set_number === setNumber);
  const existing = setRows.find((r) => r.patch === patch);

  const clash = setRows.find((r) => r.patch !== patch && r.released_at?.getTime() === at.getTime());
  if (clash) throw new AdminInputError(`${clash.patch} already starts at exactly that moment`);

  const declared: DeclaredPatch[] = rows
    .filter((r) => r.released_at !== null && !(r.set_number === setNumber && r.patch === patch))
    .map((r) => ({ setNumber: r.set_number, patch: r.patch, releasedAt: r.released_at! }));
  declared.push({ setNumber, patch, releasedAt: at });
  const calendar = declared.filter((d) => d.setNumber === setNumber);
  const thresholds = calendar.map((c) => c.releasedAt).sort((a, b) => a.getTime() - b.getTime());

  // Matches in one calendar slot with one game_version all resolve alike, so the
  // rule runs once per group rather than once per match.
  const groups = await client.query<{
    slot: number | null; game_version: string | null; patch_id: number | null;
    sample: Date | null; n: number;
  }>(
    `SELECT width_bucket(game_datetime, $2::timestamptz[]) AS slot, game_version, patch_id,
            MIN(game_datetime) AS sample, COUNT(*)::int AS n
       FROM matches
      WHERE set_number = $1
      GROUP BY 1, 2, 3`,
    [setNumber, thresholds],
  );

  const byId = new Map(rows.map((r) => [r.id, r]));
  const moves = new Map<string, PatchMove>();
  const targets = new Map<string, Plan['targets'][number]>();
  for (const g of groups.rows) {
    const to = resolveMatchPatch(calendar, setNumber, g.sample, g.game_version);
    const from = g.patch_id === null ? undefined : byId.get(g.patch_id);
    if (from && from.set_number === setNumber && from.patch === to) continue;

    const fromName =
      from === undefined ? null : from.set_number === setNumber ? from.patch : `${from.patch} (set ${from.set_number})`;
    const key = JSON.stringify([fromName, to]);
    const move = moves.get(key) ?? { from: fromName, to, count: 0 };
    move.count += g.n;
    moves.set(key, move);

    const slot = g.slot ?? -1;
    const gameVersion = g.game_version ?? '';
    targets.set(JSON.stringify([slot, gameVersion]), { slot, gameVersion, patch: to });
  }

  const current = chooseCurrent(declared, now)!;
  const list = [...moves.values()].sort((a, b) => b.count - a.count);
  return {
    rows,
    thresholds,
    targets: [...targets.values()],
    preview: {
      patch,
      setNumber,
      at: at.toISOString(),
      exists: existing !== undefined,
      oldReleasedAt: existing?.released_at?.toISOString() ?? null,
      moveCount: list.reduce((sum, m) => sum + m.count, 0),
      moves: list,
      currentAfter: { setNumber: current.setNumber, patch: current.patch },
      warnings: await warningsFor(client, input, setRows),
    },
  };
}

/** What applying this boundary would do. Writes nothing. */
export async function previewBoundary(input: BoundaryInput): Promise<BoundaryPreview> {
  const now = new Date();
  const valid = validateBoundary(input, now);
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    try {
      return (await planBoundary(client, valid, now)).preview;
    } finally {
      await client.query('ROLLBACK');
    }
  } finally {
    client.release();
  }
}

/** The patches row for (set, patch), created if the move is its first sight. */
async function patchId(client: PoolClient, setNumber: number, patch: string): Promise<number> {
  await client.query(
    `INSERT INTO patches (set_number, patch, label) VALUES ($1, $2, $3)
     ON CONFLICT (set_number, patch) DO NOTHING`,
    [setNumber, patch, patch === placeholderPatch(setNumber) ? UNVERSIONED_LABEL : null],
  );
  const row = await client.query<{ id: number }>(
    `SELECT id FROM patches WHERE set_number = $1 AND patch = $2`,
    [setNumber, patch],
  );
  return row.rows[0].id;
}

/** Declare or move a boundary, re-resolve the set's matches and settle the
 *  current flag, all or nothing. */
export async function applyBoundary(input: BoundaryInput): Promise<BoundaryResult> {
  const now = new Date();
  const valid = validateBoundary(input, now);
  const { patch, setNumber, at } = valid;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    try {
      // Two interleaved applies would each resolve against a calendar that is
      // missing the other's boundary.
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('patch-boundary'))`);
      const plan = await planBoundary(client, valid, now);

      // The row may already exist — a match can create it through resolvePatchId
      // before anyone declares the boundary.
      const editedId = (
        await client.query<{ id: number }>(
          `INSERT INTO patches (set_number, patch, released_at) VALUES ($1, $2, $3)
           ON CONFLICT (set_number, patch) DO UPDATE SET released_at = EXCLUDED.released_at
           RETURNING id`,
          [setNumber, patch, at],
        )
      ).rows[0].id;

      const ids = new Map<string, number>([[patch, editedId]]);
      for (const t of plan.targets) {
        if (!ids.has(t.patch)) ids.set(t.patch, await patchId(client, setNumber, t.patch));
      }

      // The old patch_id is read in the same statement that overwrites it, so
      // the flags below cover what really moved.
      const moved = await client.query<{ from_id: number | null; to_id: number; n: number }>(
        `WITH moving AS (
           SELECT m.match_id, m.patch_id AS from_id, v.target_id AS to_id
             FROM matches m
             JOIN unnest($3::int[], $4::text[], $5::int[]) AS v(slot, game_version, target_id)
               ON COALESCE(width_bucket(m.game_datetime, $2::timestamptz[]), -1) = v.slot
              AND COALESCE(m.game_version, '') = v.game_version
            WHERE m.set_number = $1 AND m.patch_id IS DISTINCT FROM v.target_id
              FOR UPDATE OF m
         ), written AS (
           UPDATE matches m SET patch_id = moving.to_id FROM moving WHERE m.match_id = moving.match_id
         )
         SELECT from_id, to_id, COUNT(*)::int AS n FROM moving GROUP BY 1, 2`,
        [
          setNumber,
          plan.thresholds,
          plan.targets.map((t) => t.slot),
          plan.targets.map((t) => t.gameVersion),
          plan.targets.map((t) => ids.get(t.patch)!),
        ],
      );

      const { currentAfter } = plan.preview;
      const currentId =
        currentAfter.setNumber === setNumber && currentAfter.patch === patch
          ? editedId
          : plan.rows.find((r) => r.set_number === currentAfter.setNumber && r.patch === currentAfter.patch)!.id;
      // One statement, so the flag is never on two rows or on none.
      await client.query(`UPDATE patches SET is_current = (id = $1) WHERE is_current <> (id = $1)`, [currentId]);

      // The current patch is elected on every pass, so gaining matches needs no
      // flag there. Losing them does: it can drop under the elect floor, and
      // only a flagged patch is recounted when election is refused.
      const lost = moved.rows.flatMap((r) => (r.from_id === null ? [] : [r.from_id]));
      const affected = [...lost, ...moved.rows.map((r) => r.to_id)];
      const flagged = await client.query<{ patch: string }>(
        `UPDATE patches SET needs_elect = true
          WHERE id = ANY($1::int[]) AND (id <> $2 OR id = ANY($3::int[]))
          RETURNING patch`,
        [affected, currentId, lost],
      );

      await client.query('COMMIT');
      return {
        ...plan.preview,
        moved: moved.rows.reduce((sum, r) => sum + r.n, 0),
        flagged: flagged.rows.map((r) => r.patch).sort(comparePatch),
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  } finally {
    client.release();
  }
}
