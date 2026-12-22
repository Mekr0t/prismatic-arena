import { fork } from 'node:child_process';

// Keep the supervisor independent of the DB, Redis and the worker's module graph.
let child;
let retry;
let stopping = false;
let restarts = 0;
let delay = 2000;

function stop() {
  if (stopping) return;
  stopping = true;
  clearTimeout(retry);
  if (child?.connected) child.send('shutdown');
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

function start() {
  const started = Date.now();
  // Only trigger a manual run once, even if the worker crashes mid-pass.
  const now = restarts === 0 && process.argv.includes('--now');
  child = fork(now ? 'scripts/worker-now.ts' : 'src/server/queue/worker.ts', {
    execArgv: ['--import', 'tsx'],
    env: { ...process.env, WORKER_RESTARTS: String(restarts) },
    windowsHide: true,
  });
  console.log('[supervisor] worker PID', child.pid, 'restarts', restarts);
  child.on('error', error => console.error('[supervisor]', error.message));
  child.once('close', (code, signal) => {
    child = undefined;
    if (stopping || code === 0) return;
    if (Date.now() - started >= 300000) delay = 2000;
    console.error('[supervisor] worker exited', signal ?? code, 'retry in', delay, 'ms');
    restarts++;
    retry = setTimeout(start, delay);
    delay = Math.min(60000, delay * 2);
  });
}
start();
