import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

import { buildFallbackHtml } from '../src/ui/fallback-page.mjs';
import { buildClientBundle } from '../src/ui/bundle.mjs';

function loadSharedViews() {
  const src = readFileSync(new URL('../src/ui/shared-views.js', import.meta.url), 'utf8');
  const sandbox = {};
  runInNewContext(
    `${src}\nthis.__exports = { renderSettingsViewHtml, renderEmbeddedSettingsHtml, renderDashboardHtml, renderMultiMachineSyncCardHtml, renderPrivacyGuardCardHtml, renderT3TypographyCardHtml, renderAntigravityRulesCardHtml, renderRemoteBridgeCardHtml, normalizeSettingsSection };`,
    sandbox
  );
  return sandbox.__exports;
}

test('unified settings renders identical 4-tab structure for standalone and embedded modes with mode-specific boundaries', () => {
  const { renderSettingsViewHtml, renderDashboardHtml } = loadSharedViews();

  const standaloneHtml = renderSettingsViewHtml(
    { version: '0.1.12', pid: 4321, httpUrl: 'http://127.0.0.1:17373', cdp: { connected: true, devToolsPort: 9222 } },
    { theme: 'dark', showOverviewCard: true, alertConfig: { enabled: true, mode: 'smart' } },
    { embedded: false, version: '0.1.12', section: 'general', theme: 'dark' }
  );

  const embeddedHtml = renderDashboardHtml(
    null,
    { tab: 'settings', settingsSection: 'general' },
    {
      version: '0.1.12',
      statusData: {
        version: '0.1.12',
        pid: 4321,
        httpUrl: 'http://127.0.0.1:17373',
        cdp: { connected: true, devToolsPort: 9222 },
        settings: { showOverviewCard: true, alertConfig: { enabled: true, mode: 'smart' } }
      }
    }
  );

  for (const html of [standaloneHtml, embeddedHtml]) {
    assert.match(html, /data-pt-settings-tab="general"/);
    assert.match(html, /data-pt-settings-tab="alerts"/);
    assert.match(html, /data-pt-settings-tab="sync"/);
    assert.match(html, /data-pt-settings-tab="system"/);
    assert.match(html, /data-pt-settings-panel="general"/);
    assert.match(html, /data-pt-settings-panel="alerts"/);
    assert.match(html, /data-pt-settings-panel="sync"/);
    assert.match(html, /data-pt-settings-panel="system"/);
    assert.match(html, /data-pt-setting="launchT3OnStartup"[^>]*checked/);
    assert.match(html, /data-pt-t3-typography-card="1"/);
    assert.match(html, /data-pt-action="apply-t3-typography-codex"/);
    assert.match(html, /data-pt-action="reset-t3-typography"/);
    assert.match(html, /data-t3-typo-setting="disableFontSmoothing"/);
    assert.match(html, /data-t3-typo-setting="fontSizeInterface"/);
    assert.match(html, /data-t3-typo-setting="fontSizeCode"/);
    assert.match(html, /data-t3-typo-input="fontFamilySans"/);
    assert.match(html, /data-pt-antigravity-rules-card="1"/);
    assert.match(html, /data-ag-rule-setting="enabled"/);
    assert.equal(html.includes('参考 Magpie'), false, 'should remove developer reference copy');
  }

  // Standalone-only capabilities
  assert.match(standaloneHtml, /data-pt-settings-mode="standalone"/);
  assert.match(standaloneHtml, /id="settings-theme-segs"/);
  assert.match(standaloneHtml, /data-pt-attach-card="1"/);
  assert.match(standaloneHtml, /data-pt-action="exit-app"/);
  assert.match(standaloneHtml, /data-bridge-pairing-input="1"/);
  assert.equal(standaloneHtml.includes('data-pt-action="open-connections-settings"'), false);

  // Embedded-only capabilities
  assert.match(embeddedHtml, /data-pt-settings-mode="embedded"/);
  assert.match(embeddedHtml, /跟随 T3 Code/);
  assert.match(embeddedHtml, /data-pt-action="open-connections-settings"/);
  assert.match(embeddedHtml, /data-pt-action="prompt-add-bridge-peer"/);
  assert.equal(embeddedHtml.includes('data-bridge-pairing-input="1"'), false);
  assert.equal(embeddedHtml.includes('data-pt-action="exit-app"'), false);
});

