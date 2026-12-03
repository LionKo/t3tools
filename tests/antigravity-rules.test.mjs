import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolvePaths } from '../src/core/paths.mjs';
import { createSettingsStore } from '../src/core/settings.mjs';
import {
  ANTIGRAVITY_PROGRESS_RULE_FILENAME,
  ANTIGRAVITY_PROGRESS_RULE_PRESET,
  createAntigravityRulesManager,
  restoreAntigravityRulesBackup,
  sanitizeAntigravityProgressRulePatch
} from '../src/host/antigravity-rules.mjs';
import { startDaemon } from '../src/host/daemon.mjs';

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 't3-ag-rules-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createTempEnv(t) {
  const root = makeTempDir(t);
  const paths = resolvePaths({
    home: root,
    appData: join(root, 'AppData', 'Roaming'),
    localAppData: join(root, 'AppData', 'Local'),
    t3Root: join(root, '.t3'),
    codexHome: join(root, '.codex'),
    pluginDataDir: join(root, '.t3tools')
  });
  const instA = join(paths.t3AntigravityProvidersDir, 'aaaaaaaa11111111');
  const instB = join(paths.t3AntigravityProvidersDir, 'bbbbbbbb22222222');
  mkdirSync(join(instA, 'config', 'rules'), { recursive: true });
  mkdirSync(join(instB, 'config', 'rules'), { recursive: true });
  mkdirSync(paths.nativeGeminiRulesDir, { recursive: true });
  return {
    root,
    paths,
    fileA: join(instA, 'config', 'rules', ANTIGRAVITY_PROGRESS_RULE_FILENAME),
    fileB: join(instB, 'config', 'rules', ANTIGRAVITY_PROGRESS_RULE_FILENAME),
    fileNative: join(paths.nativeGeminiRulesDir, ANTIGRAVITY_PROGRESS_RULE_FILENAME)
  };
}

test('sanitizeAntigravityProgressRulePatch validates fields and rejects invalid payloads with statusCode 400', () => {
  assert.deepEqual(
    sanitizeAntigravityProgressRulePatch({ enabled: true, includeNativeGemini: false, mode: 'custom', customContent: 'a\r\nb' }),
    { enabled: true, includeNativeGemini: false, mode: 'custom', customContent: 'a\nb' }
  );

  for (const bad of [
    null,
    [],
    { enabled: 'true' },
    { includeNativeGemini: 1 },
    { mode: 'invalid' },
    { customContent: 123 },
    { customContent: 'abc\0def' },
    { customContent: 'a'.repeat(8001) }
  ]) {
    assert.throws(
      () => sanitizeAntigravityProgressRulePatch(bad),
      err => err && err.statusCode === 400
    );
  }
});

