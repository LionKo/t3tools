import { createDashboardService } from './dashboard-service.mjs';
import { createRemoteBridge } from './remote-bridge.mjs';
import { isValidEnvironmentId } from './remote-bridge-protocol.mjs';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolvePaths } from '../core/paths.mjs';
import { createSettingsStore, atomicWriteJson } from '../core/settings.mjs';
import { createPricingResolver } from '../core/pricing.mjs';
import { createTelemetryStore } from '../core/telemetry-store.mjs';
import { createT3StateAdapter } from '../adapters/t3-state.mjs';
import { createAntigravityAdapter } from '../adapters/antigravity.mjs';
import { createCodexAdapter } from '../adapters/codex.mjs';
import { createQuotaAdapter } from '../adapters/quota.mjs';
import { createRuntimeUpdatesAdapter } from '../adapters/runtime-updates.mjs';
import { createFolderSync } from '../sync/folder-sync.mjs';
import { createAnalyticsEngine } from '../analytics/engine.mjs';
import { createCdpHost, readT3ServerOrigin } from './cdp-host.mjs';
import { createHttpServer } from './http-server.mjs';
import { createAppUpdater } from './app-updater.mjs';
import { createPrivacyGuard } from './privacy-guard.mjs';
import { createT3TypographyManager } from './t3-typography.mjs';
import { createAntigravityRulesManager } from './antigravity-rules.mjs';
import { createCodexPrewarmManager } from './codex-prewarm.mjs';
import {
  inspectShortcuts,
  inspectShortcutsAsync,
  inspectT3ProcessStateAsync,
  isT3ProcessRunning,
  patchT3Launchers,
  patchT3LaunchersAsync,
  patchT3ShortcutsDebugArg,
  patchT3ShortcutsDebugArgAsync,
  resolveT3ExecutableInfo,
  focusT3WindowAsync,
  launchT3WithDebugPort,
  relaunchT3WithDebugPort
} from './windows-launcher.mjs';
import { buildClientBundle } from '../ui/bundle.mjs';
import { buildFallbackHtml } from '../ui/fallback-page.mjs';

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
export const PLUGIN_VERSION = pkg.version;

/**
 * Check if a T3Tools daemon is already running and responsive (single-instance guard).
 */
export async function probeRunningDaemon(runtimeFilePath, { fetchImpl = globalThis.fetch, fullStatus = false } = {}) {
  if (!runtimeFilePath || !existsSync(runtimeFilePath)) return null;
  let rt;
  try {
    rt = JSON.parse(readFileSync(runtimeFilePath, 'utf8'));
  } catch {
    return null;
  }
  if (!Number.isSafeInteger(rt?.startedAtMs) || !Number.isSafeInteger(rt?.pid) || rt.pid <= 0 || !Number.isInteger(rt.port) ||
      rt.port < 1 || rt.port > 65535 || rt.url !== `http://127.0.0.1:${rt.port}`) return null;
  try {
    process.kill(rt.pid, 0);
  } catch (err) {
    if (err?.code === 'ESRCH') return null;
  }
  try {
    const res = await fetchImpl(`${rt.url}/api/${fullStatus ? 'status' : 'health'}`, { signal: AbortSignal.timeout(1500), redirect: 'error' });
    if (res.ok) {
      const json = await res.json();
      if (json?.ok && (fullStatus || json.data?.state === 'running') && json.data?.pid === rt.pid && json.data?.startedAtMs === rt.startedAtMs) return { ...rt, status: json.data };
    }
  } catch {}
  return null;
}

export function createRuntimeContext(pathOverrides = {}, options = {}) {
  const paths = resolvePaths(pathOverrides);
  const settings = createSettingsStore(paths.pluginSettingsPath);
  const pricing = createPricingResolver(paths.modelRatesPath);
  const store = createTelemetryStore(paths.telemetryDbPath);
  const t3State = createT3StateAdapter(paths);
  const antigravityAdapter = createAntigravityAdapter({ paths, store, pricing, t3State });
  const codexAdapter = createCodexAdapter({ paths, store, pricing, t3State });
  const quotaAdapter = createQuotaAdapter({ paths, store, t3State, codexAdapter });
  const runtimeUpdatesAdapter = createRuntimeUpdatesAdapter({
    paths,
    t3State,
    fetchImpl: options.fetchImpl,
    enableRemoteCheck: options.enableRemoteUpdateCheck !== false
  });
  const folderSync = createFolderSync({
    paths,
    store,
    settings,
    appVersion: PLUGIN_VERSION
  });
  const engine = createAnalyticsEngine({
    store,
    settings,
    t3State,
    antigravityAdapter,
    codexAdapter,
    quotaAdapter,
    runtimeUpdatesAdapter,
    folderSync,
    deferFolderSync: Boolean(options.deferFolderSync)
  });

  return {
    version: PLUGIN_VERSION,
    paths,
    settings,
    pricing,
    store,
    t3State,
    antigravityAdapter,
    codexAdapter,
    quotaAdapter,
    runtimeUpdatesAdapter,
    folderSync,
    engine,
    close() {
      try { t3State.close?.(); } catch {}
      store.close();
    }
  };
}

