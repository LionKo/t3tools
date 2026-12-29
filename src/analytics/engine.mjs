import { createErrorAlerts, isCanceledRequest } from './error-alerts.mjs';
import { buildErrorInsights, isErrorResolved } from './error-insights.mjs';
import { buildRequestLedger } from './request-ledger.mjs';
import { resolveDateRange } from './weekly-window.mjs';
import { attachQuotaForecasts, summarizePoolUsageForWindow } from './quota-forecast.mjs';
import { detectCacheAnomalies, updateCacheAnomalies } from './cache-anomalies.mjs';
import { build53WeekHeatmap, formatLocalDay, summarizeAnalytics } from './heatmap-health.mjs';
import { computeTurnCacheHit, isUsageStale, summarizeSessionStats, summarizeThreadUsageMetrics } from './usage-metrics.mjs';

const MAX_RESOLVED_IDS = 500;
const MAX_RESOLVED_SESSIONS = 200;

function parseResolvedItems(raw) {
  const ids = new Set();
  const sessions = new Map();
  if (!raw) return { ids, sessions };
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed?.ids)) {
      for (const id of parsed.ids) {
        if (typeof id === 'string' && id) ids.add(id);
      }
    }
    if (parsed?.sessions && typeof parsed.sessions === 'object' && !Array.isArray(parsed.sessions)) {
      for (const [k, v] of Object.entries(parsed.sessions)) {
        const ts = Number(v);
        if (k && Number.isFinite(ts) && ts > 0) sessions.set(k, ts);
      }
    }
  } catch {}
  return { ids, sessions };
}

