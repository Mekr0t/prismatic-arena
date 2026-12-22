import Link from 'next/link';
import {
  detectProblems, loadProblemInput, stageStatus, STORED_LOOKBACK_DAYS, type Severity,
} from '@/server/admin-problems';
import type { UsageCounts } from '@/server/ops-service';
import { HEARTBEAT_SECONDS, OFFLINE_SECONDS } from '@/server/queue/worker-health';
import { AutoRefresh } from '@/components/admin/AutoRefresh';
import { WorkerControls } from '@/components/admin/WorkerControls';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Admin — Overview' };

function rel(iso: string | null): string {
  if (!iso) return '—';
  const diff = Date.now() - new Date(iso).getTime();
  const s = Math.floor(diff / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

// The word carries the severity; the colour only repeats it.
const NOTICE: Record<Severity, { className: string; label: string }> = {
  error: { className: 'ops-notice is-error', label: 'Error' },
  warn: { className: 'ops-notice is-warn', label: 'Warning' },
  info: { className: 'ops-notice', label: 'Note' },
};

const STAGE_BADGE = {
  fresh: 'badge badge-success',
  stale: 'badge badge-stale',
  paused: 'badge badge-queued',
} as const;

const WORKER_BADGE = {
  Online: 'badge badge-success',
  Restarting: 'badge badge-stale',
  Offline: 'badge badge-failed',
  Unknown: 'badge badge-stale',
} as const;

/** Error kinds in stacking order, bottom first. */
const ERROR_KINDS = [
  { key: 'errAuth', label: 'auth', suffix: 'auth' },
  { key: 'err400', label: '400', suffix: '400' },
  { key: 'err429', label: '429', suffix: 'err' },
  { key: 'err5xx', label: '5xx', suffix: '5xx' },
] as const;

const totalErrors = (c: UsageCounts) => ERROR_KINDS.reduce((n, k) => n + c[k.key], 0);

export default async function AdminDashboardPage() {
  const data = await loadProblemInput();
  const now = Date.now();
  const problems = detectProblems(data, now);
  const { usage, ingest, stages, failures, worker, pause } = data;

  // SVG bar-chart geometry (server-rendered; fills come from CSS classes).
  const W = 600;
  const H = 140;
  const padX = 4;
  const padTop = 10;
  const padBottom = 18;
  const plotH = H - padTop - padBottom;
  const slots = Math.max(usage?.series.length ?? 0, 1);
  const slotW = (W - padX * 2) / slots;
  const peak = Math.max(usage?.peakPerMinute ?? 0, 1);
  const y0 = padTop + plotH;
  const bars = (usage?.series ?? []).map((m, i) => {
    const x = padX + i * slotW + slotW * 0.15;
    let top = y0;
    const segment = (className: string, count: number) => {
      const height = (count / peak) * plotH;
      top -= height;
      return { className, y: top, height };
    };
    const errors = ERROR_KINDS.map((k) => segment(`bar-${k.suffix}`, m[k.key]));
    const ok = segment('bar-ok', Math.max(m.requests - totalErrors(m), 0));
    return { i, x, segments: [...errors, ok].filter((s) => s.height > 0) };
  });

  return (
    <section className="ops">
      <div className="ops-head">
        <h1>Overview</h1>
        <AutoRefresh seconds={HEARTBEAT_SECONDS} />
      </div>

      <div className="ops-problems" role="status">
        {problems.length === 0 ? (
          <div className="ops-notice is-ok">No problems detected</div>
        ) : (
          problems.map((p) => (
            <div key={p.id} className={NOTICE[p.severity].className}>
              <strong>{NOTICE[p.severity].label}: {p.title}.</strong> {p.detail}
              {p.command ? <> <code>{p.command}</code></> : null}
              {p.href ? <> <Link href={p.href}>{p.linkLabel ?? p.href}</Link></> : null}
            </div>
          ))
        )}
      </div>

      <div className="ops-health-row">
        <strong>Worker</strong>
        <span className={WORKER_BADGE[worker.status]}>{worker.status}</span>
        {worker.status === 'Online' ? <>
          <span className="dim">Heartbeat {rel(new Date(worker.beat.at).toISOString())}</span>
          <span className="mono">PID {worker.beat.pid}</span>
          <span className="dim">{worker.beat.restarts === null ? 'Unsupervised' :
            'Restarts this session · ' + worker.beat.restarts}</span>
        </> : <span className="dim">{worker.status === 'Offline'
          ? 'No heartbeat in the last ' + OFFLINE_SECONDS + ' seconds'
          : worker.status === 'Restarting'
            ? 'Finishing running jobs before the new worker starts'
            : 'Cannot verify heartbeat in Redis'}</span>}
      </div>

      <div id="worker-controls">
        <WorkerControls />
      </div>

      <div className="ops-grid">
        <div className="ops-card">
          <span className="ops-label">Last match stored</span>
          {ingest?.hasMatches && !ingest.lastStoredAt
            ? <span>None in the last {STORED_LOOKBACK_DAYS} days</span>
            : <span className="ops-n">{ingest ? rel(ingest.lastStoredAt) : '?'}</span>}
        </div>
        <div className="ops-card">
          <span className="ops-label">Matches stored · 60m</span>
          <span className="ops-n">{ingest ? ingest.storedLastHour.toLocaleString() : '?'}</span>
        </div>
        <div className="ops-card">
          <span className="ops-label">Requests · 60m</span>
          <span className="ops-n">{usage ? usage.totals.requests.toLocaleString() : '?'}</span>
        </div>
        {ERROR_KINDS.map((k) => (
          <div key={k.key} className={`ops-card${usage && usage.totals[k.key] > 0 ? ' is-warn' : ''}`}>
            <span className="ops-label">{k.label} errors · 60m</span>
            <span className="ops-n">{usage ? usage.totals[k.key].toLocaleString() : '?'}</span>
          </div>
        ))}
      </div>

      <div className="ops-section">
        <h2>Riot requests · last 60 min</h2>
        {!usage ? (
          <p className="ops-empty">Request counters could not be read.</p>
        ) : usage.totals.requests === 0 ? (
          <p className="ops-empty">No Riot requests in the last 60 minutes.</p>
        ) : (
          <>
            <svg
              className="usage-chart"
              viewBox={`0 0 ${W} ${H}`}
              role="img"
              aria-label={`Riot requests per minute over the last hour; peak ${usage.peakPerMinute} per minute, ` +
                ERROR_KINDS.map((k) => `${usage.totals[k.key]} ${k.label}`).join(', ')}
            >
              <line className="baseline" x1={padX} y1={y0} x2={W - padX} y2={y0} />
              {bars.map((b) => (
                <g key={b.i}>
                  {b.segments.map((s) => (
                    <rect key={s.className} className={s.className} x={b.x} y={s.y}
                      width={slotW * 0.7} height={s.height} />
                  ))}
                </g>
              ))}
              <text className="axis-label" x={padX} y={H - 5} textAnchor="start">
                60m ago
              </text>
              <text className="axis-label" x={W - padX} y={H - 5} textAnchor="end">
                now
              </text>
            </svg>
            <div className="ops-legend">
              <span className="dot dot-ok" /> other requests
              {ERROR_KINDS.map((k) => (
                <span key={k.key}><span className={`dot dot-${k.suffix}`} /> {k.label}</span>
              ))}
            </div>
          </>
        )}
      </div>

      <div className="ops-section ops-scroll">
        <h2>By endpoint · 60m</h2>
        {!usage || usage.byMethod.length === 0 ? (
          <p className="ops-empty">{usage ? 'No requests recorded yet.' : 'Request counters could not be read.'}</p>
        ) : (
          <table className="ops-table">
            <thead>
              <tr>
                <th>Method</th>
                <th className="num">Requests</th>
                <th className="num">400</th>
                <th className="num">Auth</th>
                <th className="num">429</th>
                <th className="num">5xx</th>
                <th className="num">Last seen</th>
              </tr>
            </thead>
            <tbody>
              {usage.byMethod.map((m) => (
                <tr key={m.method}>
                  <td className="mono">{m.method}</td>
                  <td className="num">{m.requests}</td>
                  {([m.err400, m.errAuth, m.err429, m.err5xx]).map((n, i) => (
                    <td key={i} className={`num${n > 0 ? ' warn' : ' dim'}`}>{n}</td>
                  ))}
                  <td className="num dim">{rel(m.lastSeen)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="ops-section">
        <h2>Stage freshness</h2>
        {!stages ? (
          <p className="ops-empty">Job history could not be read.</p>
        ) : (
          <div className="ops-health">
            {stages.map((s) => {
              const status = stageStatus(s, pause, now);
              return (
                <div key={s.jobType} className="ops-health-row">
                  <span className="mono">{s.jobType}</span>
                  <span className="dim">last success {rel(s.lastSuccess)} · limit {s.staleAfterMinutes} min</span>
                  <span className={STAGE_BADGE[status]}>{status}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="ops-section ops-scroll">
        <h2>Top failures · 24h</h2>
        {!failures ? (
          <p className="ops-empty">Job history could not be read.</p>
        ) : failures.length === 0 ? (
          <p className="ops-empty">No failed jobs in the last 24 hours.</p>
        ) : (
          <table className="ops-table">
            <thead>
              <tr>
                <th>Type</th>
                <th>Reason</th>
                <th className="num">Count</th>
                <th className="num">Last seen</th>
              </tr>
            </thead>
            <tbody>
              {failures.map((f) => (
                <tr key={f.key}>
                  <td className="mono">{f.jobType ?? '—'}</td>
                  <td className="ops-reason">{f.message}</td>
                  <td className="num">{f.count.toLocaleString()}</td>
                  <td className="num dim">{rel(f.lastSeen)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="ops-foot"><Link href="/admin/jobs">All jobs</Link></p>
      </div>
    </section>
  );
}