test('conditional collapsing hides disabled sub-options and tucks advanced fields into details blocks', () => {
  const { renderSettingsViewHtml, renderMultiMachineSyncCardHtml } = loadSharedViews();

  // 1. Multi-machine sync disabled & no peers -> only toggle row
  const collapsedSync = renderMultiMachineSyncCardHtml(
    { settings: { multiMachineSync: { enabled: false, syncDir: '' } }, multiMachineSync: { peers: [] } }
  );
  assert.match(collapsedSync, /data-sync-setting="enabled"/);
  assert.equal(collapsedSync.includes('data-sync-setting="syncDir"'), false);
  assert.equal(collapsedSync.includes('data-sync-setting="sidebarScope"'), false);
  assert.equal(collapsedSync.includes('data-pt-action="sync-multi-machine"'), false);

  // 2. Multi-machine sync enabled -> expands full config
  const expandedSync = renderMultiMachineSyncCardHtml(
    { settings: { multiMachineSync: { enabled: true, syncDir: 'D:\\Sync' } }, multiMachineSync: { peers: [] } }
  );
  assert.match(expandedSync, /data-sync-setting="syncDir"/);
  assert.match(expandedSync, /data-sync-setting="sidebarScope"/);
  assert.match(expandedSync, /data-pt-action="sync-multi-machine"/);

  // 3. Overview disabled, alerts disabled, autoCheck disabled
  const disabledHtml = renderSettingsViewHtml(
    {
      settings: {
        showOverviewCard: false,
        alertConfig: { enabled: false, mode: 'smart', desktopNotification: true },
        appUpdates: { autoCheck: false, checkIntervalMinutes: 60 }
      }
    },
    null,
    { embedded: true, section: 'general' }
  );
  assert.match(disabledHtml, /<div class="setting-row" hidden>[\s\S]*?data-pt-setting="overviewMode"/);
  assert.match(disabledHtml, /<div class="setting-row" hidden>[\s\S]*?data-alert-setting="mode"/);
  assert.match(disabledHtml, /<div class="setting-row" hidden>[\s\S]*?data-alert-setting="desktopNotification"/);
  assert.equal(disabledHtml.includes('data-pt-details-key="alert-thresholds"'), false);
  assert.match(disabledHtml, /<div class="setting-row" hidden>[\s\S]*?data-app-update-setting="checkIntervalMinutes"/);

  // 4. Smart alerts & privacy tech details & bridge SSH loopback are tucked into <details>
  const activeHtml = renderSettingsViewHtml(
    {
      settings: {
        showOverviewCard: true,
        alertConfig: { enabled: true, mode: 'smart', burstThreshold: 3, burstWindowMs: 180000, cooldownMs: 90000 },
        appUpdates: { autoCheck: true, checkIntervalMinutes: 60 }
      }
    },
    null,
    { embedded: false, section: 'alerts' }
  );
  assert.match(activeHtml, /data-pt-details-key="alert-thresholds"/);
  assert.match(activeHtml, /3 次 \/ 180s 窗口 \/ 90s 冷却/);
  assert.match(activeHtml, /data-pt-details-key="privacy-tech"/);
  assert.match(activeHtml, /data-pt-details-key="bridge-advanced"/);
  assert.match(activeHtml, /data-pt-details-key="attach-shortcut"/);
});

test('fallback HTML and client bundle compile cleanly and preserve unified settings entrypoints', () => {
  const fbHtml = buildFallbackHtml({ version: '0.1.12', apiBase: '', authToken: 'tok', theme: 'dark' });
  assert.match(fbHtml, /data-pt-settings-root="1"/);
  assert.match(fbHtml, /data-pt-settings-tab="general"/);
  assert.match(fbHtml, /data-pt-settings-tab="alerts"/);
  assert.match(fbHtml, /data-pt-settings-tab="sync"/);
  assert.match(fbHtml, /data-pt-settings-tab="system"/);
  assert.match(fbHtml, /id="settings-theme-segs"/);
  assert.match(fbHtml, /data-pt-theme-opt="dark"/);
  assert.match(fbHtml, /data-pt-theme-opt="light"/);
  assert.equal(fbHtml.includes("closest?.('[data-pt-theme]')"), false, 'theme button click delegation must not match <body data-pt-theme>');
  assert.match(fbHtml, /id="settings-privacy-guard-slot"/);
  assert.match(fbHtml, /id="settings-t3-typography-slot"/);
  assert.match(fbHtml, /id="settings-antigravity-rules-slot"/);
  assert.match(fbHtml, /id="settings-remote-bridge-slot"/);
  assert.match(fbHtml, /id="settings-multi-machine-sync-slot"/);
  assert.match(fbHtml, /id="side-t3-launch-btn"/);
  assert.match(fbHtml, /data-pt-action="t3-primary"/);
  assert.match(fbHtml, /data-t3-exe-input="1"/);
  assert.match(fbHtml, /data-pt-action="save-t3-exe"/);
  assert.equal(fbHtml.includes('参考 Magpie'), false);
  assert.match(fbHtml, /function openConfirmDialog\(/);
  assert.equal(fbHtml.includes("action: 'confirmRelaunchT3'"), false, 'standalone UI should use styled in-app confirm dialog instead of OS MessageBox');
  assert.equal(/\bconfirm\(/.test(fbHtml), false, 'standalone UI should not fall back to native browser confirm()');

  const scriptMatch = fbHtml.match(/<script>\s*([\s\S]*?)<\/script>\s*<\/body>/);
  assert.ok(scriptMatch && scriptMatch[1]);
  assert.doesNotThrow(() => new Function(scriptMatch[1]));

  const bundle = buildClientBundle({ version: '0.1.12', transport: 'cdp' });
  assert.doesNotThrow(() => new Function(bundle));
  assert.match(bundle, /syncSettingsTabsDom/);
  assert.match(bundle, /function openConfirmModal\(/);
  assert.equal(bundle.includes('window.confirm('), false, 'embedded UI should use styled Shadow DOM confirm modal instead of OS confirm()');
});
