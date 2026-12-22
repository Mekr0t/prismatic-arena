import { requireAdmin } from '@/server/admin-auth';
import { query } from '@/lib/db';

// The one way a mutating admin action runs.
//
// A Server Action is a public POST endpoint whatever page renders its form, and
// the (panel) layout's requireAdmin() does not run for it. So the guard lives
// here, in front of the work, rather than being something each action has to
// remember.

export interface ActionResult {
  ok: boolean;
  message: string;
}

/** Bad input or a refused precondition. The message is written for the admin. */
export class AdminInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdminInputError';
  }
}

export interface AdminActionRow {
  id: number;
  action: string;
  detail: Record<string, unknown>;
  ok: boolean;
  message: string | null;
  createdAt: string;
}

async function record(action: string, detail: Record<string, unknown>, result: ActionResult) {
  await query(
    `INSERT INTO admin_actions (action, detail, ok, message) VALUES ($1, $2, $3, $4)`,
    [action, JSON.stringify(detail), result.ok, result.message],
  );
}

const DEPS = { requireAdmin, record };

/**
 * Authenticate, run `fn`, record the outcome. `fn` returns the success message.
 *
 * requireAdmin() sits OUTSIDE the try: it rejects by throwing Next's redirect,
 * and catching that would turn "not signed in" into an ordinary failed action.
 * A failed audit write is logged and does not change the reported outcome,
 * because by then the work has already happened.
 */
export async function adminAction(
  action: string,
  detail: Record<string, unknown>,
  fn: () => Promise<string>,
  deps: typeof DEPS = DEPS,
): Promise<ActionResult> {
  await deps.requireAdmin();
  let result: ActionResult;
  try {
    result = { ok: true, message: await fn() };
  } catch (err) {
    if (!(err instanceof AdminInputError)) console.error(`[admin] ${action} failed:`, err);
    result = { ok: false, message: err instanceof Error && err.message ? err.message : 'Action failed' };
  }
  await deps.record(action, detail, result).catch((e) => console.error('[admin] audit write failed:', e));
  return result;
}

/** Latest actions, newest first. */
export async function recentAdminActions(limit = 15): Promise<AdminActionRow[]> {
  const rows = await query<{
    id: number; action: string; detail: Record<string, unknown>;
    ok: boolean; message: string | null; created_at: Date;
  }>(
    `SELECT id::int AS id, action, detail, ok, message, created_at
       FROM admin_actions ORDER BY id DESC LIMIT $1`,
    [limit],
  );
  return rows.map(({ created_at, ...r }) => ({ ...r, createdAt: created_at.toISOString() }));
}
