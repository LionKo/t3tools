import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { atomicWriteJson } from '../core/settings.mjs';
import { inspectT3ServerRuntime } from './privacy-guard.mjs';

export const T3_TYPOGRAPHY_DEFAULTS = Object.freeze({
  fontSmoothing: true,
  fontSizeInterface: 16,
  fontSizeCode: 13,
  fontFamilySans: ''
});

export const T3_TYPOGRAPHY_PRESETS = Object.freeze({
  codex: Object.freeze({
    id: 'codex',
    label: 'Codex 精致风格',
    values: Object.freeze({
      fontSmoothing: false,
      fontSizeInterface: 15,
      fontSizeCode: 12,
      fontFamilySans: 'Segoe UI'
    })
  }),
  default: Object.freeze({
    id: 'default',
    label: 'T3 默认',
    values: T3_TYPOGRAPHY_DEFAULTS
  })
});

export const T3_TYPOGRAPHY_KEYS = Object.freeze([
  'fontSmoothing',
  'fontSizeInterface',
  'fontSizeCode',
  'fontFamilySans'
]);

const FONT_SIZE_LIMITS = Object.freeze({
  fontSizeInterface: { min: 12, max: 20, fallback: T3_TYPOGRAPHY_DEFAULTS.fontSizeInterface },
  fontSizeCode: { min: 10, max: 18, fallback: T3_TYPOGRAPHY_DEFAULTS.fontSizeCode }
});

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function normalizeFontFamily(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim();
}

