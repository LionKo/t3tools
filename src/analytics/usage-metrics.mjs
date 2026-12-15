/**
 * Usage status bar metrics computation (powered strictly by local T3Tools data).
 * Mirrors the 4-metric semantics of CodexUsageBar / Codex++:
 * 1. Speed (tok/s): token-weighted decode speed over up to 10 recent successful requests
 *    (outputTokens / post-TTFT decode time), falling back to weighted e2e/turn throughput.
 * 2. TTFT (s): mean of up to 10 recent Codex turns, output-token-weighted for other providers.
 * 3. Cache hit (%): input-token-weighted cache read ratio over the latest turn.
 * 4. Context usage (%): current context tokens / model context window.
 */

export const USAGE_DECODE_SAMPLE_LIMIT = 10;
export const USAGE_FIRST_TOKEN_SAMPLE_LIMIT = 10;
export const USAGE_MIN_TIMING_WINDOW_MS = 50;
export const USAGE_MAX_PLAUSIBLE_TPS = 5000;
export const USAGE_MIN_THROUGHPUT_INTERVAL_MS = 500;
export const USAGE_MAX_THROUGHPUT_INTERVAL_MS = 120000;
export const USAGE_STALE_MS = 120000;
export const CACHE_DEFAULT_WINDOW_MS = 300_000;
const CACHE_TTL_TIERS_MS = [300_000, 480_000, 900_000, 1_800_000, 3_600_000];
const CACHE_TIGHTEN_TIERS_MS = [120_000, 180_000, 240_000, 300_000, 480_000, 900_000, 1_800_000, 3_600_000];

export function isPlausibleTimingSample(outputTokens, elapsedMs) {
  const out = Number(outputTokens) || 0;
  const ms = Number(elapsedMs);
  if (!(out > 0) || !Number.isFinite(ms) || ms < USAGE_MIN_TIMING_WINDOW_MS) return false;
  return out / (ms / 1000) <= USAGE_MAX_PLAUSIBLE_TPS;
}

function isSuccessfulRequest(req) {
  if (!req || typeof req !== 'object') return false;
  if (req.status != null) return req.status === 'success';
  return !req.error;
}

function resolveDecodeWindowMs(req) {
  const streamingMs = req?.streamingMs == null ? Number.NaN : Number(req.streamingMs);
  if (Number.isFinite(streamingMs) && streamingMs > 0) return streamingMs;
  // Codex measures TTFT per turn, not within this individual call's duration.
  if (req.providerDriver === 'codex') return Number.NaN;
  const durationMs = req?.durationMs == null ? Number.NaN : Number(req.durationMs);
  const ttftMs = req?.ttftMs == null ? Number.NaN : Number(req.ttftMs);
  if (Number.isFinite(durationMs) && Number.isFinite(ttftMs) && ttftMs >= 0) {
    return durationMs - ttftMs;
  }
  return Number.NaN;
}

/**
 * Pure decode speed (decode_tps): output_tokens / post-TTFT streaming time,
 * token-weighted across up to 10 most recent valid successful requests.
 * Expects `recentRequests` ordered newest-first.
 */
export function computeDecodeSpeed(recentRequests = []) {
  if (!Array.isArray(recentRequests) || !recentRequests.length) return { value: null, samples: 0 };
  let tokens = 0;
  let seconds = 0;
  let samples = 0;
  for (const req of recentRequests) {
    if (samples >= USAGE_DECODE_SAMPLE_LIMIT) break;
    if (!isSuccessfulRequest(req)) continue;
    const out = Number(req.outputTokens) || 0;
    const decodeMs = resolveDecodeWindowMs(req);
    if (!isPlausibleTimingSample(out, decodeMs)) continue;
    tokens += out;
    seconds += decodeMs / 1000;
    samples += 1;
  }
  return {
    value: seconds > 0 ? Number((tokens / seconds).toFixed(1)) : null,
    samples
  };
}

/**
 * First-token latency (TTFT in ms): use equal weights for Codex turns since the
 * output of the first call does not represent the whole turn.
 * Expects `recentRequests` ordered newest-first.
 */
export function computeWeightedTtftMs(recentRequests = []) {
  if (!Array.isArray(recentRequests) || !recentRequests.length) return { value: null, samples: 0 };
  let weightedMs = 0;
  let tokens = 0;
  let samples = 0;
  for (const req of recentRequests) {
    if (samples >= USAGE_FIRST_TOKEN_SAMPLE_LIMIT) break;
    if (!isSuccessfulRequest(req)) continue;
    const out = Number(req.outputTokens) || 0;
    const ttftMs = req?.ttftMs == null ? Number.NaN : Number(req.ttftMs);
    if (!(out > 0) || !Number.isFinite(ttftMs) || ttftMs < 0) continue;
    const weight = req.providerDriver === 'codex' ? 1 : out;
    weightedMs += ttftMs * weight;
    tokens += weight;
    samples += 1;
  }
  return {
    value: tokens > 0 ? Math.round(weightedMs / tokens) : null,
    samples
  };
}

