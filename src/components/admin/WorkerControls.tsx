import { ActionForm } from '@/components/admin/ActionForm';
import {
  pauseWorkerAction, restartWorkerAction, resumeWorkerAction, runWorkerAction,
} from '@/app/admin/(panel)/worker-actions';
import { getCrawlSettings } from '@/server/crawl-settings';
import {
  getPauseState, readWorkerHealth, RUN_STAGES, type PauseState, type WorkerGroup,
} from '@/server/worker-control';

// Rendered on a page that refreshes itself, so every form stays in the tree and
// is only disabled or relabelled: a form that came and went would lose its
// pending confirmation, selected value and result message.

const GROUPS: readonly { id: WorkerGroup; label: string }[] = [
  { id: 'ingest', label: 'Ingest (crawl, match fetch, rank resolve)' },
  { id: 'compute', label: 'Compute (cluster to elect)' },
];

function GroupBadge({ state, group }: { state: PauseState; group: WorkerGroup }) {
  if (state.status !== 'ok') return <span className="badge badge-queued">Unknown</span>;
  return state[group]
    ? <span className="badge badge-stale">Paused</span>
    : <span className="badge badge-success">Running</span>;
}

export async function WorkerControls() {
  const [state, health, platforms] = await Promise.all([
    getPauseState(),
    readWorkerHealth(),
    getCrawlSettings().then((s) => s.platforms).catch(() => [] as string[]),
  ]);
  const down = state.status !== 'ok';
  const paused = (group: WorkerGroup) => state.status === 'ok' && state[group];
  const restartBlocked =
    health.status === 'Unknown' ? 'Restart is unavailable: the worker heartbeat cannot be read.'
      : health.status === 'Restarting' ? 'Restart is unavailable: the worker is already restarting.'
        : health.status === 'Offline' ? 'Restart is unavailable: no worker is online.'
          : health.beat.restarts === null
            ? 'Restart is unavailable: this worker runs without the supervisor. Start it with npm run worker.'
            : null;

  return (
    <div className="ops-section">
      <h2>Worker controls</h2>

      {down ? (
        <p className="ops-notice is-error">Redis is unreachable, so the worker cannot be controlled.</p>
      ) : null}
      {health.status === 'Offline' ? (
        <p className="admin-muted">
          The worker is offline. The web app cannot start it; run <code>npm run worker</code> on its host.
        </p>
      ) : null}

      <div className="ops-health">
        {GROUPS.map(({ id, label }) => (
          <div className="ops-health-row" key={id}>
            <span>{label}</span>
            <GroupBadge state={state} group={id} />
            <ActionForm
              action={paused(id) ? resumeWorkerAction : pauseWorkerAction}
              submitLabel={paused(id) ? `Resume ${id}` : `Pause ${id}`}
              disabled={down}
            >
              <input type="hidden" name="group" value={id} />
            </ActionForm>
          </div>
        ))}
        <div className="ops-health-row">
          <ActionForm
            action={pauseWorkerAction}
            submitLabel="Pause everything"
            disabled={down || (paused('ingest') && paused('compute'))}
          >
            <input type="hidden" name="group" value="all" />
          </ActionForm>
          <ActionForm
            action={resumeWorkerAction}
            submitLabel="Resume everything"
            disabled={down || (!paused('ingest') && !paused('compute'))}
          >
            <input type="hidden" name="group" value="all" />
          </ActionForm>
          <ActionForm
            action={restartWorkerAction}
            submitLabel="Restart worker"
            confirm="Restart the worker? Running jobs finish first."
            disabled={down || restartBlocked !== null}
          />
        </div>
        {restartBlocked ? <p className="act-help">{restartBlocked}</p> : null}
      </div>

      <h2>Run now</h2>
      <p className="act-help">
        {paused('ingest') ? 'Ingest is paused: resume it to run a crawl or rank resolve. ' : ''}
        {paused('compute') ? 'Compute is paused: resume it to run the pipeline.' : ''}
      </p>
      <div className="run-grid">
        <ActionForm
          className="run-cell"
          action={runWorkerAction}
          submitLabel="Crawl region"
          disabled={down || paused('ingest') || platforms.length === 0}
        >
          <label className="act-field">
            Region
            <select className="act-input" name="target" disabled={down}>
              {platforms.map((p) => <option key={p} value={`crawl:${p}`}>{p}</option>)}
            </select>
          </label>
        </ActionForm>
        <ActionForm className="run-cell" action={runWorkerAction} submitLabel="Resolve ranks"
          disabled={down || paused('ingest')}>
          <span className="act-field">Ranks</span>
          <input type="hidden" name="target" value="rank-resolve" />
        </ActionForm>
        <ActionForm className="run-cell" action={runWorkerAction} submitLabel="Run whole pipeline"
          disabled={down || paused('compute')}>
          <span className="act-field">Pipeline</span>
          <input type="hidden" name="target" value="pipeline" />
        </ActionForm>
        <ActionForm className="run-cell" action={runWorkerAction} submitLabel="Run from stage"
          disabled={down || paused('compute')}>
          <label className="act-field">
            Stage
            <select className="act-input" name="target" disabled={down}>
              {RUN_STAGES.map((s) => <option key={s} value={s}>from {s} onwards</option>)}
            </select>
          </label>
        </ActionForm>
      </div>
    </div>
  );
}
