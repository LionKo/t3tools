import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  T3_TYPOGRAPHY_DEFAULTS,
  T3_TYPOGRAPHY_PRESETS,
  createT3TypographyManager,
  detectT3TypographyPreset,
  sanitizeT3TypographyPatch
} from '../src/host/t3-typography.mjs';
import { startDaemon } from '../src/host/daemon.mjs';

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 't3-typography-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('sanitizeT3TypographyPatch validates presets, ranges, and rejects invalid inputs with statusCode 400', () => {
  assert.deepEqual(sanitizeT3TypographyPatch({ preset: 'codex' }), T3_TYPOGRAPHY_PRESETS.codex.values);
  assert.deepEqual(sanitizeT3TypographyPatch({ preset: 'default' }), T3_TYPOGRAPHY_DEFAULTS);
  assert.deepEqual(
    sanitizeT3TypographyPatch({ fontSmoothing: false, fontSizeInterface: 15, fontSizeCode: 12, fontFamilySans: '  Segoe UI  ' }),
    { fontSmoothing: false, fontSizeInterface: 15, fontSizeCode: 12, fontFamilySans: 'Segoe UI' }
  );

  for (const bad of [
    null,
    [],
    {},
    { preset: 'unknown' },
    { fontSmoothing: 'false' },
    { fontSizeInterface: 11 },
    { fontSizeInterface: 21 },
    { fontSizeInterface: 15.5 },
    { fontSizeCode: 9 },
    { fontSizeCode: 19 },
    { fontFamilySans: 123 },
    { fontFamilySans: 'Segoe\nUI' },
    { fontFamilySans: 'a'.repeat(201) }
  ]) {
    assert.throws(
      () => sanitizeT3TypographyPatch(bad),
      err => err && err.statusCode === 400
    );
  }
});

