import { requestPoolKey } from './weekly-window.mjs';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

export const DEFAULT_MIN_USED_PERCENT_FOR_CAPACITY = 5;
export const DEFAULT_MIN_ELAPSED_MS_FOR_PACE = 30 * 60 * 1000;
export const DEFAULT_MIN_USED_PERCENT_FOR_PACE = 1;
export const DEFAULT_STALE_GAP_MS = 30 * 60 * 1000;

function roundTo(value, digits = 1) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function isWeeklyQuotaWindow(w) {
  if (!w || typeof w !== 'object') return false;
  if (w.kind === 'weekly') return true;
  return Number.isFinite(w.windowDurationMins) && w.windowDurationMins >= 1440;
}

/**
 * Determine whether a grouped or raw request record belongs to a given quota window's pool.
 */
export function matchesWindowPool(row, w, { singleWeeklyPoolForAccount = false } = {}) {
  if (!row || !w) return false;
  if (String(row.accountId || '') !== String(w.accountId || '')) return false;

  const poolKey = String(w.poolKey || '');
  const driver = String(w.driver || '');
  const reqPool = requestPoolKey(row);

  if (driver === 'codex' || poolKey === 'codex' || poolKey.startsWith('codex:')) {
    return reqPool === 'codex' || String(row.providerDriver || '') === 'codex';
  }
  if (driver === 'antigravity') {
    if (poolKey === 'gemini' || poolKey === '3p' || poolKey === 'argon') {
      return reqPool === poolKey;
    }
  }
  if (poolKey && reqPool && poolKey === reqPool) return true;
  if (singleWeeklyPoolForAccount) return true;
  return false;
}

/**
 * Aggregate account-wide (local + synced remote) usage for one weekly window from grouped model rows or raw requests.
 */
export function summarizePoolUsageForWindow(rows, w, { cycleStartMs, endMs, singleWeeklyPoolForAccount = false } = {}) {
  let requests = 0;
  let pricedRequests = 0;
  let costUsd = 0;
  let totalTokens = 0;
  let includesRemoteSync = false;
  let maxBillingTsMs = null;

  for (const r of rows || []) {
    if (!matchesWindowPool(r, w, { singleWeeklyPoolForAccount })) continue;
    // Grouped SQL rows already filtered by [cycleStartMs, endMs]; raw request rows need timestamp filtering
    if (r.requests == null) {
      const ts = Number.isFinite(r.billingTsMs) ? r.billingTsMs : r.timestampMs;
      if (!Number.isFinite(ts) || ts < cycleStartMs || ts > endMs) continue;
      requests += 1;
      if (Number.isFinite(r.costUsd)) {
        pricedRequests += 1;
        costUsd += r.costUsd;
      }
      totalTokens += (r.inputTokens || 0) + (r.cacheReadTokens || 0) + (r.cacheWriteTokens || 0) + (r.outputTokens || 0);
      if (r.isRemote) includesRemoteSync = true;
      if (maxBillingTsMs == null || ts > maxBillingTsMs) maxBillingTsMs = ts;
    } else {
      const cnt = Number(r.requests) || 0;
      if (cnt <= 0) continue;
      requests += cnt;
      pricedRequests += Number(r.pricedRequests) || 0;
      costUsd += Number(r.costUsd) || 0;
      totalTokens += Number(r.totalTokens) || 0;
      if (r.isRemote) includesRemoteSync = true;
      if (Number.isFinite(r.maxBillingTsMs) && (maxBillingTsMs == null || r.maxBillingTsMs > maxBillingTsMs)) {
        maxBillingTsMs = r.maxBillingTsMs;
      }
    }
  }

  return {
    requests,
    pricedRequests,
    costUsd: Number(costUsd.toFixed(6)),
    totalTokens: Math.round(totalTokens),
    includesRemoteSync,
    maxBillingTsMs
  };
}

/**
 * Compute weekly quota pace forecast (Magpie `pace` style) and implied full-cycle budget
 * (Magpie Quota Estimator `recorded_usage / used_ratio` with >=5% sample guardrail).
 */
