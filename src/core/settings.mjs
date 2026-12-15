import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

import { sanitizeBridgeConfig } from '../host/remote-bridge-protocol.mjs';

export const DEFAULT_SETTINGS = {
  enabled: true,
  port: 17373,
  theme: 'dark',
  autoPatchLauncher: true,
  autoAttachT3: true,
  launchT3OnStartup: true,
  t3ExecutablePath: '',
  minimizeToTray: true,
  closeT3ToTray: false,
  startMinimizedToTray: false,
  launchOnStartup: false,
  showComposerBar: true,
  showOverviewCard: true,
  highlightSidebarStatus: true,
  overviewMode: 'adaptive',
  overviewCollapsed: false,
  overviewPosition: { right: 18, top: 56 },
  defaultRangePreset: 'weeklyQuota',
  sidebarUsageRange: 'today',
  pollIntervalMs: 2500,
  alertConfig: { enabled: true, desktopNotification: true, injectedBanner: false, mode: 'smart',
    burstThreshold: 2, burstWindowMs: 300000, cooldownMs: 120000 },
  appUpdates: {
    autoCheck: true,
    checkIntervalMinutes: 60,
    skippedVersion: ''
  },
  remoteBridge: { server: { enabled: false, port: 17374, bindMode: 'auto', bindHost: '', advertiseUrl: '', machineLabel: '' }, peers: [] },
  multiMachineSync: {
    enabled: false,
    syncDir: '',
    machineLabel: '',
    syncIntervalMs: 30000,
    includeThreadTitle: true,
    includeErrorText: false,
    sidebarScope: 'all'
  },
  privacyGuard: {
    blockTelemetryAndTracing: false,
    blockGoogleFavicons: false
  },
  antigravityProgressRule: {
    enabled: false,
    includeNativeGemini: true,
    mode: 'preset',
    customContent: ''
  },
  codexPrewarm: {
    enabled: false,
    accountId: 'codex',
    workStart: '10:00',
    workEnd: '20:00',
    burnDurationMinutes: 120,
    bufferMinutes: 5,
    weekdays: [1, 2, 3, 4, 5],
    adaptiveRearm: true,
    minWeeklyRemainingPercent: 10
  },
  anomalyConfig: {
    maxGapMs: 180000,
    minPrevCache: 4000,
    minPrevHit: 50,
    minCurInput: 4000,
    minMissedInput: 16000,
    minKeepRatio: 0.6
  }
};