/**
 * Model-call throughput (call_tps): output_tokens / full model call duration (incl. TTFT, excl. tools).
 * Only computed from rows that carry measured call timing (ttftMs or streamingMs).
 * Expects `recentRequests` ordered newest-first.
 */
export function computeCallTps(recentRequests = []) {
  if (!Array.isArray(recentRequests) || !recentRequests.length) return { value: null, samples: 0 };
  let tokens = 0;
  let seconds = 0;
  let samples = 0;
  for (const req of recentRequests) {
    if (samples >= USAGE_DECODE_SAMPLE_LIMIT) break;
    if (!isSuccessfulRequest(req)) continue;
    const hasMeasuredCallTiming =
      (req.streamingMs != null && Number.isFinite(Number(req.streamingMs))) ||
      (req.providerDriver !== 'codex' && req.ttftMs != null && Number.isFinite(Number(req.ttftMs)));
    if (!hasMeasuredCallTiming) continue;
    const out = Number(req.outputTokens) || 0;
    const durationMs = req.durationMs != null
      ? Number(req.durationMs)
      : ((Number(req.ttftMs) || 0) + (Number(req.streamingMs) || 0));
    if (!isPlausibleTimingSample(out, durationMs)) continue;
    tokens += out;
    seconds += durationMs / 1000;
    samples += 1;
  }
  return {
    value: seconds > 0 ? Number((tokens / seconds).toFixed(1)) : null,
    samples
  };
}

/**
 * Approximate turn / e2e output throughput (tok/s) for providers without TTFT/streamingMs
 * (e.g. Codex rollout logs). Excludes sub-500ms bursts, >120s idle pauses, and >5000 tok/s spikes.
 * Expects `recentRequests` ordered newest-first.
 */
export function computeOutputThroughput(recentRequests = []) {
  if (!Array.isArray(recentRequests) || !recentRequests.length) return { value: null, samples: 0 };
  let tokens = 0;
  let seconds = 0;
  let samples = 0;
  for (const req of recentRequests) {
    if (samples >= USAGE_DECODE_SAMPLE_LIMIT) break;
    if (!isSuccessfulRequest(req)) continue;
    const out = Number(req.outputTokens) || 0;
    const durationMs = req?.durationMs == null ? Number.NaN : Number(req.durationMs);
    if (!(out > 0) || !Number.isFinite(durationMs)) continue;
    if (durationMs < USAGE_MIN_THROUGHPUT_INTERVAL_MS || durationMs > USAGE_MAX_THROUGHPUT_INTERVAL_MS) continue;
    if (out / (durationMs / 1000) > USAGE_MAX_PLAUSIBLE_TPS) continue;
    tokens += out;
    seconds += durationMs / 1000;
    samples += 1;
  }
  return {
    value: seconds > 0 ? Number((tokens / seconds).toFixed(1)) : null,
    samples
  };
}

/**
 * Input-token-weighted cache hit ratio (%) over the latest turn.
 * Expects `chronologicalRequests` ordered oldest-first (or provide `newestFirst: true`).
 * Groups consecutive trailing requests sharing the same non-empty `turnKey` (`turnId` or `executionId`).
 */
export function computeTurnCacheHit(requests = [], { newestFirst = false } = {}) {
  if (!Array.isArray(requests) || !requests.length) return null;
  const ordered = newestFirst ? requests.slice().reverse() : requests;

  // Find latest request that actually has input tokens
  let end = ordered.length - 1;
  while (end >= 0) {
    const r = ordered[end];
    const totalIn = (Number(r?.inputTokens) || 0) + (Number(r?.cacheReadTokens) || 0) + (Number(r?.cacheWriteTokens) || 0);
    if (totalIn > 0) break;
    end -= 1;
  }
  if (end < 0) return null;

  const latestKey = String(ordered[end]?.turnId || ordered[end]?.executionId || '').trim();
  let start = end;
  if (latestKey) {
    while (start > 0) {
      const prevKey = String(ordered[start - 1]?.turnId || ordered[start - 1]?.executionId || '').trim();
      if (prevKey !== latestKey) break;
      start -= 1;
    }
  }

  let totalInput = 0;
  let totalCached = 0;
  for (let i = start; i <= end; i += 1) {
    const r = ordered[i];
    const uncached = Math.max(0, Number(r?.inputTokens) || 0);
    const cached = Math.max(0, Number(r?.cacheReadTokens) || 0);
    const write = Math.max(0, Number(r?.cacheWriteTokens) || 0);
    const rowIn = uncached + cached + write;
    if (rowIn > 0) {
      totalInput += rowIn;
      totalCached += Math.min(cached, rowIn);
    }
  }
  if (!(totalInput > 0)) return null;
  return Number(Math.min(100, Math.max(0, (totalCached / totalInput) * 100)).toFixed(1));
}