test('createAntigravityRulesManager syncs all T3 instances + native ~/.gemini, backs up legacy files, auto-fills new instances, and restores cleanly', t => {
  const env = createTempEnv(t);
  const legacyContent = '# legacy rule\nold content\n';
  writeFileSync(env.fileA, legacyContent, 'utf8');

  const settings = createSettingsStore(env.paths.pluginSettingsPath);
  const mgr = createAntigravityRulesManager({ paths: env.paths, settings });

  // Default disabled: does not touch disk
  const st0 = mgr.getStatus();
  assert.equal(st0.enabled, false);
  assert.equal(st0.t3InstanceCount, 2);
  assert.equal(st0.totalCount, 3);
  assert.equal(readFileSync(env.fileA, 'utf8'), legacyContent);
  assert.equal(existsSync(env.fileB), false);
  assert.equal(existsSync(env.fileNative), false);

  // Enable -> backs up fileA, creates fileB & fileNative
  const st1 = mgr.applyPatch({ enabled: true });
  assert.equal(st1.enabled, true);
  assert.equal(st1.syncedCount, 3);
  assert.equal(st1.t3SyncedCount, 2);
  assert.equal(st1.nativeGeminiState, 'synced');
  assert.equal(readFileSync(env.fileA, 'utf8'), ANTIGRAVITY_PROGRESS_RULE_PRESET);
  assert.equal(readFileSync(env.fileB, 'utf8'), ANTIGRAVITY_PROGRESS_RULE_PRESET);
  assert.equal(readFileSync(env.fileNative, 'utf8'), ANTIGRAVITY_PROGRESS_RULE_PRESET);
  assert.equal(existsSync(env.paths.antigravityRulesBackupPath), true);

  // New T3 Antigravity instance created later -> auto-filled by syncNewInstancesIfEnabled()
  const instC = join(env.paths.t3AntigravityProvidersDir, 'cccccccc33333333');
  mkdirSync(join(instC, 'config', 'rules'), { recursive: true });
  const fileC = join(instC, 'config', 'rules', ANTIGRAVITY_PROGRESS_RULE_FILENAME);
  assert.equal(existsSync(fileC), false);

  const stNew = mgr.syncNewInstancesIfEnabled();
  assert.ok(stNew);
  assert.equal(stNew.t3InstanceCount, 3);
  assert.equal(stNew.t3SyncedCount, 3);
  assert.equal(readFileSync(fileC, 'utf8'), ANTIGRAVITY_PROGRESS_RULE_PRESET);

  // Toggle includeNativeGemini off -> removes created native file while keeping T3 instances synced
  const stNoNative = mgr.applyPatch({ includeNativeGemini: false });
  assert.equal(stNoNative.includeNativeGemini, false);
  assert.equal(stNoNative.nativeGeminiState, 'excluded');
  assert.equal(existsSync(env.fileNative), false);
  assert.equal(stNoNative.t3SyncedCount, 3);

  // Turn off -> restores legacy fileA, deletes newly created fileB & fileC, removes backup file
  const stOff = mgr.applyPatch({ enabled: false });
  assert.equal(stOff.enabled, false);
  assert.equal(readFileSync(env.fileA, 'utf8'), legacyContent);
  assert.equal(existsSync(env.fileB), false);
  assert.equal(existsSync(fileC), false);
  assert.equal(existsSync(env.paths.antigravityRulesBackupPath), false);
});

test('createAntigravityRulesManager protects hand-edited managed files, supports custom content + preset reset, and uninstall restore', t => {
  const env = createTempEnv(t);
  const settings = createSettingsStore(env.paths.pluginSettingsPath);
  const mgr = createAntigravityRulesManager({ paths: env.paths, settings });

  mgr.applyPatch({ enabled: true });

  // User hand-edits fileB
  const manualContent = '# my hand edit\nkeep me\n';
  writeFileSync(env.fileB, manualContent, 'utf8');

  // Normal custom content update skips conflicted fileB while updating clean targets
  const customRule = '---\ntrigger: always_on\n---\n\n# 自定义精简反馈\n只报关键阶段。\n';
  const stCustom = mgr.applyPatch({ mode: 'custom', customContent: customRule });
  assert.equal(stCustom.mode, 'custom');
  assert.equal(stCustom.conflictCount, 1);
  assert.equal(readFileSync(env.fileA, 'utf8'), customRule);
  assert.equal(readFileSync(env.fileNative, 'utf8'), customRule);
  assert.equal(readFileSync(env.fileB, 'utf8'), manualContent, 'hand-edited managed file must not be overwritten without force');

  // Force sync overwrites conflict
  const stForce = mgr.applyPatch({ force: true });
  assert.equal(stForce.conflictCount, 0);
  assert.equal(stForce.syncedCount, 3);
  assert.equal(readFileSync(env.fileB, 'utf8'), customRule);

  // Reset to preset restores built-in minimal template
  const stPreset = mgr.resetToPreset();
  assert.equal(stPreset.mode, 'preset');
  assert.equal(readFileSync(env.fileA, 'utf8'), ANTIGRAVITY_PROGRESS_RULE_PRESET);
  assert.equal(readFileSync(env.fileB, 'utf8'), ANTIGRAVITY_PROGRESS_RULE_PRESET);

  // Uninstall helper restores/deletes all managed files cleanly
  const restoreRes = restoreAntigravityRulesBackup(env.paths);
  assert.equal(restoreRes.ok, true);
  assert.equal(restoreRes.restored, 3);
  assert.equal(existsSync(env.fileA), false);
  assert.equal(existsSync(env.fileB), false);
  assert.equal(existsSync(env.fileNative), false);
  assert.equal(existsSync(env.paths.antigravityRulesBackupPath), false);
});

