import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { atomicWriteJson } from '../core/settings.mjs';

export const ANTIGRAVITY_PROGRESS_RULE_FILENAME = 'progress-reporting.md';
export const MAX_ANTIGRAVITY_RULE_BYTES = 16 * 1024;
export const MAX_ANTIGRAVITY_RULE_CHARS = 8000;

export const ANTIGRAVITY_PROGRESS_RULE_PRESET = [
  '---',
  'trigger: always_on',
  'description: "Minimal, low-overhead progress updates during multi-step work without affecting reasoning."',
  '---',
  '',
  '# 轻量中途反馈',
  '',
  '仅在预计需要多步执行或耗时操作时提供极简进展，**推理质量与执行连贯性始终优先于汇报**：',
  '',
  '- **少而精**：仅在复杂任务开工、关键阶段切换、发现关键结论或运行耗时命令前，随工具调用**同一轮**附带 1 句简短中文说明进展或下一步；1～2 轮可完成的小任务及密集排查期间直接静默执行。',
  '- **不抢答、不早停**：所有说明必须随工具调用一并发出，不单独停轮汇报，也不在核实前先给未验证结论；中途收到不阻塞当前工作的追问时，简短回应后继续推进原任务。',
  ''
].join('\n');

export const ANTIGRAVITY_PROGRESS_RULE_DEFAULTS = Object.freeze({
  enabled: false,
  includeNativeGemini: true,
  mode: 'preset',
  customContent: ''
});

const SAFE_INSTANCE_DIR_RE = /^[A-Za-z0-9._-]{1,128}$/;

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function badRequest(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function sha256Text(text) {
  return createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

export function normalizeRuleContent(text) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!normalized.trim()) return '';
  return normalized.endsWith('\n') ? normalized : `${normalized}\n`;
}

