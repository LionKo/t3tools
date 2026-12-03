import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

import { DEFAULT_SETTINGS, createSettingsStore, sanitizeSettingsPatch } from '../src/core/settings.mjs';
import { startDaemon } from '../src/host/daemon.mjs';
import { buildClientBundle } from '../src/ui/bundle.mjs';

test('settings store validates and persists closeT3ToTray boolean option', () => {
  assert.equal(DEFAULT_SETTINGS.closeT3ToTray, false);
  assert.deepEqual(sanitizeSettingsPatch({ closeT3ToTray: true }), { closeT3ToTray: true });
  assert.deepEqual(sanitizeSettingsPatch({ closeT3ToTray: false }), { closeT3ToTray: false });
  assert.throws(() => sanitizeSettingsPatch({ closeT3ToTray: 'yes' }), /布尔值/);

  const tmp = mkdtempSync(join(tmpdir(), 't3tools-close-tray-cfg-'));
  try {
    const store = createSettingsStore(join(tmp, 'settings.json'));
    assert.equal(store.get().closeT3ToTray, false);
    const updated = store.update({ closeT3ToTray: true });
    assert.equal(updated.closeT3ToTray, true);
    assert.equal(store.get().closeT3ToTray, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('daemon window-events long-poll enforces auth/origin and delivers hide/show/quit/unregister immediately', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 't3tools-close-tray-daemon-'));
  const token = 'a'.repeat(48);
  let daemon;
  try {
    daemon = await startDaemon({
      pathOverrides: {
        home: tmp,
        appData: join(tmp, 'AppData', 'Roaming'),
        localAppData: join(tmp, 'AppData', 'Local'),
        t3Root: join(tmp, '.t3'),
        pluginDataDir: join(tmp, '.t3tools')
      },
      portOverride: 0,
      authTokenOverride: token,
      enableCdp: false,
      enableRemoteUpdateCheck: false,
      enableAppUpdateCheck: false
    });

    // 1. Unauthorized and cross-origin requests are rejected
    const unauthRes = await fetch(`${daemon.url}/api/t3/window-events?since=0&timeout=200`);
    assert.equal(unauthRes.status, 401);

    const originRes = await fetch(`${daemon.url}/api/t3/window-events?since=0&timeout=200`, {
      headers: {
        'X-T3Tools-Token': token,
        Origin: daemon.url
      }
    });
    assert.equal(originRes.status, 403);

    // 2. Without an active tray controller, hideT3Window refuses to hide so the window is never stranded
    assert.equal(daemon.getStatus().t3WindowControl.trayReady, false);
    const refused = await daemon.handleRpc('hideT3Window', { reason: 'close-intercepted' });
    assert.equal(refused.ok, false);
    assert.equal(refused.trayReady, false);

    // 3. Connect tray long-poll; daemon marks trayReady=true and immediately delivers hide RPC
    const pollPromise = fetch(`${daemon.url}/api/t3/window-events?since=0&timeout=5000`, {
      headers: { 'X-T3Tools-Token': token }
    });

    const waitUntilReady = Date.now() + 2000;
    while (!daemon.getStatus().t3WindowControl.trayReady && Date.now() < waitUntilReady) {
      await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(daemon.getStatus().t3WindowControl.trayReady, true);

    const hideReply = await daemon.handleRpc('hideT3Window', { reason: 'close-intercepted' });
    assert.equal(hideReply.ok, true);
    assert.equal(hideReply.accepted, true);
    assert.equal(hideReply.hidden, true);
    assert.equal(hideReply.seq, 1);

    const pollRes = await pollPromise;
    assert.equal(pollRes.status, 200);
    const pollJson = await pollRes.json();
    assert.equal(pollJson.ok, true);
    assert.equal(pollJson.data.timeout, false);
    assert.equal(pollJson.data.action, 'hide');
    assert.equal(pollJson.data.hidden, true);
    assert.equal(pollJson.data.seq, 1);

    // 4. Tray state update + show/quit events + unregister immediately drops trayReady
    const stateRes = await fetch(`${daemon.url}/api/t3/window-action`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-T3Tools-Token': token
      },
      body: JSON.stringify({ action: 'state', hidden: false })
    });
    assert.equal(stateRes.status, 200);
    const stateJson = await stateRes.json();
    assert.equal(stateJson.ok, true);
    assert.equal(stateJson.data.hidden, false);

    const quitPoll = fetch(`${daemon.url}/api/t3/window-events?since=1&timeout=5000`, {
      headers: { 'X-T3Tools-Token': token }
    });
    await new Promise(r => setTimeout(r, 30));
    const quitReply = await daemon.handleRpc('quitT3Window', { reason: 'tray-menu' });
    assert.equal(quitReply.ok, true);
    assert.equal(quitReply.seq, 2);
    const quitJson = await (await quitPoll).json();
    assert.equal(quitJson.data.action, 'quit');
    assert.equal(quitJson.data.seq, 2);

    const unregRes = await fetch(`${daemon.url}/api/t3/window-action`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-T3Tools-Token': token
      },
      body: JSON.stringify({ action: 'unregister' })
    });
    assert.equal(unregRes.status, 200);
    assert.equal(daemon.getStatus().t3WindowControl.trayReady, false);
  } finally {
    await daemon?.stop('test done');
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('injected CDP client intercepts beforeunload only when closeT3ToTray and trayReady are active, allowing reloads and explicit quit', () => {
  const bundle = buildClientBundle({
    transport: 'cdp',
    version: '0.1.14',
    bootId: 'close-guard-test'
  });

  const listeners = new Map();
  const rpcCalls = [];

  function addListener(type, fn) {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(fn);
  }
  function removeListener(type, fn) {
    listeners.get(type)?.delete(fn);
  }
  function dispatch(type, event) {
    for (const fn of [...(listeners.get(type) || [])]) {
      fn(event);
    }
  }
  function makeBeforeUnloadEvent() {
    return {
      defaultPrevented: false,
      returnValue: undefined,
      preventDefault() {
        this.defaultPrevented = true;
      }
    };
  }

  const fakeBody = {
    children: [],
    appendChild() {},
    removeChild() {},
    contains() { return false; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getAttribute() { return null; }
  };

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    URL,
    URLSearchParams,
    Map,
    Set,
    WeakMap,
    Promise,
    Error,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', getPropertyValue: () => '' }),
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    location: { href: 't3code://app/', pathname: '/', hash: '', protocol: 't3code:', host: 'app' },
    document: {
      documentElement: {
        classList: { contains: () => true },
        getAttribute: () => 'dark',
        style: {}
      },
      body: fakeBody,
      head: fakeBody,
      createElement: () => ({
        style: { setProperty() {}, removeProperty() {} },
        className: '',
        textContent: '',
        innerHTML: '',
        setAttribute() {},
        getAttribute() { return null; },
        appendChild() {},
        append() {},
        remove() {},
        addEventListener() {},
        removeEventListener() {},
        querySelector: () => null,
        querySelectorAll: () => [],
        attachShadow() {
          return {
            appendChild() {},
            append() {},
            addEventListener() {},
            removeEventListener() {},
            querySelector: () => null,
            querySelectorAll: () => []
          };
        }
      }),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {}
    },
    __t3ToolsBridge(raw) {
      const parsed = JSON.parse(raw);
      rpcCalls.push(parsed);
      if (parsed.action === 'getLive') {
        sandbox.__t3ToolsReceive?.(parsed.id, {
          ok: true,
          data: {
            settings: { closeT3ToTray: false, pollIntervalMs: 60000 },
            t3WindowControl: { trayReady: false, hidden: false },
            thread: { unresolved: true }
          }
        });
      } else {
        sandbox.__t3ToolsReceive?.(parsed.id, { ok: true, data: { ok: true, accepted: true } });
      }
    }
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  sandbox.addEventListener = addListener;
  sandbox.removeEventListener = removeListener;

  runInNewContext(bundle, sandbox);

  try {
    // 1. Disabled by default -> beforeunload is NOT intercepted
    const ev1 = makeBeforeUnloadEvent();
    dispatch('beforeunload', ev1);
    assert.equal(ev1.defaultPrevented, false);
    assert.equal(ev1.returnValue, undefined);
    assert.equal(rpcCalls.filter(c => c.action === 'hideT3Window').length, 0);

    // 2. Enabled but tray not ready -> NOT intercepted
    sandbox.__t3Tools.setCloseGuardState({ enabled: true, trayReady: false });
    const ev2 = makeBeforeUnloadEvent();
    dispatch('beforeunload', ev2);
    assert.equal(ev2.defaultPrevented, false);
    assert.equal(rpcCalls.filter(c => c.action === 'hideT3Window').length, 0);

    // 3. Enabled AND tray ready -> intercepts beforeunload and dispatches hideT3Window RPC
    sandbox.__t3Tools.setCloseGuardState({ enabled: true, trayReady: true });
    const ev3 = makeBeforeUnloadEvent();
    dispatch('beforeunload', ev3);
    assert.equal(ev3.defaultPrevented, true);
    assert.equal(ev3.returnValue, '');
    const hideCalls = rpcCalls.filter(c => c.action === 'hideT3Window');
    assert.equal(hideCalls.length, 1);
    assert.equal(hideCalls[0].params.reason, 'close-intercepted');

    // 4. Ctrl+R reload hotkey temporarily bypasses beforeunload
    dispatch('keydown', { key: 'r', ctrlKey: true, metaKey: false, altKey: false });
    const ev4 = makeBeforeUnloadEvent();
    dispatch('beforeunload', ev4);
    assert.equal(ev4.defaultPrevented, false);

    // 5. Explicit allowCloseOnce bypasses beforeunload (used for tray quit / relaunch)
    sandbox.__t3Tools.allowCloseOnce(5000);
    const ev5 = makeBeforeUnloadEvent();
    dispatch('beforeunload', ev5);
    assert.equal(ev5.defaultPrevented, false);
  } finally {
    sandbox.__t3Tools.dispose();
  }

  // 6. After dispose, beforeunload listener is removed
  const ev6 = makeBeforeUnloadEvent();
  dispatch('beforeunload', ev6);
  assert.equal(ev6.defaultPrevented, false);
});

test('settings views render closeT3ToTray toggle in both standalone and embedded modes', () => {
  const src = readFileSync(new URL('../src/ui/shared-views.js', import.meta.url), 'utf8');
  const sandbox = {};
  runInNewContext(`${src}\nthis.__exports = { renderSettingsViewHtml };`, sandbox);
  const { renderSettingsViewHtml } = sandbox.__exports;

  const standaloneOff = renderSettingsViewHtml(
    { t3WindowControl: { trayReady: true } },
    { closeT3ToTray: false, minimizeToTray: true },
    { embedded: false, section: 'general' }
  );
  assert.match(standaloneOff, /data-pt-setting="closeT3ToTray"/);
  assert.doesNotMatch(standaloneOff, /data-pt-setting="closeT3ToTray"\s+checked/);

  const embeddedOn = renderSettingsViewHtml(
    { t3WindowControl: { trayReady: true } },
    { closeT3ToTray: true },
    { embedded: true, section: 'general' }
  );
  assert.match(embeddedOn, /data-pt-setting="closeT3ToTray"\s+checked/);
});

test('tray context menu omits check-update and exposes graceful quit T3 Code entry', () => {
  const traySrc = readFileSync(new URL('../src/win-tray/T3ToolsTray.cs', import.meta.url), 'utf8');
  const start = traySrc.indexOf('private void ShowFluentTrayMenu(');
  assert.notEqual(start, -1);
  const end = traySrc.indexOf('private void StartIpcListener()', start);
  assert.notEqual(end, -1);
  const menuBody = traySrc.slice(start, end);

  assert.doesNotMatch(menuBody, /"检查更新"/);
  assert.match(menuBody, /"退出 T3 Code"/);
  assert.match(menuBody, /QuitT3CodeGracefully\(\)/);
});
