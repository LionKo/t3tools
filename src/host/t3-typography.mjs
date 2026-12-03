import { existsSync, readFileSync } from 'node:fs';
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

export function readT3SettingsFile(settingsPath) {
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
      return { exists: true, corrupt: true, data: null, error: 'T3 Code settings.json 根节点不是有效的 JSON 对象' };
    }
    return { exists: true, corrupt: false, data: parsed, error: '' };
  } catch (err) {
    return {
      exists: true,
      corrupt: true,
      data: null,
      error: `读取 T3 Code settings.json 失败: ${err?.message || err}`
    };
  }
}

export function createT3TypographyManager({
  paths,
  nowFn = () => Date.now(),
  inspectServerRuntime = inspectT3ServerRuntime
} = {}) {
  let lastAppliedAtMs = 0;
  let lastError = '';

  function getStatus() {
    const settingsPath = paths?.settingsPath || '';
    const file = readT3SettingsFile(settingsPath);
    const values = file.corrupt ? { ...T3_TYPOGRAPHY_DEFAULTS } : extractT3TypographyValues(file.data);
    const preset = file.corrupt ? 'unknown' : detectT3TypographyPreset(values);
    const runtime = inspectServerRuntime(paths?.serverRuntimePath);
    const restartRequired = Boolean(
      lastAppliedAtMs > 0 &&
      runtime.running &&
      (!Number.isFinite(runtime.startedAtMs) || runtime.startedAtMs < lastAppliedAtMs)
    );
    return {
      settingsPath,
      fileExists: file.exists,
      corrupt: file.corrupt,
      values,
      defaults: { ...T3_TYPOGRAPHY_DEFAULTS },
      codexPreset: { ...T3_TYPOGRAPHY_PRESETS.codex.values },
      preset,
      t3Running: Boolean(runtime.running),
      restartRequired,
      lastAppliedAtMs,
      lastError: file.corrupt ? file.error : lastError
    };
  }

  function applyPatch(rawInput) {
    const settingsPath = paths?.settingsPath || '';
    if (!settingsPath) {
      lastError = '未找到 T3 Code 配置文件路径';
      throw new Error(lastError);
    }
    const cleanPatch = sanitizeT3TypographyPatch(rawInput);
    const file = readT3SettingsFile(settingsPath);
    if (file.corrupt) {
      lastError = `${file.error}（已跳过写入以保护现有配置）`;
      throw new Error(lastError);
    }

    const next = { ...(file.data || {}) };
    for (const key of T3_TYPOGRAPHY_KEYS) {
      if (!Object.hasOwn(cleanPatch, key)) continue;
      if (cleanPatch[key] === T3_TYPOGRAPHY_DEFAULTS[key]) {
        delete next[key];
      } else {
        next[key] = cleanPatch[key];
      }
    }

    try {
      atomicWriteJson(settingsPath, next);
      lastAppliedAtMs = nowFn();
      lastError = '';
    } catch (err) {
      lastError = `写入 T3 Code settings.json 失败: ${err?.message || err}`;
      throw new Error(lastError);
    }

    return getStatus();
  }

  function resetToDefault() {
    const settingsPath = paths?.settingsPath || '';
    if (!settingsPath) {
      lastError = '未找到 T3 Code 配置文件路径';
      throw new Error(lastError);
    }
    const file = readT3SettingsFile(settingsPath);
    if (file.corrupt) {
      lastError = `${file.error}（已跳过写入以保护现有配置）`;
      throw new Error(lastError);
    }
    if (!file.exists) {
      lastError = '';
      return getStatus();
    }

    const next = { ...(file.data || {}) };
    let changed = false;
    for (const key of T3_TYPOGRAPHY_KEYS) {
      if (Object.hasOwn(next, key)) {
        delete next[key];
        changed = true;
      }
    }

    if (changed) {
      try {
        atomicWriteJson(settingsPath, next);
        lastAppliedAtMs = nowFn();
        lastError = '';
      } catch (err) {
        lastError = `重置 T3 Code settings.json 失败: ${err?.message || err}`;
        throw new Error(lastError);
      }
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
