// Patch boundaries. Server component inside the guarded (panel) group; the form
// is the only client part. No AutoRefresh: a refresh under a half-filled form or
// a preview being read would be in the way.

import { listPatches } from '@/server/patch-admin';
import { PatchForm } from '@/components/admin/PatchForm';

export const dynamic = 'force-dynamic';

export default async function PatchesPage() {
  const patches = await listPatches();

  return (
    <section className="ops">
      <div className="ops-head">
        <h1>Patches</h1>
      </div>
      <p className="ops-foot">
        A boundary is the moment a patch went live. Stored matches of the set are re-assigned
        around it, and the current patch is the one released most recently.
      </p>
      <PatchForm patches={patches} />
    </section>
  );
}