export function computeWindowForecast(
  w,
  poolUsage = null,
  {
    now = Date.now(),
    minUsedPercentForCapacity = DEFAULT_MIN_USED_PERCENT_FOR_CAPACITY,
    minElapsedMsForPace = DEFAULT_MIN_ELAPSED_MS_FOR_PACE,
    minUsedPercentForPace = DEFAULT_MIN_USED_PERCENT_FOR_PACE,
    staleGapMs = DEFAULT_STALE_GAP_MS
  } = {}
) {
  if (!isWeeklyQuotaWindow(w)) return null;

  const durationMs = Number.isFinite(w.windowDurationMins) && w.windowDurationMins > 0
    ? w.windowDurationMins * 60 * 1000
    : WEEK_MS;
  const resetsAtMs = Number.isFinite(w.resetsAtMs) ? w.resetsAtMs : null;
  const rawUsed = Number.isFinite(w.usedPercentExact)
    ? w.usedPercentExact
    : (Number.isFinite(w.usedPercent) ? w.usedPercent : null);
  const usedPct = rawUsed != null ? Math.min(100, Math.max(0, rawUsed)) : null;

  const spentRequests = Number(poolUsage?.requests) || 0;
  const pricedRequests = Number(poolUsage?.pricedRequests) || 0;
  const spentCostUsd = Number.isFinite(poolUsage?.costUsd) ? roundTo(poolUsage.costUsd, 2) : 0;
  const spentTokens = Number.isFinite(poolUsage?.totalTokens) ? Math.round(poolUsage.totalTokens) : 0;
  const includesRemoteSync = Boolean(poolUsage?.includesRemoteSync);
  const maxBillingTsMs = Number.isFinite(poolUsage?.maxBillingTsMs) ? poolUsage.maxBillingTsMs : null;
  const observedAtMs = Number.isFinite(w.observedAtMs) ? w.observedAtMs : null;
  const quotaObservationStale = Boolean(
    observedAtMs != null &&
    maxBillingTsMs != null &&
    (maxBillingTsMs - observedAtMs) > staleGapMs
  );

  const base = {
    cycleStartMs: resetsAtMs != null ? resetsAtMs - durationMs : null,
    resetsAtMs,
    durationMs,
    elapsedMs: null,
    remainingMs: null,
    elapsedPercent: null,
    remainingTimePercent: null,

    paceStatus: 'idle',
    paceTone: 'muted',
    burnRatePerDayPct: null,
    safeDailyBudgetPct: null,
    paceRatio: null,
    projectedUsedPercent: null,
    projectedSurplusPercent: null,
    willExhaustBeforeReset: false,
    depletesAtMs: null,
    timeToDepleteMs: null,
    earlyDepleteMs: null,

    capacityStatus: 'idle',
    minUsedPercentForCapacity,
    usedPercentExact: usedPct != null ? roundTo(usedPct, 3) : null,
    spentRequests,
    pricedRequests,
    spentCostUsd,
    spentTokens,
    includesRemoteSync,
    estimatedTotalCostUsd: null,
    estimatedRemainingCostUsd: null,
    estimatedCostPer1PctUsd: null,
    estimatedTotalTokens: null,
    estimatedRemainingTokens: null,
    quotaObservationStale
  };

  if (resetsAtMs == null || usedPct == null) {
    return base;
  }

  const cycleStartMs = resetsAtMs - durationMs;
  base.cycleStartMs = cycleStartMs;

  if (resetsAtMs <= now || w.isExpired) {
    base.elapsedMs = durationMs;
    base.remainingMs = 0;
    base.elapsedPercent = 100;
    base.remainingTimePercent = 0;
    base.paceStatus = 'expired';
    base.capacityStatus = 'expired';
    return base;
  }

  const elapsedMs = Math.max(0, Math.min(durationMs, now - cycleStartMs));
  const remainingMs = Math.max(0, resetsAtMs - now);
  const elapsedRatio = elapsedMs / durationMs;
  base.elapsedMs = Math.round(elapsedMs);
  base.remainingMs = Math.round(remainingMs);
  base.elapsedPercent = roundTo(elapsedRatio * 100, 1);
  base.remainingTimePercent = roundTo(Math.max(0, 100 - elapsedRatio * 100), 1);

  // --- Requirement 1: Pace & 7-day depletion / surplus forecast ---
  if (usedPct <= 0 || w.isIdleFull) {
    base.paceStatus = 'idle';
    base.paceTone = 'muted';
  } else if (usedPct >= 100) {
    base.paceStatus = 'exhausted';
    base.paceTone = 'danger';
    base.projectedUsedPercent = 100;
    base.projectedSurplusPercent = 0;
    base.willExhaustBeforeReset = true;
    base.depletesAtMs = observedAtMs != null ? Math.min(now, observedAtMs) : now;
    base.timeToDepleteMs = 0;
    base.earlyDepleteMs = Math.max(0, resetsAtMs - base.depletesAtMs);
    if (elapsedMs > 0) {
      base.burnRatePerDayPct = roundTo(usedPct / (elapsedMs / DAY_MS), 1);
    }
    base.safeDailyBudgetPct = 0;
  } else if (elapsedMs < minElapsedMsForPace || usedPct < minUsedPercentForPace) {
    base.paceStatus = 'insufficient';
    base.paceTone = 'muted';
    const remDays = remainingMs / DAY_MS;
    if (remDays > 0.05) {
      base.safeDailyBudgetPct = roundTo((100 - usedPct) / remDays, 1);
    }
  } else {
    const elapsedDays = elapsedMs / DAY_MS;
    const elapsedHours = elapsedMs / HOUR_MS;
    const remainingDays = remainingMs / DAY_MS;
    const burnRatePerHour = usedPct / elapsedHours;
    const burnRatePerDay = usedPct / elapsedDays;
    const projectedUsed = usedPct / elapsedRatio;
    const paceRatio = projectedUsed / 100;

    base.burnRatePerDayPct = roundTo(burnRatePerDay, 1);
    base.safeDailyBudgetPct = remainingDays > 0.05 ? roundTo((100 - usedPct) / remainingDays, 1) : null;
    base.paceRatio = roundTo(paceRatio, 2);
    base.projectedUsedPercent = roundTo(projectedUsed, 1);

    if (projectedUsed > 100.05) {
      const timeToDepleteMs = ((100 - usedPct) / burnRatePerHour) * HOUR_MS;
      const depletesAtMs = Math.round(now + timeToDepleteMs);
      const earlyDepleteMs = Math.max(0, resetsAtMs - depletesAtMs);
      base.paceStatus = 'will_exhaust';
      base.willExhaustBeforeReset = true;
      base.projectedSurplusPercent = 0;
      base.timeToDepleteMs = Math.round(timeToDepleteMs);
      base.depletesAtMs = depletesAtMs;
      base.earlyDepleteMs = Math.round(earlyDepleteMs);
      base.paceTone = (projectedUsed >= 120 || timeToDepleteMs <= DAY_MS) ? 'danger' : 'warning';
    } else {
      const surplus = Math.max(0, 100 - projectedUsed);
      base.projectedSurplusPercent = roundTo(surplus, 1);
      base.willExhaustBeforeReset = false;
      base.paceStatus = projectedUsed >= 88 ? 'tight' : 'surplus';
      base.paceTone = projectedUsed >= 88 ? 'warning' : 'success';
    }
  }

  // --- Requirement 2: Implied full-cycle capacity from recorded spend ---
  if (usedPct <= 0 || w.isIdleFull) {
    base.capacityStatus = 'idle';
  } else if (usedPct < minUsedPercentForCapacity) {
    base.capacityStatus = 'low_sample';
  } else if (spentRequests <= 0 || (spentTokens <= 0 && (poolUsage?.costUsd || 0) <= 0)) {
    base.capacityStatus = 'no_usage';
  } else {
    const usedRatio = usedPct / 100;
    const rawSpentCost = Number(poolUsage?.costUsd) || 0;
    if (spentTokens > 0) {
      const estTotalTok = Math.round(spentTokens / usedRatio);
      base.estimatedTotalTokens = estTotalTok;
      base.estimatedRemainingTokens = Math.max(0, estTotalTok - spentTokens);
    }
    if (pricedRequests > 0 && rawSpentCost > 0) {
      const estTotalUsd = rawSpentCost / usedRatio;
      base.capacityStatus = 'ok';
      base.estimatedTotalCostUsd = roundTo(estTotalUsd, 2);
      base.estimatedRemainingCostUsd = roundTo(Math.max(0, estTotalUsd - rawSpentCost), 2);
      base.estimatedCostPer1PctUsd = roundTo(rawSpentCost / usedPct, 2);
    } else {
      base.capacityStatus = 'unpriced';
    }
  }

  return base;
}

