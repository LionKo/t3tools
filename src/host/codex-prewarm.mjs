import { existsSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { atomicWriteJson } from '../core/settings.mjs';

export const CODEX_WINDOW_MINUTES = 300; // 5 hours
export const CODEX_WINDOW_MS = CODEX_WINDOW_MINUTES * 60 * 1000;
export const ANCHOR_GRACE_MS = 45 * 60 * 1000;
export const ADAPTIVE_REARM_DELAY_MS = 2 * 60 * 1000;
export const ADAPTIVE_MIN_REMAINING_WORK_MS = 30 * 60 * 1000;
export const FAILURE_COOLDOWN_MS = 10 * 60 * 1000;
export const MAX_PREWARM_HISTORY = 20;
const LOCK_STALE_MS = 3 * 60 * 1000;
const DEFAULT_PROBE_TIMEOUT_MS = 90 * 1000;
const SAFE_ACCOUNT_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

export const CODEX_PREWARM_DEFAULTS = Object.freeze({
  enabled: false,
  accountId: 'codex',
  workStart: '10:00',
  workEnd: '20:00',
  burnDurationMinutes: 120,
  bufferMinutes: 5,
  weekdays: Object.freeze([1, 2, 3, 4, 5]),
  adaptiveRearm: true,
  minWeeklyRemainingPercent: 10
});

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function badRequest(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

export function parseTimeToMinutes(value) {
  if (typeof value !== 'string') return null;
  const m = value.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return null;
  }
  return hh * 60 + mm;
}

export function formatMinutesAsHHMM(totalMinutes) {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.trunc(Number(totalMinutes) || 0)));
  const hh = String(Math.floor(clamped / 60)).padStart(2, '0');
  const mm = String(clamped % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function normalizeCodexPrewarmConfig(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const accountId = typeof src.accountId === 'string' && SAFE_ACCOUNT_ID_RE.test(src.accountId.trim())
    ? src.accountId.trim()
    : CODEX_PREWARM_DEFAULTS.accountId;

  const startMins = parseTimeToMinutes(src.workStart);
  const endMins = parseTimeToMinutes(src.workEnd);
  const workStart = startMins != null ? formatMinutesAsHHMM(startMins) : CODEX_PREWARM_DEFAULTS.workStart;
  const workEnd = endMins != null && (startMins == null || endMins > startMins)
    ? formatMinutesAsHHMM(endMins)
    : (startMins != null && startMins >= 20 * 60 ? '23:59' : CODEX_PREWARM_DEFAULTS.workEnd);

  const rawBurn = Number(src.burnDurationMinutes);
  const burnDurationMinutes = Number.isFinite(rawBurn)
    ? Math.min(295, Math.max(30, Math.trunc(rawBurn)))
    : CODEX_PREWARM_DEFAULTS.burnDurationMinutes;

  const rawBuf = Number(src.bufferMinutes);
  const bufferMinutes = Number.isFinite(rawBuf)
    ? Math.min(30, Math.max(1, Math.trunc(rawBuf)))
    : CODEX_PREWARM_DEFAULTS.bufferMinutes;

  let weekdays = [...CODEX_PREWARM_DEFAULTS.weekdays];
  if (Array.isArray(src.weekdays)) {
    const cleaned = [...new Set(src.weekdays.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 6))].sort((a, b) => a - b);
    if (cleaned.length > 0) weekdays = cleaned;
  }

  const rawMinWeekly = Number(src.minWeeklyRemainingPercent);
  const minWeeklyRemainingPercent = Number.isFinite(rawMinWeekly)
    ? Math.min(90, Math.max(0, Math.trunc(rawMinWeekly)))
    : CODEX_PREWARM_DEFAULTS.minWeeklyRemainingPercent;

  return {
    enabled: Boolean(src.enabled),
    accountId,
    workStart,
    workEnd,
    burnDurationMinutes,
    bufferMinutes,
    weekdays,
    adaptiveRearm: typeof src.adaptiveRearm === 'boolean' ? src.adaptiveRearm : CODEX_PREWARM_DEFAULTS.adaptiveRearm,
    minWeeklyRemainingPercent
  };
}

