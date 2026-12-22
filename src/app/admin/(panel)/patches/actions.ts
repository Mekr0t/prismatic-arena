'use server';

import { requireAdmin } from '@/server/admin-auth';
import { adminAction, AdminInputError, type ActionResult } from '@/server/admin-action';
import {
  applyBoundary,
  previewBoundary,
  utcFromInput,
  type BoundaryInput,
  type BoundaryPreview,
} from '@/server/patch-admin';
import { kickPipeline } from '@/server/queue/kick';
import { workerSet } from '@/server/queue/crawl-window';

export type PreviewState =
  | { ok: true; preview: BoundaryPreview }
  | { ok: false; message: string };

const field = (form: FormData, name: string): string => String(form.get(name) ?? '').trim();

function boundaryInput(form: FormData): BoundaryInput {
  const set = field(form, 'set');
  return {
    patch: field(form, 'patch'),
    setNumber: set ? Number(set) : null,
    at: utcFromInput(field(form, 'at')),
  };
}

/** Read-only, so no audit row — but still a public endpoint, so still guarded. */
export async function previewPatchAction(form: FormData): Promise<PreviewState> {
  await requireAdmin();
  try {
    return { ok: true, preview: await previewBoundary(boundaryInput(form)) };
  } catch (err) {
    if (!(err instanceof AdminInputError)) console.error('[admin] patch preview failed:', err);
    return { ok: false, message: err instanceof Error && err.message ? err.message : 'Preview failed' };
  }
}

/** The boundary is committed by now, so nothing here may report a failure. */
async function refreshStats(setNumber: number): Promise<string> {
  const kick = await kickPipeline(setNumber);
  if (kick.queued) return 'A pipeline pass is queued to rebuild the stats.';
  const why = {
    busy: 'The pipeline is busy',
    paused: 'The pipeline is paused, so no pass was queued',
    unavailable: 'Redis is unavailable',
  }[kick.reason];
  const when = kick.reason === 'paused' ? 'after you resume it' : 'when the pipeline is idle';
  let scoped: number | undefined;
  try {
    scoped = workerSet();
  } catch {
    // Reported by the preview's warnings.
  }
  // A scoped worker's scheduled passes never reach another set.
  return scoped !== undefined && scoped !== setNumber
    ? `${why}, and scheduled passes only cover set ${scoped}. Apply again ${when} to rebuild set ${setNumber}.`
    : kick.reason === 'paused'
      ? `${why}; stats refresh with the next scheduled pass after you resume it.`
      : `${why}; stats refresh with the next scheduled pass.`;
}

export async function applyPatchAction(
  _prev: ActionResult | null,
  form: FormData,
): Promise<ActionResult> {
  const detail = { patch: field(form, 'patch'), set: field(form, 'set'), atUtc: field(form, 'at') };
  return adminAction('patch.boundary', detail, async () => {
    const r = await applyBoundary(boundaryInput(form));
    return (
      `${r.patch} (set ${r.setNumber}) starts at ${r.at}: ${r.moved.toLocaleString('en-US')} match(es) moved. ` +
      `Current patch: ${r.currentAfter.patch}. ${await refreshStats(r.setNumber)}`
    );
  });
}
