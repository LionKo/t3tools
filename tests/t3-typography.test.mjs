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

test('createT3TypographyManager applies Codex preset, preserves unrelated T3 settings, tracks restartRequired, and resets cleanly', t => {
  const root = makeTempDir(t);
  const t3UserData = join(root, '.t3', 'userdata');
  mkdirSync(t3UserData, { recursive: true });
  const settingsPath = join(t3UserData, 'settings.json');
  const serverRuntimePath = join(t3UserData, 'server-runtime.json');

  const original = {
    favorites: [{ provider: 'codex', model: 'gpt-6.2-astra' }],
    linkedEnvironmentsEnabled: true
  };
  writeFileSync(settingsPath, JSON.stringify(original, null, 2));

  let now = 10000;
  let mockRuntime = { running: true, pid: 1234, startedAtMs: 5000 };
  const mgr = createT3TypographyManager({
    paths: { settingsPath, serverRuntimePath },
    nowFn: () => now,
    inspectServerRuntime: () => mockRuntime
  });

  // Initial default state
  const st0 = mgr.getStatus();
  assert.equal(st0.preset, 'default');
  assert.deepEqual(st0.values, T3_TYPOGRAPHY_DEFAULTS);
  assert.equal(st0.restartRequired, false);

  // One-click Codex preset
  now = 20000;
  const st1 = mgr.applyPatch({ preset: 'codex' });
  assert.equal(st1.preset, 'codex');
  assert.deepEqual(st1.values, {
    fontSmoothing: false,
    fontSizeInterface: 15,
    fontSizeCode: 12,
    fontFamilySans: 'Segoe UI'
  });
  assert.equal(st1.restartRequired, true);

  const onDisk1 = JSON.parse(readFileSync(settingsPath, 'utf8'));
  assert.deepEqual(onDisk1.favorites, original.favorites);
  assert.equal(onDisk1.linkedEnvironmentsEnabled, true);
  assert.equal(onDisk1.fontSmoothing, false);
  assert.equal(onDisk1.fontSizeInterface, 15);
  assert.equal(onDisk1.fontSizeCode, 12);
  assert.equal(onDisk1.fontFamilySans, 'Segoe UI');

  // After T3 Code restarts, restartRequired clears automatically
  mockRuntime = { running: true, pid: 5678, startedAtMs: 25000 };
  assert.equal(mgr.getStatus().restartRequired, false);

  // Single-field tweak -> custom preset
  now = 30000;
  const st2 = mgr.applyPatch({ fontFamilySans: 'HarmonyOS Sans SC' });
  assert.equal(st2.preset, 'custom');
  assert.equal(st2.values.fontFamilySans, 'HarmonyOS Sans SC');
  assert.equal(st2.restartRequired, true);

  // Reset to default removes only the 4 typography keys
  now = 40000;
  const st3 = mgr.resetToDefault();
  assert.equal(st3.preset, 'default');
  assert.deepEqual(st3.values, T3_TYPOGRAPHY_DEFAULTS);
  assert.equal(detectT3TypographyPreset(st3.values), 'default');
  const onDisk3 = JSON.parse(readFileSync(settingsPath, 'utf8'));
  assert.deepEqual(onDisk3, original);

  // When T3 Code is not running, restartRequired is false
  mockRuntime = { running: false, pid: null, startedAtMs: null };
  assert.equal(mgr.getStatus().restartRequired, false);
});

test('createT3TypographyManager never overwrites a corrupt T3 Code settings.json', t => {
  const root = makeTempDir(t);
  const settingsPath = join(root, 'settings.json');
  const brokenRaw = '{ "favorites": [ broken json ';
  writeFileSync(settingsPath, brokenRaw, 'utf8');

  const mgr = createT3TypographyManager({
    paths: { settingsPath, serverRuntimePath: join(root, 'server-runtime.json') },
    inspectServerRuntime: () => ({ running: false, pid: null, startedAtMs: null })
  });

  const st = mgr.getStatus();
  assert.equal(st.corrupt, true);
  assert.equal(st.preset, 'unknown');
  assert.ok(st.lastError);

  assert.throws(() => mgr.applyPatch({ preset: 'codex' }), /跳过写入/);
  assert.throws(() => mgr.resetToDefault(), /跳过写入/);
  assert.equal(readFileSync(settingsPath, 'utf8'), brokenRaw);
});

test('daemon HTTP and RPC endpoints apply and reset T3 typography with auth & validation guards', async () => {
  const root = mkdtempSync(join(tmpdir(), 't3-typography-'));
  const t3Root = join(root, '.t3');
  const t3UserData = join(t3Root, 'userdata');
  mkdirSync(t3UserData, { recursive: true });
  const settingsPath = join(t3UserData, 'settings.json');
  writeFileSync(settingsPath, JSON.stringify({ promptSuggestionsEnabled: true }, null, 2));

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

    // 3. Apply Codex preset via HTTP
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
    assert.equal(okJson.data.values.fontSmoothing, false);

    // 4. /api/status surfaces t3Typography
    const statusRes = await fetch(`${daemon.url}/api/status`);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.data.t3Typography.preset, 'codex');
    assert.equal(statusJson.data.t3Typography.values.fontSizeInterface, 15);
    assert.equal(statusJson.data.t3Typography.values.fontSizeCode, 12);
    assert.equal(statusJson.data.t3Typography.values.fontFamilySans, 'Segoe UI');

    // 5. Reset via RPC
    const resetSt = await daemon.handleRpc('resetT3Typography', {});
    assert.equal(resetSt.preset, 'default');
    assert.deepEqual(JSON.parse(readFileSync(settingsPath, 'utf8')), { promptSuggestionsEnabled: true });
  } finally {
    if (daemon) await daemon.stop('test cleanup');
    rmSync(root, { recursive: true, force: true });
  }
});
