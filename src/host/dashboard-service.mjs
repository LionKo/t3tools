import { Worker } from 'node:worker_threads';
import { formatLocalDay } from '../analytics/heatmap-health.mjs';

const defaults = {
  account: 'all', machine: 'all', model: 'all', driver: 'all', status: 'all',
  sourceGroup: 'all', errorCode: 'all', onlyAnomalies: 'false', onlyModelMismatch: 'false', page: '1', pageSize: '50'
};
const fields = [...Object.keys(defaults), 'preset', 'start', 'end', 'session', 'q',
  'day', 'requestId', 'errorSession', 'errorModel', 'includeRetried', 'errorOnlyToday'];

// HTTP encodes numbers and booleans as strings. CDP also carries display-only
// state (selected tab, scroll, chart size) which must not fragment snapshots.
export function dashboardKey(query, preset, now) {
  return JSON.stringify([formatLocalDay(now), ...fields.map(k =>
    String(query[k] ?? '') || (k === 'preset' ? preset : defaults[k] || ''))]);
}

export function createDashboardService(ctx) {
  const snapshots = new Map();
  const pending = new Map();
  let generation = 0;
  let lastQuery = {};
  let warmTimer;
  let worker, active, closed = false;
  let revision = -1;
  let queue = Promise.resolve();

  function invalidate() {
    generation++;
    lastQuery = {};
    snapshots.clear();
    pending.clear();
  }

  function reset(reason) {
    const old = worker;
    worker = null;
    revision = -1;
    old?.terminate().catch(() => {});
    active?.reject(reason);
    active = null;
  }

  function run(request) {
    if (!worker) {
      const instance = new Worker(new URL('../analytics/dashboard-worker.mjs', import.meta.url), {
        workerData: { dbPath: ctx.paths.telemetryDbPath }
      });
      worker = instance;
      instance.on('error', err => { if (worker === instance) reset(err); });
      instance.on('exit', code => {
        if (worker === instance) reset(new Error('Dashboard worker exited ' + code));
      });
      instance.on('message', ({ data, error }) => {
        if (worker !== instance || !active) return;
        if (error) return reset(new Error(error));
        active.resolve(data);
        active = null;
      });
    }
    return new Promise((resolve, reject) => {
      active = { resolve, reject };
      try { worker.postMessage(request); } catch (err) { reset(err); }
    });
  }

  function keyFor(query) {
    return dashboardKey(query, ctx.settings.get().defaultRangePreset || 'weeklyQuota', Date.now());
  }

  function snapshot(query) {
    const saved = snapshots.get(keyFor(query));
    if (!saved || Date.now() - saved.updatedAtMs > 30 * 60000) return null;
    // Never show a previous quota period after a reset.
    if (saved.range.resetsAtMs && saved.range.resetsAtMs <= Date.now()) return null;
    return saved;
  }

  function warm() {
    // Keep the last view ready even after the window has been hidden for hours.
    // No scanning or folder sync here. Leave the worker free for foreground jobs.
    if (closed) return;
    if (!pending.size) get(lastQuery).catch(() => {});
    warmTimer = setTimeout(warm, 10 * 60000);
    warmTimer.unref();
  }

  function start() {
    warmTimer = setTimeout(warm, 1500);
    warmTimer.unref();
  }

  function get(query = {}, { force = false } = {}) {
    lastQuery = Object.fromEntries(fields.filter(k => query[k] != null).map(k => [k, query[k]]));
    const key = keyFor(query);
    const existing = pending.get(key);
    if (existing && !force) return existing;
    const epoch = generation;
    const task = queue.then(async () => {
      if (closed || generation !== epoch) throw new Error('看板已重置');
      const now = Date.now();
      const inputs = ctx.engine.dashboardInputs(query, now);
      const current = ctx.store.getRevision();
      const sources = ctx.store.dashboardChangesSince(revision, current);
      let data;
      try {
        data = await run({ query, now, inputs, revision: current, sources });
        revision = current;
      } catch (err) {
        if (closed) throw err;
        console.warn('[dashboard] worker unavailable, using local computation', err.message);
        data = ctx.engine.getDashboardData(query, { now, inputs });
      }
      if (epoch !== generation || closed) throw new Error('看板已重置');
      data.diagnostics = {
        antigravity: ctx.antigravityAdapter.getDiagnostics?.() || {},
        codex: ctx.codexAdapter.getDiagnostics?.() || {}
      };
      data.multiMachineSync = ctx.folderSync.getStatus();
      snapshots.delete(key);
      snapshots.set(key, data);
      if (snapshots.size > 8) snapshots.delete(snapshots.keys().next().value);
      return data;
    }).finally(() => {
      if (pending.get(key) === task) pending.delete(key);
    });
    queue = task.catch(() => {});
    pending.set(key, task);
    return task;
  }

  function close() {
    closed = true;
    clearTimeout(warmTimer);
    invalidate();
    reset(new Error('看板已关闭'));
  }

  return { start, get, snapshot, invalidate, close };
}