const VALID_PRESETS = new Set(['weeklyQuota', 'today', '24h', 'week', '7d', '30d', 'all']);
const VALID_THEMES = new Set(['dark', 'light']);
const VALID_OVERVIEW_MODES = new Set(['adaptive', 'avoid', 'fixed']);
const VALID_UPDATE_CHECK_INTERVALS = new Set([30, 60, 360, 1440]);

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function clampFloat(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Strictly validate and whitelist settings patches (rejects prototype pollution,
 * unknown fields, and out-of-range numeric values).
 */
export function sanitizeSettingsPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('配置格式必须为 JSON 对象');
  }
  const clean = {};
  for (const boolKey of [
    'enabled',
    'autoPatchLauncher',
    'autoAttachT3',
    'launchT3OnStartup',
    'minimizeToTray',
    'closeT3ToTray',
    'startMinimizedToTray',
    'launchOnStartup',
    'showComposerBar',
    'showOverviewCard',
    'highlightSidebarStatus',
    'overviewCollapsed'
  ]) {
    if (Object.prototype.hasOwnProperty.call(patch, boolKey)) {
      if (typeof patch[boolKey] !== 'boolean') throw new Error(`${boolKey} 必须为布尔值`);
      clean[boolKey] = patch[boolKey];
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'port')) {
    const p = Number(patch.port);
    if (!Number.isInteger(p) || p < 1024 || p > 65535) throw new Error('port 必须为 1024-65535 的整数');
    clean.port = p;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'pollIntervalMs')) {
    clean.pollIntervalMs = clampInt(patch.pollIntervalMs, 1000, 30000, DEFAULT_SETTINGS.pollIntervalMs);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'defaultRangePreset')) {
    if (!VALID_PRESETS.has(patch.defaultRangePreset)) throw new Error('不支持的 defaultRangePreset');
    clean.defaultRangePreset = patch.defaultRangePreset;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'sidebarUsageRange')) {
    if (!VALID_PRESETS.has(patch.sidebarUsageRange)) throw new Error('不支持的 sidebarUsageRange');
    clean.sidebarUsageRange = patch.sidebarUsageRange;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'theme')) {
    if (!VALID_THEMES.has(patch.theme)) throw new Error('theme 必须为 dark 或 light');
    clean.theme = patch.theme;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 't3ExecutablePath')) {
    if (typeof patch.t3ExecutablePath !== 'string') throw new Error('t3ExecutablePath 必须为字符串');
    const exePath = patch.t3ExecutablePath.trim().replace(/^"(.*)"$/, '$1').trim();
    if (exePath.length > 500 || /[\0\r\n]/.test(exePath)) throw new Error('t3ExecutablePath 路径格式无效');
    if (exePath && !/\.exe$/i.test(exePath)) throw new Error('t3ExecutablePath 必须指向 .exe 可执行文件');
    clean.t3ExecutablePath = exePath;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'overviewMode')) {
    if (!VALID_OVERVIEW_MODES.has(patch.overviewMode)) throw new Error('overviewMode 必须为 adaptive、avoid 或 fixed');
    clean.overviewMode = patch.overviewMode;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'overviewPosition')) {
    const pos = patch.overviewPosition;
    if (!pos || typeof pos !== 'object' || Array.isArray(pos)) throw new Error('overviewPosition 必须为对象');
    clean.overviewPosition = {};
    if (Object.prototype.hasOwnProperty.call(pos, 'right')) clean.overviewPosition.right = clampInt(pos.right, 0, 2000, 18);
    if (Object.prototype.hasOwnProperty.call(pos, 'top')) clean.overviewPosition.top = clampInt(pos.top, 0, 2000, 56);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'anomalyConfig')) {
    const ac = patch.anomalyConfig;
    if (!ac || typeof ac !== 'object' || Array.isArray(ac)) throw new Error('anomalyConfig 必须为对象');
    clean.anomalyConfig = {};
    if (Object.prototype.hasOwnProperty.call(ac, 'maxGapMs')) clean.anomalyConfig.maxGapMs = clampInt(ac.maxGapMs, 5000, 1800000, 180000);
    if (Object.prototype.hasOwnProperty.call(ac, 'minPrevCache')) clean.anomalyConfig.minPrevCache = clampInt(ac.minPrevCache, 0, 1000000, 4000);
    if (Object.prototype.hasOwnProperty.call(ac, 'minPrevHit')) clean.anomalyConfig.minPrevHit = clampFloat(ac.minPrevHit, 0, 100, 50);
    if (Object.prototype.hasOwnProperty.call(ac, 'minCurInput')) clean.anomalyConfig.minCurInput = clampInt(ac.minCurInput, 0, 1000000, 4000);
    if (Object.prototype.hasOwnProperty.call(ac, 'minMissedInput')) clean.anomalyConfig.minMissedInput = clampInt(ac.minMissedInput, 0, 1000000, 16000);
    if (Object.prototype.hasOwnProperty.call(ac, 'minKeepRatio')) clean.anomalyConfig.minKeepRatio = clampFloat(ac.minKeepRatio, 0.1, 1, 0.6);
  }
  if (Object.hasOwn(patch, 'alertConfig')) {
    const config = patch.alertConfig;
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('alertConfig 必须为对象');
    const cleanConfig = {};
    for (const key of ['enabled', 'desktopNotification', 'injectedBanner']) {
      if (!Object.hasOwn(config, key)) continue;
      if (typeof config[key] !== 'boolean') throw new Error(key + ' 必须为布尔值');
      cleanConfig[key] = config[key];
    }
    if (Object.hasOwn(config, 'mode')) {
      if (!['smart','every','quiet'].includes(config.mode)) throw new Error('告警模式无效');
      cleanConfig.mode = config.mode;
    }
    for (const [key, min, max] of [['burstThreshold',1,20], ['burstWindowMs',60000,1800000], ['cooldownMs',15000,1800000]]) {
      if (!Object.hasOwn(config,key)) continue;
      if (!Number.isInteger(config[key]) || config[key] < min || config[key] > max) throw new Error(key + ' 数值无效');
      cleanConfig[key] = config[key];
    }
    clean.alertConfig = cleanConfig;
  }
  if (Object.hasOwn(patch, 'appUpdates')) {
    const au = patch.appUpdates;
    if (!au || typeof au !== 'object' || Array.isArray(au)) throw new Error('appUpdates 必须为对象');
    const cleanUpdates = {};
    if (Object.hasOwn(au, 'autoCheck')) {
      if (typeof au.autoCheck !== 'boolean') throw new Error('autoCheck 必须为布尔值');
      cleanUpdates.autoCheck = au.autoCheck;
    }
    if (Object.hasOwn(au, 'checkIntervalMinutes')) {
      const mins = Number(au.checkIntervalMinutes);
      if (!Number.isInteger(mins) || !VALID_UPDATE_CHECK_INTERVALS.has(mins)) {
        throw new Error('checkIntervalMinutes 必须为 30、60、360 或 1440');
      }
      cleanUpdates.checkIntervalMinutes = mins;
    }
    if (Object.hasOwn(au, 'skippedVersion')) {
      if (typeof au.skippedVersion !== 'string') throw new Error('skippedVersion 必须为字符串');
      const trimmed = au.skippedVersion.trim().replace(/^v/i, '');
      if (trimmed && !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(trimmed)) {
        throw new Error('skippedVersion 版本号格式无效');
      }
      cleanUpdates.skippedVersion = trimmed;
    }
    clean.appUpdates = cleanUpdates;
  }
  if (Object.hasOwn(patch, 'multiMachineSync')) {
    const ms = patch.multiMachineSync;
    if (!ms || typeof ms !== 'object' || Array.isArray(ms)) throw new Error('multiMachineSync 必须为对象');
    const cleanSync = {};
    for (const boolKey of ['enabled', 'includeThreadTitle', 'includeErrorText']) {
      if (!Object.hasOwn(ms, boolKey)) continue;
      if (typeof ms[boolKey] !== 'boolean') throw new Error(`${boolKey} 必须为布尔值`);
      cleanSync[boolKey] = ms[boolKey];
    }
    if (Object.hasOwn(ms, 'syncDir')) {
      if (typeof ms.syncDir !== 'string') throw new Error('syncDir 必须为字符串');
      const dir = ms.syncDir.trim();
      if (dir.length > 500 || /[\0\r\n]/.test(dir)) throw new Error('syncDir 路径格式无效');
      cleanSync.syncDir = dir;
    }
    if (Object.hasOwn(ms, 'machineLabel')) {
      if (typeof ms.machineLabel !== 'string') throw new Error('machineLabel 必须为字符串');
      const lbl = ms.machineLabel.trim();
      if (lbl.length > 64 || /[\0\r\n]/.test(lbl)) throw new Error('machineLabel 长度或格式无效');
      cleanSync.machineLabel = lbl;
    }
    if (Object.hasOwn(ms, 'syncIntervalMs')) {
      cleanSync.syncIntervalMs = clampInt(ms.syncIntervalMs, 10000, 600000, DEFAULT_SETTINGS.multiMachineSync.syncIntervalMs);
    }
    if (Object.hasOwn(ms, 'sidebarScope')) {
      if (!['all', 'local'].includes(ms.sidebarScope)) throw new Error('sidebarScope 必须为 all 或 local');
      cleanSync.sidebarScope = ms.sidebarScope;
    }
    clean.multiMachineSync = cleanSync;
  }
  if (Object.hasOwn(patch, 'privacyGuard')) {
    const pg = patch.privacyGuard;
    if (!pg || typeof pg !== 'object' || Array.isArray(pg)) throw new Error('privacyGuard 必须为对象');
    const cleanPrivacy = {};
    for (const boolKey of ['blockTelemetryAndTracing', 'blockGoogleFavicons']) {
      if (!Object.hasOwn(pg, boolKey)) continue;
      if (typeof pg[boolKey] !== 'boolean') throw new Error(`${boolKey} 必须为布尔值`);
      cleanPrivacy[boolKey] = pg[boolKey];
    }
    clean.privacyGuard = cleanPrivacy;
  }
  if (Object.hasOwn(patch, 'antigravityProgressRule')) {
    const ar = patch.antigravityProgressRule;
    if (!ar || typeof ar !== 'object' || Array.isArray(ar)) throw new Error('antigravityProgressRule 必须为对象');
    const cleanRule = {};
    for (const boolKey of ['enabled', 'includeNativeGemini']) {
      if (!Object.hasOwn(ar, boolKey)) continue;
      if (typeof ar[boolKey] !== 'boolean') throw new Error(`${boolKey} 必须为布尔值`);
      cleanRule[boolKey] = ar[boolKey];
    }
    if (Object.hasOwn(ar, 'mode')) {
      if (ar.mode !== 'preset' && ar.mode !== 'custom') throw new Error('mode 必须为 preset 或 custom');
      cleanRule.mode = ar.mode;
    }
    if (Object.hasOwn(ar, 'customContent')) {
      if (typeof ar.customContent !== 'string') throw new Error('customContent 必须为字符串');
      if (ar.customContent.includes('\0') || ar.customContent.length > 8000 || Buffer.byteLength(ar.customContent, 'utf8') > 16384) {
        throw new Error('customContent 格式或长度无效');
      }
      cleanRule.customContent = ar.customContent.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    }
    clean.antigravityProgressRule = cleanRule;
  }
  if (Object.hasOwn(patch, 'codexPrewarm')) {
    const cp = patch.codexPrewarm;
    if (!cp || typeof cp !== 'object' || Array.isArray(cp)) throw new Error('codexPrewarm 必须为对象');
    const cleanPrewarm = {};
    for (const boolKey of ['enabled', 'adaptiveRearm']) {
      if (!Object.hasOwn(cp, boolKey)) continue;
      if (typeof cp[boolKey] !== 'boolean') throw new Error(`${boolKey} 必须为布尔值`);
      cleanPrewarm[boolKey] = cp[boolKey];
    }
    if (Object.hasOwn(cp, 'accountId')) {
      if (typeof cp.accountId !== 'string') throw new Error('accountId 必须为字符串');
      const id = cp.accountId.trim();
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) throw new Error('accountId 格式无效');
      cleanPrewarm.accountId = id;
    }
    const parseHHMM = v => {
      if (typeof v !== 'string') return null;
      const m = v.trim().match(/^(\d{1,2}):(\d{2})$/);
      if (!m) return null;
      const hh = Number(m[1]);
      const mm = Number(m[2]);
      if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
      return { mins: hh * 60 + mm, text: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}` };
    };
    let parsedStart = null;
    let parsedEnd = null;
    if (Object.hasOwn(cp, 'workStart')) {
      parsedStart = parseHHMM(cp.workStart);
      if (!parsedStart) throw new Error('workStart 必须为 HH:MM 格式');
      cleanPrewarm.workStart = parsedStart.text;
    }
    if (Object.hasOwn(cp, 'workEnd')) {
      parsedEnd = parseHHMM(cp.workEnd);
      if (!parsedEnd) throw new Error('workEnd 必须为 HH:MM 格式');
      cleanPrewarm.workEnd = parsedEnd.text;
    }
    if (parsedStart && parsedEnd && parsedEnd.mins <= parsedStart.mins) {
      throw new Error('下班时间必须晚于上班时间');
    }
    if (Object.hasOwn(cp, 'burnDurationMinutes')) {
      const n = Number(cp.burnDurationMinutes);
      if (!Number.isFinite(n) || n < 30 || n > 295) throw new Error('burnDurationMinutes 必须在 30-295 分钟之间');
      cleanPrewarm.burnDurationMinutes = Math.trunc(n);
    }
    if (Object.hasOwn(cp, 'bufferMinutes')) {
      const n = Number(cp.bufferMinutes);
      if (!Number.isFinite(n) || n < 1 || n > 30) throw new Error('bufferMinutes 必须在 1-30 分钟之间');
      cleanPrewarm.bufferMinutes = Math.trunc(n);
    }
    if (Object.hasOwn(cp, 'weekdays')) {
      if (!Array.isArray(cp.weekdays) || cp.weekdays.length === 0) throw new Error('weekdays 必须为非空数组');
      const set = new Set();
      for (const d of cp.weekdays) {
        const n = Number(d);
        if (!Number.isInteger(n) || n < 0 || n > 6) throw new Error('weekdays 元素必须为 0-6 的整数');
        set.add(n);
      }
      cleanPrewarm.weekdays = [...set].sort((a, b) => a - b);
    }
    if (Object.hasOwn(cp, 'minWeeklyRemainingPercent')) {
      const n = Number(cp.minWeeklyRemainingPercent);
      if (!Number.isFinite(n) || n < 0 || n > 90) throw new Error('minWeeklyRemainingPercent 必须在 0-90 之间');
      cleanPrewarm.minWeeklyRemainingPercent = Math.trunc(n);
    }
    clean.codexPrewarm = cleanPrewarm;
  }
  if (Object.hasOwn(patch,'remoteBridge')) clean.remoteBridge = sanitizeBridgeConfig(patch.remoteBridge);
  return clean;
}

function mergeSettings(base, rawPatch) {
  const safePatch = {};
  for (const key of Object.keys(base)) {
    if (!rawPatch || !Object.hasOwn(rawPatch, key)) continue;
    const value = rawPatch[key];
    if (base[key] && typeof base[key] === 'object' && value && typeof value === 'object') {
      for (const field of Object.keys(base[key])) {
        if (!Object.hasOwn(value, field)) continue;
        try {
          Object.assign(safePatch[key] ??= {}, sanitizeSettingsPatch({ [key]: { [field]: value[field] } })[key]);
        } catch { /* Preserve the default for this field. */ }
      }
    } else {
      try { Object.assign(safePatch, sanitizeSettingsPatch({ [key]: value })); } catch {}
    }
  }
  return {
    ...base,
    ...safePatch,
    remoteBridge: {server: {...base.remoteBridge.server, ...safePatch.remoteBridge?.server}, peers: structuredClone(safePatch.remoteBridge?.peers ?? base.remoteBridge.peers)},
    alertConfig: { ...base.alertConfig, ...safePatch.alertConfig },
    appUpdates: { ...base.appUpdates, ...(safePatch.appUpdates || {}) },
    multiMachineSync: { ...base.multiMachineSync, ...(safePatch.multiMachineSync || {}) },
    privacyGuard: { ...base.privacyGuard, ...(safePatch.privacyGuard || {}) },
    antigravityProgressRule: { ...base.antigravityProgressRule, ...(safePatch.antigravityProgressRule || {}) },
    codexPrewarm: {
      ...base.codexPrewarm,
      ...(safePatch.codexPrewarm || {}),
      weekdays: Array.isArray(safePatch.codexPrewarm?.weekdays)
        ? [...safePatch.codexPrewarm.weekdays]
        : [...base.codexPrewarm.weekdays]
    },
    overviewPosition: {
      ...base.overviewPosition,
      ...(safePatch.overviewPosition || {})
    },
    anomalyConfig: {
      ...base.anomalyConfig,
      ...(safePatch.anomalyConfig || {})
    }
  };
}

export function atomicWriteJson(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tempPath, JSON.stringify(value, null, 2) + '\n', 'utf8');
    const maxAttempts = process.platform === 'win32' ? 4 : 1;
    for (let attempt = 1; ; attempt++) {
      try {
        renameSync(tempPath, filePath);
        break;
      } catch (err) {
        if (attempt >= maxAttempts || !['EPERM', 'EBUSY', 'EACCES'].includes(err?.code)) {
          throw err;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 20);
      }
    }
  } finally {
    try { unlinkSync(tempPath); } catch {}
  }
}

export function createSettingsStore(filePath) {
  let current = mergeSettings(DEFAULT_SETTINGS, {});

  function load() {
    if (!existsSync(filePath)) {
      current = mergeSettings(DEFAULT_SETTINGS, {});
      return current;
    }
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      current = mergeSettings(DEFAULT_SETTINGS, parsed);
    } catch {
      current = mergeSettings(DEFAULT_SETTINGS, {});
    }
    return current;
  }

  function get() {
    return load();
  }

  function update(patch) {
    const validated = sanitizeSettingsPatch(patch);
    const next = mergeSettings(load(), validated);
    atomicWriteJson(filePath, next);
    current = next;
    return current;
  }

  load();
  return { get, update };
}
