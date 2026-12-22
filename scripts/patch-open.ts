import 'dotenv/config';
import { pool } from '@/lib/db';
import { applyBoundary, listPatches, previewBoundary, type BoundaryInput } from '@/server/patch-admin';

// patch-open.ts — declare that a new patch has started, from the shell. The
// admin panel's Patches page does the same through the same service.
//
// WHY THIS IS DECLARED AND NOT DERIVED. TFT on Unreal carries no version in its
// payload ("TFT Unreal Version ?.?.?.?") and is no longer tied to the League
// client's release train: Riot ships 18.1, then 18.1a out of band when something
// breaks the meta, then 18.2, on no schedule anyone can derive. So the boundary
// cannot be inferred from the data or predicted from a calendar — the only
// honest source is someone who watched it land.
//
// WHY NOT AN ENV VAR. A variable records WHICH patch, never WHEN it started, so
// it cannot place the matches already ingested and cannot be re-derived later;
// it needs a restart to take effect; and it goes stale the moment nobody
// remembers to update it, which is the failure advanceCurrentPatch's own header
// warns about. A boundary is a fact about a moment in time, so it belongs in a
// row.
//
//   npm run patch:open -- 18.1
//   npm run patch:open -- 18.1a --at "2026-09-10T11:00:00Z"
//   npm run patch:open -- 18.2 --set 18 --dry-run
//
// comp_stats needs no repair: the rollup is a full recompute from
// match_participants, so the next pipeline pass picks the new patch_id up.

function parseArgs(argv: string[]): BoundaryInput & { dryRun: boolean } {
  const rest: string[] = [];
  let at: Date | null = null;
  let setNumber: number | null = null;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--at') at = new Date(argv[++i] ?? '');
    else if (a === '--set') setNumber = Number(argv[++i]);
    else if (a === '--dry-run') dryRun = true;
    else rest.push(a);
  }

  return { patch: rest[0] ?? '', setNumber, at: at ?? new Date(), dryRun };
}

async function main() {
  const { dryRun, ...input } = parseArgs(process.argv.slice(2));
  const preview = await previewBoundary(input);
  const { patch, setNumber } = preview;

  console.log(`set ${setNumber} patches already known:`);
  for (const r of (await listPatches()).filter((p) => p.setNumber === setNumber).reverse()) {
    const when = r.releasedAt ?? 'no declared boundary';
    console.log(`  ${r.patch.padEnd(8)} ${r.isCurrent ? 'CURRENT' : '       '}  ${when}  ${r.matches} match(es)`);
  }

  console.log(
    `\n${preview.exists ? 'moving' : 'opening'} ${patch} for set ${setNumber} at ${preview.at}` +
      (preview.oldReleasedAt ? ` (was ${preview.oldReleasedAt})` : '') +
      `\n  ${preview.moveCount} already-stored match(es) will be re-resolved`,
  );
  for (const m of preview.moves) console.log(`    ${m.from ?? '(none)'} -> ${m.to}: ${m.count}`);
  console.log(`  current patch afterwards: ${preview.currentAfter.patch} (set ${preview.currentAfter.setNumber})`);
  for (const w of preview.warnings) console.warn(`WARNING: ${w}`);

  if (dryRun) {
    console.log('\n--dry-run: nothing written');
    return;
  }

  const result = await applyBoundary(input);
  console.log(`\ndone — ${result.moved} match(es) re-resolved.`);
  if (result.flagged.length > 0) console.log(`flagged for re-election: ${result.flagged.join(', ')}`);
  console.log('The next pipeline pass rebuilds the stats; no manual repair needed.');
}

main()
  .catch((e) => {
    console.error(`patch:open failed — ${(e as Error).message}`);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