export function sanitizeCodexPrewarmPatch(input) {
  if (!isPlainObject(input)) {
    throw badRequest('codexPrewarm 必须为 JSON 对象');
  }
  const clean = {};
  for (const boolKey of ['enabled', 'adaptiveRearm']) {
    if (!Object.hasOwn(input, boolKey)) continue;
    if (typeof input[boolKey] !== 'boolean') throw badRequest(`${boolKey} 必须为布尔值`);
    clean[boolKey] = input[boolKey];
  }
  if (Object.hasOwn(input, 'accountId')) {
    if (typeof input.accountId !== 'string') throw badRequest('accountId 必须为字符串');
    const id = input.accountId.trim();
    if (!SAFE_ACCOUNT_ID_RE.test(id)) throw badRequest('accountId 格式无效');
    clean.accountId = id;
  }
  if (Object.hasOwn(input, 'workStart')) {
    const mins = parseTimeToMinutes(input.workStart);
    if (mins == null) throw badRequest('workStart 必须为 HH:MM 格式（00:00-23:59）');
    clean.workStart = formatMinutesAsHHMM(mins);
  }
  if (Object.hasOwn(input, 'workEnd')) {
    const mins = parseTimeToMinutes(input.workEnd);
    if (mins == null) throw badRequest('workEnd 必须为 HH:MM 格式（00:00-23:59）');
    clean.workEnd = formatMinutesAsHHMM(mins);
  }
  if (clean.workStart && clean.workEnd && parseTimeToMinutes(clean.workEnd) <= parseTimeToMinutes(clean.workStart)) {
    throw badRequest('下班时间必须晚于上班时间');
  }
  if (Object.hasOwn(input, 'burnDurationMinutes')) {
    const n = Number(input.burnDurationMinutes);
    if (!Number.isFinite(n) || n < 30 || n > 295) throw badRequest('burnDurationMinutes 必须在 30-295 分钟之间');
    clean.burnDurationMinutes = Math.trunc(n);
  }
  if (Object.hasOwn(input, 'bufferMinutes')) {
    const n = Number(input.bufferMinutes);
    if (!Number.isFinite(n) || n < 1 || n > 30) throw badRequest('bufferMinutes 必须在 1-30 分钟之间');
    clean.bufferMinutes = Math.trunc(n);
  }
  if (Object.hasOwn(input, 'weekdays')) {
    if (!Array.isArray(input.weekdays) || input.weekdays.length === 0) {
      throw badRequest('weekdays 必须为非空数组（0-6）');
    }
    const set = new Set();
    for (const d of input.weekdays) {
      const n = Number(d);
      if (!Number.isInteger(n) || n < 0 || n > 6) throw badRequest('weekdays 元素必须为 0-6 的整数');
      set.add(n);
    }
    clean.weekdays = [...set].sort((a, b) => a - b);
  }
  if (Object.hasOwn(input, 'minWeeklyRemainingPercent')) {
    const n = Number(input.minWeeklyRemainingPercent);
    if (!Number.isFinite(n) || n < 0 || n > 90) throw badRequest('minWeeklyRemainingPercent 必须在 0-90 之间');
    clean.minWeeklyRemainingPercent = Math.trunc(n);
  }
  return clean;
}

/**
 * Compute daily phase-aligned prewarm anchor minutes-of-day:
 *   t0 = max(0, workStart + burnDurationMinutes - 300)
 *   t_k = t0 + k * (300 + bufferMinutes)   while t_k < workEnd
 */
export function computeDailyAnchorMinutes(rawConfig) {
  const cfg = normalizeCodexPrewarmConfig(rawConfig);
  const startMin = parseTimeToMinutes(cfg.workStart) ?? 600;
  const endMin = parseTimeToMinutes(cfg.workEnd) ?? 1200;
  const firstMin = Math.max(0, startMin + cfg.burnDurationMinutes - CODEX_WINDOW_MINUTES);
  const stepMin = CODEX_WINDOW_MINUTES + cfg.bufferMinutes;

  const anchors = [];
  for (let m = firstMin; m < endMin && m < 1440 && anchors.length < 6; m += stepMin) {
    anchors.push(m);
  }
  return anchors;
}

function localDayStartMs(tsMs) {
  const d = new Date(tsMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
}

function findNextWorkdayAnchorMs(nowMs, cfg, anchorMinutes) {
  if (!anchorMinutes.length || !cfg.weekdays.length) return null;
  const baseDate = new Date(nowMs);
  for (let offset = 0; offset <= 8; offset++) {
    const d = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate() + offset, 0, 0, 0, 0);
    if (!cfg.weekdays.includes(d.getDay())) continue;
    const dayStart = d.getTime();
    for (const mins of anchorMinutes) {
      const ts = dayStart + mins * 60 * 1000;
      if (ts > nowMs) return ts;
    }
  }
  return null;
}

function pickCodexWindows(quotaGroups = [], accountId = 'codex') {
  const target = (quotaGroups || []).find(g => g?.driver === 'codex' && g?.accountId === accountId)
    || (accountId === 'codex' ? (quotaGroups || []).find(g => g?.driver === 'codex') : null);
  if (!target) {
    return { found: false, accountId, session: null, weekly: null };
  }
  const windows = Array.isArray(target.windows) ? target.windows : [];
  const primaryPoolWindows = windows.filter(w => !w.poolKey || w.poolKey === 'codex');
  const pool = primaryPoolWindows.length ? primaryPoolWindows : windows;

  const session = pool.find(w => w.kind === 'session' || (Number(w.windowDurationMins) > 0 && Number(w.windowDurationMins) <= 360)) || null;
  const weekly = pool.find(w => w.kind === 'weekly' || Number(w.windowDurationMins) >= 1440) || null;
  return {
    found: true,
    accountId: target.accountId,
    displayName: target.displayName || target.accountId,
    session,
    weekly
  };
}