export function isUsageStale(lastRequestAtMs, now = Date.now(), liveStreaming = false) {
  if (liveStreaming) return false;
  if (!Number.isFinite(Number(lastRequestAtMs)) || Number(lastRequestAtMs) <= 0) return false;
  return Math.max(0, now - Number(lastRequestAtMs)) > USAGE_STALE_MS;
}

/**
 * Merge overlapping [startMs, endMs] intervals and return total non-overlapping wall-clock duration.
 */
export function mergeDurationIntervals(intervals = []) {
  if (!Array.isArray(intervals) || !intervals.length) return null;
  const valid = [];
  for (const item of intervals) {
    if (!Array.isArray(item) || item.length < 2) continue;
    const start = Number(item[0]);
    const end = Number(item[1]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    if (end - start > 24 * 60 * 60 * 1000) continue;
    valid.push([start, end]);
  }
  if (!valid.length) return null;
  valid.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let total = 0;
  let [curStart, curEnd] = valid[0];
  for (let i = 1; i < valid.length; i += 1) {
    const [nextStart, nextEnd] = valid[i];
    if (nextStart <= curEnd) {
      if (nextEnd > curEnd) curEnd = nextEnd;
    } else {
      total += curEnd - curStart;
      curStart = nextStart;
      curEnd = nextEnd;
    }
  }
  total += curEnd - curStart;
  return total > 0 ? Math.round(total) : null;
}

function resolveRequestSpeedSample(req) {
  if (!isSuccessfulRequest(req)) return null;
  const out = Number(req.outputTokens) || 0;
  if (!(out > 0)) return null;
  const decodeMs = resolveDecodeWindowMs(req);
  if (isPlausibleTimingSample(out, decodeMs)) {
    return {
      tps: Number(((out * 1000) / decodeMs).toFixed(1)),
      out,
      ms: decodeMs,
      kind: 'generation'
    };
  }
  const durationMs = req?.durationMs == null ? Number.NaN : Number(req.durationMs);
  if (
    Number.isFinite(durationMs) &&
    durationMs >= USAGE_MIN_THROUGHPUT_INTERVAL_MS &&
    durationMs <= USAGE_MAX_THROUGHPUT_INTERVAL_MS
  ) {
    const tps = (out * 1000) / durationMs;
    if (tps <= USAGE_MAX_PLAUSIBLE_TPS) {
      return {
        tps: Number(tps.toFixed(1)),
        out,
        ms: durationMs,
        kind: 'e2e-estimate'
      };
    }
  }
  const rawTps = req?.tps == null ? Number.NaN : Number(req.tps);
  if (Number.isFinite(rawTps) && rawTps > 0 && rawTps <= USAGE_MAX_PLAUSIBLE_TPS) {
    return {
      tps: Number(rawTps.toFixed(1)),
      out,
      ms: null,
      kind: req?.tpsKind === 'generation' ? 'generation' : 'e2e-estimate'
    };
  }
  return null;
}

/**
 * Empirically calibrate the implicit cache observation window from consecutive
 * same-model gaps in the session (inspired by agy-max lib/cache.mjs).
 */
export function calibrateSessionCacheWindow(chronologicalRequests = [], { baseWindowMs = CACHE_DEFAULT_WINDOW_MS } = {}) {
  const resolvedBase = Number.isFinite(Number(baseWindowMs)) && Number(baseWindowMs) > 0
    ? Math.round(Number(baseWindowMs))
    : CACHE_DEFAULT_WINDOW_MS;
  const list = Array.isArray(chronologicalRequests) ? chronologicalRequests : [];
  if (list.length < 2) {
    return { windowMs: resolvedBase, source: 'default', samples: 0, maxWarmGapMs: 0, minColdGapMs: 0 };
  }
  const warmGaps = [];
  const coldGaps = [];
  let prev = null;
  for (const r of list) {
    if (!r || typeof r !== 'object') continue;
    if (r.compactionBefore) prev = null;
    if (!isSuccessfulRequest(r)) continue;
    const ts = Number(r.timestampMs);
    if (!Number.isFinite(ts) || ts <= 0) continue;
    const inp = Math.max(0, Number(r.inputTokens) || 0);
    const cr = Math.max(0, Number(r.cacheReadTokens) || 0);
    const cw = Math.max(0, Number(r.cacheWriteTokens) || 0);
    const totalIn = inp + cr + cw;
    if (!(totalIn > 0)) continue;
    const hit = (cr / totalIn) * 100;
    const model = String(r.modelId || r.modelRaw || '').trim().toLowerCase();
    const account = String(r.accountId || '').trim().toLowerCase();
    if (prev && model && prev.model === model) {
      const gapMs = ts - prev.ts;
      const sameAccount = !prev.account || !account || prev.account === account;
      if (sameAccount && gapMs >= 10_000 && gapMs <= 7_200_000) {
        if (totalIn >= 4_000 && prev.totalIn >= 4_000 && hit >= 70 && cr >= 2_000) {
          warmGaps.push(gapMs);
        } else if (prev.totalIn >= 8_000 && prev.hit >= 50 && totalIn >= prev.totalIn * 0.65 && hit < 35 && gapMs >= 120_000) {
          coldGaps.push(gapMs);
        }
      }
    }
    prev = { ts, model, account, totalIn, cr, hit };
  }

  const maxWarm = warmGaps.length ? Math.max(...warmGaps) : 0;
  const minCold = coldGaps.length ? Math.min(...coldGaps) : 0;
  let effectiveMs = resolvedBase;
  let source = 'default';

  if (maxWarm > effectiveMs * 1.05) {
    const promoted = CACHE_TTL_TIERS_MS.find(t => t >= maxWarm);
    effectiveMs = promoted ?? Math.min(7_200_000, Math.round(maxWarm * 1.08));
    source = 'learned';
  }
  if (minCold > 0 && minCold < effectiveMs * 0.92 && (maxWarm === 0 || minCold > maxWarm)) {
    const floorSafe = maxWarm > 0 ? Math.max(120_000, maxWarm * 1.05) : 120_000;
    const snapped = CACHE_TIGHTEN_TIERS_MS.filter(t => t >= floorSafe && t <= minCold * 0.92);
    effectiveMs = snapped.length ? snapped[snapped.length - 1] : Math.round(Math.max(floorSafe, minCold * 0.88));
    source = 'tightened';
  }

  return {
    windowMs: effectiveMs,
    source,
    samples: warmGaps.length + coldGaps.length,
    maxWarmGapMs: Math.round(maxWarm),
    minColdGapMs: Math.round(minCold)
  };
}

/**
 * Attribute the most recent cache drop to compacted / account_switch / model_switch / ttl_expired / prefix_changed.
 */
export function attributeSessionCacheDrop(chronologicalRequests = [], { windowMs = CACHE_DEFAULT_WINDOW_MS } = {}) {
  const list = Array.isArray(chronologicalRequests) ? chronologicalRequests : [];
  const usable = [];
  for (const r of list) {
    if (!r || typeof r !== 'object' || !isSuccessfulRequest(r)) continue;
    const inp = Math.max(0, Number(r.inputTokens) || 0);
    const cr = Math.max(0, Number(r.cacheReadTokens) || 0);
    const cw = Math.max(0, Number(r.cacheWriteTokens) || 0);
    const totalIn = inp + cr + cw;
    if (!(totalIn > 0)) continue;
    usable.push({ r, inp, cr, cw, totalIn });
  }
  if (usable.length < 2) return null;

  const cur = usable[usable.length - 1];
  const prev = usable[usable.length - 2];
  const curHit = Number(((cur.cr / cur.totalIn) * 100).toFixed(1));
  const prevHit = Number(((prev.cr / prev.totalIn) * 100).toFixed(1));
  const sawCompaction = Boolean(cur.r.compactionBefore);

  if (curHit >= 50) return null;
  if (!sawCompaction && cur.totalIn < 4_000) return null;
  if (!sawCompaction && prev.cr >= 4_000 && cur.cr >= prev.cr * 0.5) return null;

  const isDrop = Boolean(
    (sawCompaction && curHit < 50)
    || (prev.totalIn >= 8_000 && prevHit >= 50 && curHit < 35 && cur.cr < prev.cr * 0.5)
    || (prev.cr >= 4_000 && cur.cr === 0)
    || (prev.totalIn >= 16_000 && cur.cr === 0 && cur.totalIn >= 4_000)
  );
  if (!isDrop) return null;

  const curTs = Number(cur.r.timestampMs);
  const prevTs = Number(prev.r.timestampMs);
  const gapMs = Number.isFinite(curTs) && Number.isFinite(prevTs) && curTs >= prevTs ? Math.round(curTs - prevTs) : null;
  const prevModel = String(prev.r.modelId || prev.r.modelRaw || '').trim();
  const curModel = String(cur.r.modelId || cur.r.modelRaw || '').trim();
  const prevAccount = String(prev.r.accountId || '').trim();
  const curAccount = String(cur.r.accountId || '').trim();
  const effWindow = Number.isFinite(Number(windowMs)) && Number(windowMs) > 0 ? Number(windowMs) : CACHE_DEFAULT_WINDOW_MS;
  const ttlThresholdMs = Math.max(120_000, Math.round(effWindow * 0.85));

  let cause = 'prefix_changed';
  if (sawCompaction || (prev.totalIn >= 8_000 && cur.totalIn < prev.totalIn * 0.65)) {
    cause = 'compacted';
  } else if (prevAccount && curAccount && prevAccount !== curAccount) {
    cause = 'account_switch';
  } else if (prevModel && curModel && prevModel.toLowerCase() !== curModel.toLowerCase()) {
    cause = 'model_switch';
  } else if (gapMs != null && gapMs >= ttlThresholdMs) {
    cause = 'ttl_expired';
  }

  return {
    cause,
    gapMs,
    prevHit,
    curHit,
    prevCache: prev.cr,
    curCache: cur.cr,
    prevTotalIn: prev.totalIn,
    curTotalIn: cur.totalIn,
    prevModel: prevModel.slice(0, 64),
    curModel: curModel.slice(0, 64),
    timestampMs: Number.isFinite(curTs) && curTs > 0 ? Math.trunc(curTs) : null
  };
}

function computeMedianMs(sortedAsc) {
  const n = sortedAsc.length;
  if (!n) return null;
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? sortedAsc[mid] : Math.round((sortedAsc[mid - 1] + sortedAsc[mid]) / 2);
}

function computePercentileMs(sortedAsc, p) {
  const n = sortedAsc.length;
  if (!n) return null;
  const idx = Math.min(n - 1, Math.max(0, Math.ceil(n * p) - 1));
  return sortedAsc[idx];
}

/**
 * Full session telemetry summary powering the expandable composer popovers
 * (speed / session stats, TTFT latency, implicit cache, and context window).
 * Expects `chronologicalRequests` ordered oldest-first.
 */
export function summarizeSessionStats(chronologicalRequests = [], extra = {}) {
  const list = Array.isArray(chronologicalRequests) ? chronologicalRequests : [];
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let costUsdSum = 0;
  let pricedCount = 0;
  let savedUsdSum = 0;
  let savedCount = 0;
  let errorCount = 0;
  let modelTimeMs = 0;
  let ttftSum = 0;
  let ttftCount = 0;
  let streamingSum = 0;
  let streamingCount = 0;
  let pairedTtftSum = 0;
  let pairedTotalSum = 0;
  let latestTtftSharePercent = null;
  let warmTtftSum = 0;
  let warmTtftCount = 0;
  let coldTtftSum = 0;
  let coldTtftCount = 0;
  let retryCount = 0;
  let retryDelaySum = 0;
  let sawCompactionsCount = 0;

  let genOut = 0;
  let genSec = 0;
  let e2eOut = 0;
  let e2eSec = 0;
  const speedPoints = [];
  const cachePoints = [];
  const ttftPoints = [];
  const durationPoints = [];
  const contextPoints = [];
  let latestStepCacheHit = null;
  let prevCacheRow = null;
  let cacheAnomalyCount = 0;

  for (let i = 0; i < list.length; i += 1) {
    const r = list[i];
    if (!r || typeof r !== 'object') continue;
    const status = r.status ?? (r.error ? 'error' : 'success');
    if (status === 'error') errorCount += 1;
    if (r.compactionBefore) sawCompactionsCount += 1;

    const reqRetries = Math.max(0, Math.trunc(Number(r.retries) || 0));
    if (reqRetries > 0) retryCount += reqRetries;
    const reqRetryDelayMs = r.retryDelayMs == null ? Number.NaN : Number(r.retryDelayMs);
    if (Number.isFinite(reqRetryDelayMs) && reqRetryDelayMs > 0 && reqRetryDelayMs < 24 * 3600000) {
      retryDelaySum += reqRetryDelayMs;
    }

    const inp = Math.max(0, Number(r.inputTokens) || 0);
    const cr = Math.max(0, Number(r.cacheReadTokens) || 0);
    const cw = Math.max(0, Number(r.cacheWriteTokens) || 0);
    const out = Math.max(0, Number(r.outputTokens) || 0);
    const think = Math.max(0, Number(r.thinkingTokens) || 0);

    inputTokens += inp;
    cacheReadTokens += cr;
    cacheWriteTokens += cw;
    outputTokens += out;
    thinkingTokens += think;

    const stepIn = inp + cr + cw;
    const stepHit = stepIn > 0 ? Number(Math.min(100, Math.max(0, (cr / stepIn) * 100)).toFixed(1)) : null;
    const reqTs = Number.isFinite(Number(r.timestampMs)) && Number(r.timestampMs) > 0 ? Math.trunc(Number(r.timestampMs)) : null;
    const reqModel = String(r.modelId || r.modelRaw || '').slice(0, 64);
    if (r.compactionBefore) prevCacheRow = null;
    if (stepIn > 0 && status === 'success') {
      latestStepCacheHit = stepHit;
      cachePoints.push({
        idx: i + 1,
        hitPercent: stepHit,
        cacheReadTokens: cr,
        totalInputTokens: stepIn,
        model: reqModel,
        timestampMs: reqTs
      });
      if (
        prevCacheRow &&
        !r.compactionBefore &&
        reqTs != null &&
        prevCacheRow.ts != null &&
        reqTs - prevCacheRow.ts >= 0 &&
        reqTs - prevCacheRow.ts <= 180_000 &&
        (!reqModel || !prevCacheRow.model || reqModel.toLowerCase() === prevCacheRow.model.toLowerCase()) &&
        stepIn >= prevCacheRow.totalIn * 0.6 &&
        stepIn >= 4_000 &&
        prevCacheRow.cr >= 4_000 &&
        prevCacheRow.hit >= 50 &&
        (cr === 0 || (prevCacheRow.hit - stepHit >= 40 && stepHit < 20 && cr < prevCacheRow.cr * 0.5))
      ) {
        cacheAnomalyCount += 1;
      }
      if (stepIn >= 2_000) {
        prevCacheRow = { ts: reqTs, model: reqModel, cr, hit: stepHit, totalIn: stepIn };
      }
    }

    if (r.costUsd != null && Number.isFinite(Number(r.costUsd))) {
      costUsdSum += Number(r.costUsd);
      pricedCount += 1;
    }
    if (r.savedUsd != null && Number.isFinite(Number(r.savedUsd))) {
      savedUsdSum += Number(r.savedUsd);
      savedCount += 1;
    }

    const ttftMs = r.ttftMs == null ? Number.NaN : Number(r.ttftMs);
    const streamingMs = r.streamingMs == null ? Number.NaN : Number(r.streamingMs);
    const durationMs = r.durationMs == null ? Number.NaN : Number(r.durationMs);
    const validTtft = Number.isFinite(ttftMs) && ttftMs >= 0 && ttftMs < 3600000;
    const validStreaming = Number.isFinite(streamingMs) && streamingMs >= 0 && streamingMs < 3600000;
    const validDuration = Number.isFinite(durationMs) && durationMs > 0 && durationMs < 3600000;

    if (status === 'success' && validTtft) {
      ttftSum += ttftMs;
      ttftCount += 1;
      const roundedTtft = Math.round(ttftMs);
      ttftPoints.push({
        idx: i + 1,
        ttftMs: roundedTtft,
        streamingMs: validStreaming ? Math.round(streamingMs) : null,
        cacheHitPercent: stepHit,
        retries: reqRetries,
        model: reqModel,
        timestampMs: reqTs
      });
      if (stepIn >= 2_000 && stepHit != null) {
        if (stepHit >= 50) {
          warmTtftSum += ttftMs;
          warmTtftCount += 1;
        } else {
          coldTtftSum += ttftMs;
          coldTtftCount += 1;
        }
      }
      if (validStreaming && (ttftMs + streamingMs) > 0) {
        pairedTtftSum += ttftMs;
        pairedTotalSum += ttftMs + streamingMs;
        latestTtftSharePercent = Number(((ttftMs / (ttftMs + streamingMs)) * 100).toFixed(1));
      }
    }
    if (status === 'success' && validStreaming) {
      streamingSum += streamingMs;
      streamingCount += 1;
    }
    if (status === 'success' && validDuration) {
      durationPoints.push({
        idx: i + 1,
        durationMs: Math.round(durationMs),
        retries: reqRetries,
        model: reqModel,
        timestampMs: reqTs
      });
    }

    const rawCtxUsed = r.contextUsedTokens == null ? Number.NaN : Number(r.contextUsedTokens);
    const ctxUsed = Number.isFinite(rawCtxUsed) && rawCtxUsed > 0
      ? Math.round(rawCtxUsed)
      : (stepIn > 0 ? Math.round(stepIn) : null);
    const rawCtxMax = r.contextMaxTokens == null ? Number.NaN : Number(r.contextMaxTokens);
    const ctxMax = Number.isFinite(rawCtxMax) && rawCtxMax > 0 ? Math.round(rawCtxMax) : null;
    if (status === 'success' && ctxUsed != null && ctxUsed > 0) {
      contextPoints.push({
        idx: i + 1,
        usedTokens: ctxUsed,
        maxTokens: ctxMax,
        usedPercent: ctxMax && ctxMax > 0 ? Number(((ctxUsed / ctxMax) * 100).toFixed(1)) : null,
        compactionBefore: Boolean(r.compactionBefore),
        model: reqModel,
        timestampMs: reqTs
      });
    }

    let reqModelMs = null;
    if (validTtft && validStreaming) {
      reqModelMs = ttftMs + streamingMs;
    } else if (validDuration) {
      reqModelMs = durationMs;
    } else if (validStreaming && streamingMs > 0) {
      reqModelMs = streamingMs;
    } else if (r.providerDriver !== 'codex' && validTtft && ttftMs > 0) {
      reqModelMs = ttftMs;
    }
    if (reqModelMs != null && reqModelMs > 0 && reqModelMs < 3600000) {
      modelTimeMs += reqModelMs;
    }

    const sample = resolveRequestSpeedSample(r);
    if (sample) {
      if (sample.ms != null && sample.ms > 0) {
        if (sample.kind === 'generation') {
          genOut += sample.out;
          genSec += sample.ms / 1000;
        } else {
          e2eOut += sample.out;
          e2eSec += sample.ms / 1000;
        }
      }
      speedPoints.push({
        idx: i + 1,
        tps: sample.tps,
        model: reqModel,
        timestampMs: reqTs
      });
    }
  }

  let peakTps = null;
  for (const p of speedPoints) {
    if (peakTps === null || p.tps > peakTps) peakTps = p.tps;
  }

  let avgTps = null;
  if (genSec > 0) {
    avgTps = Number((genOut / genSec).toFixed(1));
  } else if (e2eSec > 0) {
    avgTps = Number((e2eOut / e2eSec).toFixed(1));
  } else if (speedPoints.length) {
    avgTps = Number((speedPoints.reduce((s, p) => s + p.tps, 0) / speedPoints.length).toFixed(1));
  }

  const speedSeries = speedPoints.slice(-14);
  const recentAvgTps = speedSeries.length
    ? Number((speedSeries.reduce((s, p) => s + p.tps, 0) / speedSeries.length).toFixed(1))
    : null;
  const latestTps = speedPoints.length ? speedPoints[speedPoints.length - 1].tps : null;

  const ttftSorted = ttftPoints.map(p => p.ttftMs).sort((a, b) => a - b);
  const ttftSeries = ttftPoints.slice(-14);
  const recentAvgTtftMs = ttftSeries.length
    ? Math.round(ttftSeries.reduce((s, p) => s + p.ttftMs, 0) / ttftSeries.length)
    : null;
  const latestTtftMs = ttftPoints.length ? ttftPoints[ttftPoints.length - 1].ttftMs : null;
  const minTtftMs = ttftSorted.length ? ttftSorted[0] : null;
  const maxTtftMs = ttftSorted.length ? ttftSorted[ttftSorted.length - 1] : null;
  const p50TtftMs = computeMedianMs(ttftSorted);
  const p95TtftMs = computePercentileMs(ttftSorted, 0.95);
  const warmAvgTtftMs = warmTtftCount > 0 ? Math.round(warmTtftSum / warmTtftCount) : null;
  const coldAvgTtftMs = coldTtftCount > 0 ? Math.round(coldTtftSum / coldTtftCount) : null;
  const ttftSharePercent = pairedTotalSum > 0
    ? Number(((pairedTtftSum / pairedTotalSum) * 100).toFixed(1))
    : null;

  const durationSorted = durationPoints.map(p => p.durationMs).sort((a, b) => a - b);
  const durationSeries = durationPoints.slice(-14);
  const avgDurationMs = durationPoints.length
    ? Math.round(durationPoints.reduce((s, p) => s + p.durationMs, 0) / durationPoints.length)
    : null;
  const latestDurationMs = durationPoints.length ? durationPoints[durationPoints.length - 1].durationMs : null;
  const p50DurationMs = computeMedianMs(durationSorted);
  const maxDurationMs = durationSorted.length ? durationSorted[durationSorted.length - 1] : null;

  const contextSeries = contextPoints.slice(-14).map(p => ({
    idx: p.idx,
    usedTokens: p.usedTokens,
    usedPercent: p.usedPercent,
    compactionBefore: p.compactionBefore,
    model: p.model,
    timestampMs: p.timestampMs
  }));
  let peakContextTokens = null;
  for (const p of contextPoints) {
    if (peakContextTokens === null || p.usedTokens > peakContextTokens) peakContextTokens = p.usedTokens;
  }
  const latestContextTokens = contextPoints.length ? contextPoints[contextPoints.length - 1].usedTokens : null;
  const lastStepContextDelta = contextPoints.length >= 2
    ? contextPoints[contextPoints.length - 1].usedTokens - contextPoints[contextPoints.length - 2].usedTokens
    : null;

  let lastCompactIdx = -1;
  for (let i = contextPoints.length - 1; i >= 0; i -= 1) {
    if (contextPoints[i].compactionBefore) {
      lastCompactIdx = i;
      break;
    }
  }
  let lastCompaction = null;
  if (lastCompactIdx >= 1) {
    const beforePt = contextPoints[lastCompactIdx - 1];
    const afterPt = contextPoints[lastCompactIdx];
    lastCompaction = {
      idx: afterPt.idx,
      beforeTokens: beforePt.usedTokens,
      afterTokens: afterPt.usedTokens,
      freedTokens: Math.max(0, beforePt.usedTokens - afterPt.usedTokens),
      timestampMs: afterPt.timestampMs
    };
  }
  let avgContextGrowthPerStep = null;
  const growthSegment = lastCompactIdx >= 0 ? contextPoints.slice(lastCompactIdx) : contextPoints;
  if (growthSegment.length >= 2) {
    const netDelta = growthSegment[growthSegment.length - 1].usedTokens - growthSegment[0].usedTokens;
    if (netDelta > 0) {
      avgContextGrowthPerStep = Math.round(netDelta / (growthSegment.length - 1));
    }
  }
  if (avgContextGrowthPerStep == null && contextPoints.length >= 2) {
    let posSum = 0;
    let posCnt = 0;
    for (let i = 1; i < contextPoints.length; i += 1) {
      if (contextPoints[i].compactionBefore) continue;
      const d = contextPoints[i].usedTokens - contextPoints[i - 1].usedTokens;
      if (d > 0) {
        posSum += d;
        posCnt += 1;
      }
    }
    if (posCnt > 0) avgContextGrowthPerStep = Math.round(posSum / posCnt);
  }

  const totalInputAndCache = inputTokens + cacheReadTokens + cacheWriteTokens;
  const cacheHitPercent = totalInputAndCache > 0
    ? Number(Math.min(100, Math.max(0, (cacheReadTokens / totalInputAndCache) * 100)).toFixed(1))
    : null;
  const latestCacheHitPercent = extra.latestCacheHitPercent != null && Number.isFinite(Number(extra.latestCacheHitPercent))
    ? Number(Number(extra.latestCacheHitPercent).toFixed(1))
    : latestStepCacheHit;

  const turnCount = Number.isInteger(extra.turnCount) && extra.turnCount >= 0 ? extra.turnCount : null;
  const stepCount = Number.isInteger(extra.stepCount) && extra.stepCount >= 0 ? extra.stepCount : null;
  const toolCount = Number.isInteger(extra.toolCount) && extra.toolCount >= 0 ? extra.toolCount : null;
  const toolTimeMs = extra.toolTimeMs != null && Number.isFinite(Number(extra.toolTimeMs)) && Number(extra.toolTimeMs) > 0
    ? Math.round(Number(extra.toolTimeMs))
    : null;
  const extraCompactions = Number.isInteger(extra.compactions) && extra.compactions >= 0 ? extra.compactions : 0;
  const compactionCount = Math.max(sawCompactionsCount, extraCompactions);

  const cacheTtl = calibrateSessionCacheWindow(list, { baseWindowMs: extra.baseCacheWindowMs ?? CACHE_DEFAULT_WINDOW_MS });
  const cacheDropAttribution = attributeSessionCacheDrop(list, { windowMs: cacheTtl.windowMs });
  const cacheSeries = cachePoints.slice(-14);

  return {
    turnCount,
    stepCount,
    requestCount: list.length,
    errorCount,
    toolCount,
    totalTokens: totalInputAndCache + outputTokens,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    thinkingTokens,
    costUsd: pricedCount > 0 ? Number(costUsdSum.toFixed(6)) : null,
    savedUsd: savedCount > 0 ? Number(savedUsdSum.toFixed(6)) : null,
    avgTps,
    peakTps,
    latestTps,
    recentAvgTps,
    speedSeries,
    cacheHitPercent,
    latestCacheHitPercent,
    cacheWindowMs: cacheTtl.windowMs,
    cacheTtlSource: cacheTtl.source,
    cacheTtlSamples: cacheTtl.samples,
    cacheDropAttribution,
    cacheSeries,
    cacheAnomalyCount,
    modelTimeMs: modelTimeMs > 0 ? Math.round(modelTimeMs) : null,
    toolTimeMs,
    avgTtftMs: ttftCount > 0 ? Math.round(ttftSum / ttftCount) : null,
    latestTtftMs,
    minTtftMs,
    maxTtftMs,
    p50TtftMs,
    p95TtftMs,
    ttftSamples: ttftCount,
    recentAvgTtftMs,
    warmAvgTtftMs,
    warmTtftCount,
    coldAvgTtftMs,
    coldTtftCount,
    ttftSharePercent,
    latestTtftSharePercent,
    ttftTimeMs: ttftCount > 0 ? Math.round(ttftSum) : null,
    streamingTimeMs: streamingCount > 0 ? Math.round(streamingSum) : null,
    retryCount,
    retryDelayMs: retryDelaySum > 0 ? Math.round(retryDelaySum) : null,
    ttftSeries,
    avgDurationMs,
    latestDurationMs,
    p50DurationMs,
    maxDurationMs,
    durationSeries,
    compactionCount,
    peakContextTokens,
    latestContextTokens,
    lastStepContextDelta,
    avgContextGrowthPerStep,
    lastCompaction,
    contextSeries
  };
}

export function summarizeThreadUsageMetrics(recentRequestsNewestFirst = [], { now = Date.now(), lastRequestAtMs = null, liveStreaming = false } = {}) {
  const decode = computeDecodeSpeed(recentRequestsNewestFirst);
  const ttft = computeWeightedTtftMs(recentRequestsNewestFirst);
  const call = computeCallTps(recentRequestsNewestFirst);
  const throughput = computeOutputThroughput(recentRequestsNewestFirst);
  const latestTs = lastRequestAtMs ?? recentRequestsNewestFirst[0]?.timestampMs ?? null;

  return {
    decodeSpeed: decode.value,
    decodeSamples: decode.samples,
    ttftMs: ttft.value,
    ttftSamples: ttft.samples,
    callTps: call.value,
    outputThroughput: throughput.value,
    throughputSamples: throughput.samples,
    stale: isUsageStale(latestTs, now, liveStreaming)
  };
}