test('createAntigravityRulesManager refuses to overwrite when backup JSON is corrupt', t => {
  const env = createTempEnv(t);
  mkdirSync(env.paths.pluginDataDir, { recursive: true });
  writeFileSync(env.paths.antigravityRulesBackupPath, '{ broken json', 'utf8');

  const settings = createSettingsStore(env.paths.pluginSettingsPath);
  const mgr = createAntigravityRulesManager({ paths: env.paths, settings });

  const st = mgr.getStatus();
  assert.equal(st.backupCorrupt, true);
  assert.ok(st.lastError);
  assert.throws(() => mgr.applyPatch({ enabled: true }), /跳过写入/);
  assert.equal(existsSync(env.fileA), false);
});

test('daemon HTTP and RPC endpoints manage Antigravity rules with auth & validation guards', async () => {
  const root = mkdtempSync(join(tmpdir(), 't3-ag-rules-daemon-'));
  const t3Root = join(root, '.t3');
  const instA = join(t3Root, 'userdata', 'providers', 'antigravity', 'inst11112222');
  mkdirSync(join(instA, 'config', 'rules'), { recursive: true });
  const fileA = join(instA, 'config', 'rules', ANTIGRAVITY_PROGRESS_RULE_FILENAME);

  let daemon = null;
  try {
    daemon = await startDaemon({
      pathOverrides: {
        home: root,
        appData: join(root, 'AppData', 'Roaming'),
        localAppData: join(root, 'AppData', 'Local'),
        t3Root,
        codexHome: join(root, '.codex'),
        pluginDataDir: join(root, '.t3tools')
      },
      portOverride: 0,
      enableCdp: false,
      enableRemoteUpdateCheck: false,
      enableAppUpdateCheck: false
    });

    // 1. Unauthorized POST rejected
    const unauthRes = await fetch(`${daemon.url}/api/antigravity/rules/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true })
    });
    assert.equal(unauthRes.status, 401);
    await unauthRes.json();

    // 2. Invalid payload returns 400
    const badRes = await fetch(`${daemon.url}/api/antigravity/rules/apply`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-T3Tools-Token': daemon.authToken
      },
      body: JSON.stringify({ mode: 'custom', customContent: '   ' })
    });
    assert.equal(badRes.status, 400);
    await badRes.json();

    // 3. Enable via HTTP
    const okRes = await fetch(`${daemon.url}/api/antigravity/rules/apply`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-T3Tools-Token': daemon.authToken
      },
      body: JSON.stringify({ enabled: true })
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.ok, true);
    assert.equal(okJson.data.enabled, true);
    assert.equal(okJson.data.t3SyncedCount, 1);
    assert.equal(readFileSync(fileA, 'utf8'), ANTIGRAVITY_PROGRESS_RULE_PRESET);

    // 4. /api/status surfaces antigravityRules
    const statusRes = await fetch(`${daemon.url}/api/status`);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.data.antigravityRules.enabled, true);
    assert.equal(statusJson.data.antigravityRules.t3SyncedCount, 1);

    // 5. Disable via RPC restores cleanly
    const disabledSt = await daemon.handleRpc('applyAntigravityRules', { enabled: false });
    assert.equal(disabledSt.enabled, false);
    assert.equal(existsSync(fileA), false);
  } finally {
    if (daemon) await daemon.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