/**
 * Pure, deterministic prewarm scheduling evaluator.
 */
export function evaluatePrewarmDecision(nowMs, rawConfig, quotaSummary, state = {}) {
  const cfg = normalizeCodexPrewarmConfig(rawConfig);
  const anchorMinutes = computeDailyAnchorMinutes(cfg);
  const anchorLabels = anchorMinutes.map(formatMinutesAsHHMM);
  const nextAnchorMs = findNextWorkdayAnchorMs(nowMs, cfg, anchorMinutes);

  if (!cfg.enabled) {
    return {
      shouldTrigger: false,
      reason: 'disabled',
      reasonLabel: '未启用自动预热',
      anchors: anchorLabels,
      nextScheduledAtMs: null,
      activeResetsAtMs: null
    };
  }

  const nowDate = new Date(nowMs);
  const dayStart = localDayStartMs(nowMs);
  const startMin = parseTimeToMinutes(cfg.workStart) ?? 600;
  const endMin = parseTimeToMinutes(cfg.workEnd) ?? 1200;
  const workStartMs = dayStart + startMin * 60 * 1000;
  const workEndMs = dayStart + endMin * 60 * 1000;
  const isWorkday = cfg.weekdays.includes(nowDate.getDay());

  // Check active 5h window first (so UI always knows whether a window is currently active)
  const session = quotaSummary?.session || null;
  const weekly = quotaSummary?.weekly || null;
  const observedResetMs = Number.isFinite(session?.resetsAtMs) && session.resetsAtMs > nowMs
    ? session.resetsAtMs
    : null;

  const lastTriggeredAtMs = Number.isFinite(state?.lastTriggeredAtMs) ? state.lastTriggeredAtMs : 0;
  const lastEstimatedResetsAtMs = Number.isFinite(state?.lastEstimatedResetsAtMs) ? state.lastEstimatedResetsAtMs : 0;
  // Trust our local estimated reset window unless a fresher quota observation explicitly reports idle/expired
  const observedAfterTrigger = Number.isFinite(session?.observedAtMs) && session.observedAtMs > lastTriggeredAtMs + 60 * 1000;
  const localActiveResetMs = lastEstimatedResetsAtMs > nowMs && !(observedAfterTrigger && (session?.isExpired || session?.isIdleFull))
    ? lastEstimatedResetsAtMs
    : null;
  const activeResetsAtMs = observedResetMs && localActiveResetMs
    ? Math.max(observedResetMs, localActiveResetMs)
    : (observedResetMs || localActiveResetMs || null);

  if (!isWorkday) {
    return {
      shouldTrigger: false,
      reason: 'non_workday',
      reasonLabel: '非工作日，已休眠',
      anchors: anchorLabels,
      nextScheduledAtMs: nextAnchorMs,
      activeResetsAtMs
    };
  }

  // Weekly quota guard
  if (
    cfg.minWeeklyRemainingPercent > 0 &&
    weekly &&
    weekly.remainingPercent != null &&
    !weekly.isExpired &&
    weekly.remainingPercent < cfg.minWeeklyRemainingPercent
  ) {
    return {
      shouldTrigger: false,
      reason: 'weekly_guard',
      reasonLabel: `7d 周额度剩余 ${weekly.remainingPercent}%（低于保护阈值 ${cfg.minWeeklyRemainingPercent}%），已暂停预热`,
      anchors: anchorLabels,
      nextScheduledAtMs: Number.isFinite(weekly.resetsAtMs) && weekly.resetsAtMs > nowMs ? weekly.resetsAtMs : nextAnchorMs,
      activeResetsAtMs
    };
  }

  // Active 5h window check
  if (activeResetsAtMs != null) {
    const adaptiveNextMs = cfg.adaptiveRearm && activeResetsAtMs + ADAPTIVE_REARM_DELAY_MS < workEndMs - ADAPTIVE_MIN_REMAINING_WORK_MS
      ? activeResetsAtMs + ADAPTIVE_REARM_DELAY_MS
      : null;
    const nextAfterActive = findNextWorkdayAnchorMs(activeResetsAtMs, cfg, anchorMinutes);
    const nextScheduledAtMs = adaptiveNextMs && nextAfterActive
      ? Math.min(adaptiveNextMs, nextAfterActive)
      : (adaptiveNextMs || nextAfterActive || nextAnchorMs);
    return {
      shouldTrigger: false,
      reason: observedResetMs ? 'active_window' : 'active_window_local',
      reasonLabel: '当前 5h 窗口活跃中，无需预热',
      anchors: anchorLabels,
      nextScheduledAtMs,
      activeResetsAtMs
    };
  }

  // Cooldown guard after recent attempt/failure
  const lastAttemptAtMs = Number.isFinite(state?.lastAttemptAtMs) ? state.lastAttemptAtMs : 0;
  if (lastAttemptAtMs > 0 && (nowMs - lastAttemptAtMs) < FAILURE_COOLDOWN_MS) {
    return {
      shouldTrigger: false,
      reason: 'cooldown',
      reasonLabel: '距上次尝试不足 10 分钟，冷却等待中',
      anchors: anchorLabels,
      nextScheduledAtMs: lastAttemptAtMs + FAILURE_COOLDOWN_MS,
      activeResetsAtMs: null
    };
  }

  // Outside working window (after workEnd)
  if (nowMs >= workEndMs || !anchorMinutes.length) {
    return {
      shouldTrigger: false,
      reason: 'after_work',
      reasonLabel: '已过今日办公截止时间，等待下个工作日',
      anchors: anchorLabels,
      nextScheduledAtMs: nextAnchorMs,
      activeResetsAtMs: null
    };
  }

  const firstAnchorMs = dayStart + anchorMinutes[0] * 60 * 1000;

  // Before first anchor of the day
  if (nowMs < firstAnchorMs) {
    return {
      shouldTrigger: false,
      reason: 'waiting_next_anchor',
      reasonLabel: `等待早间预热（${anchorLabels[0]}）`,
      anchors: anchorLabels,
      nextScheduledAtMs: firstAnchorMs,
      activeResetsAtMs: null
    };
  }

  // Condition A: Inside any scheduled anchor window [anchorMs, anchorMs + ANCHOR_GRACE_MS]
  for (let i = 0; i < anchorMinutes.length; i++) {
    const anchorMs = dayStart + anchorMinutes[i] * 60 * 1000;
    if (nowMs >= anchorMs && nowMs <= anchorMs + ANCHOR_GRACE_MS) {
      if (!lastTriggeredAtMs || lastTriggeredAtMs < anchorMs - 60 * 1000) {
        return {
          shouldTrigger: true,
          reason: 'scheduled_anchor',
          reasonLabel: `命中定时锚点 ${anchorLabels[i]}`,
          anchorLabel: anchorLabels[i],
          anchors: anchorLabels,
          nextScheduledAtMs: nowMs,
          activeResetsAtMs: null
        };
      }
    }
  }

  // Condition B: Pre-work catch-up between firstAnchor and workStart (e.g. PC booted at 08:15)
  if (nowMs >= firstAnchorMs && nowMs < workStartMs) {
    if (!lastTriggeredAtMs || lastTriggeredAtMs < dayStart) {
      return {
        shouldTrigger: true,
        reason: 'prework_catchup',
        reasonLabel: '上班前无活跃窗口，立即补做早间预热',
        anchorLabel: anchorLabels[0],
        anchors: anchorLabels,
        nextScheduledAtMs: nowMs,
        activeResetsAtMs: null
      };
    }
  }

  // Condition C: Adaptive re-arm after an expired session window during working hours
  if (cfg.adaptiveRearm && (workEndMs - nowMs) >= ADAPTIVE_MIN_REMAINING_WORK_MS) {
    const expiredObserved = Number.isFinite(session?.resetsAtMs) && session.resetsAtMs <= nowMs
      ? session.resetsAtMs
      : 0;
    const expiredLocal = lastEstimatedResetsAtMs > 0 && lastEstimatedResetsAtMs <= nowMs
      ? lastEstimatedResetsAtMs
      : 0;
    const expiredResetMs = Math.max(expiredObserved, expiredLocal);
    if (
      expiredResetMs >= firstAnchorMs - CODEX_WINDOW_MS &&
      nowMs >= expiredResetMs + ADAPTIVE_REARM_DELAY_MS &&
      lastTriggeredAtMs < expiredResetMs
    ) {
      return {
        shouldTrigger: true,
        reason: 'adaptive_rearm',
        reasonLabel: '5h 窗口已重置且当前空闲，自适应续开下一窗口',
        anchors: anchorLabels,
        nextScheduledAtMs: nowMs,
        activeResetsAtMs: null
      };
    }
  }

  return {
    shouldTrigger: false,
    reason: 'waiting_next_anchor',
    reasonLabel: nextAnchorMs ? `等待下一锚点` : '等待下个工作日',
    anchors: anchorLabels,
    nextScheduledAtMs: nextAnchorMs,
    activeResetsAtMs: null
  };
}