function clampFontSize(raw, { min, max, fallback }) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function badRequest(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

/**
 * Strictly validate incoming T3 Code typography patch or preset payload.
 */
export function sanitizeT3TypographyPatch(input) {
  if (!isPlainObject(input)) {
    throw badRequest('排版配置必须为 JSON 对象');
  }
  if (typeof input.preset === 'string' && input.preset.trim()) {
    const presetKey = input.preset.trim().toLowerCase();
    const preset = T3_TYPOGRAPHY_PRESETS[presetKey];
    if (!preset) {
      throw badRequest(`不支持的排版预设: ${input.preset}`);
    }
    return { ...preset.values };
  }

  const clean = {};
  if (Object.hasOwn(input, 'fontSmoothing')) {
    if (typeof input.fontSmoothing !== 'boolean') {
      throw badRequest('fontSmoothing 必须为布尔值');
    }
    clean.fontSmoothing = input.fontSmoothing;
  }
  for (const key of ['fontSizeInterface', 'fontSizeCode']) {
    if (!Object.hasOwn(input, key)) continue;
    const n = Number(input[key]);
    const { min, max } = FONT_SIZE_LIMITS[key];
    if (!Number.isInteger(n) || n < min || n > max) {
      throw badRequest(`${key} 必须为 ${min}-${max} 的整数`);
    }
    clean[key] = n;
  }
  if (Object.hasOwn(input, 'fontFamilySans')) {
    if (typeof input.fontFamilySans !== 'string') {
      throw badRequest('fontFamilySans 必须为字符串');
    }
    const trimmed = input.fontFamilySans.trim();
    if (trimmed.length > 200 || /[\0\r\n]/.test(trimmed)) {
      throw badRequest('fontFamilySans 长度或格式无效');
    }
    clean.fontFamilySans = trimmed;
  }
  if (Object.keys(clean).length === 0) {
    throw badRequest('未提供有效的排版配置字段');
  }
  return clean;
}

export function extractT3TypographyValues(rawSettings) {
  const src = isPlainObject(rawSettings) ? rawSettings : {};
  const fontSmoothing = typeof src.fontSmoothing === 'boolean'
    ? src.fontSmoothing
    : T3_TYPOGRAPHY_DEFAULTS.fontSmoothing;
  const fontSizeInterface = Object.hasOwn(src, 'fontSizeInterface')
    ? clampFontSize(src.fontSizeInterface, FONT_SIZE_LIMITS.fontSizeInterface)
    : T3_TYPOGRAPHY_DEFAULTS.fontSizeInterface;
  const fontSizeCode = Object.hasOwn(src, 'fontSizeCode')
    ? clampFontSize(src.fontSizeCode, FONT_SIZE_LIMITS.fontSizeCode)
    : T3_TYPOGRAPHY_DEFAULTS.fontSizeCode;
  const fontFamilySans = typeof src.fontFamilySans === 'string'
    ? normalizeFontFamily(src.fontFamilySans)
    : T3_TYPOGRAPHY_DEFAULTS.fontFamilySans;

  return {
    fontSmoothing,
    fontSizeInterface,
    fontSizeCode,
    fontFamilySans
  };
}

export function detectT3TypographyPreset(values) {
  const v = extractT3TypographyValues(values);
  const eq = target => (
    v.fontSmoothing === target.fontSmoothing &&
    v.fontSizeInterface === target.fontSizeInterface &&
    v.fontSizeCode === target.fontSizeCode &&
    v.fontFamilySans.toLowerCase() === target.fontFamilySans.toLowerCase()
  );
  if (eq(T3_TYPOGRAPHY_PRESETS.codex.values)) return 'codex';
  if (eq(T3_TYPOGRAPHY_DEFAULTS)) return 'default';
  return 'custom';
}

function normalizePathKey(filePath) {
  if (!filePath) return '';
  const resolved = resolve(String(filePath));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function resolveT3ClientSettingsPath(paths) {
  if (typeof paths?.clientSettingsPath === 'string' && paths.clientSettingsPath.trim()) {
    return paths.clientSettingsPath.trim();
  }
  if (typeof paths?.t3UserData === 'string' && paths.t3UserData.trim()) {
    return join(paths.t3UserData.trim(), 'client-settings.json');
  }
  return '';
}

function unwrapClientSettingsDoc(data) {
  if (isPlainObject(data) && Object.hasOwn(data, 'settings') && isPlainObject(data.settings)) {
    return { wrapped: true, values: data.settings };
  }
  return { wrapped: false, values: isPlainObject(data) ? data : {} };
}

export function readT3SettingsFile(settingsPath, label = 'T3 Code client-settings.json') {
  if (!settingsPath || !existsSync(settingsPath)) {
    return { exists: false, corrupt: false, data: {}, error: '' };
  }
  try {
    const raw = readFileSync(settingsPath, 'utf8');
    if (!raw.trim()) {
      return { exists: true, corrupt: false, data: {}, error: '' };
    }
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      return { exists: true, corrupt: true, data: null, error: `${label} 根节点不是有效的 JSON 对象` };
    }
    return { exists: true, corrupt: false, data: parsed, error: '' };
  } catch (err) {
    return {
      exists: true,
      corrupt: true,
      data: null,
      error: `读取 ${label} 失败: ${err?.message || err}`
    };
  }
}

/**
 * Clean up invalid typography fields accidentally written into server `settings.json`
 * by earlier T3Tools versions (T3 Code reads typography exclusively from `client-settings.json`).
 */
function cleanupLegacyServerSettings(serverSettingsPath, clientSettingsPath) {
  if (!serverSettingsPath || normalizePathKey(serverSettingsPath) === normalizePathKey(clientSettingsPath)) {
    return false;
  }
  const serverFile = readT3SettingsFile(serverSettingsPath, 'T3 Code settings.json');
  if (!serverFile.exists || serverFile.corrupt || !isPlainObject(serverFile.data)) {
    return false;
  }
  const next = { ...serverFile.data };
  let removed = false;
  for (const key of T3_TYPOGRAPHY_KEYS) {
    if (Object.hasOwn(next, key)) {
      delete next[key];
      removed = true;
    }
  }
  if (!removed) return false;
  try {
    atomicWriteJson(serverSettingsPath, next);
    return true;
  } catch {
    return false;
  }
}

export function createT3TypographyManager({
  paths,
  nowFn = () => Date.now(),
  inspectServerRuntime = inspectT3ServerRuntime,
  refreshLiveTargets = null
} = {}) {
  let lastAppliedAtMs = 0;
  let lastLiveRefreshAtMs = 0;
  let lastError = '';

  function getStatus() {
    const clientSettingsPath = resolveT3ClientSettingsPath(paths);
    const file = readT3SettingsFile(clientSettingsPath);
    const unwrapped = file.corrupt ? { wrapped: false, values: {} } : unwrapClientSettingsDoc(file.data);
    const values = file.corrupt ? { ...T3_TYPOGRAPHY_DEFAULTS } : extractT3TypographyValues(unwrapped.values);
    const preset = file.corrupt ? 'unknown' : detectT3TypographyPreset(values);
    const runtime = inspectServerRuntime(paths?.serverRuntimePath);
    const liveSynced = Boolean(lastAppliedAtMs > 0 && lastLiveRefreshAtMs >= lastAppliedAtMs);
    const restartRequired = Boolean(
      lastAppliedAtMs > 0 &&
      !liveSynced &&
      runtime.running &&
      (!Number.isFinite(runtime.startedAtMs) || runtime.startedAtMs < lastAppliedAtMs)
    );
    return {
      settingsPath: clientSettingsPath,
      fileExists: file.exists,
      corrupt: file.corrupt,
      values,
      defaults: { ...T3_TYPOGRAPHY_DEFAULTS },
      codexPreset: { ...T3_TYPOGRAPHY_PRESETS.codex.values },
      preset,
      t3Running: Boolean(runtime.running),
      liveSynced,
      restartRequired,
      lastAppliedAtMs,
      lastError: file.corrupt ? file.error : lastError
    };
  }

  async function tryRefreshLiveTargets(expectedValues, appliedAtMs) {
    if (typeof refreshLiveTargets !== 'function') return;
    try {
      const res = await refreshLiveTargets(expectedValues);
      if (res && Number(res.refreshedTargets) > 0 && !Number(res.failedTargets)) {
        lastLiveRefreshAtMs = appliedAtMs;
      }
    } catch {
      // Fall back cleanly to restartRequired when live refresh is unavailable.
    }
  }

  async function applyPatch(rawInput) {
    const clientSettingsPath = resolveT3ClientSettingsPath(paths);
    if (!clientSettingsPath) {
      lastError = '未找到 T3 Code client-settings.json 路径';
      throw new Error(lastError);
    }
    const cleanPatch = sanitizeT3TypographyPatch(rawInput);
    const file = readT3SettingsFile(clientSettingsPath);
    if (file.corrupt) {
      lastError = `${file.error}（已跳过写入以保护现有配置）`;
      throw new Error(lastError);
    }

    const { wrapped, values: currentValues } = unwrapClientSettingsDoc(file.data);
    const nextValues = { ...currentValues };
    for (const key of T3_TYPOGRAPHY_KEYS) {
      if (!Object.hasOwn(cleanPatch, key)) continue;
      nextValues[key] = cleanPatch[key];
    }
    const nextDoc = wrapped ? { ...(file.data || {}), settings: nextValues } : nextValues;

    let appliedAtMs = 0;
    try {
      atomicWriteJson(clientSettingsPath, nextDoc);
      cleanupLegacyServerSettings(paths?.settingsPath, clientSettingsPath);
      appliedAtMs = nowFn();
      lastAppliedAtMs = appliedAtMs;
      lastError = '';
    } catch (err) {
      lastError = `写入 T3 Code client-settings.json 失败: ${err?.message || err}`;
      throw new Error(lastError);
    }

    await tryRefreshLiveTargets(extractT3TypographyValues(nextValues), appliedAtMs);
    return getStatus();
  }

  async function resetToDefault() {
    const clientSettingsPath = resolveT3ClientSettingsPath(paths);
    if (!clientSettingsPath) {
      lastError = '未找到 T3 Code client-settings.json 路径';
      throw new Error(lastError);
    }
    const file = readT3SettingsFile(clientSettingsPath);
    if (file.corrupt) {
      lastError = `${file.error}（已跳过写入以保护现有配置）`;
      throw new Error(lastError);
    }

    const cleanedLegacy = cleanupLegacyServerSettings(paths?.settingsPath, clientSettingsPath);
    if (!file.exists) {
      lastError = '';
      return getStatus();
    }

    const { wrapped, values: currentValues } = unwrapClientSettingsDoc(file.data);
    const nextValues = { ...currentValues };
    let changed = false;
    for (const key of T3_TYPOGRAPHY_KEYS) {
      if (Object.hasOwn(nextValues, key) && nextValues[key] !== T3_TYPOGRAPHY_DEFAULTS[key]) {
        nextValues[key] = T3_TYPOGRAPHY_DEFAULTS[key];
        changed = true;
      }
    }
    const nextDoc = wrapped ? { ...(file.data || {}), settings: nextValues } : nextValues;

    if (changed) {
      let appliedAtMs = 0;
      try {
        atomicWriteJson(clientSettingsPath, nextDoc);
        appliedAtMs = nowFn();
        lastAppliedAtMs = appliedAtMs;
        lastError = '';
      } catch (err) {
        lastError = `重置 T3 Code client-settings.json 失败: ${err?.message || err}`;
        throw new Error(lastError);
      }
      await tryRefreshLiveTargets(extractT3TypographyValues(nextValues), appliedAtMs);
    } else if (cleanedLegacy) {
      lastError = '';
    } else {
      lastError = '';
    }

    return getStatus();
  }

  return {
    getStatus,
    applyPatch,
    resetToDefault
  };
}
