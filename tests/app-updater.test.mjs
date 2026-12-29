import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import vm from 'node:vm';
import { createSettingsStore } from '../src/core/settings.mjs';
import {
  createAppUpdater,
  detectInstallContext,
  isAllowedUpdateUrl,
  selectUpdatePackage
} from '../src/host/app-updater.mjs';
import { launchT3WithDebugPort } from '../src/host/windows-launcher.mjs';
import { compareSemver } from '../src/adapters/runtime-updates.mjs';
import { startDaemon } from '../src/host/daemon.mjs';
import { buildFallbackHtml } from '../src/ui/fallback-page.mjs';

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makeFakeReleaseDir(root, { installMode = 'installed', withRuntime = true } = {}) {
  const appRoot = join(root, 'app');
  mkdirSync(join(appRoot, 'bin'), { recursive: true });
  writeFileSync(join(appRoot, 'bin', 't3tools.mjs'), 'console.log("v0.1.0");\n', 'utf8');
  writeFileSync(join(root, 'T3Tools.exe'), 'fake-exe-v0.1.0', 'utf8');
  writeFileSync(join(root, 'release.json'), JSON.stringify({
    version: '0.1.0',
    channel: 'stable',
    installMode,
    minNodeVersion: '22.13.0'
  }), 'utf8');
  if (withRuntime) {
    mkdirSync(join(root, 'runtime'), { recursive: true });
    writeFileSync(join(root, 'runtime', 'node.exe'), 'bundled-node-marker', 'utf8');
  }
  return appRoot;
}