export async function startDaemon({
  pathOverrides = {},
  portOverride = null,
  authTokenOverride = '',
  enableCdp = true,
  autoPatchLauncher = false,
  autoPatchDebugArg = false,
  autoExitWhenT3Gone = false,
  autoExitGraceMs = 45000,
  autoExitPollMs = 15000,
  checkT3Running = isT3ProcessRunning,
  launchT3Impl = launchT3WithDebugPort,
  relaunchT3Impl = relaunchT3WithDebugPort,
  inspectT3ProcessImpl = inspectT3ProcessStateAsync,
  focusT3WindowImpl = focusT3WindowAsync,
  fetchImpl = undefined,
  enableRemoteUpdateCheck = true,
  enableAppUpdateCheck = enableRemoteUpdateCheck,
  appUpdateOptions = {},
  privacyGuardOptions = {},
  t3TypographyOptions = {},
  antigravityRulesOptions = {},
  codexPrewarmOptions = {},
  deferInitialSync = false,
  onAutoExit = null,
  onShutdownRequest = null
} = {}) {
  const ctx = createRuntimeContext(pathOverrides, {
    fetchImpl,
    enableRemoteUpdateCheck,
    deferFolderSync: true
  });
  const dashboard = createDashboardService(ctx);
  let refreshing;
  function refreshSources() {
    if (!refreshing) {
      ctx.engine.syncAll({ force: true, includeFolderSync: false });
      refreshing = ctx.folderSync.syncAsync({ force: true }).finally(() => { refreshing = null; });
    }
    return refreshing;
  }
  const appUpdater = createAppUpdater({
    currentVersion: PLUGIN_VERSION,
    settings: ctx.settings,
    paths: ctx.paths,
    fetchImpl,
    enableBackgroundCheck: Boolean(enableAppUpdateCheck),
    ...appUpdateOptions
  });
  const privacyGuard = createPrivacyGuard({
    paths: ctx.paths,
    settings: ctx.settings,
    ...privacyGuardOptions
  });
  const t3Typography = createT3TypographyManager({
    paths: ctx.paths,
    refreshLiveTargets: expectedValues => (cdpHost ? cdpHost.refreshClientSettings(expectedValues) : { totalTargets: 0, refreshedTargets: 0, failedTargets: 0 }),
    ...t3TypographyOptions
  });
  const antigravityRules = createAntigravityRulesManager({
    paths: ctx.paths,
    settings: ctx.settings,
    ...antigravityRulesOptions
  });
  const codexPrewarm = createCodexPrewarmManager({
    paths: ctx.paths,
    settings: ctx.settings,
    quotaAdapter: ctx.quotaAdapter,
    t3State: ctx.t3State,
    ...codexPrewarmOptions
  });
  const cfg = ctx.settings.get();
  const port = Number.isInteger(portOverride) ? portOverride : (cfg.port || 17373);
  const candidateToken = String(authTokenOverride || process.env.T3TOOLS_AUTH_TOKEN || '').trim();
  const authToken = /^[a-f0-9]{32,128}$/i.test(candidateToken)
    ? candidateToken
    : randomBytes(24).toString('hex');

  let fixedShortcutPorts = [];
  function applyInspectedShortcutPorts(inspected) {
    if (Array.isArray(inspected?.shortcuts)) {
      fixedShortcutPorts = inspected.shortcuts.map(s => s.fixedPort).filter(p => Number.isInteger(p) && p > 0);
    }
    return fixedShortcutPorts;
  }

  function runStartupShortcutSetup() {
    if (process.platform !== 'win32') return;
    let patchedResult = null;
    if (autoPatchLauncher) {
      try { patchedResult = patchT3Launchers(ctx.paths); } catch {}
    } else if (autoPatchDebugArg && cfg.autoPatchLauncher !== false) {
      try { patchedResult = patchT3ShortcutsDebugArg(ctx.paths); } catch {}
    }
    if (Array.isArray(patchedResult?.shortcuts)) {
      applyInspectedShortcutPorts(patchedResult);
    } else if (enableCdp) {
      refreshFixedShortcutPorts();
    }
  }

  let shortcutSetupAbort = null;

  async function runStartupShortcutSetupAsync() {
    if (process.platform !== 'win32' || stopped) return;
    shortcutSetupAbort = new AbortController();
    const signal = shortcutSetupAbort.signal;
    try {
      const latestCfg = ctx.settings.get();
      let patchedResult = null;
      if (autoPatchLauncher) {
        try {
          patchedResult = await patchT3LaunchersAsync(ctx.paths, {
            signal,
            shouldProceed: () => !stopped
          });
        } catch {}
      } else if (autoPatchDebugArg && latestCfg.autoPatchLauncher !== false) {
        try {
          patchedResult = await patchT3ShortcutsDebugArgAsync(ctx.paths, {
            signal,
            shouldProceed: () => !stopped && ctx.settings.get().autoPatchLauncher !== false
          });
        } catch {}
      }
      if (stopped) return;
      if (Array.isArray(patchedResult?.shortcuts)) {
        applyInspectedShortcutPorts(patchedResult);
      } else if (enableCdp) {
        try {
          const inspected = await inspectShortcutsAsync(ctx.paths, { signal });
          if (!stopped) applyInspectedShortcutPorts(inspected);
        } catch {}
      }
    } finally {
      shortcutSetupAbort = null;
    }
  }

  function refreshFixedShortcutPorts() {
    if (process.platform !== 'win32' || !enableCdp) return fixedShortcutPorts;
    try {
      const inspected = inspectShortcuts(ctx.paths);
      applyInspectedShortcutPorts(inspected);
    } catch {}
    return fixedShortcutPorts;
  }

  async function refreshFixedShortcutPortsAsync() {
    if (process.platform !== 'win32' || !enableCdp) return fixedShortcutPorts;
    try {
      const inspected = await inspectShortcutsAsync(ctx.paths);
      if (!stopped) applyInspectedShortcutPorts(inspected);
    } catch {}
    return fixedShortcutPorts;
  }

  if (!deferInitialSync) {
    runStartupShortcutSetup();
    ctx.engine.syncAll({ force: true, includeFolderSync: false });
  }

  const startedAtMs = Date.now();
  let cdpHost = null;
  let boundPort = port;
  let activeTarget = null;
  const remoteBridge = createRemoteBridge({paths:ctx.paths, settings:ctx.settings, engine:ctx.engine,
    version:PLUGIN_VERSION, getLocalPort:()=>boundPort});
  const ACTIVE_CDP_THREAD_TTL_MS = 30000;
  let privacyApplySeq = 0;
  let privacyApplyPending = false;
  let cdpBlockChain = Promise.resolve();
  let activeLaunchPromise = null;
  let activeRelaunchPromise = null;
  let processProbeAbort = null;
  let processProbeInFlight = false;
  let cachedT3Process = { checkedAtMs: 0, running: false, hasDebugFlag: false, mainPid: null, exePath: '' };
  const fastReattachTimers = new Set();

  const TRAY_CONTROLLER_GRACE_MS = 2500;
  const trayWindowWaiters = new Set();
  let trayWindowLastSeenMs = 0;
  let trayWindowGraceTimer = null;
  const t3WindowState = {
    seq: 0,
    action: '',
    reason: '',
    hidden: false,
    hiddenAtMs: 0,
    updatedAtMs: 0
  };
  let lastSyncedCloseGuard = {
    enabled: Boolean(cfg.closeT3ToTray),
    trayReady: false
  };

  function isTrayWindowControllerReady() {
    if (stopped) return false;
    if (trayWindowWaiters.size > 0) return true;
    return trayWindowLastSeenMs > 0 && (Date.now() - trayWindowLastSeenMs) <= TRAY_CONTROLLER_GRACE_MS;
  }

  function getT3WindowControlStatus() {
    return {
      trayReady: isTrayWindowControllerReady(),
      hidden: Boolean(t3WindowState.hidden),
      hiddenAtMs: t3WindowState.hiddenAtMs,
      seq: t3WindowState.seq,
      action: t3WindowState.action,
      reason: t3WindowState.reason,
      updatedAtMs: t3WindowState.updatedAtMs
    };
  }

  function syncCloseGuardToCdp(force = false) {
    const nextState = {
      enabled: Boolean(ctx.settings.get()?.closeT3ToTray),
      trayReady: isTrayWindowControllerReady()
    };
    if (!force && nextState.enabled === lastSyncedCloseGuard.enabled && nextState.trayReady === lastSyncedCloseGuard.trayReady) {
      return Promise.resolve();
    }
    lastSyncedCloseGuard = nextState;
    if (!cdpHost) return Promise.resolve();
    return cdpHost.syncCloseGuardState(nextState).catch(() => {});
  }

  function scheduleTrayGraceCheck() {
    if (trayWindowGraceTimer) {
      clearTimeout(trayWindowGraceTimer);
      trayWindowGraceTimer = null;
    }
    if (stopped || trayWindowWaiters.size > 0 || trayWindowLastSeenMs <= 0) return;
    trayWindowGraceTimer = setTimeout(() => {
      trayWindowGraceTimer = null;
      syncCloseGuardToCdp(false);
    }, TRAY_CONTROLLER_GRACE_MS + 100);
    trayWindowGraceTimer.unref?.();
  }

  function wakeTrayWindowWaiters({ timeout = false } = {}) {
    if (!trayWindowWaiters.size) return;
    const payload = { timeout, ...getT3WindowControlStatus() };
    for (const waiter of [...trayWindowWaiters]) {
      waiter.finish(payload);
    }
  }

  function waitForT3WindowEvent({ since = 0, timeoutMs = 20000, signal } = {}) {
    if (stopped) {
      return Promise.resolve({ timeout: true, ...getT3WindowControlStatus() });
    }
    trayWindowLastSeenMs = Date.now();
    if (trayWindowGraceTimer) {
      clearTimeout(trayWindowGraceTimer);
      trayWindowGraceTimer = null;
    }
    syncCloseGuardToCdp(false);
    if (t3WindowState.seq > since) {
      scheduleTrayGraceCheck();
      return Promise.resolve({ timeout: false, ...getT3WindowControlStatus() });
    }
    return new Promise(resolve => {
      let settled = false;
      const waiter = {
        finish(payload) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          trayWindowWaiters.delete(waiter);
          if (!stopped && trayWindowLastSeenMs > 0) {
            trayWindowLastSeenMs = Date.now();
            scheduleTrayGraceCheck();
          }
          resolve(payload);
        }
      };
      const onAbort = () => {
        waiter.finish({ timeout: true, aborted: true, ...getT3WindowControlStatus() });
      };
      const timer = setTimeout(() => {
        waiter.finish({ timeout: true, ...getT3WindowControlStatus() });
      }, timeoutMs);
      timer.unref?.();
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      trayWindowWaiters.add(waiter);
      syncCloseGuardToCdp(false);
    });
  }

  async function handleT3WindowAction(body = {}) {
    const action = String(body?.action || '').trim().toLowerCase();
    const reason = String(body?.reason || '').trim().slice(0, 80);
    if (action === 'hide') {
      if (!isTrayWindowControllerReady()) {
        return {
          ok: false,
          error: 'T3Tools 托盘未在线，已跳过隐藏以防窗口无法恢复',
          ...getT3WindowControlStatus()
        };
      }
      t3WindowState.seq += 1;
      t3WindowState.action = 'hide';
      t3WindowState.reason = reason || 'user';
      t3WindowState.hidden = true;
      t3WindowState.hiddenAtMs = Date.now();
      t3WindowState.updatedAtMs = t3WindowState.hiddenAtMs;
      wakeTrayWindowWaiters({ timeout: false });
      return { ok: true, accepted: true, ...getT3WindowControlStatus() };
    }
    if (action === 'show') {
      t3WindowState.seq += 1;
      t3WindowState.action = 'show';
      t3WindowState.reason = reason || 'user';
      t3WindowState.hidden = false;
      t3WindowState.updatedAtMs = Date.now();
      wakeTrayWindowWaiters({ timeout: false });
      return { ok: true, accepted: true, ...getT3WindowControlStatus() };
    }
    if (action === 'allow-close') {
      const durationMs = Math.max(1000, Math.min(60000, Math.trunc(Number(body?.durationMs) || 12000)));
      const res = cdpHost ? await cdpHost.allowCloseOnce(durationMs) : { appliedTargets: 0 };
      return { ok: true, allowed: true, ...res, ...getT3WindowControlStatus() };
    }
    if (action === 'quit') {
      if (cdpHost) {
        await cdpHost.allowCloseOnce(12000).catch(() => {});
      }
      t3WindowState.seq += 1;
      t3WindowState.action = 'quit';
      t3WindowState.reason = reason || 'user';
      t3WindowState.hidden = false;
      t3WindowState.updatedAtMs = Date.now();
      wakeTrayWindowWaiters({ timeout: false });
      return { ok: true, accepted: true, ...getT3WindowControlStatus() };
    }
    if (action === 'state') {
      if (typeof body?.hidden === 'boolean') {
        t3WindowState.hidden = body.hidden;
        if (body.hidden) t3WindowState.hiddenAtMs = Date.now();
        t3WindowState.updatedAtMs = Date.now();
      }
      return { ok: true, ...getT3WindowControlStatus() };
    }
    if (action === 'unregister') {
      trayWindowLastSeenMs = 0;
      if (trayWindowGraceTimer) {
        clearTimeout(trayWindowGraceTimer);
        trayWindowGraceTimer = null;
      }
      t3WindowState.hidden = false;
      wakeTrayWindowWaiters({ timeout: true });
      await syncCloseGuardToCdp(true);
      return { ok: true, ...getT3WindowControlStatus() };
    }
    return { ok: false, error: `不支持的窗口操作: ${action || '(空)'}` };
  }

  function scheduleFastCdpReattach(delays = [700, 1800, 3500]) {
    if (!cdpHost || ctx.settings.get()?.autoAttachT3 === false) return;
    for (const ms of delays) {
      const t = setTimeout(() => {
        fastReattachTimers.delete(t);
        if (stopped || !cdpHost || ctx.settings.get()?.autoAttachT3 === false) return;
        if (cdpHost.getStatus()?.connected) return;
        cdpHost.reattachNow({ preserveDisabled: true }).catch(() => {});
      }, ms);
      t.unref?.();
      fastReattachTimers.add(t);
    }
  }

  function refreshT3ProcessStateAsync({ force = false } = {}) {
    if (stopped || process.platform !== 'win32' || processProbeInFlight) return;
    const now = Date.now();
    if (!force && cachedT3Process.checkedAtMs > 0 && now - cachedT3Process.checkedAtMs < 4000) return;
    processProbeInFlight = true;
    processProbeAbort = new AbortController();
    const signal = processProbeAbort.signal;
    Promise.resolve()
      .then(() => inspectT3ProcessImpl({ signal }))
      .then(st => {
        if (stopped || !st || st.ok === false) return;
        cachedT3Process = {
          checkedAtMs: Date.now(),
          running: Boolean(st.running),
          hasDebugFlag: Boolean(st.hasDebugFlag),
          mainPid: st.mainPid || null,
          exePath: st.exePath || ''
        };
      })
      .catch(() => {})
      .finally(() => {
        processProbeInFlight = false;
        processProbeAbort = null;
      });
  }

  function runLaunchT3Async(opts = {}) {
    if (activeLaunchPromise) return activeLaunchPromise;
    const onlyIfNotRunning = Boolean(opts?.onlyIfNotRunning);
    activeLaunchPromise = (async () => {
      const customExePath = String(ctx.settings.get()?.t3ExecutablePath || '').trim();
      const exeInfo = resolveT3ExecutableInfo(ctx.paths, { customExePath });
      const cdpConnected = Boolean(cdpHost?.getStatus()?.connected);

      if (cdpConnected) {
        if (onlyIfNotRunning) {
          return {
            ok: true,
            action: 'already_running',
            alreadyRunning: true,
            hasDebugFlag: true,
            pid: cachedT3Process.mainPid || null,
            exe: exeInfo.executablePath || ''
          };
        }
        if (t3WindowState.hidden && isTrayWindowControllerReady()) {
          await handleT3WindowAction({ action: 'show', reason: 'launch-focus' });
          return { ok: true, action: 'focused', alreadyRunning: true, pid: cachedT3Process.mainPid || null, exe: exeInfo.executablePath || '' };
        }
        const focused = await focusT3WindowImpl({ targetExe: exeInfo.executablePath || cachedT3Process.exePath || '' });
        if (focused?.focused) {
          return { ok: true, action: 'focused', alreadyRunning: true, pid: focused.pid || null, exe: exeInfo.executablePath || '' };
        }
        // Fallback: Electron single-instance lock brings existing window to foreground
        const woken = await launchT3Impl(ctx.paths, [], { env: privacyGuard.getLaunchEnv(), customExePath });
        return woken?.ok
          ? { ...woken, action: 'focused', alreadyRunning: true }
          : woken;
      }

      if (process.platform === 'win32') {
        const proc = await inspectT3ProcessImpl().catch(() => null);
        if (proc && proc.ok !== false) {
          cachedT3Process = {
            checkedAtMs: Date.now(),
            running: Boolean(proc.running),
            hasDebugFlag: Boolean(proc.hasDebugFlag),
            mainPid: proc.mainPid || null,
            exePath: proc.exePath || ''
          };
          if (proc.running && onlyIfNotRunning) {
            if (proc.hasDebugFlag) scheduleFastCdpReattach([300, 1200]);
            return {
              ok: true,
              action: 'already_running',
              alreadyRunning: true,
              hasDebugFlag: Boolean(proc.hasDebugFlag),
              pid: proc.mainPid || null,
              exe: proc.exePath || exeInfo.executablePath || ''
            };
          }
          if (proc.running && !proc.hasDebugFlag) {
            if (opts?.relaunchIfNeeded) {
              return runRelaunchT3Async();
            }
            return {
              ok: false,
              code: 'needs_restart',
              running: true,
              error: 'T3 Code 正在运行但未开启调试端口，请点击「重启并吸附」'
            };
          }
          if (proc.running && proc.hasDebugFlag) {
            const focused = await focusT3WindowImpl({ targetExe: proc.exePath || exeInfo.executablePath || '' });
            scheduleFastCdpReattach([300, 1200]);
            if (focused?.focused) {
              return { ok: true, action: 'focused', alreadyRunning: true, pid: focused.pid || proc.mainPid || null, exe: proc.exePath || exeInfo.executablePath || '' };
            }
            const woken = await launchT3Impl(ctx.paths, [], { env: privacyGuard.getLaunchEnv(), customExePath });
            return woken?.ok
              ? { ...woken, action: 'focused', alreadyRunning: true }
              : woken;
          }
        } else if (onlyIfNotRunning && checkT3Running()) {
          return {
            ok: true,
            action: 'already_running',
            alreadyRunning: true,
            hasDebugFlag: false,
            pid: null,
            exe: exeInfo.executablePath || ''
          };
        }
      }

      const res = await launchT3Impl(ctx.paths, [], { env: privacyGuard.getLaunchEnv(), customExePath });
      if (res?.ok) {
        cachedT3Process = {
          checkedAtMs: Date.now(),
          running: true,
          hasDebugFlag: true,
          mainPid: res.pid || null,
          exePath: res.exe || exeInfo.executablePath || ''
        };
        scheduleFastCdpReattach([700, 1800, 3500]);
        return { ...res, action: 'launched', alreadyRunning: false };
      }
      return res || { ok: false, error: '启动 T3 Code 失败' };
    })()
      .catch(err => ({ ok: false, error: err?.message || String(err) }))
      .finally(() => {
        activeLaunchPromise = null;
      });
    return activeLaunchPromise;
  }

  function schedulePrivacyApply(nextPrivacyCfg, { waitBudgetMs = 1500 } = {}) {
    const seq = ++privacyApplySeq;
    privacyApplyPending = true;
    privacyGuard.setExternalError('');
    const envTask = privacyGuard.applySettingsAsync(nextPrivacyCfg);
    const cdpTask = cdpHost
      ? (cdpBlockChain = cdpBlockChain.catch(() => {}).then(() => {
          if (seq !== privacyApplySeq) {
            return { appliedTargets: 0, failedTargets: 0, error: '', superseded: true };
          }
          return cdpHost.setBlockedUrls(privacyGuard.getBlockedCdpUrls(ctx.settings.get()?.privacyGuard));
        }))
      : Promise.resolve({ appliedTargets: 0, failedTargets: 0, error: '' });
    const combined = Promise.allSettled([envTask, cdpTask])
      .then(results => {
        if (seq !== privacyApplySeq) return;
        const rejected = results.find(r => r.status === 'rejected');
        if (rejected) {
          privacyGuard.setExternalError(rejected.reason?.message || String(rejected.reason));
        }
      })
      .finally(() => {
        if (seq === privacyApplySeq) privacyApplyPending = false;
      });
    if (waitBudgetMs <= 0) return Promise.resolve();
    return Promise.race([
      combined,
      new Promise(resolve => {
        const t = setTimeout(resolve, waitBudgetMs);
        t.unref?.();
      })
    ]);
  }

  function runRelaunchT3Async() {
    if (activeRelaunchPromise) return activeRelaunchPromise;
    privacyGuard.setExternalError('');
    const customExePath = String(ctx.settings.get()?.t3ExecutablePath || '').trim();
    activeRelaunchPromise = Promise.resolve()
      .then(async () => {
        if (cdpHost) {
          await cdpHost.allowCloseOnce(15000).catch(() => {});
        }
        if (t3WindowState.hidden && isTrayWindowControllerReady()) {
          await handleT3WindowAction({ action: 'show', reason: 'relaunch' }).catch(() => {});
        }
        return relaunchT3Impl(ctx.paths, [], { env: privacyGuard.getLaunchEnv(), customExePath });
      })
      .then(res => {
        if (res?.ok === false) {
          privacyGuard.setExternalError(res.error || '重启 T3 Code 失败');
        } else if (res?.ok) {
          cachedT3Process = {
            checkedAtMs: Date.now(),
            running: true,
            hasDebugFlag: true,
            mainPid: res.pid || null,
            exePath: res.exe || ''
          };
          scheduleFastCdpReattach([900, 2200, 4000]);
        }
        return res;
      })
      .catch(err => {
        const msg = err?.message || String(err);
        privacyGuard.setExternalError(`重启 T3 Code 失败: ${msg}`);
        return { ok: false, error: msg };
      })
      .finally(() => {
        activeRelaunchPromise = null;
      });
    return activeRelaunchPromise;
  }

  function mergeSidebarThreadStatuses(localStatuses, remoteByEnv) {
    const base = localStatuses || {
      environmentId: '',
      threads: {},
      counts: { needsInput: 0, running: 0, unreadFailed: 0, unreadDone: 0, recent: 0 }
    };
    const localEnv = String(base.environmentId || remoteBridge.localEnvironmentId() || '').trim();
    const byEnvironment = Object.create(null);
    if (localEnv) {
      byEnvironment[localEnv] = {
        environmentId: localEnv,
        threads: base.threads || {}
      };
    }
    const counts = {
      needsInput: Number(base.counts?.needsInput || 0),
      running: Number(base.counts?.running || 0),
      unreadFailed: Number(base.counts?.unreadFailed || 0),
      unreadDone: Number(base.counts?.unreadDone || 0),
      recent: Number(base.counts?.recent || 0)
    };
    for (const [envId, remote] of Object.entries(remoteByEnv || {})) {
      if (!envId || envId === localEnv || !remote?.threads) continue;
      byEnvironment[envId] = {
        environmentId: envId,
        threads: remote.threads
      };
      counts.needsInput += Number(remote.counts?.needsInput || 0);
      counts.running += Number(remote.counts?.running || 0);
      counts.unreadFailed += Number(remote.counts?.unreadFailed || 0);
      counts.unreadDone += Number(remote.counts?.unreadDone || 0);
      counts.recent += Number(remote.counts?.recent || 0);
    }
    return {
      environmentId: localEnv,
      threads: base.threads || {},
      byEnvironment,
      counts
    };
  }

  async function resolveLiveTargetSnapshot({environmentId = '', threadId = '', allowFallback = true, cdp = false}) {
    environmentId = String(environmentId || '').trim();
    threadId = String(threadId || '').trim();
    if (cdp) activeTarget = {environmentId,threadId,updatedAtMs:Date.now()};
    else if (!threadId && !environmentId && allowFallback && activeTarget?.threadId && Date.now()-activeTarget.updatedAtMs <= ACTIVE_CDP_THREAD_TTL_MS) {
      ({environmentId,threadId} = activeTarget);
      allowFallback = false;
    }
    const remoteSidebar = remoteBridge.getRemoteSidebarThreadStatuses?.() || {};
    const local = remoteBridge.localEnvironmentId();
    if (environmentId && environmentId !== local) {
      if (local) {
        const remoteLive = await remoteBridge.fetchRemoteLive(environmentId,threadId);
        return {
          ...remoteLive,
          sidebarThreadStatuses: mergeSidebarThreadStatuses(remoteLive.sidebarThreadStatuses, remoteSidebar)
        };
      }
      const record = ctx.t3State.readThreadIndex().threadsById.get(threadId);
      if (!isValidEnvironmentId(environmentId) || !record || record.hasEnvironmentIdColumn !== true || record.environmentId !== environmentId) {
        const remoteLive = await remoteBridge.fetchRemoteLive(environmentId,threadId,'localEnvUnknown');
        return {
          ...remoteLive,
          sidebarThreadStatuses: mergeSidebarThreadStatuses(remoteLive.sidebarThreadStatuses, remoteSidebar)
        };
      }
      allowFallback = false;
    }
    const snapshot = ctx.engine.getLiveThreadSnapshot(threadId,{allowFallback});
    return {
      ...snapshot,
      sidebarThreadStatuses: mergeSidebarThreadStatuses(snapshot.sidebarThreadStatuses, remoteSidebar),
      target:{environmentId:environmentId || local,threadId:snapshot.thread?.threadId || threadId},
      remote:null
    };
  }

  function getDaemonStatus({ fresh = false } = {}) {
    const now = Date.now();
    if (fresh && enableAppUpdateCheck) {
      appUpdater.refreshIfStale();
    }
    const settings = ctx.settings.get();
    const cdpStatus = cdpHost ? cdpHost.getStatus() : { connected: false, message: 'CDP 未启用', lastError: '' };
    const exeInfo = resolveT3ExecutableInfo(ctx.paths, { customExePath: settings.t3ExecutablePath || '' });
    if (cdpStatus.connected) {
      cachedT3Process = {
        ...cachedT3Process,
        checkedAtMs: now,
        running: true,
        hasDebugFlag: true
      };
    } else if (fresh) {
      refreshT3ProcessStateAsync({ force: true });
    }
    const t3App = {
      installed: Boolean(exeInfo.executablePath),
      executablePath: exeInfo.executablePath || cachedT3Process.exePath || '',
      source: exeInfo.source,
      customExecutablePath: exeInfo.customExecutablePath,
      customValid: exeInfo.customValid,
      running: Boolean(cdpStatus.connected || cachedT3Process.running),
      hasDebugFlag: Boolean(cdpStatus.connected || cachedT3Process.hasDebugFlag)
    };
    return {
      version: PLUGIN_VERSION,
      pid: process.pid,
      startedAtMs,
      nodeVersion: process.version,
      libuvVersion: process.versions.uv,
      httpUrl: `http://127.0.0.1:${boundPort}`,
      cdp: cdpStatus,
      t3App,
      t3WindowControl: getT3WindowControlStatus(),
      alerts: ctx.engine.getAlerts(),
      runtimeUpdates: ctx.engine.getRuntimeUpdates(now),
      appUpdate: appUpdater.getStatus(),
      privacyGuard: privacyGuard.getStatus({ cdpStatus, fresh, pendingApply: privacyApplyPending }),
      t3Typography: t3Typography.getStatus(),
      antigravityRules: antigravityRules.getStatus(),
      codexPrewarm: codexPrewarm.getStatus(),
      multiMachineSync: ctx.folderSync.getStatus(now),
      todayUsage: ctx.engine.getTodayUsageSummary(now),
      sidebarUsage: ctx.engine.getSidebarUsageSummary(now, { preset: settings.sidebarUsageRange }),
      settings,
      remoteBridge: remoteBridge.getStatus(),
      diagnostics: {
        antigravity: ctx.antigravityAdapter.getDiagnostics(),
        codex: ctx.codexAdapter.getDiagnostics()
      },
      paths: {
        t3Root: ctx.paths.t3Root,
        electronUserData: ctx.paths.electronUserData,
        pluginDataDir: ctx.paths.pluginDataDir
      }
    };
  }

  async function handleRpc(action, params = {}) {
    const result = await dispatchRpc(action, params);
    if (action === 'getRemoteBridgePairingCode') return result;
    return remoteBridge.publicData(result);
  }

  async function dispatchRpc(action, params = {}) {
    if (['focusThread','resolveErrors','ackErrors'].includes(action) && params.environmentId && params.environmentId !== remoteBridge.localEnvironmentId()) {
      return {ok:false,reason:'Remote target is read-only'};
    }
    switch (action) {
      case 'getRemoteBridgePairingCode':
      case 'rotateRemoteBridgeToken':
      case 'parseRemoteBridgePairingCode':
      case 'testRemoteBridgePeer':
      case 'upsertRemoteBridgePeer':
      case 'renameRemoteBridgePeer':
      case 'removeRemoteBridgePeer':
      case 'toggleRemoteBridgePeer':
        return remoteBridge.manage(action,params);
      case 'ackErrors': return ctx.engine.acknowledgeErrors();
      case 'resolveErrors': return ctx.engine.resolveErrors(params || {});
      case 'testAlert': return ctx.engine.testAlert();
      case 'focusThread': {
        const rawThreadId = String(params?.threadId || '').trim();
        const rawNativeId = String(params?.nativeSessionId || '').trim();
        if (rawThreadId.startsWith('remote:')) {
          return { ok: false, focused: false, method: '', reason: '该对话来自远端电脑，无法在本地切换' };
        }
        const t3Idx = ctx.t3State.readThreadIndex();
        let targetThreadId = rawThreadId;
        if (targetThreadId && t3Idx.subagentToParent?.has(targetThreadId)) {
          let cur = targetThreadId;
          const seen = new Set();
          while (cur && t3Idx.subagentToParent.has(cur) && !seen.has(cur) && seen.size < 10) {
            seen.add(cur);
            cur = t3Idx.subagentToParent.get(cur);
          }
          if (cur) targetThreadId = cur;
        }
        if (!targetThreadId && rawNativeId) {
          const direct = t3Idx.nativeToThread?.get(rawNativeId);
          targetThreadId = direct?.parentThreadId || direct?.threadId
            || ctx.antigravityAdapter.resolveFocusThreadId?.(rawNativeId, t3Idx)
            || '';
        }
        if (!targetThreadId) {
          return { ok: false, focused: false, method: '', reason: '未关联到可跳转的 T3 Code 对话' };
        }
        if (t3WindowState.hidden && isTrayWindowControllerReady()) {
          await handleT3WindowAction({ action: 'show', reason: 'focus-thread' });
        }
        return cdpHost?.focusThread({ threadId: targetThreadId, environmentId: t3Idx.threadsById.get(targetThreadId)?.environmentId }) || { ok: false, focused: false, reason: 'T3 Code 未处于吸附状态' };
      }
      case 'hideT3Window':
        return handleT3WindowAction({ action: 'hide', reason: params?.reason || 'close-intercepted' });
      case 'showT3Window':
        return handleT3WindowAction({ action: 'show', reason: params?.reason || 'user' });
      case 'quitT3Window':
        return handleT3WindowAction({ action: 'quit', reason: params?.reason || 'user' });
      case 'getStatus':
        return getDaemonStatus({ fresh: Boolean(params?.fresh) });
      case 'getLive': {
        // Desktop CDP client passes allowFallback: false so unresolved routes never display another thread (fixes P1 #2)
        const reqThreadId = String(params.threadId || '').trim();
        return {
          ...await resolveLiveTargetSnapshot({environmentId:params.environmentId,threadId:reqThreadId,allowFallback:false,cdp:true}),
          appUpdate: appUpdater.getStatus(),
          t3WindowControl: getT3WindowControlStatus()
        };
      }
      case 'exportRequestsCsv':
        return ctx.engine.exportRequestsCsv(params || {});
      case 'getDashboardSnapshot':
        return dashboard.snapshot(params || {});
      case 'getDashboard':
        if (params?.force) await refreshSources();
        return dashboard.get(params || {}, { force: Boolean(params?.force) });
      case 'getSettings':
        return ctx.settings.get();
      case 'updateSettings': {
        remoteBridge.validatePublicSettings(params || {});
        const updated = ctx.settings.update(params || {});
        if (params?.remoteBridge) await remoteBridge.configure();
        if (params?.multiMachineSync) {
          dashboard.invalidate();
          ctx.folderSync.invalidate?.();
          if (updated?.multiMachineSync?.enabled && String(updated?.multiMachineSync?.syncDir || '').trim()) {
            ctx.folderSync.syncAsync({ force: true }).catch(() => {});
          }
        }
        if (enableAppUpdateCheck && params?.appUpdates && updated?.appUpdates?.autoCheck !== false) {
          appUpdater.checkForUpdates({ force: false }).catch(() => {});
        }
        if (params?.privacyGuard) {
          await schedulePrivacyApply(updated.privacyGuard, { waitBudgetMs: 1500 });
        }
        if (params?.antigravityProgressRule) {
          antigravityRules.applySettings(updated.antigravityProgressRule);
        }
        if (params?.codexPrewarm && updated?.codexPrewarm?.enabled) {
          codexPrewarm.tick().catch(() => {});
        }
        if (Object.prototype.hasOwnProperty.call(params || {}, 'closeT3ToTray')) {
          await syncCloseGuardToCdp(true);
        }
        return updated;
      }
      case 'relaunchT3': {
        // When invoked from inside the T3 Code window that is about to close, acknowledge
        // immediately before triggering the async relaunch so the closing window never hangs.
        const t = setTimeout(() => {
          if (!stopped) runRelaunchT3Async().catch(() => {});
        }, 40);
        t.unref?.();
        return { ok: true, accepted: true, message: '已开始异步重启 T3 Code' };
      }
      case 'getT3Typography':
        return t3Typography.getStatus();
      case 'applyT3Typography':
        return t3Typography.applyPatch(params || {});
      case 'resetT3Typography':
        return t3Typography.resetToDefault();
      case 'getAntigravityRules':
        return antigravityRules.getStatus();
      case 'applyAntigravityRules':
        return antigravityRules.applyPatch(params || {});
      case 'resetAntigravityRules':
        return antigravityRules.resetToPreset({ force: Boolean(params?.force) });
      case 'getCodexPrewarm':
        return codexPrewarm.getStatus();
      case 'applyCodexPrewarm':
        return codexPrewarm.applyPatch(params || {});
      case 'triggerCodexPrewarm':
        return codexPrewarm.triggerNow({ force: params?.force !== false });
      case 'forceSync':
        await refreshSources();
        return { syncedAtMs: Date.now(), multiMachineSync: ctx.folderSync.getStatus() };
      case 'triggerMultiMachineSync':
        ctx.engine.syncAll({ force: true, includeFolderSync: false });
        return ctx.folderSync.syncAsync({ force: true });
      case 'clearRemoteSyncData':
        try { return await ctx.folderSync.clearRemoteDataAsync(); }
        finally { dashboard.invalidate(); }
      case 'checkRuntimeUpdates':
        return ctx.engine.checkRuntimeUpdates();
      case 'checkAppUpdate':
        return appUpdater.checkForUpdates({ force: true });
      case 'installAppUpdate':
        return appUpdater.startInstall(params || {});
      case 'skipAppUpdate':
        return appUpdater.skipVersion(params?.version || '');
      case 'getLauncherStatus':
        return inspectShortcuts(ctx.paths);
      default:
        throw new Error(`不支持的 RPC 操作: ${action}`);
    }
  }

  const httpServer = createHttpServer({
    port,
    authToken,
    getAllowedOrigins: () => {
      const t3Origin = readT3ServerOrigin(ctx.paths.serverRuntimePath);
      return t3Origin ? [t3Origin] : [];
    },
    resolveLiveTargetSnapshot,
    redactBridgeText: remoteBridge.redactText,
    validatePublicSettings: remoteBridge.validatePublicSettings,
    handleRpc,
    engine: ctx.engine,
    dashboard,
    settings: ctx.settings,
    getDaemonStatus,
    getAppUpdate: () => appUpdater.getStatus(),
    getHealth: () => ({ version: PLUGIN_VERSION, pid: process.pid, startedAtMs, state: stopped ? 'stopping' : 'running' }),
    buildClientBundle: opts => buildClientBundle({ ...opts, version: PLUGIN_VERSION }),
    buildFallbackHtml: opts => buildFallbackHtml({ ...opts, version: PLUGIN_VERSION }),
    onSettingsUpdated: async (updated, patch) => {
      if (patch?.remoteBridge) await remoteBridge.configure();
      if (cdpHost && Object.prototype.hasOwnProperty.call(patch || {}, 'autoAttachT3')) {
        await cdpHost.setEnabled(Boolean(updated.autoAttachT3));
      }
      if (process.platform === 'win32' && patch?.autoPatchLauncher === true && autoPatchDebugArg) {
        try { patchT3ShortcutsDebugArg(ctx.paths); } catch {}
      }
      if (patch?.multiMachineSync) {
        dashboard.invalidate();
        ctx.folderSync.invalidate?.();
        if (updated?.multiMachineSync?.enabled && String(updated?.multiMachineSync?.syncDir || '').trim()) {
          ctx.folderSync.syncAsync({ force: true }).catch(() => {});
        }
      }
      if (enableAppUpdateCheck && patch?.appUpdates && updated?.appUpdates?.autoCheck !== false) {
        appUpdater.checkForUpdates({ force: false }).catch(() => {});
      }
      if (patch?.privacyGuard) {
        await schedulePrivacyApply(updated.privacyGuard, { waitBudgetMs: 1500 });
      }
      if (patch?.antigravityProgressRule) {
        antigravityRules.applySettings(updated.antigravityProgressRule);
      }
      if (patch?.codexPrewarm && updated?.codexPrewarm?.enabled) {
        codexPrewarm.tick().catch(() => {});
      }
      if (Object.prototype.hasOwnProperty.call(patch || {}, 'closeT3ToTray')) {
        await syncCloseGuardToCdp(true);
      }
    },
    onReattachCdp: async () => {
      await refreshFixedShortcutPortsAsync();
      if (!cdpHost) return { enabled: false, connected: false, message: 'CDP 未启用', lastError: '' };
      return cdpHost.reattachNow();
    },
    onToggleCdp: async nextEnabled => {
      ctx.settings.update({ autoAttachT3: Boolean(nextEnabled) });
      if (!cdpHost) return { enabled: Boolean(nextEnabled), connected: false, message: 'CDP 未启用', lastError: '' };
      return cdpHost.setEnabled(Boolean(nextEnabled));
    },
    onPatchDebugShortcuts: async () => {
      if (process.platform !== 'win32') return { ok: false, error: '仅支持 Windows' };
      const res = patchT3ShortcutsDebugArg(ctx.paths);
      refreshFixedShortcutPorts();
      return res;
    },
    onLaunchT3: async body => runLaunchT3Async(body || {}),
    onRelaunchT3: async () => runRelaunchT3Async(),
    onWaitT3WindowEvent: opts => waitForT3WindowEvent(opts),
    onT3WindowAction: body => handleT3WindowAction(body),
    onShutdown: async () => {
      await stop('HTTP shutdown request');
      if (typeof onShutdownRequest === 'function') onShutdownRequest();
    }
  });

  let initialSyncTimer = null;
  let initialShortcutTimer = null;
  let folderSyncTimer = null;
  let alertTimer = null;
  let watchdogTimer = null;
  let stopped = false;
  let stopPromise;
  try {
    const bound = await httpServer.listen();
    boundPort = bound.port;
    await remoteBridge.configure();

    if (enableCdp) {
      cdpHost = createCdpHost({
        paths: ctx.paths,
        getFixedPorts: () => fixedShortcutPorts,
        initialEnabled: cfg.autoAttachT3 !== false,
        initialBlockedUrls: privacyGuard.getBlockedCdpUrls(cfg.privacyGuard),
        initialCloseGuardState: {
          enabled: Boolean(cfg.closeT3ToTray),
          trayReady: isTrayWindowControllerReady()
        },
        buildClientBundle: opts => buildClientBundle({
          ...opts,
          version: PLUGIN_VERSION,
          apiBase: `http://127.0.0.1:${boundPort}`
        }),
        handleRpc,
        version: PLUGIN_VERSION
      });
      cdpHost.start();
    }

    atomicWriteJson(ctx.paths.runtimeFilePath, {
      version: PLUGIN_VERSION,
      pid: process.pid,
      port: boundPort,
      url: `http://127.0.0.1:${boundPort}`,
      autoExitWhenT3Gone: Boolean(autoExitWhenT3Gone),
      startedAtMs
    });

    // Scheme A lifecycle watchdog: exit cleanly once T3 Code has completely exited
    // (after startup grace period + 2 consecutive misses so T3 restarts/updates survive smoothly)
    if (!deferInitialSync) {
      ctx.engine.tickAlerts();
    }
    appUpdater.start();
  } catch (err) {
    await stop('startup failure');
    throw err;
  }
  if (deferInitialSync) {
    // Let HTTP /api/health respond immediately before background sync & shortcut checks run
    initialSyncTimer = setTimeout(() => {
      initialSyncTimer = null;
      if (stopped) return;
      try {
        ctx.engine.syncAll({ force: true, includeFolderSync: false, nonBlocking: true });
        ctx.engine.tickAlerts();
      } catch (err) {
        console.warn('首次后台同步失败', err?.message || err);
      }
      if (!stopped) {
        ctx.folderSync.syncAsync({ force: true }).catch(() => {});
      }
    }, 50);
    initialSyncTimer.unref?.();

    initialShortcutTimer = setTimeout(() => {
      initialShortcutTimer = null;
      if (stopped) return;
      runStartupShortcutSetupAsync().catch(() => {});
      const latestPrivacy = ctx.settings.get()?.privacyGuard;
      if (latestPrivacy?.blockTelemetryAndTracing || existsSync(ctx.paths.privacyEnvBackupPath)) {
        privacyGuard.applySettingsAsync(latestPrivacy).catch(() => {});
      }
      antigravityRules.syncNewInstancesIfEnabled();
    }, 300);
    initialShortcutTimer.unref?.();
  } else {
    if (cfg?.privacyGuard?.blockTelemetryAndTracing || existsSync(ctx.paths.privacyEnvBackupPath)) {
      await privacyGuard.applySettingsAsync(cfg.privacyGuard).catch(() => {});
    }
    antigravityRules.syncNewInstancesIfEnabled();
    try {
      await ctx.folderSync.syncAsync({ force: true });
    } catch {}
  }
  if (!stopped) {
    dashboard.start();
    codexPrewarm.startScheduler();
    folderSyncTimer = setInterval(() => {
      if (stopped) return;
      antigravityRules.syncNewInstancesIfEnabled();
      const syncCfg = ctx.settings.get()?.multiMachineSync;
      if (!syncCfg?.enabled || !String(syncCfg.syncDir || '').trim()) return;
      ctx.folderSync.syncAsync().catch(() => {});
    }, 15000);
    folderSyncTimer.unref?.();
    alertTimer = setInterval(() => {
      if (stopped) return;
      try { ctx.engine.tickAlerts(); } catch (err) { console.warn('告警同步失败', err.message); }
    }, 5000);
    alertTimer.unref();
  }
  let consecutiveGone = 0;

  function stop(reason = 'requested') {
    if (!stopPromise) {
      stopped = true;
      console.log(`[${new Date().toISOString()}] [daemon] stopping: ${reason}`);
      stopPromise = closeResources();
    }
    return stopPromise;
  }

  async function closeResources() {
    appUpdater.stop();
    ctx.folderSync.stop?.();
    try { shortcutSetupAbort?.abort(); } catch {}
    try { processProbeAbort?.abort(); } catch {}
    if (trayWindowGraceTimer) {
      clearTimeout(trayWindowGraceTimer);
      trayWindowGraceTimer = null;
    }
    trayWindowLastSeenMs = 0;
    wakeTrayWindowWaiters({ timeout: true });
    for (const t of fastReattachTimers) clearTimeout(t);
    fastReattachTimers.clear();
    if (initialSyncTimer) {
      clearTimeout(initialSyncTimer);
      initialSyncTimer = null;
    }
    if (initialShortcutTimer) {
      clearTimeout(initialShortcutTimer);
      initialShortcutTimer = null;
    }
    if (folderSyncTimer) {
      clearInterval(folderSyncTimer);
      folderSyncTimer = null;
    }
    clearInterval(alertTimer);
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
    try { await privacyGuard.stopAndDrain(3000); } catch (err) { console.error('[daemon] privacyGuard drain failed', err); }
    try { await codexPrewarm.stop(); } catch (err) { console.error('[daemon] codexPrewarm shutdown failed', err); }
    try { await cdpHost?.stop(); } catch (err) { console.error('[daemon] CDP shutdown failed', err); }
    await remoteBridge.stop();
    dashboard.close();
    try { await httpServer.close(); } catch (err) { console.error('[daemon] HTTP shutdown failed', err); }
    try { await ctx.folderSync.whenIdle?.(1500); } catch (err) { console.error('[daemon] folderSync shutdown failed', err); }
    try { ctx.close(); } catch (err) { console.error('[daemon] store shutdown failed', err); }
    try {
      const current = JSON.parse(readFileSync(ctx.paths.runtimeFilePath, 'utf8'));
      if (current.pid === process.pid && current.port === boundPort && current.startedAtMs === startedAtMs) unlinkSync(ctx.paths.runtimeFilePath);
    } catch (err) {
      if (err.code !== 'ENOENT') console.error('[daemon] runtime cleanup failed', err);
    }
  }

  if (autoExitWhenT3Gone && !stopped) {
    watchdogTimer = setInterval(async () => {
      if (stopped) return;
      if (Date.now() - startedAtMs < autoExitGraceMs) return;
      const cdpSt = cdpHost?.getStatus?.();
      if (cdpSt?.connected) {
        consecutiveGone = 0;
        return;
      }
      const running = Boolean(checkT3Running());
      if (running) {
        consecutiveGone = 0;
        return;
      }
      consecutiveGone++;
      if (consecutiveGone >= 2) {
        await stop('T3 exited');
        if (typeof onAutoExit === 'function') onAutoExit();
      }
    }, autoExitPollMs);
    watchdogTimer.unref?.();
  }

  return {
    version: PLUGIN_VERSION,
    port: boundPort,
    url: `http://127.0.0.1:${boundPort}`,
    authToken,
    ctx,
    cdpHost,
    httpServer,
    appUpdater,
    privacyGuard,
    t3Typography,
    antigravityRules,
    codexPrewarm,
    handleRpc,
    launchT3: runLaunchT3Async,
    getStatus: getDaemonStatus,
    stop
  };
}