/**
 * Enrich a `quotas` object (returned by `quotaAdapter.readAllQuotas`) in place with `forecast`
 * on every weekly window. `getPoolUsage(w, { cycleStartMs, endMs, singleWeeklyPoolForAccount })`
 * returns `{ requests, pricedRequests, costUsd, totalTokens, includesRemoteSync, maxBillingTsMs }`.
 */
export function attachQuotaForecasts(quotas, getPoolUsage, options = {}) {
  if (!quotas || !Array.isArray(quotas.groups)) return quotas;
  const now = Number.isFinite(options.now) ? options.now : Date.now();

  for (const g of quotas.groups) {
    const wins = Array.isArray(g.windows) ? g.windows : [];
    const weeklyCount = wins.filter(isWeeklyQuotaWindow).length;
    const singleWeeklyPoolForAccount = weeklyCount === 1;

    for (const w of wins) {
      if (!isWeeklyQuotaWindow(w)) continue;
      const durationMs = Number.isFinite(w.windowDurationMins) && w.windowDurationMins > 0
        ? w.windowDurationMins * 60 * 1000
        : WEEK_MS;
      const resetsAtMs = Number.isFinite(w.resetsAtMs) ? w.resetsAtMs : null;
      const cycleStartMs = resetsAtMs != null ? resetsAtMs - durationMs : null;
      const endMs = resetsAtMs != null ? Math.min(now, resetsAtMs) : now;

      let poolUsage = null;
      if (cycleStartMs != null && resetsAtMs > now && typeof getPoolUsage === 'function') {
        poolUsage = getPoolUsage(w, { cycleStartMs, endMs, singleWeeklyPoolForAccount });
      }
      w.forecast = computeWindowForecast(w, poolUsage, { ...options, now });
    }
  }

  return quotas;
}