function normalizePathKey(filePath) {
  const resolved = resolve(String(filePath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function atomicWriteText(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tempPath, content, 'utf8');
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

export function normalizeAntigravityProgressRuleConfig(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const mode = src.mode === 'custom' ? 'custom' : 'preset';
  const customContent = typeof src.customContent === 'string' ? src.customContent : '';
  return {
    enabled: Boolean(src.enabled),
    includeNativeGemini: typeof src.includeNativeGemini === 'boolean' ? src.includeNativeGemini : true,
    mode,
    customContent
  };
}

export function sanitizeAntigravityProgressRulePatch(input) {
  if (!isPlainObject(input)) {
    throw badRequest('antigravityProgressRule 必须为 JSON 对象');
  }
  const clean = {};
  for (const boolKey of ['enabled', 'includeNativeGemini']) {
    if (!Object.hasOwn(input, boolKey)) continue;
    if (typeof input[boolKey] !== 'boolean') {
      throw badRequest(`${boolKey} 必须为布尔值`);
    }
    clean[boolKey] = input[boolKey];
  }
  if (Object.hasOwn(input, 'mode')) {
    if (input.mode !== 'preset' && input.mode !== 'custom') {
      throw badRequest('mode 必须为 preset 或 custom');
    }
    clean.mode = input.mode;
  }
  if (Object.hasOwn(input, 'customContent')) {
    if (typeof input.customContent !== 'string') {
      throw badRequest('customContent 必须为字符串');
    }
    if (input.customContent.includes('\0')) {
      throw badRequest('customContent 包含非法空字符');
    }
    if (input.customContent.length > MAX_ANTIGRAVITY_RULE_CHARS || Buffer.byteLength(input.customContent, 'utf8') > MAX_ANTIGRAVITY_RULE_BYTES) {
      throw badRequest(`规则正文长度不能超过 ${MAX_ANTIGRAVITY_RULE_CHARS} 字符`);
    }
    clean.customContent = input.customContent.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  }
  return clean;
}

export function resolveDesiredRuleContent(cfg) {
  const normalized = normalizeAntigravityProgressRuleConfig(cfg);
  if (normalized.mode === 'custom') {
    const custom = normalizeRuleContent(normalized.customContent);
    if (custom) return custom;
  }
  return ANTIGRAVITY_PROGRESS_RULE_PRESET;
}

export function inspectAntigravityRulesBackup(backupPath) {
  if (!backupPath || !existsSync(backupPath)) {
    return { exists: false, corrupt: false, backup: null, error: '' };
  }
  try {
    const parsed = JSON.parse(readFileSync(backupPath, 'utf8'));
    if (!isPlainObject(parsed)) {
      return { exists: true, corrupt: true, backup: null, error: 'Antigravity 规则备份文件根节点无效' };
    }
    if (parsed.version !== 1) {
      return { exists: true, corrupt: true, backup: null, error: `不支持的 Antigravity 规则备份版本: ${parsed.version}` };
    }
    if (!isPlainObject(parsed.entries)) {
      return { exists: true, corrupt: true, backup: null, error: 'Antigravity 规则备份 entries 字段无效' };
    }
    for (const [key, entry] of Object.entries(parsed.entries)) {
      if (!isPlainObject(entry) || typeof entry.filePath !== 'string' || !entry.filePath.trim()) {
        return { exists: true, corrupt: true, backup: null, error: `Antigravity 规则备份项 ${key} 缺少有效路径` };
      }
      if (typeof entry.existed !== 'boolean') {
        return { exists: true, corrupt: true, backup: null, error: `Antigravity 规则备份项 ${key} existed 字段无效` };
      }
      if (entry.existed && typeof entry.originalContent !== 'string') {
        return { exists: true, corrupt: true, backup: null, error: `Antigravity 规则备份项 ${key} 缺少原始内容` };
      }
      if (typeof entry.managedSha256 !== 'string' || !entry.managedSha256) {
        return { exists: true, corrupt: true, backup: null, error: `Antigravity 规则备份项 ${key} 缺少托管哈希` };
      }
    }
    return { exists: true, corrupt: false, backup: parsed, error: '' };
  } catch (err) {
    return {
      exists: true,
      corrupt: true,
      backup: null,
      error: `读取 Antigravity 规则备份失败: ${err?.message || err}`
    };
  }
}

export function discoverAntigravityRuleTargets(paths, { includeNativeGemini = true } = {}) {
  const targets = [];
  const providersDir = paths?.t3AntigravityProvidersDir || '';
  if (providersDir && existsSync(providersDir)) {
    let entries = [];
    try {
      entries = readdirSync(providersDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    const dirNames = entries
      .filter(d => d.isDirectory() && !d.name.startsWith('.') && SAFE_INSTANCE_DIR_RE.test(d.name))
      .map(d => d.name)
      .sort((a, b) => a.localeCompare(b));
    for (const dirName of dirNames) {
      const instanceRoot = join(providersDir, dirName);
      const filePath = join(instanceRoot, 'config', 'rules', ANTIGRAVITY_PROGRESS_RULE_FILENAME);
      targets.push({
        key: normalizePathKey(filePath),
        scope: 't3-instance',
        id: dirName,
        label: `T3 实例 ${dirName.slice(0, 8)}`,
        filePath
      });
    }
  }
  const nativeDir = paths?.nativeGeminiRulesDir || (paths?.home ? join(paths.home, '.gemini', 'config', 'rules') : '');
  if (includeNativeGemini && nativeDir) {
    const filePath = join(nativeDir, ANTIGRAVITY_PROGRESS_RULE_FILENAME);
    targets.push({
      key: normalizePathKey(filePath),
      scope: 'native-gemini',
      id: 'native-gemini',
      label: '原生 ~/.gemini',
      filePath
    });
  }
  return targets;
}

function readExistingRuleFile(filePath) {
  if (!filePath || !existsSync(filePath)) {
    return { exists: false, content: null, normalizedContent: '', sha256: '', error: '' };
  }
  try {
    const st = statSync(filePath);
    if (!st.isFile()) {
      return { exists: true, content: null, normalizedContent: '', sha256: '', error: '目标路径不是普通文件' };
    }
    const raw = readFileSync(filePath, 'utf8');
    const normalized = normalizeRuleContent(raw);
    return {
      exists: true,
      content: raw,
      normalizedContent: normalized,
      sha256: sha256Text(normalized || raw),
      error: ''
    };
  } catch (err) {
    return { exists: true, content: null, normalizedContent: '', sha256: '', error: err?.message || String(err) };
  }
}

function writeOrRemoveBackup(backupPath, entries, nowMs) {
  const keys = Object.keys(entries || {});
  if (keys.length === 0) {
    if (backupPath && existsSync(backupPath)) {
      try { unlinkSync(backupPath); } catch {}
    }
    return;
  }
  atomicWriteJson(backupPath, {
    version: 1,
    updatedAtMs: nowMs,
    entries
  });
}

function restoreSingleEntry(entry, { force = false } = {}) {
  const fileInfo = readExistingRuleFile(entry.filePath);
  if (fileInfo.error) {
    return { restored: false, conflict: false, error: fileInfo.error };
  }
  if (!force && fileInfo.exists && fileInfo.sha256 !== entry.managedSha256) {
    return { restored: false, conflict: true, error: '' };
  }
  if (entry.existed) {
    atomicWriteText(entry.filePath, entry.originalContent);
  } else if (fileInfo.exists) {
    unlinkSync(entry.filePath);
  }
  return { restored: true, conflict: false, error: '' };
}

/**
 * Standalone restore helper used by `t3tools uninstall` to cleanly restore or remove
 * progress-reporting.md files managed by T3Tools.
 */
export function restoreAntigravityRulesBackup(paths, { force = false, nowFn = () => Date.now() } = {}) {
  const backupPath = paths?.antigravityRulesBackupPath || '';
  const inspected = inspectAntigravityRulesBackup(backupPath);
  if (!inspected.exists) {
    return { ok: true, restored: 0, skippedConflicts: 0, error: '' };
  }
  if (inspected.corrupt) {
    return { ok: false, restored: 0, skippedConflicts: 0, error: inspected.error };
  }
  const nextEntries = { ...inspected.backup.entries };
  let restored = 0;
  let skippedConflicts = 0;
  const errors = [];
  for (const [key, entry] of Object.entries(inspected.backup.entries)) {
    try {
      const res = restoreSingleEntry(entry, { force });
      if (res.error) {
        errors.push(`${entry.filePath}: ${res.error}`);
      } else if (res.conflict) {
        skippedConflicts++;
      } else {
        restored++;
        delete nextEntries[key];
      }
    } catch (err) {
      errors.push(`${entry.filePath}: ${err?.message || err}`);
    }
  }
  try {
    writeOrRemoveBackup(backupPath, nextEntries, nowFn());
  } catch (err) {
    errors.push(`更新备份文件失败: ${err?.message || err}`);
  }
  return {
    ok: errors.length === 0,
    restored,
    skippedConflicts,
    error: errors.join('；')
  };
}

export function createAntigravityRulesManager({
  paths,
  settings,
  nowFn = () => Date.now()
} = {}) {
  let lastAppliedAtMs = 0;
  let lastError = '';

  function getCurrentConfig() {
    return normalizeAntigravityProgressRuleConfig(settings?.get?.()?.antigravityProgressRule);
  }

  function getStatus(overrideCfg = null) {
    const cfg = overrideCfg ? normalizeAntigravityProgressRuleConfig(overrideCfg) : getCurrentConfig();
    const desiredContent = resolveDesiredRuleContent(cfg);
    const desiredSha256 = sha256Text(desiredContent);
    const backupPath = paths?.antigravityRulesBackupPath || '';
    const backupInfo = inspectAntigravityRulesBackup(backupPath);
    const backupEntries = backupInfo.backup?.entries || {};

    const allTargets = discoverAntigravityRuleTargets(paths, { includeNativeGemini: true });
    const activeTargets = allTargets.filter(t => t.scope === 't3-instance' || cfg.includeNativeGemini);

    const targets = activeTargets.map(target => {
      const file = readExistingRuleFile(target.filePath);
      const entry = backupEntries[target.key] || null;
      let state = 'missing';
      if (file.error) {
        state = 'error';
      } else if (!file.exists) {
        state = 'missing';
      } else if (file.sha256 === desiredSha256) {
        state = 'synced';
      } else if (entry && file.sha256 === entry.managedSha256) {
        state = 'outdated';
      } else {
        state = 'modified';
      }
      return {
        scope: target.scope,
        id: target.id,
        label: target.label,
        filePath: target.filePath,
        exists: file.exists,
        managed: Boolean(entry),
        state,
        error: file.error || ''
      };
    });

    const t3Targets = targets.filter(t => t.scope === 't3-instance');
    const nativeTarget = targets.find(t => t.scope === 'native-gemini') || null;
    const syncedCount = targets.filter(t => t.state === 'synced').length;
    const missingCount = targets.filter(t => t.state === 'missing').length;
    const outdatedCount = targets.filter(t => t.state === 'outdated').length;
    const conflictCount = targets.filter(t => t.state === 'modified' && t.managed).length;
    const unmanagedExistingCount = targets.filter(t => t.state === 'modified' && !t.managed).length;
    const t3SyncedCount = t3Targets.filter(t => t.state === 'synced').length;
    const managedCount = Object.keys(backupEntries).length;

    return {
      enabled: cfg.enabled,
      includeNativeGemini: cfg.includeNativeGemini,
      mode: cfg.mode,
      customContent: cfg.customContent,
      presetContent: ANTIGRAVITY_PROGRESS_RULE_PRESET,
      activeContent: desiredContent,
      fileName: ANTIGRAVITY_PROGRESS_RULE_FILENAME,
      backupPath,
      backupCorrupt: backupInfo.corrupt,
      managedCount,
      canRestore: managedCount > 0,
      t3InstanceCount: t3Targets.length,
      t3SyncedCount,
      nativeGeminiState: nativeTarget ? nativeTarget.state : 'excluded',
      nativeGeminiPath: nativeTarget?.filePath || (paths?.nativeGeminiRulesDir ? join(paths.nativeGeminiRulesDir, ANTIGRAVITY_PROGRESS_RULE_FILENAME) : ''),
      totalCount: targets.length,
      syncedCount,
      missingCount,
      outdatedCount,
      conflictCount,
      unmanagedExistingCount,
      targets,
      lastAppliedAtMs,
      lastError: backupInfo.corrupt ? backupInfo.error : lastError
    };
  }

  function applySettings(nextCfgRaw = null, { force = false, onlyMissing = false } = {}) {
    const cfg = nextCfgRaw ? normalizeAntigravityProgressRuleConfig(nextCfgRaw) : getCurrentConfig();
    const backupPath = paths?.antigravityRulesBackupPath || '';
    const backupInfo = inspectAntigravityRulesBackup(backupPath);
    if (backupInfo.corrupt) {
      lastError = `${backupInfo.error}（已跳过写入以保护历史备份）`;
      throw new Error(lastError);
    }

    const nowMs = nowFn();
    const nextEntries = { ...(backupInfo.backup?.entries || {}) };
    const errors = [];
    let changed = false;

    if (!cfg.enabled) {
      for (const [key, entry] of Object.entries({ ...nextEntries })) {
        try {
          const res = restoreSingleEntry(entry, { force });
          if (res.error) {
            errors.push(`${entry.filePath}: ${res.error}`);
          } else if (!res.conflict) {
            delete nextEntries[key];
            changed = true;
          }
        } catch (err) {
          errors.push(`${entry.filePath}: ${err?.message || err}`);
        }
      }
      if (changed) {
        writeOrRemoveBackup(backupPath, nextEntries, nowMs);
        lastAppliedAtMs = nowMs;
      }
      lastError = errors.join('；');
      return getStatus(cfg);
    }

    // Enabled: if native ~/.gemini sync was turned off, restore any previously managed native entry
    if (!cfg.includeNativeGemini) {
      for (const [key, entry] of Object.entries({ ...nextEntries })) {
        if (entry.scope !== 'native-gemini') continue;
        try {
          const res = restoreSingleEntry(entry, { force });
          if (res.error) {
            errors.push(`${entry.filePath}: ${res.error}`);
          } else if (!res.conflict) {
            delete nextEntries[key];
            changed = true;
          }
        } catch (err) {
          errors.push(`${entry.filePath}: ${err?.message || err}`);
        }
      }
    }

    const desiredContent = resolveDesiredRuleContent(cfg);
    const desiredSha256 = sha256Text(desiredContent);
    const targets = discoverAntigravityRuleTargets(paths, { includeNativeGemini: cfg.includeNativeGemini });

    for (const target of targets) {
      const file = readExistingRuleFile(target.filePath);
      if (file.error) {
        errors.push(`${target.filePath}: ${file.error}`);
        continue;
      }
      const existingEntry = nextEntries[target.key] || null;

      if (file.exists && file.sha256 === desiredSha256) {
        if (!existingEntry) {
          nextEntries[target.key] = {
            filePath: target.filePath,
            scope: target.scope,
            existed: true,
            originalContent: file.content,
            originalSha256: file.sha256,
            managedSha256: desiredSha256,
            updatedAtMs: nowMs
          };
          changed = true;
        } else if (existingEntry.managedSha256 !== desiredSha256) {
          nextEntries[target.key] = { ...existingEntry, managedSha256: desiredSha256, updatedAtMs: nowMs };
          changed = true;
        }
        continue;
      }

      if (onlyMissing && file.exists) {
        continue;
      }

      // Protect user hand-edits on already-managed targets unless force=true
      if (existingEntry && file.exists && file.sha256 !== existingEntry.managedSha256 && !force) {
        continue;
      }

      try {
        atomicWriteText(target.filePath, desiredContent);
        if (!existingEntry) {
          nextEntries[target.key] = {
            filePath: target.filePath,
            scope: target.scope,
            existed: file.exists,
            originalContent: file.exists ? file.content : null,
            originalSha256: file.exists ? file.sha256 : '',
            managedSha256: desiredSha256,
            updatedAtMs: nowMs
          };
        } else {
          nextEntries[target.key] = {
            ...existingEntry,
            managedSha256: desiredSha256,
            updatedAtMs: nowMs
          };
        }
        changed = true;
      } catch (err) {
        errors.push(`${target.filePath}: ${err?.message || err}`);
      }
    }

    if (changed) {
      writeOrRemoveBackup(backupPath, nextEntries, nowMs);
      lastAppliedAtMs = nowMs;
    }
    lastError = errors.join('；');
    return getStatus(cfg);
  }

  function applyPatch(rawInput = {}) {
    if (!isPlainObject(rawInput)) {
      throw badRequest('请求参数必须为 JSON 对象');
    }
    const force = Boolean(rawInput.force);
    const patch = sanitizeAntigravityProgressRulePatch(rawInput);
    const hasConfigChanges = Object.keys(patch).length > 0;
    let nextCfg = getCurrentConfig();
    if (hasConfigChanges) {
      if (patch.mode === 'custom') {
        const candidateContent = Object.hasOwn(patch, 'customContent') ? patch.customContent : nextCfg.customContent;
        if (!String(candidateContent || '').trim()) {
          throw badRequest('自定义规则正文不能为空');
        }
      }
      if (settings?.update) {
        const updated = settings.update({ antigravityProgressRule: patch });
        nextCfg = normalizeAntigravityProgressRuleConfig(updated?.antigravityProgressRule);
      } else {
        nextCfg = normalizeAntigravityProgressRuleConfig({ ...nextCfg, ...patch });
      }
    }
    return applySettings(nextCfg, { force });
  }

  function syncNewInstancesIfEnabled() {
    const cfg = getCurrentConfig();
    if (!cfg.enabled) return null;
    try {
      const backupInfo = inspectAntigravityRulesBackup(paths?.antigravityRulesBackupPath || '');
      if (backupInfo.corrupt) return null;
      const targets = discoverAntigravityRuleTargets(paths, { includeNativeGemini: cfg.includeNativeGemini });
      const hasMissing = targets.some(t => !existsSync(t.filePath));
      if (!hasMissing) return null;
      return applySettings(cfg, { force: false, onlyMissing: true });
    } catch {
      return null;
    }
  }

  function resetToPreset({ force = false } = {}) {
    return applyPatch({ mode: 'preset', customContent: '', force });
  }

  return {
    getStatus,
    applySettings,
    applyPatch,
    resetToPreset,
    syncNewInstancesIfEnabled
  };
}