/**
 * Resolve how to invoke the local Codex CLI without spawning a visible console window.
 */
export function resolveCodexCliInvocation({
  env = process.env,
  platform = process.platform,
  existsSyncImpl = existsSync,
  readFileSyncImpl = readFileSync
} = {}) {
  const pathDirs = String(env?.PATH || env?.Path || '')
    .split(platform === 'win32' ? ';' : ':')
    .map(s => s.trim())
    .filter(Boolean);

  if (platform === 'win32') {
    const appData = env?.APPDATA || '';
    const candidateJsPaths = [];
    if (appData) {
      candidateJsPaths.push(join(appData, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'));
    }
    for (const dir of pathDirs) {
      const cmdPath = join(dir, 'codex.cmd');
      if (existsSyncImpl(cmdPath)) {
        try {
          const text = readFileSyncImpl(cmdPath, 'utf8');
          const m = text.match(/%dp0%\\([^\s"]+codex\.js)/i);
          if (m && m[1]) {
            candidateJsPaths.push(resolve(dir, m[1]));
          }
        } catch {}
      }
      candidateJsPaths.push(join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'));
    }

    for (const jsPath of candidateJsPaths) {
      if (jsPath && existsSyncImpl(jsPath)) {
        return {
          found: true,
          command: process.execPath,
          prefixArgs: [jsPath],
          displayPath: jsPath,
          kind: 'node-script'
        };
      }
    }

    for (const dir of pathDirs) {
      const exePath = join(dir, 'codex.exe');
      if (existsSyncImpl(exePath)) {
        return {
          found: true,
          command: exePath,
          prefixArgs: [],
          displayPath: exePath,
          kind: 'binary'
        };
      }
    }

    for (const dir of pathDirs) {
      const cmdPath = join(dir, 'codex.cmd');
      if (existsSyncImpl(cmdPath)) {
        return {
          found: true,
          command: env?.ComSpec || 'cmd.exe',
          prefixArgs: ['/d', '/s', '/c', cmdPath],
          displayPath: cmdPath,
          kind: 'cmd-shim'
        };
      }
    }

    return { found: false, command: '', prefixArgs: [], displayPath: '', kind: 'missing' };
  }

  for (const dir of pathDirs) {
    const binPath = join(dir, 'codex');
    if (existsSyncImpl(binPath)) {
      return {
        found: true,
        command: binPath,
        prefixArgs: [],
        displayPath: binPath,
        kind: 'binary'
      };
    }
  }
  return { found: false, command: '', prefixArgs: [], displayPath: '', kind: 'missing' };
}

export function buildMinimalCodexExecArgs(emptyDir) {
  return [
    'exec',
    '--ephemeral',
    '--ignore-user-config',
    '--ignore-rules',
    '--skip-git-repo-check',
    '-C',
    emptyDir,
    '-s',
    'read-only',
    '-c',
    'model_reasoning_effort="low"',
    '-c',
    'service_tier="default"',
    '--json',
    'Reply with 1'
  ];
}

export function parseCodexExecJsonl(stdout = '') {
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let resetsAtMs = null;
  let errorMessage = '';
  let lastAgentMessage = '';

  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;

    if (obj.type === 'error' || obj.type === 'turn.failed') {
      const msg = obj.message || obj.error?.message || obj.error || '';
      if (typeof msg === 'string' && msg.trim()) errorMessage = msg.trim();
    }

    if (obj.type === 'item.completed' && obj.item?.type === 'agent_message' && typeof obj.item.text === 'string') {
      lastAgentMessage = obj.item.text.trim();
    }

    const usage = obj.usage || obj.payload?.info?.last_token_usage || obj.payload?.usage || null;
    if (usage && typeof usage === 'object') {
      const inTok = Number(usage.input_tokens);
      const cachedTok = Number(usage.cached_input_tokens);
      const outTok = Number(usage.output_tokens);
      if (Number.isFinite(inTok) && inTok >= 0) inputTokens = inTok;
      if (Number.isFinite(cachedTok) && cachedTok >= 0) cachedInputTokens = cachedTok;
      if (Number.isFinite(outTok) && outTok >= 0) outputTokens = outTok;
    }

    const rl = obj.rate_limits || obj.payload?.rate_limits || null;
    if (rl && typeof rl === 'object') {
      for (const slot of ['primary', 'secondary']) {
        const w = rl[slot];
        if (!w) continue;
        const mins = Number(w.window_minutes);
        if ((mins > 0 && mins <= 360) || (!mins && slot === 'primary')) {
          const rawReset = w.resets_at ?? w.resetsAt;
          if (typeof rawReset === 'number' && Number.isFinite(rawReset)) {
            resetsAtMs = rawReset < 1e12 ? rawReset * 1000 : rawReset;
          } else if (typeof rawReset === 'string' && rawReset.trim()) {
            const parsed = Date.parse(rawReset);
            if (Number.isFinite(parsed)) resetsAtMs = parsed;
          }
        }
      }
    }
  }

  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    resetsAtMs,
    errorMessage,
    lastAgentMessage
  };
}

function resolveCodexHomeForAccount(accountId, paths, t3State) {
  try {
    const instances = t3State?.readProviderInstances?.();
    const inst = instances?.get?.(accountId);
    if (inst?.homePath) return resolve(inst.homePath);
  } catch {}

  try {
    const cacheFile = join(paths.t3Caches, `${accountId}.json`);
    if (existsSync(cacheFile)) {
      const parsed = JSON.parse(readFileSync(cacheFile, 'utf8'));
      const gk = String(parsed?.continuation?.groupKey || '');
      const m = gk.match(/^codex:home:(.+)$/i);
      if (m && m[1]?.trim()) return resolve(m[1].trim());
    }
  } catch {}

  return paths.codexHome;
}

function readStateFile(statePath) {
  const empty = {
    lastTriggeredAtMs: 0,
    lastEstimatedResetsAtMs: 0,
    lastAttemptAtMs: 0,
    lastReason: '',
    lastError: '',
    history: []
  };
  if (!statePath || !existsSync(statePath)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    if (!isPlainObject(parsed)) return empty;
    return {
      lastTriggeredAtMs: Number.isFinite(Number(parsed.lastTriggeredAtMs)) ? Number(parsed.lastTriggeredAtMs) : 0,
      lastEstimatedResetsAtMs: Number.isFinite(Number(parsed.lastEstimatedResetsAtMs)) ? Number(parsed.lastEstimatedResetsAtMs) : 0,
      lastAttemptAtMs: Number.isFinite(Number(parsed.lastAttemptAtMs)) ? Number(parsed.lastAttemptAtMs) : 0,
      lastReason: typeof parsed.lastReason === 'string' ? parsed.lastReason : '',
      lastError: typeof parsed.lastError === 'string' ? parsed.lastError : '',
      history: Array.isArray(parsed.history) ? parsed.history.slice(0, MAX_PREWARM_HISTORY) : []
    };
  } catch {
    return empty;
  }
}

function acquireFileLock(lockPath, nowMs) {
  mkdirSync(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx');
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAtMs: nowMs }), 'utf8');
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (err) {
      if (err?.code !== 'EEXIST') return false;
      try {
        const st = statSync(lockPath);
        if (nowMs - st.mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      return false;
    }
  }
  return false;
}

function releaseFileLock(lockPath) {
  try { unlinkSync(lockPath); } catch {}
}

function defaultRunCodexProbe({
  cli,
  emptyDir,
  codexHome,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  signal = null
}) {
  return new Promise(resolvePromise => {
    mkdirSync(emptyDir, { recursive: true });
    const args = [...cli.prefixArgs, ...buildMinimalCodexExecArgs(emptyDir)];
    const env = { ...process.env };
    if (codexHome) env.CODEX_HOME = codexHome;

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;

    let child;
    try {
      child = spawn(cli.command, args, {
        cwd: emptyDir,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (err) {
      resolvePromise({ ok: false, exitCode: -1, stdout: '', stderr: '', error: err?.message || String(err) });
      return;
    }

    const finish = result => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      resolvePromise(result);
    };

    const killChild = () => {
      try { child.kill(); } catch {}
    };

    const onAbort = () => {
      killChild();
      finish({ ok: false, exitCode: -1, stdout, stderr, error: '预热任务已取消' });
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });

    timer = setTimeout(() => {
      killChild();
      finish({ ok: false, exitCode: -1, stdout, stderr, error: `Codex 预热超时（>${Math.round(timeoutMs / 1000)}s）` });
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', chunk => {
      if (stdout.length < 256 * 1024) stdout += chunk;
    });
    child.stderr?.on('data', chunk => {
      if (stderr.length < 64 * 1024) stderr += chunk;
    });

    child.on('error', err => {
      finish({ ok: false, exitCode: -1, stdout, stderr, error: err?.message || String(err) });
    });

    child.on('close', code => {
      const parsed = parseCodexExecJsonl(stdout);
      if (code === 0 && !parsed.errorMessage) {
        finish({ ok: true, exitCode: 0, stdout, stderr, parsed });
      } else {
        const errText = parsed.errorMessage
          || String(stderr || '').trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' | ')
          || `Codex CLI 退出码 ${code}`;
        finish({ ok: false, exitCode: code ?? -1, stdout, stderr, parsed, error: errText.slice(0, 300) });
      }
    });
  });
}

export function createCodexPrewarmManager({
  paths,
  settings,
  quotaAdapter,
  t3State,
  nowFn = () => Date.now(),
  resolveCliImpl = resolveCodexCliInvocation,
  runProbeImpl = defaultRunCodexProbe,
  pollIntervalMs = 60 * 1000,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS
}) {
  let state = readStateFile(paths.codexPrewarmStatePath);
  let schedulerTimer = null;
  let inFlightPromise = null;
  let activeAbortCtrl = null;
  let stopped = false;

  function persistState() {
    try {
      atomicWriteJson(paths.codexPrewarmStatePath, state);
    } catch {}
  }

  function reloadState() {
    state = readStateFile(paths.codexPrewarmStatePath);
    return state;
  }

  function getConfig() {
    return normalizeCodexPrewarmConfig(settings?.get?.()?.codexPrewarm);
  }

  function extractQuotaGroups(nowMs) {
    const raw = quotaAdapter?.readAllQuotas?.(nowMs, { persist: false });
    if (Array.isArray(raw)) return raw;
    if (Array.isArray(raw?.groups)) return raw.groups;
    return [];
  }

  function listAvailableCodexAccounts() {
    const ids = new Set(['codex']);
    try {
      const instances = t3State?.readProviderInstances?.();
      if (instances) {
        for (const [id, inst] of instances.entries()) {
          if (inst?.driver === 'codex' && inst?.enabled !== false && SAFE_ACCOUNT_ID_RE.test(id)) {
            ids.add(id);
          }
        }
      }
    } catch {}
    try {
      const groups = extractQuotaGroups(nowFn());
      for (const g of groups) {
        if (g?.driver === 'codex' && g?.accountId && SAFE_ACCOUNT_ID_RE.test(g.accountId)) {
          ids.add(g.accountId);
        }
      }
    } catch {}
    return [...ids];
  }

  function readCurrentQuotaSummary(accountId, nowMs) {
    try {
      const groups = extractQuotaGroups(nowMs);
      return pickCodexWindows(groups, accountId);
    } catch {
      return { found: false, accountId, session: null, weekly: null };
    }
  }

  function getStatus(nowMs = nowFn()) {
    reloadState();
    const cfg = getConfig();
    const quotaSummary = readCurrentQuotaSummary(cfg.accountId, nowMs);
    const decision = evaluatePrewarmDecision(nowMs, cfg, quotaSummary, state);
    const cli = resolveCliImpl();

    return {
      enabled: cfg.enabled,
      config: cfg,
      running: Boolean(inFlightPromise),
      cliDetected: Boolean(cli.found),
      cliPath: cli.displayPath || '',
      availableAccounts: listAvailableCodexAccounts(),
      anchors: decision.anchors,
      decision: {
        shouldTrigger: decision.shouldTrigger,
        reason: decision.reason,
        reasonLabel: decision.reasonLabel,
        nextScheduledAtMs: decision.nextScheduledAtMs,
        activeResetsAtMs: decision.activeResetsAtMs
      },
      quota: {
        found: quotaSummary.found,
        accountId: quotaSummary.accountId,
        session: quotaSummary.session ? {
          usedPercent: quotaSummary.session.usedPercent,
          remainingPercent: quotaSummary.session.remainingPercent,
          resetsAtMs: quotaSummary.session.resetsAtMs,
          isExpired: Boolean(quotaSummary.session.isExpired),
          isIdleFull: Boolean(quotaSummary.session.isIdleFull),
          observedAtMs: quotaSummary.session.observedAtMs || null
        } : null,
        weekly: quotaSummary.weekly ? {
          usedPercent: quotaSummary.weekly.usedPercent,
          remainingPercent: quotaSummary.weekly.remainingPercent,
          resetsAtMs: quotaSummary.weekly.resetsAtMs,
          isExpired: Boolean(quotaSummary.weekly.isExpired)
        } : null
      },
      lastTriggeredAtMs: state.lastTriggeredAtMs || null,
      lastEstimatedResetsAtMs: state.lastEstimatedResetsAtMs || null,
      lastAttemptAtMs: state.lastAttemptAtMs || null,
      lastReason: state.lastReason || '',
      lastError: state.lastError || '',
      history: state.history.slice(0, 10)
    };
  }

  async function executeProbe({ reason = 'manual', force = false } = {}) {
    if (inFlightPromise) {
      return inFlightPromise;
    }

    const run = (async () => {
      const startMs = nowFn();
      reloadState();
      const cfg = getConfig();
      const quotaSummary = readCurrentQuotaSummary(cfg.accountId, startMs);
      const decision = evaluatePrewarmDecision(startMs, cfg, quotaSummary, state);

      if (!force && !decision.shouldTrigger) {
        return {
          ok: true,
          triggered: false,
          skipped: true,
          reason: decision.reason,
          reasonLabel: decision.reasonLabel,
          status: getStatus(nowFn())
        };
      }

      const cli = resolveCliImpl();
      if (!cli.found) {
        const errMsg = '未检测到本机 Codex CLI，无法执行 5h 预热';
        state.lastAttemptAtMs = startMs;
        state.lastError = errMsg;
        state.history = [{
          id: randomUUID(),
          atMs: startMs,
          accountId: cfg.accountId,
          reason,
          ok: false,
          totalTokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          error: errMsg
        }, ...state.history].slice(0, MAX_PREWARM_HISTORY);
        persistState();
        return { ok: false, triggered: false, skipped: false, error: errMsg, status: getStatus(nowFn()) };
      }

      if (!acquireFileLock(paths.codexPrewarmLockPath, startMs)) {
        return {
          ok: true,
          triggered: false,
          skipped: true,
          reason: 'locked',
          reasonLabel: '已有另一预热任务正在执行',
          status: getStatus(nowFn())
        };
      }

      activeAbortCtrl = new AbortController();
      try {
        const codexHome = resolveCodexHomeForAccount(cfg.accountId, paths, t3State);
        const res = await runProbeImpl({
          cli,
          emptyDir: paths.codexPrewarmEmptyDir,
          codexHome,
          timeoutMs: probeTimeoutMs,
          signal: activeAbortCtrl.signal
        });

        const endMs = nowFn();
        const parsed = res.parsed || parseCodexExecJsonl(res.stdout || '');
        state.lastAttemptAtMs = endMs;

        if (res.ok) {
          const estResetMs = parsed.resetsAtMs && parsed.resetsAtMs > endMs
            ? parsed.resetsAtMs
            : (endMs + CODEX_WINDOW_MS);
          state.lastTriggeredAtMs = endMs;
          state.lastEstimatedResetsAtMs = estResetMs;
          state.lastReason = reason;
          state.lastError = '';
          state.history = [{
            id: randomUUID(),
            atMs: endMs,
            durationMs: Math.max(0, endMs - startMs),
            accountId: cfg.accountId,
            reason,
            ok: true,
            inputTokens: parsed.inputTokens || 0,
            cachedInputTokens: parsed.cachedInputTokens || 0,
            outputTokens: parsed.outputTokens || 0,
            totalTokens: parsed.totalTokens || 0,
            estimatedResetsAtMs: estResetMs,
            error: ''
          }, ...state.history].slice(0, MAX_PREWARM_HISTORY);
          persistState();
          return {
            ok: true,
            triggered: true,
            skipped: false,
            reason,
            tokens: {
              inputTokens: parsed.inputTokens || 0,
              cachedInputTokens: parsed.cachedInputTokens || 0,
              outputTokens: parsed.outputTokens || 0,
              totalTokens: parsed.totalTokens || 0
            },
            estimatedResetsAtMs: estResetMs,
            status: getStatus(nowFn())
          };
        }

        const errMsg = res.error || 'Codex 预热执行失败';
        state.lastError = errMsg;
        state.history = [{
          id: randomUUID(),
          atMs: endMs,
          durationMs: Math.max(0, endMs - startMs),
          accountId: cfg.accountId,
          reason,
          ok: false,
          inputTokens: parsed.inputTokens || 0,
          outputTokens: parsed.outputTokens || 0,
          totalTokens: parsed.totalTokens || 0,
          error: errMsg
        }, ...state.history].slice(0, MAX_PREWARM_HISTORY);
        persistState();
        return {
          ok: false,
          triggered: false,
          skipped: false,
          reason,
          error: errMsg,
          status: getStatus(nowFn())
        };
      } finally {
        activeAbortCtrl = null;
        releaseFileLock(paths.codexPrewarmLockPath);
      }
    })();

    inFlightPromise = run.finally(() => {
      inFlightPromise = null;
    });
    return inFlightPromise;
  }

  async function tick() {
    if (stopped || inFlightPromise) return { ok: true, triggered: false, skipped: true };
    const cfg = getConfig();
    if (!cfg.enabled) return { ok: true, triggered: false, skipped: true, reason: 'disabled' };
    const nowMs = nowFn();
    reloadState();
    const quotaSummary = readCurrentQuotaSummary(cfg.accountId, nowMs);
    const decision = evaluatePrewarmDecision(nowMs, cfg, quotaSummary, state);
    if (!decision.shouldTrigger) {
      return { ok: true, triggered: false, skipped: true, reason: decision.reason };
    }
    return executeProbe({ reason: decision.reason, force: false });
  }

  function applyPatch(patch = {}) {
    const clean = sanitizeCodexPrewarmPatch(patch);
    const merged = normalizeCodexPrewarmConfig({ ...getConfig(), ...clean });
    if (parseTimeToMinutes(merged.workEnd) <= parseTimeToMinutes(merged.workStart)) {
      throw badRequest('下班时间必须晚于上班时间');
    }
    settings.update({ codexPrewarm: merged });
    if (merged.enabled && !stopped) {
      // Non-blocking check right after enabling: only fires if we are inside a valid trigger window
      tick().catch(() => {});
    }
    return getStatus(nowFn());
  }

  async function triggerNow({ force = true } = {}) {
    return executeProbe({ reason: 'manual', force: Boolean(force) });
  }

  function startScheduler() {
    if (schedulerTimer || stopped) return;
    schedulerTimer = setInterval(() => {
      if (stopped) return;
      tick().catch(err => {
        console.warn('[codex-prewarm] tick failed:', err?.message || err);
      });
    }, Math.max(5000, Number(pollIntervalMs) || 60000));
    schedulerTimer.unref?.();
  }

  async function stop() {
    stopped = true;
    if (schedulerTimer) {
      clearInterval(schedulerTimer);
      schedulerTimer = null;
    }
    try { activeAbortCtrl?.abort(); } catch {}
    if (inFlightPromise) {
      try { await Promise.race([inFlightPromise, new Promise(r => setTimeout(r, 1500))]); } catch {}
    }
  }

  return {
    getStatus,
    applyPatch,
    triggerNow,
    tick,
    startScheduler,
    stop
  };
}