test('createT3TypographyManager writes client-settings.json, cleans legacy server settings.json, tracks liveSynced/restartRequired, and resets cleanly', async t => {
  const root = makeTempDir(t);
  const t3UserData = join(root, '.t3', 'userdata');
  mkdirSync(t3UserData, { recursive: true });
  const settingsPath = join(t3UserData, 'settings.json');
  const clientSettingsPath = join(t3UserData, 'client-settings.json');
  const serverRuntimePath = join(t3UserData, 'server-runtime.json');

  const originalServer = {
    favorites: [{ provider: 'codex', model: 'gpt-6.2-astra' }],
    linkedEnvironmentsEnabled: true
  };
  // Simulate stale typography keys previously miswritten into server settings.json
  writeFileSync(settingsPath, JSON.stringify({
    ...originalServer,
    fontSmoothing: false,
    fontSizeInterface: 15,
    fontSizeCode: 12,
    fontFamilySans: 'Segoe UI'
  }, null, 2));

  const originalClient = {
    language: 'zh',
    chatWidth: 'wide',
    fontSmoothing: true,
    fontSizeInterface: 16,
    fontSizeCode: 13,
    fontFamilySans: ''
  };
  writeFileSync(clientSettingsPath, JSON.stringify(originalClient, null, 2));

  let now = 10000;
  let mockRuntime = { running: true, pid: 1234, startedAtMs: 5000 };
  let liveRefreshResult = { totalTargets: 0, refreshedTargets: 0, failedTargets: 0 };
  const liveRefreshCalls = [];
  const mgr = createT3TypographyManager({
    paths: { settingsPath, clientSettingsPath, serverRuntimePath },
    nowFn: () => now,
    inspectServerRuntime: () => mockRuntime,
    refreshLiveTargets: async expected => {
      liveRefreshCalls.push(expected);
      return liveRefreshResult;
    }
  });

  // Initial default state read from client-settings.json (ignores stale server settings.json)
  const st0 = mgr.getStatus();
  assert.equal(st0.settingsPath, clientSettingsPath);
  assert.equal(st0.preset, 'default');
  assert.deepEqual(st0.values, T3_TYPOGRAPHY_DEFAULTS);
  assert.equal(st0.restartRequired, false);
  assert.equal(st0.liveSynced, false);

  // One-click Codex preset without attached CDP -> writes client-settings.json, cleans legacy server keys, requires restart
  now = 20000;
  const st1 = await mgr.applyPatch({ preset: 'codex' });
  assert.equal(st1.preset, 'codex');
  assert.deepEqual(st1.values, {
    fontSmoothing: false,
    fontSizeInterface: 15,
    fontSizeCode: 12,
    fontFamilySans: 'Segoe UI'
  });
  assert.equal(st1.liveSynced, false);
  assert.equal(st1.restartRequired, true);
  assert.equal(liveRefreshCalls.length, 1);

  const clientDisk1 = JSON.parse(readFileSync(clientSettingsPath, 'utf8'));
  assert.equal(clientDisk1.language, 'zh');
  assert.equal(clientDisk1.chatWidth, 'wide');
  assert.equal(clientDisk1.fontSmoothing, false);
  assert.equal(clientDisk1.fontSizeInterface, 15);
  assert.equal(clientDisk1.fontSizeCode, 12);
  assert.equal(clientDisk1.fontFamilySans, 'Segoe UI');

  // Legacy typography keys were cleaned from server settings.json while preserving unrelated server settings
  const serverDisk1 = JSON.parse(readFileSync(settingsPath, 'utf8'));
  assert.deepEqual(serverDisk1, originalServer);

  // After T3 Code restarts, restartRequired clears automatically
  mockRuntime = { running: true, pid: 5678, startedAtMs: 25000 };
  assert.equal(mgr.getStatus().restartRequired, false);

  // Single-field tweak with successful live CDP refresh -> liveSynced=true, restartRequired=false
  now = 30000;
  liveRefreshResult = { totalTargets: 1, refreshedTargets: 1, failedTargets: 0 };
  const st2 = await mgr.applyPatch({ fontFamilySans: 'HarmonyOS Sans SC' });
  assert.equal(st2.preset, 'custom');
  assert.equal(st2.values.fontFamilySans, 'HarmonyOS Sans SC');
  assert.equal(st2.liveSynced, true);
  assert.equal(st2.restartRequired, false);

  // Reset to default restores explicit default values on client-settings.json and preserves other fields
  now = 40000;
  liveRefreshResult = { totalTargets: 0, refreshedTargets: 0, failedTargets: 0 };
  const st3 = await mgr.resetToDefault();
  assert.equal(st3.preset, 'default');
  assert.deepEqual(st3.values, T3_TYPOGRAPHY_DEFAULTS);
  assert.equal(detectT3TypographyPreset(st3.values), 'default');
  assert.equal(st3.liveSynced, false);
  assert.equal(st3.restartRequired, true);
  const clientDisk3 = JSON.parse(readFileSync(clientSettingsPath, 'utf8'));
  assert.deepEqual(clientDisk3, originalClient);

  // When T3 Code is not running, restartRequired is false
  mockRuntime = { running: false, pid: null, startedAtMs: null };
  assert.equal(mgr.getStatus().restartRequired, false);
});

test('createT3TypographyManager supports wrapped { settings: {...} } client-settings.json documents', async t => {
  const root = makeTempDir(t);
  const clientSettingsPath = join(root, 'client-settings.json');
  writeFileSync(clientSettingsPath, JSON.stringify({
    version: 1,
    settings: {
      language: 'zh',
      fontSizeInterface: 15,
      fontSizeCode: 12,
      fontFamilySans: 'Segoe UI',
      fontSmoothing: true
    }
  }, null, 2));

  const mgr = createT3TypographyManager({
    paths: { clientSettingsPath, serverRuntimePath: join(root, 'server-runtime.json') },
    inspectServerRuntime: () => ({ running: false, pid: null, startedAtMs: null })
  });

  assert.equal(mgr.getStatus().preset, 'custom');
  assert.equal(mgr.getStatus().values.fontSizeInterface, 15);
  assert.equal(mgr.getStatus().values.fontSmoothing, true);

  const st = await mgr.applyPatch({ fontSmoothing: false });
  assert.equal(st.preset, 'codex');
  const disk = JSON.parse(readFileSync(clientSettingsPath, 'utf8'));
  assert.equal(disk.version, 1);
  assert.equal(disk.settings.language, 'zh');
  assert.equal(disk.settings.fontSmoothing, false);
  assert.equal(Object.hasOwn(disk, 'fontSmoothing'), false);
});

