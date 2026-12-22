import Link from 'next/link';
import {
  errorGroups,
  getJobs,
  JOB_STATUSES,
  parseJobFilters,
  QUEUE_NAMES,
  queueStates,
  TIME_WINDOWS,
  type JobFilters,
  type QueueState,
} from '@/server/jobs-service';
import { recentAdminActions } from '@/server/admin-action';
import { PLATFORMS } from '@/config/regions';
import { QUEUE } from '@/server/queue/queues';
import { ActionForm } from '@/components/admin/ActionForm';
import { AutoRefresh } from '@/components/admin/AutoRefresh';
import { clearPendingMatchFetchAction, discardFailedAction, retryFailedAction } from './actions';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Admin — Jobs & queues' };

const WINDOW_LABEL = { '1h': 'Last hour', '24h': 'Last 24 hours', '7d': 'Last 7 days', all: 'All time' };

const STATUS_BADGE: Record<string, string> = {
  success: 'badge badge-success',
  failed: 'badge badge-failed',
  running: 'badge badge-running',
  queued: 'badge badge-queued',
};

function rel(iso: string | null): string {
  if (!iso) return '—';
  const s = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function duration(ms: number | null): string {
  if (ms === null) return '—';
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m}m ${Math.floor((ms % 60_000) / 1000)}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function pageHref(filters: JobFilters, page: number): string {
  const params = new URLSearchParams();
  if (filters.type) params.set('type', filters.type);
  if (filters.status) params.set('status', filters.status);
  if (filters.region) params.set('region', filters.region);
  params.set('window', filters.window);
  if (page > 1) params.set('page', String(page));
  return `/admin/jobs?${params}`;
}

function QueueActions({ queue }: { queue: QueueState }) {
  const hidden = <input type="hidden" name="queue" value={queue.name} />;
  const pending = queue.waiting + queue.prioritized + queue.delayed + queue.paused;
  return (
    <div className="act-row">
      <ActionForm action={retryFailedAction} submitLabel="Retry failed" disabled={queue.failed === 0}>
        {hidden}
      </ActionForm>
      <ActionForm
        action={discardFailedAction}
        submitLabel="Discard failed"
        confirm={`Permanently delete the failed ${queue.name} jobs?`}
        disabled={queue.failed === 0}
      >
        {hidden}
      </ActionForm>
      {queue.name === QUEUE.matchFetch ? (
        <ActionForm
          action={clearPendingMatchFetchAction}
          submitLabel="Clear pending"
          confirm="Drop all match-fetch work that has not started?"
          disabled={pending === 0}
        />
      ) : null}
    </div>
  );
}

function FilterSelect({ name, label, value, options }: {
  name: string;
  label: string;
  value: string | null;
  options: readonly (readonly [string, string])[];
}) {
  return (
    <label className="act-field">
      {label}
      <select className="act-input" name={name} defaultValue={value ?? ''}>
        {options.map(([optionValue, text]) => (
          <option key={optionValue} value={optionValue}>{text}</option>
        ))}
      </select>
    </label>
  );
}

const withAll = (values: readonly string[]) =>
  [['', 'All'] as const, ...values.map((v) => [v, v] as const)];

export default async function AdminJobsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const filters = parseJobFilters(await searchParams);
  const [states, errors, jobs, actions] = await Promise.all([
    queueStates(),
    errorGroups(filters.window),
    getJobs(filters),
    recentAdminActions(),
  ]);

  return (
    <section className="ops">
      <div className="ops-head">
        <h1>Jobs &amp; queues</h1>
        <AutoRefresh />
      </div>

      <div className="ops-section">
        <h2>Queues</h2>
        {!states.available ? (
          <p className="ops-notice is-error">Queues unavailable: {states.reason}</p>
        ) : (
          <>
            <div className="ops-scroll">
              <table className="ops-table">
                <thead>
                  <tr>
                    <th>Queue</th>
                    <th className="num">Waiting</th>
                    <th className="num">Prioritized</th>
                    <th className="num">Active</th>
                    <th className="num">Delayed</th>
                    <th className="num">Paused</th>
                    <th className="num">Failed</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {states.queues.map((q) => (
                    <tr key={q.name}>
                      <td className="mono">
                        {q.name} {q.isPaused ? <span className="badge badge-stale">paused</span> : null}
                      </td>
                      <td className="num">{q.waiting}</td>
                      <td className="num">{q.prioritized}</td>
                      <td className="num">{q.active}</td>
                      <td className="num">{q.delayed}</td>
                      <td className="num">{q.paused}</td>
                      <td className={`num${q.failed > 0 ? ' warn' : ''}`}>{q.failed}</td>
                      <td><QueueActions queue={q} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="ops-foot">Delayed includes the next tick of each schedule.</p>
            {states.queues.filter((q) => q.failedJobs.length > 0).map((q) => (
              <details key={q.name}>
                <summary>
                  Failed jobs kept by <span className="mono">{q.name}</span> (newest {q.failedJobs.length})
                </summary>
                <div className="ops-scroll">
                  <table className="ops-table">
                    <thead>
                      <tr>
                        <th>Job</th>
                        <th>Reason</th>
                        <th className="num">Attempts</th>
                        <th className="num">Failed</th>
                      </tr>
                    </thead>
                    <tbody>
                      {q.failedJobs.map((j) => (
                        <tr key={j.id}>
                          <td className="mono">{j.id}</td>
                          <td>{j.reason}</td>
                          <td className="num">{j.attempts}</td>
                          <td className="num dim">{rel(j.failedAt)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>
            ))}
          </>
        )}
      </div>

      <div className="ops-section">
        <h2>Errors · {WINDOW_LABEL[filters.window]}</h2>
        {errors.truncated ? (
          <p className="ops-notice is-warn">Only the newest failures are counted. Narrow the time window.</p>
        ) : null}
        {errors.groups.length === 0 ? (
          <p className="ops-empty">No failed runs in this window.</p>
        ) : (
          <div className="ops-scroll">
            <table className="ops-table">
              <thead>
                <tr>
                  <th>Type</th>
                  <th>Error</th>
                  <th className="num">Count</th>
                  <th className="num">First seen</th>
                  <th className="num">Last seen</th>
                </tr>
              </thead>
              <tbody>
                {errors.groups.map((g) => (
                  <tr key={g.key}>
                    <td className="mono">{g.jobType ?? 'various'}</td>
                    <td>
                      {g.example ? (
                        <details>
                          <summary>{g.message}</summary>
                          <span className="mono dim">{g.example}</span>
                        </details>
                      ) : g.message}
                    </td>
                    <td className="num warn">{g.count}</td>
                    <td className="num dim">{rel(g.firstSeen)}</td>
                    <td className="num dim">{rel(g.lastSeen)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="ops-section">
        <h2>Runs</h2>
        {/* Keyed by the filters so a link that changes them also resets the selects. */}
        <form key={pageHref(filters, 1)} className="act-form" method="get" action="/admin/jobs">
          <div className="act-fields">
            <FilterSelect name="type" label="Job type" value={filters.type} options={withAll(QUEUE_NAMES)} />
            <FilterSelect name="status" label="Status" value={filters.status} options={withAll(JOB_STATUSES)} />
            <FilterSelect name="region" label="Region" value={filters.region} options={withAll(PLATFORMS)} />
            <FilterSelect
              name="window"
              label="Time window (also applies to errors)"
              value={filters.window}
              options={TIME_WINDOWS.map((w) => [w, WINDOW_LABEL[w]] as const)}
            />
          </div>
          <div className="act-row">
            <button type="submit" className="act-btn act-primary">Apply</button>
            <Link href="/admin/jobs">Reset</Link>
          </div>
        </form>

        {jobs.rows.length === 0 ? (
          <p className="ops-empty">No runs match these filters.</p>
        ) : (
          <div className="ops-scroll">
            <table className="ops-table">
              <thead>
                <tr>
                  <th>Type</th>
                  <th>Region</th>
                  <th>Status</th>
                  <th className="num">Items</th>
                  <th className="num">Errors</th>
                  <th className="num">Created</th>
                  <th className="num">Duration</th>
                  <th>Reason</th>
                </tr>
              </thead>
              <tbody>
                {jobs.rows.map((j) => (
                  <tr key={j.id}>
                    <td className="mono">{j.jobType}</td>
                    <td className="dim">{j.region ?? '—'}</td>
                    <td><span className={STATUS_BADGE[j.status] ?? 'badge badge-queued'}>{j.status}</span></td>
                    <td className="num">{j.itemsDone}</td>
                    <td className={`num${j.errorCount > 0 ? ' warn' : ''}`}>{j.errorCount}</td>
                    <td className="num dim">{rel(j.createdAt)}</td>
                    <td className="num">{duration(j.durationMs)}</td>
                    <td>
                      {j.error ? (
                        <details>
                          <summary>Show error</summary>
                          <span className="mono dim">{j.error}</span>
                        </details>
                      ) : <span className="dim">—</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="act-row">
          {jobs.page > 1 ? <Link href={pageHref(filters, jobs.page - 1)}>Previous</Link> : null}
          <span className="dim">Page {jobs.page}</span>
          {jobs.hasNext ? <Link href={pageHref(filters, jobs.page + 1)}>Next</Link> : null}
        </div>
      </div>

      <div className="ops-section">
        <h2>Recent admin actions</h2>
        {actions.length === 0 ? (
          <p className="ops-empty">No admin actions yet.</p>
        ) : (
          <div className="ops-scroll">
            <table className="ops-table">
              <thead>
                <tr>
                  <th>Action</th>
                  <th>Result</th>
                  <th>Message</th>
                  <th className="num">When</th>
                </tr>
              </thead>
              <tbody>
                {actions.map((a) => (
                  <tr key={a.id}>
                    <td className="mono">{a.action}</td>
                    <td>
                      <span className={a.ok ? 'badge badge-success' : 'badge badge-failed'}>
                        {a.ok ? 'ok' : 'failed'}
                      </span>
                    </td>
                    <td>{a.message}</td>
                    <td className="num dim">{rel(a.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