export function createAnalyticsEngine({ store, settings, t3State, antigravityAdapter, codexAdapter, quotaAdapter, runtimeUpdatesAdapter = null, folderSync = null, deferFolderSync = false }) {
  const started = Date.now();
  const monitor = createErrorAlerts(started);
  let ackTsMs = Number(store.getMeta?.('error_ack_ts_ms')) || 0;
  const parsedResolved = parseResolvedItems(store.getMeta?.('error_resolved_items'));
  const resolvedIds = parsedResolved.ids;
  const resolvedSessions = parsedResolved.sessions;
  let counts = { unreadCount: 0, unreadRecoveredCount: 0, unreadIncidents: 0, activeBrokenThreads: 0 };

  function getResolvedState() {
    return { ids: resolvedIds, sessions: resolvedSessions };
  }

  function persistResolvedItems() {
    while (resolvedIds.size > MAX_RESOLVED_IDS) {
      resolvedIds.delete(resolvedIds.values().next().value);
    }
    if (resolvedSessions.size > MAX_RESOLVED_SESSIONS) {
      const sorted = [...resolvedSessions.entries()].sort((a, b) => a[1] - b[1]);
      for (const [k] of sorted.slice(0, resolvedSessions.size - MAX_RESOLVED_SESSIONS)) {
        resolvedSessions.delete(k);
      }
    }
    store.setMeta?.('error_resolved_items', JSON.stringify({
      ids: [...resolvedIds],
      sessions: Object.fromEntries(resolvedSessions)
    }));
  }

  function getFailedRunResolveId(alert) {
    return `failedRun:${alert.id || `${alert.t3ThreadId || ''}:${alert.createdAtMs || 0}`}`;
  }

  function collectSessionIncidents(sessionKeys = null) {
    const cfg = settings.get();
    const { allRequests } = getCachedHistory(cfg.anomalyConfig);
    let maxTs = 0;
    const keySet = sessionKeys ? new Set(sessionKeys.filter(Boolean).map(String)) : null;
    const relatedKeys = new Set(keySet || []);
    const incidentIds = [];
    for (const r of allRequests) {
      if (isCanceledRequest(r)) continue;
      if (r.status !== 'error' && !(r.retries > 0)) continue;
      if (keySet && !keySet.has(String(r.t3ThreadId || '')) && !keySet.has(String(r.nativeSessionId || ''))) continue;
      if (Number.isFinite(r.timestampMs) && r.timestampMs > maxTs) maxTs = r.timestampMs;
      if (r.id) incidentIds.push(String(r.id));
      if (r.t3ThreadId) relatedKeys.add(String(r.t3ThreadId));
      if (r.nativeSessionId) relatedKeys.add(String(r.nativeSessionId));
    }
    for (const a of monitor.snapshot().recentAlerts) {
      if (keySet && !keySet.has(String(a.t3ThreadId || ''))) continue;
      if (Number.isFinite(a.createdAtMs) && a.createdAtMs > maxTs) maxTs = a.createdAtMs;
      if (a.errorCode === 'failed') incidentIds.push(getFailedRunResolveId(a));
      if (a.t3ThreadId) relatedKeys.add(String(a.t3ThreadId));
    }
    return { maxTs, relatedKeys, incidentIds };
  }

  function getMaxIncidentTs(sessionKeys = null) {
    return collectSessionIncidents(sessionKeys).maxTs;
  }
  let countRevision = -1;
  let countDay = '';
  let cachedTodayKey = '';
  let todayFrom = 0, todayUntil = 0;
  let cachedTodayRev = -1;
  let cachedTodayUsage = { day: '', costUsd: 0, totalTokens: 0, requests: 0 };
  let cachedSidebarKey = '';
  let cachedSidebarRev = -1;
  let sidebarUntil = 0;
  let cachedSidebarAtMs = 0;
  let cachedSidebarUsage = { preset: 'today', day: '', costUsd: 0, totalTokens: 0, requests: 0 };
  let quotaModelUsageCacheRev = -1;
  const quotaModelUsageCache = new Map();

  function enrichQuotasWithForecasts(quotas, now = Date.now()) {
    if (!quotas || !Array.isArray(quotas.groups) || !quotas.groups.length) return quotas;
    const rev = store.getRevision();
    if (rev !== quotaModelUsageCacheRev) {
      quotaModelUsageCache.clear();
      quotaModelUsageCacheRev = rev;
    }
    const hasIndexedAccountQuery = typeof store.getAccountModelUsageInRange === 'function';
    let fallbackRows = null;

    return attachQuotaForecasts(
      quotas,
      (w, { cycleStartMs, endMs, singleWeeklyPoolForAccount }) => {
        if (hasIndexedAccountQuery) {
          const bucket = Math.floor(endMs / 15000);
          const key = `${w.accountId}|${cycleStartMs}|${bucket}`;
          let modelRows = quotaModelUsageCache.get(key);
          if (!modelRows) {
            modelRows = store.getAccountModelUsageInRange(w.accountId, cycleStartMs, endMs);
            quotaModelUsageCache.set(key, modelRows);
            if (quotaModelUsageCache.size > 64) {
              quotaModelUsageCache.delete(quotaModelUsageCache.keys().next().value);
            }
          }
          return summarizePoolUsageForWindow(modelRows, w, { cycleStartMs, endMs, singleWeeklyPoolForAccount });
        }
        if (fallbackRows === null) {
          fallbackRows = cachedRev === rev ? cachedAllRequests : store.listAllRequests();
        }
        return summarizePoolUsageForWindow(fallbackRows, w, { cycleStartMs, endMs, singleWeeklyPoolForAccount });
      },
      { now }
    );
  }

  function computeRangeUsage(startMs, maxMs, poolMatch = null, { localOnly = false } = {}) {
    if (!poolMatch && typeof store.getRangeUsageSummary === 'function') {
      return store.getRangeUsageSummary(startMs, maxMs, { localOnly });
    }
    const rows = cachedRev === store.getRevision() ? cachedAllRequests : store.listAllRequests();
    let requests = 0;
    let costUsd = 0;
    let totalTokens = 0;
    let priced = 0;
    for (const r of rows) {
      if (localOnly && r.isRemote) continue;
      const ts = Number.isFinite(r?.billingTsMs) ? r.billingTsMs : r?.timestampMs;
      if (poolMatch ? !poolMatch(r) : !Number.isFinite(ts) || ts < startMs || ts > maxMs) continue;
      requests++;
      if (Number.isFinite(r.costUsd)) {
        costUsd += r.costUsd;
        priced++;
      }
      totalTokens += (r.inputTokens || 0) + (r.cacheReadTokens || 0) + (r.cacheWriteTokens || 0) + (r.outputTokens || 0);
    }
    if (poolMatch) return { requests, costUsd: requests && !priced ? null : costUsd, totalTokens };
    return { requests, costUsd: Number(costUsd.toFixed(6)), totalTokens };
  }

  function getTodayUsageSummary(now = Date.now(), { localOnly = null } = {}) {
    const scopeLocal = localOnly != null ? Boolean(localOnly) : settings.get()?.multiMachineSync?.sidebarScope === 'local';
    const dayKey = formatLocalDay(now);
    const cacheTag = `${dayKey}|${scopeLocal ? 'local' : 'all'}`;
    const rev = store.getRevision();
    if (cachedTodayRev === rev && cachedTodayKey === cacheTag && now >= todayFrom && now < todayUntil) {
      return cachedTodayUsage;
    }
    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);
    const startMs = +startOfToday;
    const endOfToday = new Date(startOfToday);
    endOfToday.setDate(endOfToday.getDate() + 1);
    const maxMs = Math.min(now, +endOfToday - 1);
    const summary = computeRangeUsage(startMs, maxMs, null, { localOnly: scopeLocal });
    cachedTodayUsage = {
      day: dayKey,
      scope: scopeLocal ? 'local' : 'all',
      costUsd: summary.costUsd,
      totalTokens: summary.totalTokens,
      requests: summary.requests
    };
    todayFrom = now;
    todayUntil = Math.min(now + 10000, store.nextBillingAfter?.(now) ?? now + 1);
    cachedTodayKey = cacheTag;
    cachedTodayRev = rev;
    return cachedTodayUsage;
  }

  function getSidebarUsageSummary(now = Date.now(), { quotas = null, preset = null, localOnly = null } = {}) {
    const cfg = settings.get();
    const rangePreset = preset || cfg.sidebarUsageRange || 'today';
    const scopeLocal = localOnly != null ? Boolean(localOnly) : cfg.multiMachineSync?.sidebarScope === 'local';
    const dayKey = formatLocalDay(now);
    if (rangePreset === 'today') {
      const today = getTodayUsageSummary(now, { localOnly: scopeLocal });
      return { preset: 'today', ...today };
    }
    const rev = store.getRevision();
    const weekly = rangePreset === 'weeklyQuota';
    let quotaWindows = [];
    if (weekly) {
      const q = quotas || quotaAdapter?.readAllQuotas?.(now, { persist: false }) || null;
      quotaWindows = q?.flatWindows || [];
    }
    const range = resolveDateRange(rangePreset, { now, quotaWindows });
    const startMs = Number.isFinite(range.start) ? range.start : 0;
    const maxMs = Number.isFinite(range.end) ? Math.max(startMs, Math.min(now, range.end)) : now;
    const cacheKey = `${rangePreset}|${scopeLocal ? 'local' : 'all'}|${dayKey}|${JSON.stringify(range.pools.map(p => [p.key, p.state, p.state === 'active' ? p.startMs : null, p.resetsAtMs]))}`;
    if (
      cachedSidebarRev === rev &&
      cachedSidebarKey === cacheKey &&
      now >= cachedSidebarAtMs && now < sidebarUntil
    ) {
      return { ...cachedSidebarUsage, startMs, endMs: maxMs };
    }
    // Weekly pools can each have a different start, including a trailing-week fallback.
    const summary = computeRangeUsage(startMs, maxMs, weekly ? range.match : null, { localOnly: scopeLocal });
    sidebarUntil = Math.min(now + 10000, store.nextBillingAfter?.(now) ?? now + 1);
    if (weekly || range.status === 'rolling') {
      const width = weekly ? 7 * 86400000 : now - startMs;
      const first = store.nextBillingAfter?.(now - width - 1) ?? now - width;
      sidebarUntil = Math.min(sidebarUntil, first + width + 1);
    }
    cachedSidebarUsage = {
      preset: rangePreset,
      scope: scopeLocal ? 'local' : 'all',
      day: dayKey,
      startMs,
      endMs: maxMs,
      costUsd: summary.costUsd,
      totalTokens: summary.totalTokens,
      requests: summary.requests
    };
    cachedSidebarKey = cacheKey;
    cachedSidebarRev = rev;
    cachedSidebarAtMs = now;
    return cachedSidebarUsage;
  }

  function getRuntimeUpdates(now = Date.now(), options = {}) {
    if (!runtimeUpdatesAdapter) {
      return { updatedAtMs: now, checkedAtMs: null, checksEnabled: true, updateCount: 0, hasUpdates: false, items: [] };
    }
    try {
      return runtimeUpdatesAdapter.readRuntimeUpdates(now, options);
    } catch {
      return { updatedAtMs: now, checkedAtMs: null, checksEnabled: true, updateCount: 0, hasUpdates: false, items: [] };
    }
  }

  async function checkRuntimeUpdates(now = Date.now()) {
    if (!runtimeUpdatesAdapter) {
      return getRuntimeUpdates(now);
    }
    return runtimeUpdatesAdapter.checkNow(now);
  }
  function tickAlerts(now = Date.now()) {
    syncAll({ nonBlocking: true });
    const cfg = settings.get();
    const resolvedState = getResolvedState();
    const since = Math.max(started, now - 1800000);
    const hasIndexedAlertQueries = typeof store.listLocalAlertCandidates === 'function' &&
      typeof store.listLocalTodayIncidentsWithRecovery === 'function';

    let fallbackLocalRequests = null;
    const getFallbackLocalRequests = () => {
      if (fallbackLocalRequests === null) {
        const { allRequests } = getCachedHistory(cfg.anomalyConfig);
        fallbackLocalRequests = allRequests.filter(r => !r.isRemote);
      }
      return fallbackLocalRequests;
    };

    const events = [];
    const alertSource = hasIndexedAlertQueries ? store.listLocalAlertCandidates(since) : getFallbackLocalRequests();
    for (const row of alertSource) {
      if (row.timestampMs < since) {
        if (hasIndexedAlertQueries) continue;
        break;
      }
      if (isCanceledRequest(row)) continue;
      if (row.status === 'error' || (row.retries > 0 && ['region','rate-limit'].includes(row.errorCode))) {
        if (!isErrorResolved(row, ackTsMs, resolvedState)) events.push(row);
      }
    }
    let runs = [];
    try {
      runs = (t3State.readFailedRuns?.(since) || []).filter(r =>
        !isErrorResolved({ id: `failedRun:${r.id}`, timestampMs: r.timestampMs, t3ThreadId: r.t3ThreadId }, ackTsMs, resolvedState)
      );
    } catch { /* T3 may be replacing its projection database. */ }
    const prevAlertSeq = monitor.snapshot().latestSeq;
    monitor.evaluate(events.concat(runs), cfg.alertConfig, now);
    const nextAlertSeq = monitor.snapshot().latestSeq;

    const revision = store.getRevision();
    const todayKey = formatLocalDay(now);
    if (revision !== countRevision || countDay !== todayKey || nextAlertSeq !== prevAlertSeq) {
      let todayRows;
      if (hasIndexedAlertQueries) {
        const startOfToday = new Date(now);
        startOfToday.setHours(0, 0, 0, 0);
        todayRows = store.listLocalTodayIncidentsWithRecovery(+startOfToday);
      } else {
        todayRows = getFallbackLocalRequests();
      }
      const { summary } = buildErrorInsights(todayRows, { match: () => true }, { errorOnlyToday: true, includeRetried: true }, [], ackTsMs, now, resolvedState);
      const unresolvedFailedRuns = monitor.snapshot().recentAlerts
        .filter(a => a.errorCode === 'failed' && formatLocalDay(a.createdAtMs) === todayKey)
        .filter(a => !isErrorResolved({ id: getFailedRunResolveId(a), timestampMs: a.createdAtMs, t3ThreadId: a.t3ThreadId }, ackTsMs, resolvedState))
        .length;
      counts = {
        unreadCount: summary.unreadCount + unresolvedFailedRuns,
        unreadRecoveredCount: summary.unreadRecoveredCount,
        unreadIncidents: summary.unreadIncidents + unresolvedFailedRuns,
        activeBrokenThreads: summary.activeBrokenThreads
      };
      countRevision = revision;
      countDay = todayKey;
    }
  }
  function acknowledgeErrors(ts = Date.now()) {
    const baseTs = Number.isFinite(Number(ts)) ? Number(ts) : Date.now();
    ackTsMs = Math.max(baseTs, ackTsMs, getMaxIncidentTs());
    resolvedIds.clear();
    resolvedSessions.clear();
    store.setMeta('error_ack_ts_ms', ackTsMs);
    persistResolvedItems();
    countRevision = -1;
    tickAlerts(baseTs);
    return { ackTsMs, ...counts };
  }
  function resolveErrors(params = {}, now = Date.now()) {
    const rawScope = typeof params?.scope === 'string' && params.scope.trim()
      ? params.scope.trim()
      : (params?.id ? 'item' : params?.sessionKey ? 'session' : 'all');
    if (rawScope === 'all') {
      const res = acknowledgeErrors(now);
      return { ...res, resolved: true };
    } else if (rawScope === 'session') {
      const keys = [params?.sessionKey, params?.t3ThreadId, params?.nativeSessionId]
        .map(v => String(v || '').trim())
        .filter(Boolean);
      if (!keys.length) {
        throw Object.assign(new Error('缺少要标记已解决的会话标识'), { statusCode: 400 });
      }
      const upTo = Number(params?.upToTsMs);
      const { maxTs, relatedKeys, incidentIds } = collectSessionIncidents(keys);
      const cutoff = Math.max(now, Number.isFinite(upTo) ? upTo : 0, maxTs);
      for (const key of relatedKeys) {
        resolvedSessions.set(key, Math.max(resolvedSessions.get(key) || 0, cutoff));
      }
      for (const id of incidentIds) {
        resolvedIds.add(id);
      }
      persistResolvedItems();
    } else if (rawScope === 'item') {
      const id = String(params?.id || '').trim();
      if (!id) {
        throw Object.assign(new Error('缺少要标记已解决的报错记录标识'), { statusCode: 400 });
      }
      resolvedIds.add(id);
      persistResolvedItems();
    } else {
      throw Object.assign(new Error(`不支持的标记范围: ${rawScope}`), { statusCode: 400 });
    }
    countRevision = -1;
    tickAlerts(now);
    return { ackTsMs, ...counts, resolved: true };
  }
  const getAlerts = () => ({ ...counts, ...monitor.snapshot() });
  let lastSyncAtMs = 0;
  const SYNC_MIN_INTERVAL_MS = 1500;

  // Revision-keyed analytics cache so 50k+ rows are NOT re-loaded/re-sorted on every query (fixes P2 #15)
  let cachedRev = -1;
  let cachedAnomalyKey = '';
  let cachedAllRequests = [];
  let cachedAnomalyResult = null;
  let cachedFacets = null;
  const heatmapCache = new Map();
  const summaryCache = new Map();

  // Sliding-window streaming TPS sampler keyed by messageId (fixes P2 #12)
  const streamingSamples = new Map(); // messageId -> { chars, atMs, emaTps }

  function syncAll({ force = false, includeFolderSync = !deferFolderSync, nonBlocking = false } = {}) {
    const now = Date.now();
    if (!force && store.isWriteBusy?.()) return;
    if (!force && now - lastSyncAtMs < SYNC_MIN_INTERVAL_MS) return;
    const runAdapters = () => {
      try { antigravityAdapter.syncAll(); } catch {}
      try { codexAdapter.syncAll({ budgetMs: nonBlocking ? 700 : Infinity }); } catch {}
      // Reconcile stored requests whenever T3 Code resolves nativeSessionId -> t3ThreadId (fixes P1 #3)
      // and backfill readable titles for Antigravity native subagents & Codex standalone sessions.
      try {
        const idx = t3State.readThreadIndex?.() || { nativeToThread: new Map() };
        const sessionTitles = new Map();
        try {
          const agyTitles = antigravityAdapter.collectSessionTitles?.(idx);
          if (agyTitles) {
            for (const [sid, title] of agyTitles.entries()) {
              if (title) sessionTitles.set(sid, title);
            }
          }
        } catch {}
        try {
          const codexTitles = codexAdapter.collectSessionTitles?.(idx);
          if (codexTitles) {
            for (const [sid, title] of codexTitles.entries()) {
              if (title && !sessionTitles.has(sid)) sessionTitles.set(sid, title);
            }
          }
        } catch {}
        store.syncThreadLinks?.(idx.nativeToThread, sessionTitles);
      } catch {}
    };
    if (nonBlocking && typeof store.runNonBlockingWrite === 'function') {
      store.runNonBlockingWrite(runAdapters);
    } else {
      runAdapters();
    }
    // Run opt-in multi-machine folder sync synchronously only when not offloaded to async daemon scheduler
    if (includeFolderSync) {
      try {
        folderSync?.sync({ force, now });
      } catch {}
    }
    // A slow scan must not make the next queued live/status request immediately scan again.
    lastSyncAtMs = Date.now();
  }

  function getCachedHistory(anomalyConfig) {
    const rev = store.getRevision();
    const localLabel = folderSync?.getLocalMachineLabel?.() || '本机';
    const aKey = JSON.stringify({ anomalyConfig: anomalyConfig || {}, localLabel });
    if (cachedRev === rev && cachedAnomalyKey === aKey && cachedAnomalyResult) {
      return { allRequests: cachedAllRequests, anomalyResult: cachedAnomalyResult, facets: cachedFacets };
    }
    const delta = store.readHistory?.(cachedAnomalyKey === aKey ? cachedAllRequests : null, localLabel);
    cachedAllRequests = delta?.rows ?? store.listAllRequests().map(r => (
      r.isRemote
        ? { ...r, machineId: r.machineId || 'remote', machineLabel: r.machineLabel || r.machineId || '远端电脑' }
        : { ...r, machineId: 'local', machineLabel: r.machineLabel || localLabel }
    ));
    cachedAnomalyResult = delta?.changed && cachedAnomalyResult
      ? updateCacheAnomalies(cachedAnomalyResult, cachedAllRequests, delta.changed, anomalyConfig)
      : detectCacheAnomalies(cachedAllRequests, anomalyConfig);

    const accountsSet = new Set();
    const modelsSet = new Set();
    const sessionsMap = new Map();
    const machinesMap = new Map();
    for (const r of cachedAllRequests) {
      if (r.accountId) accountsSet.add(r.accountId);
      if (r.modelId) modelsSet.add(r.modelId);
      const mId = r.isRemote ? (r.machineId || 'remote') : 'local';
      let mEntry = machinesMap.get(mId);
      if (!mEntry) {
        mEntry = {
          id: mId,
          label: r.machineLabel || (r.isRemote ? mId : localLabel),
          isLocal: !r.isRemote,
          requests: 0
        };
        machinesMap.set(mId, mEntry);
      }
      mEntry.requests++;
      const sKey = r.t3ThreadId || r.nativeSessionId;
      if (sKey) {
        const existingSession = sessionsMap.get(sKey);
        if (!existingSession) {
          sessionsMap.set(sKey, {
            id: sKey,
            title: r.t3ThreadTitle || r.nativeSessionId.slice(0, 16),
            hasTitle: Boolean(r.t3ThreadTitle),
            accountId: r.accountId
          });
        } else if (!existingSession.hasTitle && r.t3ThreadTitle) {
          existingSession.title = r.t3ThreadTitle;
          existingSession.hasTitle = true;
        }
      }
    }
    const machines = [...machinesMap.values()].sort((a, b) =>
      Number(b.isLocal) - Number(a.isLocal) || b.requests - a.requests || a.label.localeCompare(b.label)
    );
    cachedFacets = {
      drivers: [...new Set(cachedAllRequests.map(r => r.providerDriver).filter(Boolean))].sort(),
      accounts: [...accountsSet].sort(),
      models: [...modelsSet].sort(),
      machines,
      sessions: [...sessionsMap.values()].slice(0, 100)
    };
    cachedRev = rev;
    cachedAnomalyKey = aKey;
    if (!delta?.changed) heatmapCache.clear();
    else for (const [key, entry] of heatmapCache) {
      // Do not retain discarded requests across multiple revisions.
      if (entry.changed) heatmapCache.delete(key);
      else entry.changed = delta.changed;
    }
    summaryCache.clear();
    return { allRequests: cachedAllRequests, anomalyResult: cachedAnomalyResult, facets: cachedFacets };
  }

  function sampleLiveStreamingTps(streaming, now) {
    if (!streaming?.active || !streaming.messageId || !streaming.chars) return null;
    const prev = streamingSamples.get(streaming.messageId);
    let tps = null;
    if (prev && streaming.chars > prev.chars) {
      const dtMs = Math.max(200, now - prev.atMs);
      const dChars = streaming.chars - prev.chars;
      const instTps = ((dChars / 3.2) * 1000) / dtMs;
      tps = prev.emaTps != null ? Number((prev.emaTps * 0.55 + instTps * 0.45).toFixed(1)) : Number(instTps.toFixed(1));
      streamingSamples.set(streaming.messageId, { chars: streaming.chars, atMs: now, emaTps: tps });
    } else if (prev) {
      tps = prev.emaTps;
    } else {
      streamingSamples.set(streaming.messageId, { chars: streaming.chars, atMs: now, emaTps: null });
    }
    if (streamingSamples.size > 16) {
      streamingSamples.delete(streamingSamples.keys().next().value);
    }
    return tps;
  }

  /**
   * Real-time thread snapshot powering Feature 1 & Feature 2.
   * Uses indexed DB lookup instead of loading full history (fixes P2 #15).
   * Respects `allowFallback: false` for desktop injected client (fixes P1 #2).
   */
  function readThreadSnapshot(requestedThreadId, { now, allowFallback }) {
    syncAll({ nonBlocking: true });
    const execution = t3State.readThreadExecution(requestedThreadId, now, { allowFallback });
    const quotas = enrichQuotasWithForecasts(quotaAdapter.readAllQuotas(now), now);

    let liveContext = null;
    if (execution && !execution.unresolved) {
      // Ordered natives already put selectedRun's resolved provider_thread first (fixes P1 #3)
      for (const n of execution.natives || []) {
        if (n.driver === 'antigravity') {
          liveContext = antigravityAdapter.readLiveContext(n.accountId, n.nativeSessionId);
          if (liveContext) break;
        } else if (n.driver === 'codex') {
          liveContext = codexAdapter.readLiveContext(n.nativeSessionId);
          if (liveContext) break;
        }
      }

      // Indexed lookup fallback (O(log N), never scans whole table) (fixes P2 #15)
      if (!liveContext) {
        const nativeIds = (execution.natives || []).map(n => n.nativeSessionId);
        const recentRows = typeof store.listRecentRequestsForThread === 'function'
          ? store.listRecentRequestsForThread(execution.threadId, nativeIds, 500)
          : (() => {
              const single = store.getLatestRequestForThread(execution.threadId, nativeIds);
              return single ? [single] : [];
            })();
        const hit = recentRows[0] || null;
        if (hit) {
          const sameSessionRows = recentRows.filter(r => r.nativeSessionId === hit.nativeSessionId);
          const usageSummary = summarizeThreadUsageMetrics(sameSessionRows, { now, lastRequestAtMs: hit.timestampMs });
          const turnCacheHit = computeTurnCacheHit(sameSessionRows, { newestFirst: true });
          const fallbackCompactions = sameSessionRows.reduce((acc, r) => acc + (r.compactionBefore ? 1 : 0), 0);
          const sessionStats = summarizeSessionStats(sameSessionRows.slice().reverse(), {
            latestCacheHitPercent: turnCacheHit ?? hit.cacheHitPercent,
            compactions: fallbackCompactions
          });
          const used = hit.contextUsedTokens ?? (hit.inputTokens + hit.cacheReadTokens + hit.cacheWriteTokens);
          const max = hit.contextMaxTokens;
          const resolvedTps = usageSummary.decodeSpeed ?? usageSummary.outputThroughput ?? hit.tps;
          const resolvedTpsKind = usageSummary.decodeSpeed != null
            ? 'generation'
            : (usageSummary.outputThroughput != null ? 'e2e-estimate' : hit.tpsKind);
          const resolvedTpsEstimated = usageSummary.decodeSpeed != null
            ? false
            : (usageSummary.outputThroughput != null ? true : hit.tpsEstimated);
          liveContext = {
            providerDriver: hit.providerDriver,
            accountId: hit.accountId,
            nativeSessionId: hit.nativeSessionId,
            modelRaw: hit.modelRaw,
            modelId: hit.modelId,
            usedTokens: used,
            maxTokens: max,
            usedPercent: max ? Number(((used / max) * 100).toFixed(1)) : null,
            categories: [],
            compactions: fallbackCompactions,
            cacheReadTokens: hit.cacheReadTokens,
            inputTokens: hit.inputTokens,
            outputTokens: hit.outputTokens,
            cacheHitPercent: turnCacheHit ?? hit.cacheHitPercent,
            ttftMs: usageSummary.ttftMs ?? hit.ttftMs,
            ttftSamples: usageSummary.ttftSamples,
            streamingMs: hit.streamingMs,
            durationMs: hit.durationMs,
            decodeSpeed: usageSummary.decodeSpeed,
            decodeSamples: usageSummary.decodeSamples,
            callTps: usageSummary.callTps,
            outputThroughput: usageSummary.outputThroughput,
            throughputSamples: usageSummary.throughputSamples,
            tps: resolvedTps,
            tpsKind: resolvedTpsKind,
            tpsEstimated: resolvedTpsEstimated,
            lastRequestAtMs: hit.timestampMs,
            cacheWindowMs: sessionStats.cacheWindowMs || 300000,
            sessionStats
          };
        }
      }

      // Sliding-window live TPS ONLY when assistant message is actively streaming (fixes P2 #12)
      const liveTps = sampleLiveStreamingTps(execution.streaming, now);
      if (execution.streaming?.active && liveTps != null) {
        liveContext = {
          ...(liveContext || {
            providerDriver: execution.natives?.[0]?.driver || 'unknown',
            accountId: execution.accountId,
            modelRaw: execution.selectedModel,
            modelId: execution.selectedModel,
            usedTokens: null,
            maxTokens: null,
            usedPercent: null,
            categories: [],
            compactions: 0,
            cacheReadTokens: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheHitPercent: null,
            ttftMs: null,
            ttftSamples: 0,
            streamingMs: null,
            durationMs: null,
            decodeSpeed: null,
            decodeSamples: 0,
            callTps: null,
            outputThroughput: null,
            throughputSamples: 0,
            lastRequestAtMs: now,
            cacheWindowMs: 300000
          }),
          liveStreaming: true,
          liveTps,
          tps: liveTps,
          tpsKind: 'live-stream',
          tpsEstimated: true,
          stale: false
        };
      }
      if (liveContext) {
        const ts = execution.threadStats || null;
        const baseStats = liveContext.sessionStats || summarizeSessionStats([]);
        const resolvedTurnCount = ts?.turnCount != null && ts.turnCount > 0
          ? ts.turnCount
          : (baseStats.turnCount ?? (execution.run ? 1 : null));
        const resolvedStepCount = baseStats.stepCount != null && ts?.stepCount != null
          ? Math.max(baseStats.stepCount, ts.stepCount)
          : (baseStats.stepCount ?? ts?.stepCount ?? (execution.totalSteps > 0 ? execution.totalSteps : null));
        const resolvedToolCount = ts?.toolCount != null
          ? ts.toolCount
          : baseStats.toolCount;
        const resolvedToolTimeMs = ts?.toolTimeMs != null
          ? ts.toolTimeMs
          : baseStats.toolTimeMs;
        liveContext = {
          ...liveContext,
          sessionStats: {
            ...baseStats,
            turnCount: resolvedTurnCount,
            stepCount: resolvedStepCount,
            toolCount: resolvedToolCount,
            toolTimeMs: resolvedToolTimeMs
          }
        };
      }
    }

    if (liveContext) {
      liveContext.stale = isUsageStale(liveContext.lastRequestAtMs, now, Boolean(liveContext.liveStreaming));
    }
    if (liveContext && Number.isFinite(liveContext.lastRequestAtMs) && liveContext.cacheWindowMs) {
      const ageMs = Math.max(0, now - liveContext.lastRequestAtMs);
      liveContext.cacheAgeMs = ageMs;
      liveContext.cacheRemainingMs = Math.max(0, liveContext.cacheWindowMs - ageMs);
    }

    const resolvedState = getResolvedState();
    const threadErrors = execution?.threadId && !execution.unresolved
      ? (store.listThreadIncidents?.(execution.threadId, (execution.natives || []).map(n => n.nativeSessionId), now - 1800000) || [])
          .filter(r => !isCanceledRequest(r))
          .map(r => ({ ...r, resolved: isErrorResolved(r, ackTsMs, resolvedState) }))
      : [];
    return {updatedAtMs: now, thread: execution, context: liveContext, quotas, threadErrors,
      dbUnavailable: Boolean(execution?.dbUnavailable || (!execution && requestedThreadId && !allowFallback))};
  }

  function getLocalSidebarThreadStatuses(now = Date.now()) {
    return t3State.readSidebarThreadStatuses?.(now) || {
      environmentId: '',
      threads: {},
      counts: { needsInput: 0, running: 0, unreadFailed: 0, unreadDone: 0, recent: 0 }
    };
  }

  function getLocalCommonShell({ now = Date.now(), execution = null, quotas } = {}) {
    if (!quotas) {
      syncAll({ nonBlocking: true });
      quotas = quotaAdapter.readAllQuotas(now);
    }
    const cfg = settings.get();
    const threadResolvedTs = execution?.threadId ? (resolvedSessions.get(execution.threadId) || 0) : 0;
    const currentUnread = execution?.threadId && !execution.unresolved
      ? store.countThreadUnread?.(execution.threadId, Math.max(ackTsMs, threadResolvedTs, new Date(now).setHours(0, 0, 0, 0) - 1)) || 0 : 0;
    const todayUsage = getTodayUsageSummary(now);
    const sidebarUsage = getSidebarUsageSummary(now, { quotas, preset: cfg.sidebarUsageRange });
    const runtimeUpdates = getRuntimeUpdates(now);
    const sidebarThreadStatuses = getLocalSidebarThreadStatuses(now);
    return {
      updatedAtMs: now,
      settings: cfg,
      globalAlerts: { ...counts, otherUnreadCount: Math.max(0, counts.unreadCount - currentUnread), latestAlert: monitor.snapshot().latestAlert },
      todayUsage,
      sidebarUsage,
      runtimeUpdates,
      sidebarThreadStatuses
    };
  }

  function getExactLocalThreadSnapshot(threadId, {now = Date.now()} = {}) {
    return readThreadSnapshot(threadId, {now, allowFallback: false});
  }

  function getLiveThreadSnapshot(threadId = '', {now = Date.now(), allowFallback = true} = {}) {
    const {dbUnavailable, ...exact} = readThreadSnapshot(threadId, {now, allowFallback});
    return {...getLocalCommonShell({now, execution: exact.thread, quotas: exact.quotas}), ...exact};
  }

  function dashboardFailures(query, now) {
    const machineFilter = query.machine || 'all';
    const failedRuns = (machineFilter === 'all' || machineFilter === 'local')
      ? monitor.snapshot().recentAlerts
          .filter(a => a.errorCode === 'failed')
          .map(a => ({ ...a, resolveId: getFailedRunResolveId(a) }))
      : [];
    // A failed run may never have produced a provider request, including before daemon startup.
    if ((machineFilter === 'all' || machineFilter === 'local') && query.errorSession && !failedRuns.some(a => a.t3ThreadId === query.errorSession)) {
      const thread = t3State.readThreadExecution?.(query.errorSession, now, { allowFallback: false });
      if (thread?.run?.status === 'failed') {
        const createdAtMs = thread.run.completedAtMs || thread.run.startedAtMs;
        failedRuns.push({
          modelId: thread.selectedModel, accountId: thread.accountId, t3ThreadId: thread.threadId,
          t3ThreadTitle: thread.title, createdAtMs,
          resolveId: `failedRun:${thread.threadId}:${createdAtMs || 0}`
        });
      }
    }
    return failedRuns;
  }

  // Only transfer the live state unavailable to the read-only analytics worker.
  function dashboardInputs(query, now) {
    const cfg = settings.get();
    return {
      cfg: { anomalyConfig: cfg.anomalyConfig, defaultRangePreset: cfg.defaultRangePreset },
      localLabel: folderSync?.getLocalMachineLabel?.() || '本机',
      quotas: enrichQuotasWithForecasts(quotaAdapter.readAllQuotas(now), now),
      ackTsMs, resolvedState: getResolvedState(), failedRuns: dashboardFailures(query, now)
    };
  }

  /**
   * Full dashboard & request explorer data powering Features 3, 4, 5.
   * Anomaly detection runs over full chronological history for accurate baselines,
   * while badge counts (`anomalySummary`) are scoped to the currently selected filter! (fixes P3)
   */
  function getDashboardData(query = {}, { now = Date.now(), forceSync = false, csvOnly = false, inputs = null } = {}) {
    if (!inputs) syncAll({ force: forceSync });
    const cfg = inputs?.cfg ?? settings.get();
    const quotas = inputs?.quotas ?? enrichQuotasWithForecasts(quotaAdapter.readAllQuotas(now), now);
    const { allRequests, anomalyResult, facets } = getCachedHistory(cfg.anomalyConfig);

    const preset = query.preset || cfg.defaultRangePreset || 'weeklyQuota';
    const accountFilter = query.account || 'all';
    const machineFilter = query.machine || 'all';
    const requestedPage = Math.max(1, Math.trunc(Number(query.page)) || 1);
    const pageSize = Math.min(200, Math.max(10, Math.trunc(Number(query.pageSize)) || 50));

    const matchMachine = r => machineFilter === 'all'
      ? true
      : machineFilter === 'local'
        ? !r.isRemote
        : (r.machineId || 'local') === machineFilter;

    const machineScoped = machineFilter !== 'all' ? allRequests.filter(matchMachine) : allRequests;
    const accountScoped = accountFilter !== 'all'
      ? machineScoped.filter(r => r.accountId === accountFilter)
      : machineScoped;

    const range = resolveDateRange(preset, {
      now,
      customStart: query.start || '',
      customEnd: query.end || '',
      quotaWindows: quotas.flatWindows,
      accountId: accountFilter
    });

    const siblingRange = accountFilter === 'all' ? range : resolveDateRange(preset, {
      now, customStart: query.start, customEnd: query.end, quotaWindows: quotas.flatWindows, accountId: 'all'
    });
    const result = buildRequestLedger(allRequests, range, query, anomalyResult, csvOnly, siblingRange);
    if (csvOnly) return result;
    const { filtered, ledger, anomalies } = result;

    const hasRequestScopedFilter = Boolean(
      (query.model && query.model !== 'all') ||
      (query.driver && query.driver !== 'all') ||
      (query.sourceGroup && query.sourceGroup !== 'all') ||
      (query.status && query.status !== 'all') ||
      (query.errorCode && query.errorCode !== 'all') ||
      [true, 'true', '1'].includes(query.onlyAnomalies) ||
      [true, 'true', '1'].includes(query.onlyModelMismatch) ||
      String(query.session || query.q || '').trim() ||
      query.day ||
      query.requestId
    );
    const overviewLedger = hasRequestScopedFilter
      ? buildRequestLedger(allRequests, range, { account: accountFilter, machine: machineFilter }, anomalyResult, false, siblingRange).ledger
      : ledger;

    const poolSig = (range.pools || []).map(p => `${p.key}:${p.state}:${p.startMs}:${p.resetsAtMs}`).join('|');
    const sumKey = `${store.getRevision()}::${accountFilter}::${machineFilter}::${range.preset}::${range.start}::${Math.floor(range.end / 10000)}::${poolSig}`;
    let summary = summaryCache.get(sumKey);
    if (!summary) {
      summary = summarizeAnalytics(accountScoped, range, anomalyResult.anomalies);
      summaryCache.set(sumKey, summary);
      if (summaryCache.size > 16) summaryCache.delete(summaryCache.keys().next().value);
    }

    const dayKey = formatLocalDay(now);
    const hmKey = JSON.stringify([accountFilter, machineFilter, dayKey]);
    const savedHeatmap = heatmapCache.get(hmKey);
    let heatmap = savedHeatmap?.value;
    if (!heatmap || savedHeatmap.changed) {
      heatmap = build53WeekHeatmap(accountScoped, now, heatmap, savedHeatmap?.changed);
      heatmapCache.set(hmKey, { value: heatmap });
      if (heatmapCache.size > 16) heatmapCache.delete(heatmapCache.keys().next().value);
    }

    const totalFiltered = filtered.length;
    const page = Math.min(requestedPage, Math.max(1, Math.ceil(totalFiltered / pageSize)));
    const startIdx = (page - 1) * pageSize;
    const pageItems = filtered.slice(startIdx, startIdx + pageSize);

    // Per-account usage totals within the currently selected range (for Account Quota cards)
    const accountUsage = Object.create(null);
    for (const r of machineScoped) {
      if (!range.match(r)) continue;
      const aid = r.accountId || 'unknown';
      let bucket = accountUsage[aid];
      if (!bucket) {
        bucket = { requests: 0, totalTokens: 0, costUsd: 0, errors: 0 };
        accountUsage[aid] = bucket;
      }
      bucket.requests++;
      bucket.totalTokens += (r.inputTokens || 0) + (r.cacheReadTokens || 0) + (r.cacheWriteTokens || 0) + (r.outputTokens || 0);
      bucket.costUsd += (r.costUsd || 0);
      if (r.status === 'error' && !isCanceledRequest(r)) bucket.errors++;
    }

    const resolvedState = inputs?.resolvedState ?? getResolvedState();
    const ack = inputs?.ackTsMs ?? ackTsMs;
    const errorInsights = buildErrorInsights(accountScoped, range, query, summary.models, ack, now, resolvedState);
    const effectiveDay = errorInsights.summary.scopeDay;
    const failedRuns = inputs?.failedRuns ?? dashboardFailures(query, now);
    errorInsights.failedRuns = failedRuns
      .filter(a =>
        (effectiveDay ? effectiveDay === formatLocalDay(a.createdAtMs) : range.match({ timestampMs:a.createdAtMs, accountId:a.accountId, modelId:a.modelId })) &&
        (accountFilter === 'all' || accountFilter === a.accountId) &&
        (!query.errorSession || a.t3ThreadId === query.errorSession) &&
        (!query.errorModel || query.errorModel === 'all' || query.errorModel === a.modelId) &&
        (!query.errorCode || query.errorCode === 'all' || query.errorCode === 'failed'))
      .map(a => ({
        ...a,
        resolved: isErrorResolved({ id: a.resolveId, timestampMs: a.createdAtMs, t3ThreadId: a.t3ThreadId }, ack, resolvedState)
      }));
    const unresolvedFailedRuns = errorInsights.failedRuns.filter(a => !a.resolved).length;
    errorInsights.summary.unresolvedFailedRuns = unresolvedFailedRuns;
    errorInsights.summary.unreadCount += unresolvedFailedRuns;
    errorInsights.summary.unreadIncidents += unresolvedFailedRuns;
    return {
      updatedAtMs: now,
      range: {
        preset: range.preset,
        status: range.status,
        start: range.start,
        end: range.end,
        resetsAtMs: range.resetsAtMs,
        pools: range.pools
      },
      quotas,
      errorInsights,
      accountUsage,
      summary,
      heatmap,
      anomalySummary: {
        ...anomalies,
        total: anomalies.cleared + anomalies.dropped + anomalies.missed,
        allHistoryTotal: anomalyResult.summary.total
      },
      facets,
      overviewLedger,
      requestsLedger: ledger,
      requests: {
        total: totalFiltered,
        page,
        pageSize,
        totalPages: Math.max(1, Math.ceil(totalFiltered / pageSize)),
        items: pageItems
      },
      diagnostics: {
        antigravity: antigravityAdapter.getDiagnostics?.() || {},
        codex: codexAdapter.getDiagnostics?.() || {}
      },
      multiMachineSync: folderSync?.getStatus?.(now) || null
    };
  }

  return {
    syncAll,
    getAlerts, tickAlerts, acknowledgeErrors, resolveErrors, testAlert: () => monitor.test(settings.get().alertConfig),
    getTodayUsageSummary,
    getSidebarUsageSummary,
    getRuntimeUpdates,
    checkRuntimeUpdates,
    getLiveThreadSnapshot,
    getExactLocalThreadSnapshot,
    getLocalCommonShell,
    getLocalSidebarThreadStatuses,
    exportRequestsCsv: (query, options) => getDashboardData(query, { ...options, csvOnly: true }),
    dashboardInputs, getDashboardData
  };
}