test('isAllowedUpdateUrl, detectInstallContext and selectUpdatePackage enforce safety & delta selection', () => {
  assert.equal(isAllowedUpdateUrl('https://github.com/LionKo/t3tools/releases/latest/download/latest.json'), true);
  assert.equal(isAllowedUpdateUrl('https://github.com/other/repo/releases/latest/download/latest.json'), false);
  assert.equal(isAllowedUpdateUrl('https://objects.githubusercontent.com/some/asset.zip'), true);
  assert.equal(isAllowedUpdateUrl('https://objects.githubusercontent.com/some/asset.zip', { allowAssetHost: false }), false);
  assert.equal(isAllowedUpdateUrl('http://github.com/LionKo/t3tools/releases/latest/download/latest.json'), false);
  assert.equal(isAllowedUpdateUrl('https://evil.example.com/latest.json'), false);

  // Full SemVer prerelease ordering
  assert.equal(compareSemver('0.2.0-rc.1', '0.2.0'), -1);
  assert.equal(compareSemver('0.2.0', '0.2.0-rc.1'), 1);
  assert.equal(compareSemver('0.2.0-rc.1', '0.2.0-rc.2'), -1);

  // Guard Inno Setup script against invalid constants, legacy migration, and UTF-8 BOM
  const issRaw = readFileSync(new URL('../installer/T3Tools.iss', import.meta.url));
  assert.equal(issRaw[0] === 0xef && issRaw[1] === 0xbb && issRaw[2] === 0xbf, true, 'T3Tools.iss should have UTF-8 BOM');
  const issText = issRaw.toString('utf8');
  assert.equal(/\{userprofile\}/i.test(issText), false, 'Inno Setup does not support {userprofile}; use GetEnv("USERPROFILE")');
  assert.match(issText, /GetEnv\('USERPROFILE'\)/);
  assert.match(issText, /MigrateLegacyInstall/);
  assert.match(issText, /\[InstallDelete\]/);
  assert.match(issText, /\[UninstallDelete\]/);

  const tmp = mkdtempSync(join(tmpdir(), 't3tools-upd-ctx-'));
  try {
    // Dev checkout with .git must disallow auto-update
    const devDir = join(tmp, 'dev-repo');
    mkdirSync(join(devDir, '.git'), { recursive: true });
    const devCtx = detectInstallContext({ appRoot: devDir });
    assert.equal(devCtx.mode, 'dev');
    assert.equal(devCtx.canAutoUpdate, false);

    // Standard Release layout enables auto-update, unless a mismatched trayExeOverride is declared
    const relRoot = join(tmp, 'installed');
    const appRoot = makeFakeReleaseDir(relRoot, { installMode: 'installed' });
    const relCtx = detectInstallContext({ appRoot, trayExeOverride: join(relRoot, 'T3Tools.exe') });
    assert.equal(relCtx.mode, 'installed');
    assert.equal(relCtx.canAutoUpdate, true);
    assert.equal(relCtx.hasBundledNode, true);
    assert.equal(relCtx.installDir, relRoot);

    const mismatchCtx = detectInstallContext({ appRoot, trayExeOverride: join(tmp, 'other', 'T3Tools.exe') });
    assert.equal(mismatchCtx.canAutoUpdate, false);

    const shaA = 'a'.repeat(64);
    const shaB = 'b'.repeat(64);
    const manifest = {
      version: '0.2.0',
      minNodeVersion: '22.16.0',
      appPackage: { url: 'https://github.com/LionKo/t3tools/releases/download/v0.2.0/T3Tools-v0.2.0-app.zip', sha256: shaA, size: 204800 },
      fullPackage: { url: 'https://github.com/LionKo/t3tools/releases/download/v0.2.0/T3Tools-v0.2.0-win-x64-portable.zip', sha256: shaB, size: 35000000 }
    };
    assert.equal(selectUpdatePackage(manifest, { currentNodeVersion: '22.16.0' })?.kind, 'app');
    assert.equal(selectUpdatePackage(manifest, { currentNodeVersion: '22.13.0' })?.kind, 'full');
    assert.equal(selectUpdatePackage({ ...manifest, fullPackage: null }, { currentNodeVersion: '22.13.0' }), null);
    const fixed = { ...manifest, minNodeVersion: '24.16.0' };
    for (const currentNodeVersion of ['22.16.0', '24.15.0', '25.9.0', '26.0.0']) {
      assert.equal(selectUpdatePackage(fixed, { currentNodeVersion })?.kind, 'full');
    }
    for (const currentNodeVersion of ['24.16.0', '24.24.0', '26.1.0']) {
      assert.equal(selectUpdatePackage(fixed, { currentNodeVersion })?.kind, 'app');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('createAppUpdater checks GitHub manifest, downloads & verifies SHA-256, rejects tampered hash, and skips versions', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 't3tools-upd-flow-'));
  try {
    const relRoot = join(tmp, 'T3Tools');
    const appRoot = makeFakeReleaseDir(relRoot, { installMode: 'installed' });
    const dataDir = join(tmp, '.t3tools');
    const settings = createSettingsStore(join(dataDir, 'settings.json'));

    const zipBytes = Buffer.from('PK\x03\x04mock-zip-content-v0.2.0');
    const validSha = sha256Hex(zipBytes);
    let serveTampered = false;

    const manifestPayload = {
      version: '0.2.0',
      publishedAt: '2026-11-26T00:00:00Z',
      minNodeVersion: '22.13.0',
      notes: '- 自动更新测试版本',
      appPackage: {
        url: 'https://github.com/LionKo/t3tools/releases/download/v0.2.0/T3Tools-v0.2.0-app.zip',
        sha256: validSha,
        size: zipBytes.length
      }
    };

    const fakeFetch = async url => {
      if (url.endsWith('/latest.json')) {
        return {
          ok: true,
          status: 200,
          url,
          json: async () => manifestPayload
        };
      }
      const payload = serveTampered ? Buffer.from('corrupted-bytes') : zipBytes;
      return {
        ok: true,
        status: 200,
        url: 'https://objects.githubusercontent.com/t3tools/T3Tools-v0.2.0-app.zip',
        headers: new Headers({ 'content-length': String(payload.length) }),
        arrayBuffer: async () => payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength)
      };
    };

    const updater = createAppUpdater({
      currentVersion: '0.1.0',
      settings,
      paths: { pluginDataDir: dataDir },
      appRoot,
      fetchImpl: fakeFetch,
      enableBackgroundCheck: false,
      nodeVersion: '22.16.0'
    });

    const checked = await updater.checkForUpdates({ force: true });
    assert.equal(checked.hasUpdate, true);
    assert.equal(checked.latestVersion, '0.2.0');
    assert.equal(checked.status, 'available');
    assert.equal(checked.packageKind, 'app');

    // 1. Skip version persists cleanly
    const skipped = updater.skipVersion('0.2.0');
    assert.equal(skipped.isSkipped, true);
    assert.equal(settings.get().appUpdates.skippedVersion, '0.2.0');

    // 2. Tampered download must fail SHA-256 verification
    serveTampered = true;
    const badStart = await updater.startInstall();
    assert.equal(badStart.ok, true);
    const badResult = await updater.waitForInstall();
    assert.equal(badResult.status, 'error');
    assert.match(badResult.lastError, /SHA-256/);
    assert.equal(badResult.applyRequestedAtMs, null);

    // 3. Valid download stages zip + pending-update.json and signals ready
    serveTampered = false;
    const goodStart = await updater.startInstall();
    assert.equal(goodStart.ok, true);
    const goodResult = await updater.waitForInstall();
    assert.equal(goodResult.status, 'ready');
    assert.equal(goodResult.progressPercent, 100);
    assert.equal(goodResult.stagedSha256, validSha);
    assert.ok(goodResult.applyRequestedAtMs > 0);
    assert.equal(existsSync(goodResult.stagedZipPath), true);
    assert.equal(existsSync(join(relRoot, '_staging', 'pending-update.json')), true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('createAppUpdater enforces single-flight concurrent installs, rejects untrusted redirects, handles staging errors, and times out stalled handoff', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 't3tools-upd-race-'));
  try {
    const relRoot = join(tmp, 'T3Tools');
    const appRoot = makeFakeReleaseDir(relRoot, { installMode: 'installed' });
    const dataDir = join(tmp, '.t3tools');
    const settings = createSettingsStore(join(dataDir, 'settings.json'));

    const zipBytes = Buffer.from('PK\x03\x04single-flight-zip');
    const validSha = sha256Hex(zipBytes);
    let downloadCalls = 0;
    let redirectToEvil = false;

    const manifestPayload = {
      version: '0.2.0',
      publishedAt: '2026-11-26T00:00:00Z',
      minNodeVersion: '22.13.0',
      notes: '- 并发与重定向测试',
      appPackage: {
        url: 'https://github.com/LionKo/t3tools/releases/download/v0.2.0/T3Tools-v0.2.0-app.zip',
        sha256: validSha,
        size: zipBytes.length
      }
    };

    const fakeFetch = async url => {
      if (url.endsWith('/latest.json')) {
        await new Promise(r => setTimeout(r, 25));
        return { ok: true, status: 200, url, json: async () => manifestPayload };
      }
      if (url.includes('github.com')) {
        downloadCalls++;
        return {
          ok: false,
          status: 302,
          headers: new Headers({
            location: redirectToEvil
              ? 'https://evil.example.com/malware.zip'
              : 'https://objects.githubusercontent.com/t3tools/T3Tools-v0.2.0-app.zip'
          })
        };
      }
      return {
        ok: true,
        status: 200,
        url,
        headers: new Headers({ 'content-length': String(zipBytes.length) }),
        arrayBuffer: async () => zipBytes.buffer.slice(zipBytes.byteOffset, zipBytes.byteOffset + zipBytes.byteLength)
      };
    };

    const updater = createAppUpdater({
      currentVersion: '0.1.0',
      settings,
      paths: { pluginDataDir: dataDir },
      appRoot,
      fetchImpl: fakeFetch,
      enableBackgroundCheck: false,
      applyTimeoutMs: 60,
      nodeVersion: '22.16.0'
    });

    // 1. Two concurrent first-time startInstall() calls must execute only ONE download
    const [r1, r2] = await Promise.all([updater.startInstall(), updater.startInstall()]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(Boolean(r1.alreadyInProgress || r2.alreadyInProgress), true);
    const done = await updater.waitForInstall();
    assert.equal(done.status, 'ready');
    assert.equal(downloadCalls, 1);

    // 2. If tray never takes over within applyTimeoutMs, status recovers to error instead of hanging forever
    const timeoutDeadline = Date.now() + 2000;
    while (updater.getStatus().status === 'ready' && Date.now() < timeoutDeadline) {
      await new Promise(r => setTimeout(r, 25));
    }
    const timedOut = updater.getStatus();
    assert.equal(timedOut.status, 'error');
    assert.equal(timedOut.applyRequestedAtMs, null);
    assert.match(timedOut.lastError, /超时/);

    // 3. Untrusted redirect hop must be rejected before fetching the evil host
    redirectToEvil = true;
    await updater.startInstall();
    const evilRes = await updater.waitForInstall();
    assert.equal(evilRes.status, 'error');
    assert.match(evilRes.lastError, /白名单/);

    // 4. Blocking _staging with a regular file must be caught cleanly (no unhandled rejection)
    redirectToEvil = false;
    rmSync(join(relRoot, '_staging'), { recursive: true, force: true });
    writeFileSync(join(relRoot, '_staging'), 'blocking-file', 'utf8');
    await updater.startInstall();
    const fsErr = await updater.waitForInstall();
    assert.equal(fsErr.status, 'error');
    assert.ok(fsErr.lastError.length > 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Daemon exposes /api/status, /api/live appUpdate and guards /api/app-update/* mutations; UI renders update banners', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 't3tools-upd-daemon-'));
  const relRoot = join(tmp, 'T3Tools');
  const appRoot = makeFakeReleaseDir(relRoot, { installMode: 'installed' });
  const zipBytes = Buffer.from('PK\x03\x04daemon-zip');
  const fakeFetch = async url => ({
    ok: true,
    status: 200,
    url,
    json: async () => ({
      version: '9.9.9',
      publishedAt: '2026-11-26T00:00:00Z',
      minNodeVersion: '22.13.0',
      notes: '- 集成测试版本',
      appPackage: {
        url: 'https://github.com/LionKo/t3tools/releases/download/v9.9.9/T3Tools-v9.9.9-app.zip',
        sha256: sha256Hex(zipBytes),
        size: zipBytes.length
      }
    })
  });

  const daemon = await startDaemon({
    pathOverrides: {
      home: tmp,
      appData: join(tmp, 'AppData', 'Roaming'),
      localAppData: join(tmp, 'AppData', 'Local'),
      t3Root: join(tmp, '.t3'),
      pluginDataDir: join(tmp, '.t3tools')
    },
    portOverride: 0,
    enableCdp: false,
    fetchImpl: fakeFetch,
    enableRemoteUpdateCheck: false,
    enableAppUpdateCheck: false,
    appUpdateOptions: { appRoot, nodeVersion: '22.16.0' }
  });

  try {
    // Reject unauthorized mutation
    const unauth = await fetch(`${daemon.url}/api/app-update/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(unauth.status, 401);

    // Authorized check discovers v9.9.9
    const checkRes = await fetch(`${daemon.url}/api/app-update/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-T3Tools-Token': daemon.authToken },
      body: '{}'
    });
    assert.equal(checkRes.status, 200);
    const checkJson = await checkRes.json();
    assert.equal(checkJson.ok, true);
    assert.equal(checkJson.data.hasUpdate, true);
    assert.equal(checkJson.data.latestVersion, '9.9.9');

    // /api/status and /api/live both expose appUpdate
    const [stRes, liveRes] = await Promise.all([
      fetch(`${daemon.url}/api/status`).then(r => r.json()),
      fetch(`${daemon.url}/api/live`).then(r => r.json())
    ]);
    assert.equal(stRes.data.appUpdate.latestVersion, '9.9.9');
    assert.equal(liveRes.data.appUpdate.latestVersion, '9.9.9');

    // Fallback HTML includes update banner & settings controls with valid JS
    const html = buildFallbackHtml({ version: '0.1.0', authToken: daemon.authToken });
    assert.match(html, /id="pt-app-update-banner"/);
    assert.match(html, /data-pt-action="install-app-update"/);
    assert.match(html, /data-app-update-setting="autoCheck"/);

    // Shared sidebar renderer displays clickable app update pill
    const sharedSrc = readFileSync(new URL('../src/ui/shared-views.js', import.meta.url), 'utf8');
    const sandbox = {};
    vm.runInNewContext(`${sharedSrc}\nglobalThis.renderSidebarTriggerHtml = renderSidebarTriggerHtml;`, sandbox);
    const sidebarHtml = sandbox.renderSidebarTriggerHtml(
      { appUpdate: stRes.data.appUpdate, settings: { sidebarUsageRange: 'today' } },
      { status: 'attached' }
    );
    assert.match(sidebarHtml, /data-pt-app-update="9\.9\.9"/);
    assert.match(sidebarHtml, /data-pt-action="install-app-update"/);
  } finally {
    await daemon.stop('test done');
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('compiled T3Tools.exe --apply-update performs atomic delta swap, preserves runtime/installMode, and rolls back on bad package', {
  skip: process.platform !== 'win32'
}, () => {
  const tmp = mkdtempSync(join(tmpdir(), 't3tools-native-swap-'));
  try {
    const compiledExe = join(tmp, 'built', 'T3Tools.exe');
    const buildRes = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(process.cwd(), 'scripts', 'build-tray.ps1'), '-OutExe', compiledExe, '-Version', '0.2.0'],
      { encoding: 'utf8', windowsHide: true, timeout: 45000 }
    );
    assert.equal(buildRes.status, 0, `build-tray.ps1 failed: ${buildRes.stderr || buildRes.stdout}`);
    assert.equal(existsSync(compiledExe), true);

    const installDir = join(tmp, 'install');
    const dataDir = join(tmp, 'userdata');
    makeFakeReleaseDir(installDir, { installMode: 'portable', withRuntime: true });

    // Build a valid v0.2.0 delta app zip (no runtime/ inside -> existing runtime/ must stay untouched)
    const zipSrc = join(tmp, 'zip_src');
    mkdirSync(join(zipSrc, 'app', 'bin'), { recursive: true });
    writeFileSync(join(zipSrc, 'app', 'bin', 't3tools.mjs'), 'console.log("v0.2.0-updated");\n', 'utf8');
    writeFileSync(join(zipSrc, 'app', 'package.json'), JSON.stringify({ name: 't3tools', version: '0.2.0' }), 'utf8');
    writeFileSync(join(zipSrc, 'T3Tools.exe'), readFileSync(compiledExe));
    writeFileSync(join(zipSrc, 'release.json'), JSON.stringify({
      version: '0.2.0',
      channel: 'stable',
      installMode: 'installed',
      minNodeVersion: '22.13.0'
    }), 'utf8');

    const stagingDir = join(installDir, '_staging');
    mkdirSync(stagingDir, { recursive: true });
    const zipPath = join(stagingDir, 'T3Tools-v0.2.0-app.zip');
    const zipPs = `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory('${zipSrc.replaceAll("'", "''")}', '${zipPath.replaceAll("'", "''")}')`;
    const zipRes = spawnSync('powershell.exe', ['-NoProfile', '-Command', zipPs], { encoding: 'utf8', windowsHide: true });
    assert.equal(zipRes.status, 0, zipRes.stderr);

    const validSha = sha256Hex(readFileSync(zipPath));
    const updaterCopy = join(tmp, 'T3Tools-updater-test.exe');
    writeFileSync(updaterCopy, readFileSync(compiledExe));

    // 1. Bad SHA-256 must fail cleanly and leave v0.1.0 untouched
    const badSwap = spawnSync(
      updaterCopy,
      ['--apply-update', '--pid', '0', '--zip', zipPath, '--sha256', '0'.repeat(64), '--dst', installDir, '--from-version', '0.1.0', '--to-version', '0.2.0', '--no-relaunch'],
      { encoding: 'utf8', windowsHide: true, env: { ...process.env, T3TOOLS_DIR: dataDir } }
    );
    assert.notEqual(badSwap.status, 0);
    assert.match(readFileSync(join(installDir, 'app', 'bin', 't3tools.mjs'), 'utf8'), /v0\.1\.0/);
    assert.equal(existsSync(join(dataDir, 'last-update-error.json')), true);

    // 2. Version mismatch inside package.json must fail cleanly before touching live files
    const wrongVer = spawnSync(
      updaterCopy,
      ['--apply-update', '--pid', '0', '--zip', zipPath, '--sha256', validSha, '--dst', installDir, '--from-version', '0.1.0', '--to-version', '0.9.9', '--no-relaunch'],
      { encoding: 'utf8', windowsHide: true, env: { ...process.env, T3TOOLS_DIR: dataDir } }
    );
    assert.notEqual(wrongVer.status, 0);
    assert.match(readFileSync(join(installDir, 'app', 'bin', 't3tools.mjs'), 'utf8'), /v0\.1\.0/);

    // 3. Locked app directory fails cleanly, records exact src -> dst path in last-update-error.json, and rolls back
    const locker = spawn('powershell.exe', ['-NoProfile', '-Command', 'Start-Sleep -Seconds 15'], {
      cwd: join(installDir, 'app'),
      windowsHide: true,
      stdio: 'ignore'
    });
    try {
      // Give PowerShell a moment to acquire the CWD handle on installDir/app
      spawnSync('powershell.exe', ['-NoProfile', '-Command', 'Start-Sleep -Milliseconds 400'], { windowsHide: true });
      const lockedSwap = spawnSync(
        updaterCopy,
        ['--apply-update', '--pid', '0', '--zip', zipPath, '--sha256', validSha, '--dst', installDir, '--from-version', '0.1.0', '--to-version', '0.2.0', '--no-relaunch'],
        { encoding: 'utf8', windowsHide: true, env: { ...process.env, T3TOOLS_DIR: dataDir } }
      );
      assert.notEqual(lockedSwap.status, 0);
      assert.match(readFileSync(join(installDir, 'app', 'bin', 't3tools.mjs'), 'utf8'), /v0\.1\.0/);
      const lockErrJson = JSON.parse(readFileSync(join(dataDir, 'last-update-error.json'), 'utf8'));
      assert.match(lockErrJson.error, /无法移动 .*app -> .*app\.bak/);
    } finally {
      try { locker.kill('SIGKILL'); } catch {}
      spawnSync('powershell.exe', ['-NoProfile', '-Command', 'Start-Sleep -Milliseconds 300'], { windowsHide: true });
    }

    // 4. Valid SHA-256 + matching version performs atomic swap, preserves runtime/node.exe and portable installMode, cleans _staging & _update_tx.json
    const okSwap = spawnSync(
      updaterCopy,
      ['--apply-update', '--pid', '0', '--zip', zipPath, '--sha256', validSha, '--dst', installDir, '--from-version', '0.1.0', '--to-version', '0.2.0', '--no-relaunch'],
      { encoding: 'utf8', windowsHide: true, env: { ...process.env, T3TOOLS_DIR: dataDir } }
    );
    assert.equal(okSwap.status, 0, `native updater failed: ${okSwap.stderr || okSwap.stdout}`);
    assert.match(readFileSync(join(installDir, 'app', 'bin', 't3tools.mjs'), 'utf8'), /v0\.2\.0-updated/);
    assert.equal(readFileSync(join(installDir, 'runtime', 'node.exe'), 'utf8'), 'bundled-node-marker');
    const nextRelease = JSON.parse(readFileSync(join(installDir, 'release.json'), 'utf8'));
    assert.equal(nextRelease.version, '0.2.0');
    assert.equal(nextRelease.installMode, 'portable');
    assert.equal(existsSync(stagingDir), false);
    assert.equal(existsSync(join(installDir, '_update_tx.json')), false);
    const justUpdated = JSON.parse(readFileSync(join(dataDir, 'just-updated.json'), 'utf8'));
    assert.equal(justUpdated.fromVersion, '0.1.0');
    assert.equal(justUpdated.toVersion, '0.2.0');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Magpie-style updater supports configurable checkIntervalMinutes, 5-min freshness recheck (?fresh=1), embedded settings card, and bottom-left sidebar update prompt', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 't3tools-upd-magpie-'));
  try {
    const relRoot = join(tmp, 'T3Tools');
    const appRoot = makeFakeReleaseDir(relRoot, { installMode: 'installed' });
    const dataDir = join(tmp, '.t3tools');
    const settings = createSettingsStore(join(dataDir, 'settings.json'));

    // 1. Settings default to 60m and validate Magpie intervals [30, 60, 360, 1440]
    assert.equal(settings.get().appUpdates.checkIntervalMinutes, 60);
    assert.equal(settings.update({ appUpdates: { checkIntervalMinutes: 30 } }).appUpdates.checkIntervalMinutes, 30);
    assert.equal(settings.update({ appUpdates: { checkIntervalMinutes: 1440 } }).appUpdates.checkIntervalMinutes, 1440);
    assert.throws(() => settings.update({ appUpdates: { checkIntervalMinutes: 15 } }), /checkIntervalMinutes/);
    assert.throws(() => settings.update({ appUpdates: { checkIntervalMinutes: 120 } }), /checkIntervalMinutes/);

    // 2. Unit-test refreshIfStale respecting freshAfterMs & autoCheck
    let fetchCount = 0;
    let remoteVer = '0.1.3';
    const zipBytes = Buffer.from('PK\x03\x04fresh-zip');
    const fakeFetch = async url => {
      fetchCount++;
      return {
        ok: true,
        status: 200,
        url,
        json: async () => ({
          version: remoteVer,
          publishedAt: '2026-11-26T05:00:00Z',
          minNodeVersion: '22.13.0',
          notes: `- release v${remoteVer}`,
          appPackage: {
            url: `https://github.com/LionKo/t3tools/releases/download/v${remoteVer}/T3Tools-v${remoteVer}-app.zip`,
            sha256: sha256Hex(zipBytes),
            size: zipBytes.length
          }
        })
      };
    };

    const updater = createAppUpdater({
      currentVersion: '0.1.3',
      settings,
      paths: { pluginDataDir: dataDir },
      appRoot,
      fetchImpl: fakeFetch,
      enableBackgroundCheck: false,
      freshAfterMs: 40,
      nodeVersion: '22.16.0'
    });
    assert.equal(updater.getStatus().checkIntervalMinutes, 1440);

    // First check finds up-to-date 0.1.3
    const first = await updater.checkForUpdates({ force: true });
    assert.equal(first.hasUpdate, false);
    assert.equal(fetchCount, 1);

    // Immediately calling refreshIfStale does NOT refetch (within freshAfterMs)
    assert.equal(updater.refreshIfStale(), false);
    assert.equal(fetchCount, 1);

    // After freshAfterMs elapses and remote publishes 0.1.4, refreshIfStale triggers background recheck
    remoteVer = '0.1.4';
    await new Promise(r => setTimeout(r, 55));
    assert.equal(updater.refreshIfStale(), true);
    const waitDeadline = Date.now() + 2000;
    while (updater.getStatus().status === 'checking' && Date.now() < waitDeadline) {
      await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(fetchCount, 2);
    assert.equal(updater.getStatus().hasUpdate, true);
    assert.equal(updater.getStatus().latestVersion, '0.1.4');

    // When autoCheck is disabled, refreshIfStale stays silent
    settings.update({ appUpdates: { autoCheck: false } });
    await new Promise(r => setTimeout(r, 55));
    assert.equal(updater.refreshIfStale(), false);
    assert.equal(fetchCount, 2);
    settings.update({ appUpdates: { autoCheck: true, checkIntervalMinutes: 30 } });

    // 3. Daemon /api/status?fresh=1 triggers freshness recheck while plain /api/status does not
    let daemonFetches = 0;
    const daemon = await startDaemon({
      pathOverrides: {
        home: tmp,
        appData: join(tmp, 'AppData', 'Roaming'),
        localAppData: join(tmp, 'AppData', 'Local'),
        t3Root: join(tmp, '.t3'),
        pluginDataDir: join(tmp, '.t3tools-daemon')
      },
      portOverride: 0,
      enableCdp: false,
      fetchImpl: async url => {
        daemonFetches++;
        return {
          ok: true,
          status: 200,
          url,
          json: async () => ({
            version: '9.9.9',
            publishedAt: '2026-11-26T05:00:00Z',
            minNodeVersion: '22.13.0',
            notes: '- fresh check release',
            appPackage: {
              url: 'https://github.com/LionKo/t3tools/releases/download/v9.9.9/T3Tools-v9.9.9-app.zip',
              sha256: sha256Hex(zipBytes),
              size: zipBytes.length
            }
          })
        };
      },
      enableRemoteUpdateCheck: false,
      enableAppUpdateCheck: true,
      appUpdateOptions: { appRoot, initialDelayMs: 60000, freshAfterMs: 0, nodeVersion: '22.16.0' }
    });
    try {
      const plain = await fetch(`${daemon.url}/api/status`).then(r => r.json());
      assert.equal(daemonFetches, 0);
      assert.equal(plain.data.appUpdate.hasUpdate, false);

      const freshRes = await fetch(`${daemon.url}/api/status?fresh=1`).then(r => r.json());
      assert.equal(freshRes.ok, true);
      const deadline = Date.now() + 2000;
      let settled = freshRes.data.appUpdate;
      while ((settled.status === 'checking' || !settled.hasUpdate) && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 20));
        settled = (await fetch(`${daemon.url}/api/status`).then(r => r.json())).data.appUpdate;
      }
      assert.equal(daemonFetches, 1);
      assert.equal(settled.hasUpdate, true);
      assert.equal(settled.latestVersion, '9.9.9');

      // 4. Verify embedded Settings UI, top update banner, fallback page, and bottom-left T3 Code card
      const sharedSrc = readFileSync(new URL('../src/ui/shared-views.js', import.meta.url), 'utf8');
      const sandbox = {};
      vm.runInNewContext(`${sharedSrc}\nglobalThis.renderDashboardHtml = renderDashboardHtml;\nglobalThis.renderSidebarTriggerHtml = renderSidebarTriggerHtml;`, sandbox);

      const dashHtml = sandbox.renderDashboardHtml(null, { tab: 'settings' }, {
        version: '0.1.3',
        statusData: {
          version: '0.1.3',
          appUpdate: { ...settled, currentVersion: '0.1.3' },
          settings: { appUpdates: { autoCheck: true, checkIntervalMinutes: 30 } }
        }
      });
      assert.match(dashHtml, /data-pt-app-update-card="1"/);
      assert.match(dashHtml, /data-pt-action="check-app-update"/);
      assert.match(dashHtml, /data-app-update-setting="checkIntervalMinutes"/);
      assert.match(dashHtml, /value="30" selected/);
      assert.match(dashHtml, /data-pt-overlay-update-banner="1"/);
      assert.match(dashHtml, /立即更新到 v9\.9\.9/);

      const sidebarHtml = sandbox.renderSidebarTriggerHtml(
        { appUpdate: { ...settled, currentVersion: '0.1.3', canAutoUpdate: true }, settings: { sidebarUsageRange: 'today' } },
        { status: 'attached' }
      );
      assert.equal(sidebarHtml.includes('pt-sidebar-app-update'), false, 'should not render extra update card above sidebar trigger');
      assert.match(sidebarHtml, /pt-sidebar-update-icon is-available/);
      assert.match(sidebarHtml, /data-pt-app-update="9\.9\.9"/);
      assert.match(sidebarHtml, /发现 T3Tools v9\.9\.9/);
      assert.match(sidebarHtml, /v0\.1\.3 → v9\.9\.9/);
      assert.match(sidebarHtml, /data-pt-action="install-app-update"/);
      assert.match(sidebarHtml, /data-pt-action="open-dashboard"/);
      assert.equal(sidebarHtml.includes('pt-sidebar-logo-text'), false, 'T3 icon slot should be replaced by download icon when update is available');

      const downloadingSidebarHtml = sandbox.renderSidebarTriggerHtml(
        {
          appUpdate: { ...settled, currentVersion: '0.1.3', canAutoUpdate: true, status: 'downloading', progressPercent: 64 },
          settings: { sidebarUsageRange: 'today' }
        },
        { status: 'attached' }
      );
      assert.match(downloadingSidebarHtml, /pt-sidebar-update-icon is-busy/);
      assert.match(downloadingSidebarHtml, /data-pt-action="open-app-update-settings"/);
      assert.match(downloadingSidebarHtml, /pt-sidebar-progress-fill" style="width:64%;"/);

      const readySidebarHtml = sandbox.renderSidebarTriggerHtml(
        {
          appUpdate: { ...settled, currentVersion: '0.1.3', canAutoUpdate: true, status: 'ready', progressPercent: 100 },
          settings: { sidebarUsageRange: 'today' }
        },
        { status: 'attached' }
      );
      assert.match(readySidebarHtml, /pt-sidebar-update-icon is-ready/);
      assert.match(readySidebarHtml, /pt-sidebar-progress-fill is-ready" style="width:100%;"/);

      const skippedSidebarHtml = sandbox.renderSidebarTriggerHtml(
        {
          appUpdate: { ...settled, currentVersion: '0.1.3', isSkipped: true },
          settings: { sidebarUsageRange: 'today' }
        },
        { status: 'attached' }
      );
      assert.match(skippedSidebarHtml, /pt-sidebar-logo-text">T3</);
      assert.equal(skippedSidebarHtml.includes('pt-sidebar-update-icon'), false);

      const fbHtml = buildFallbackHtml({ version: '0.1.3', authToken: daemon.authToken });
      assert.match(fbHtml, /data-app-update-setting="checkIntervalMinutes"/);
      const scriptMatch = fbHtml.match(/<script>\s*([\s\S]*?)<\/script>\s*<\/body>/);
      assert.ok(scriptMatch, 'fallback page inline script should exist');
      new vm.Script(scriptMatch[1]);
    } finally {
      await daemon.stop('test done');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('rollback errors survive background/freshness checks until manual recheck or retry, and launcher/tray avoid locking installDir/app via CWD', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 't3tools-upd-rollback-'));
  try {
    const relRoot = join(tmp, 'T3Tools');
    const appRoot = makeFakeReleaseDir(relRoot, { installMode: 'installed' });
    const dataDir = join(tmp, '.t3tools');
    mkdirSync(dataDir, { recursive: true });
    const settings = createSettingsStore(join(dataDir, 'settings.json'));

    const zipBytes = Buffer.from('PK\x03\x04rollback-retry-zip');
    const validSha = sha256Hex(zipBytes);
    let remoteVer = '0.1.14';
    const fakeFetch = async url => {
      if (url.endsWith('/latest.json')) {
        return {
          ok: true,
          status: 200,
          url,
          json: async () => ({
            version: remoteVer,
            publishedAt: '2026-11-29T14:51:35Z',
            minNodeVersion: '22.13.0',
            notes: '- release',
            appPackage: {
              url: `https://github.com/LionKo/t3tools/releases/download/v${remoteVer}/T3Tools-v${remoteVer}-app.zip`,
              sha256: validSha,
              size: zipBytes.length
            }
          })
        };
      }
      return {
        ok: true,
        status: 200,
        url: `https://objects.githubusercontent.com/t3tools/T3Tools-v${remoteVer}-app.zip`,
        headers: new Headers({ 'content-length': String(zipBytes.length) }),
        arrayBuffer: async () => zipBytes.buffer.slice(zipBytes.byteOffset, zipBytes.byteOffset + zipBytes.byteLength)
      };
    };

    // Seed rollback marker as written by NativeAppUpdater on swap failure
    writeFileSync(join(dataDir, 'last-update-error.json'), JSON.stringify({
      error: '无法移动 D:\\T3Tools\\app -> D:\\T3Tools\\app.bak：另一个进程正在使用此文件',
      at: '2026-11-29T14:57:27Z'
    }), 'utf8');

    const updater = createAppUpdater({
      currentVersion: '0.1.13',
      settings,
      paths: { pluginDataDir: dataDir },
      appRoot,
      fetchImpl: fakeFetch,
      enableBackgroundCheck: false,
      freshAfterMs: 0,
      nodeVersion: '22.16.0'
    });

    assert.equal(updater.getStatus().status, 'error');
    assert.match(updater.getStatus().lastError, /上次更新回滚：无法移动/);

    // Background check (force: false) must populate hasUpdate/latestVersion WITHOUT wiping rollback error
    const bgChecked = await updater.checkForUpdates({ force: false });
    assert.equal(bgChecked.hasUpdate, true);
    assert.equal(bgChecked.latestVersion, '0.1.14');
    assert.equal(bgChecked.status, 'error');
    assert.match(bgChecked.lastError, /上次更新回滚：无法移动/);

    // Freshness check triggered by opening dashboard (?fresh=1) must also preserve rollback error
    assert.equal(updater.refreshIfStale(), true);
    await new Promise(r => setTimeout(r, 30));
    assert.equal(updater.getStatus().status, 'error');
    assert.match(updater.getStatus().lastError, /上次更新回滚：无法移动/);

    // Manual forced check clears the old rollback error and transitions to available
    const manualChecked = await updater.checkForUpdates({ force: true });
    assert.equal(manualChecked.status, 'available');
    assert.equal(manualChecked.lastError, '');

    // If user already upgraded to latest version, background check clears rollback error to up-to-date
    writeFileSync(join(dataDir, 'last-update-error.json'), JSON.stringify({
      error: 'stale rollback',
      at: '2026-11-29T14:57:27Z'
    }), 'utf8');
    const upgradedUpdater = createAppUpdater({
      currentVersion: '0.1.14',
      settings,
      paths: { pluginDataDir: dataDir },
      appRoot,
      fetchImpl: fakeFetch,
      enableBackgroundCheck: false,
      nodeVersion: '22.16.0'
    });
    const upToDate = await upgradedUpdater.checkForUpdates({ force: false });
    assert.equal(upToDate.hasUpdate, false);
    assert.equal(upToDate.status, 'up-to-date');
    assert.equal(upToDate.lastError, '');

    // launchT3WithDebugPort must spawn T3 Code with cwd = dirname(exe), never inheriting T3Tools appRoot
    const fakeT3Dir = join(tmp, 'Programs', 't3code');
    mkdirSync(fakeT3Dir, { recursive: true });
    const fakeT3Exe = join(fakeT3Dir, 'T3 Code.exe');
    writeFileSync(fakeT3Exe, 'fake-t3-exe', 'utf8');
    let capturedSpawn = null;
    const fakeSpawn = (exe, args, opts) => {
      capturedSpawn = { exe, args, opts };
      const child = new EventEmitter();
      child.pid = 42424;
      child.unref = () => {};
      queueMicrotask(() => child.emit('spawn'));
      return child;
    };
    const launchRes = await launchT3WithDebugPort(
      { home: tmp, appData: tmp, localAppData: tmp, pluginDataDir: dataDir },
      [],
      {
        customExePath: fakeT3Exe,
        env: { ...process.env, T3TOOLS_AUTH_TOKEN: 'secret-token', T3TOOLS_TRAY_EXE: 'D:\\T3Tools\\T3Tools.exe', KEEP_ME: '1' },
        spawnImpl: fakeSpawn
      }
    );
    assert.equal(launchRes.ok, true);
    assert.equal(capturedSpawn?.opts?.cwd, fakeT3Dir);
    assert.equal(capturedSpawn?.opts?.env?.T3TOOLS_AUTH_TOKEN, undefined);
    assert.equal(capturedSpawn?.opts?.env?.T3TOOLS_TRAY_EXE, undefined);
    assert.equal(capturedSpawn?.opts?.env?.KEEP_ME, '1');

    // Guard T3ToolsTray.cs so daemon never uses <installDir>\app as WorkingDirectory
    const trayCs = readFileSync(new URL('../src/win-tray/T3ToolsTray.cs', import.meta.url), 'utf8');
    assert.equal(trayCs.includes('Path.GetDirectoryName(Path.GetDirectoryName(cliPath))'), false);
    assert.match(trayCs, /psi\.WorkingDirectory\s*=\s*_pluginDataDir;/);
    assert.match(trayCs, /上次更新回滚/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