test('createT3TypographyManager never overwrites a corrupt T3 Code client-settings.json', async t => {
  const root = makeTempDir(t);
  const clientSettingsPath = join(root, 'client-settings.json');
  const brokenRaw = '{ "language": [ broken json ';
  writeFileSync(clientSettingsPath, brokenRaw, 'utf8');

  const mgr = createT3TypographyManager({
    paths: { clientSettingsPath, serverRuntimePath: join(root, 'server-runtime.json') },
    inspectServerRuntime: () => ({ running: false, pid: null, startedAtMs: null })
  });

  const st = mgr.getStatus();
  assert.equal(st.corrupt, true);
  assert.equal(st.preset, 'unknown');
  assert.ok(st.lastError);

  await assert.rejects(() => mgr.applyPatch({ preset: 'codex' }), /跳过写入/);
  await assert.rejects(() => mgr.resetToDefault(), /跳过写入/);
  assert.equal(readFileSync(clientSettingsPath, 'utf8'), brokenRaw);
});

test('daemon HTTP and RPC endpoints apply and reset T3 typography on client-settings.json with auth & validation guards', async () => {
  const root = mkdtempSync(join(tmpdir(), 't3-typography-'));
  const t3Root = join(root, '.t3');
  const t3UserData = join(t3Root, 'userdata');
  mkdirSync(t3UserData, { recursive: true });
  const settingsPath = join(t3UserData, 'settings.json');
  const clientSettingsPath = join(t3UserData, 'client-settings.json');
  writeFileSync(settingsPath, JSON.stringify({ promptSuggestionsEnabled: true }, null, 2));
  writeFileSync(clientSettingsPath, JSON.stringify({ language: 'zh', fontSmoothing: true, fontSizeInterface: 16, fontSizeCode: 13, fontFamilySans: '' }, null, 2));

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
      enableAppUpdateCheck: false,
      t3TypographyOptions: {
        inspectServerRuntime: () => ({ running: false, pid: null, startedAtMs: null })
      }
    });

    // 1. Unauthorized POST rejected
    const unauthRes = await fetch(`${daemon.url}/api/t3/typography/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'codex' })
    });
    assert.equal(unauthRes.status, 401);
    await unauthRes.json();

    // 2. Invalid payload returns 400
    const badRes = await fetch(`${daemon.url}/api/t3/typography/apply`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-T3Tools-Token': daemon.authToken
      },
      body: JSON.stringify({ fontSizeCode: 99 })
    });
    assert.equal(badRes.status, 400);
    await badRes.json();

    // 3. Apply Codex preset via HTTP -> writes client-settings.json and leaves settings.json untouched
    const okRes = await fetch(`${daemon.url}/api/t3/typography/apply`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-T3Tools-Token': daemon.authToken
      },
      body: JSON.stringify({ preset: 'codex' })
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.ok, true);
    assert.equal(okJson.data.preset, 'codex');
    assert.equal(okJson.data.settingsPath, clientSettingsPath);
    assert.equal(okJson.data.values.fontSmoothing, false);

    assert.deepEqual(JSON.parse(readFileSync(settingsPath, 'utf8')), { promptSuggestionsEnabled: true });
    const clientAfterApply = JSON.parse(readFileSync(clientSettingsPath, 'utf8'));
    assert.equal(clientAfterApply.language, 'zh');
    assert.equal(clientAfterApply.fontSmoothing, false);
    assert.equal(clientAfterApply.fontSizeInterface, 15);
    assert.equal(clientAfterApply.fontSizeCode, 12);
    assert.equal(clientAfterApply.fontFamilySans, 'Segoe UI');

    // 4. /api/status surfaces t3Typography
    const statusRes = await fetch(`${daemon.url}/api/status`);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.data.t3Typography.preset, 'codex');
    assert.equal(statusJson.data.t3Typography.settingsPath, clientSettingsPath);
    assert.equal(statusJson.data.t3Typography.values.fontSizeInterface, 15);
    assert.equal(statusJson.data.t3Typography.values.fontSizeCode, 12);
    assert.equal(statusJson.data.t3Typography.values.fontFamilySans, 'Segoe UI');

    // 5. Reset via RPC
    const resetSt = await daemon.handleRpc('resetT3Typography', {});
    assert.equal(resetSt.preset, 'default');
    assert.deepEqual(JSON.parse(readFileSync(clientSettingsPath, 'utf8')), {
      language: 'zh',
      fontSmoothing: true,
      fontSizeInterface: 16,
      fontSizeCode: 13,
      fontFamilySans: ''
    });
  } finally {
    if (daemon) await daemon.stop('test cleanup');
    rmSync(root, { recursive: true, force: true });
  }
});
