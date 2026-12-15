import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

import {
  buildMinimalCodexExecArgs,
  computeDailyAnchorMinutes,
  createCodexPrewarmManager,
  evaluatePrewarmDecision,
  formatMinutesAsHHMM,
  parseCodexExecJsonl,
  resolveCodexCliInvocation
} from '../src/host/codex-prewarm.mjs';
import { createSettingsStore } from '../src/core/settings.mjs';
import { resolvePaths } from '../src/core/paths.mjs';
import { startDaemon } from '../src/host/daemon.mjs';

function makeLocalTime(year, month, day, hh, mm, ss = 0) {
  return new Date(year, month - 1, day, hh, mm, ss, 0).getTime();
}

test('computeDailyAnchorMinutes computes expected phase-shifted anchors for 10:00-20:00 with 2h burn', () => {
  const anchors = computeDailyAnchorMinutes({
    workStart: '10:00',
    workEnd: '20:00',
    burnDurationMinutes: 120,
    bufferMinutes: 5
  }).map(formatMinutesAsHHMM);
  assert.deepEqual(anchors, ['07:00', '12:05', '17:10']);

  const twoOnly = computeDailyAnchorMinutes({
    workStart: '10:00',
    workEnd: '17:00',
    burnDurationMinutes: 120,
    bufferMinutes: 5
  }).map(formatMinutesAsHHMM);
  assert.deepEqual(twoOnly, ['07:00', '12:05']);

  const fastBurn = computeDailyAnchorMinutes({
    workStart: '10:00',
    workEnd: '19:00',
    burnDurationMinutes: 60,
    bufferMinutes: 5
  }).map(formatMinutesAsHHMM);
  assert.deepEqual(fastBurn, ['06:00', '11:05', '16:10']);
});

test('evaluatePrewarmDecision enforces workday, active window, weekly guard, adaptive rearm, and cooldown', () => {
  const baseCfg = {
    enabled: true,
    accountId: 'codex',
    workStart: '10:00',
    workEnd: '20:00',
    burnDurationMinutes: 120,
    bufferMinutes: 5,
    weekdays: [1, 2, 3, 4, 5],
    adaptiveRearm: true,
    minWeeklyRemainingPercent: 10
  };
  // 2026-12-15 is Tuesday
  const tue0650 = makeLocalTime(2026, 12, 15, 6, 50);
  const tue0702 = makeLocalTime(2026, 12, 15, 7, 2);
  const tue0820 = makeLocalTime(2026, 12, 15, 8, 20);
  const tue1207 = makeLocalTime(2026, 12, 15, 12, 7);
  const tue1431 = makeLocalTime(2026, 12, 15, 14, 31);
  const tue1940 = makeLocalTime(2026, 12, 15, 19, 40);
  const tue2005 = makeLocalTime(2026, 12, 15, 20, 5);
  // 2026-12-19 is Saturday
  const sat0705 = makeLocalTime(2026, 12, 19, 7, 5);

  const emptyQuota = { found: true, accountId: 'codex', session: null, weekly: { remainingPercent: 66, isExpired: false } };

  // Disabled
  assert.equal(evaluatePrewarmDecision(tue0702, { ...baseCfg, enabled: false }, emptyQuota, {}).reason, 'disabled');

  // Weekend
  assert.equal(evaluatePrewarmDecision(sat0705, baseCfg, emptyQuota, {}).reason, 'non_workday');

  // Before first anchor
  const dWait = evaluatePrewarmDecision(tue0650, baseCfg, emptyQuota, {});
  assert.equal(dWait.shouldTrigger, false);
  assert.equal(dWait.reason, 'waiting_next_anchor');
  assert.equal(dWait.nextScheduledAtMs, makeLocalTime(2026, 12, 15, 7, 0));

  // Hit 07:00 anchor
  const d0700 = evaluatePrewarmDecision(tue0702, baseCfg, emptyQuota, {});
  assert.equal(d0700.shouldTrigger, true);
  assert.equal(d0700.reason, 'scheduled_anchor');
  assert.equal(d0700.anchorLabel, '07:00');

  // Pre-work catchup if started at 08:20 with no active window
  const dCatchup = evaluatePrewarmDecision(tue0820, baseCfg, emptyQuota, {});
  assert.equal(dCatchup.shouldTrigger, true);
  assert.equal(dCatchup.reason, 'prework_catchup');

  // Active 5h window skips trigger even at 12:07
  const activeQuota = {
    found: true,
    accountId: 'codex',
    session: { resetsAtMs: makeLocalTime(2026, 12, 15, 14, 28), remainingPercent: 0, isExpired: false, observedAtMs: tue1207 },
    weekly: { remainingPercent: 66, isExpired: false }
  };
  const dActive = evaluatePrewarmDecision(tue1207, baseCfg, activeQuota, {});
  assert.equal(dActive.shouldTrigger, false);
  assert.equal(dActive.reason, 'active_window');

  // Weekly guard skips trigger when 7d remaining < 10%
  const lowWeeklyQuota = {
    found: true,
    accountId: 'codex',
    session: null,
    weekly: { remainingPercent: 6, isExpired: false, resetsAtMs: makeLocalTime(2026, 12, 20, 8, 0) }
  };
  const dWeekly = evaluatePrewarmDecision(tue0702, baseCfg, lowWeeklyQuota, {});
  assert.equal(dWeekly.shouldTrigger, false);
  assert.equal(dWeekly.reason, 'weekly_guard');

  // Adaptive re-arm after 14:28 reset (now 14:31)
  const expiredQuota = {
    found: true,
    accountId: 'codex',
    session: { resetsAtMs: makeLocalTime(2026, 12, 15, 14, 28), remainingPercent: 100, isExpired: true, observedAtMs: tue1431 },
    weekly: { remainingPercent: 66, isExpired: false }
  };
  const dAdaptive = evaluatePrewarmDecision(tue1431, baseCfg, expiredQuota, {});
  assert.equal(dAdaptive.shouldTrigger, true);
  assert.equal(dAdaptive.reason, 'adaptive_rearm');

  // Adaptive re-arm skips within 30 min of workEnd (19:40 vs 20:00)
  const lateExpiredQuota = {
    found: true,
    accountId: 'codex',
    session: { resetsAtMs: makeLocalTime(2026, 12, 15, 19, 30), remainingPercent: 100, isExpired: true, observedAtMs: tue1940 },
    weekly: { remainingPercent: 66, isExpired: false }
  };
  const dLate = evaluatePrewarmDecision(tue1940, baseCfg, lateExpiredQuota, {});
  assert.equal(dLate.shouldTrigger, false);

  // Cooldown guard after recent failed attempt
  const dCool = evaluatePrewarmDecision(tue0702, baseCfg, emptyQuota, { lastAttemptAtMs: tue0702 - 3 * 60 * 1000 });
  assert.equal(dCool.shouldTrigger, false);
  assert.equal(dCool.reason, 'cooldown');

  // After workEnd
  const dAfter = evaluatePrewarmDecision(tue2005, baseCfg, emptyQuota, {});
  assert.equal(dAfter.shouldTrigger, false);
  assert.equal(dAfter.reason, 'after_work');
});

test('buildMinimalCodexExecArgs, parseCodexExecJsonl and resolveCodexCliInvocation work as expected', () => {
  const args = buildMinimalCodexExecArgs('C:\\empty');
  assert.ok(args.includes('--ephemeral'));
  assert.ok(args.includes('--ignore-user-config'));
  assert.ok(args.includes('--ignore-rules'));
  assert.ok(args.includes('--skip-git-repo-check'));
  assert.ok(args.includes('model_reasoning_effort="low"'));
  assert.ok(args.includes('service_tier="default"'));
  assert.ok(args.includes('--json'));

  const sampleJsonl = [
    JSON.stringify({ type: 'thread.started', thread_id: 'abc' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '1' } }),
    JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: 120, cached_input_tokens: 80, output_tokens: 4 },
      rate_limits: { primary: { window_minutes: 300, resets_at: 1797316134 } }
    })
  ].join('\n');
  const parsed = parseCodexExecJsonl(sampleJsonl);
  assert.equal(parsed.inputTokens, 120);
  assert.equal(parsed.cachedInputTokens, 80);
  assert.equal(parsed.outputTokens, 4);
  assert.equal(parsed.totalTokens, 124);
  assert.equal(parsed.resetsAtMs, 1797316134 * 1000);
  assert.equal(parsed.lastAgentMessage, '1');
  assert.equal(parsed.errorMessage, '');

  const resolved = resolveCodexCliInvocation({
    platform: 'win32',
    env: { APPDATA: 'C:\\Users\\Test\\AppData\\Roaming', PATH: '' },
    existsSyncImpl: p => p.endsWith(join('npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'))
  });
  assert.equal(resolved.found, true);
  assert.equal(resolved.kind, 'node-script');
  assert.equal(resolved.command, process.execPath);
  assert.equal(resolved.prefixArgs.length, 1);
});

test('createCodexPrewarmManager targets only configured codex account, persists state, and prevents duplicate triggers', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 't3tools-prewarm-'));
  try {
    const paths = resolvePaths({
      home: tmp,
      appData: join(tmp, 'roaming'),
      localAppData: join(tmp, 'local'),
      t3Root: join(tmp, '.t3'),
      pluginDataDir: join(tmp, '.t3tools')
    });
    const settings = createSettingsStore(paths.pluginSettingsPath);
    let currentNow = makeLocalTime(2026, 12, 15, 7, 1);
    const probeCalls = [];

    const quotaAdapter = {
      readAllQuotas() {
        return {
          updatedAtMs: currentNow,
          groups: [
            {
              accountId: 'codex',
              driver: 'codex',
              windows: [
                { kind: 'weekly', windowDurationMins: 10080, remainingPercent: 72, isExpired: false, resetsAtMs: currentNow + 5 * 86400_000 }
              ]
            },
            {
              accountId: 'codex_codex',
              driver: 'codex',
              windows: [
                { kind: 'session', windowDurationMins: 300, remainingPercent: 50, isExpired: false, resetsAtMs: currentNow + 3 * 3600_000 }
              ]
            }
          ]
        };
      }
    };
    const t3State = {
      readProviderInstances() {
        return new Map([
          ['codex', { instanceId: 'codex', driver: 'codex', enabled: true, homePath: join(tmp, 'codex-main') }],
          ['codex_codex', { instanceId: 'codex_codex', driver: 'codex', enabled: true, homePath: join(tmp, 'codex-alt') }]
        ]);
      }
    };

    const mgr = createCodexPrewarmManager({
      paths,
      settings,
      quotaAdapter,
      t3State,
      nowFn: () => currentNow,
      resolveCliImpl: () => ({ found: true, command: process.execPath, prefixArgs: ['codex.js'], displayPath: 'codex.js', kind: 'node-script' }),
      runProbeImpl: async ({ codexHome, emptyDir }) => {
        probeCalls.push({ codexHome, emptyDir });
        return {
          ok: true,
          exitCode: 0,
          parsed: { inputTokens: 150, cachedInputTokens: 0, outputTokens: 2, totalTokens: 152, resetsAtMs: currentNow + 5 * 3600_000, errorMessage: '' }
        };
      }
    });

    // Disabled by default -> tick does nothing
    const r0 = await mgr.tick();
    assert.equal(r0.triggered, false);
    assert.equal(probeCalls.length, 0);

    // Enable -> triggers immediately since now is 07:01 on Tuesday and main codex has no active 5h window
    // (ignores codex_codex's active window!)
    settings.update({ codexPrewarm: { enabled: true } });
    const r1 = await mgr.tick();
    assert.equal(r1.ok, true);
    assert.equal(r1.triggered, true);
    assert.equal(probeCalls.length, 1);
    assert.equal(probeCalls[0].codexHome, join(tmp, 'codex-main'));

    // Next tick 10 minutes later is skipped because local estimated 5h window is active
    currentNow += 10 * 60 * 1000;
    const r2 = await mgr.tick();
    assert.equal(r2.triggered, false);
    assert.equal(r2.reason, 'active_window_local');
    assert.equal(probeCalls.length, 1);

    // Invalid time range rejected
    assert.throws(() => mgr.applyPatch({ workStart: '20:00', workEnd: '10:00' }), /下班时间必须晚于上班时间/);

    const st = mgr.getStatus();
    assert.equal(st.enabled, true);
    assert.equal(st.config.accountId, 'codex');
    assert.deepEqual(st.anchors, ['07:00', '12:05', '17:10']);
    assert.equal(st.history.length, 1);
    assert.equal(st.history[0].totalTokens, 152);
    assert.deepEqual(st.availableAccounts, ['codex', 'codex_codex']);

    await mgr.stop();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('daemon HTTP endpoints and settings UI expose Codex prewarm toggle and manual trigger', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 't3tools-prewarm-daemon-'));
  let daemon = null;
  try {
    const pathOverrides = {
      home: tmp,
      appData: join(tmp, 'roaming'),
      localAppData: join(tmp, 'local'),
      t3Root: join(tmp, '.t3'),
      pluginDataDir: join(tmp, '.t3tools')
    };
    mkdirSync(join(tmp, '.t3', 'userdata'), { recursive: true });
    mkdirSync(join(tmp, '.t3', 'caches'), { recursive: true });
    writeFileSync(join(tmp, '.t3', 'userdata', 'settings.json'), JSON.stringify({ providerInstances: {} }), 'utf8');
    writeFileSync(join(tmp, '.t3', 'caches', 'codex.json'), JSON.stringify({
      instanceId: 'codex',
      driver: 'codex',
      displayName: 'Codex',
      enabled: true,
      usageLimits: {
        checkedAt: '2026-12-15T03:00:00.000Z',
        windows: [
          { id: 'primary', kind: 'session', label: 'Session', usedPercent: 40, windowDurationMins: 300, resetsAt: '2026-12-15T15:30:00.000Z' },
          { id: 'secondary', kind: 'weekly', label: 'Weekly', usedPercent: 34, windowDurationMins: 10080, resetsAt: '2026-12-20T00:12:47.000Z' }
        ]
      }
    }), 'utf8');

    let probeCount = 0;
    daemon = await startDaemon({
      pathOverrides,
      portOverride: 0,
      enableCdp: false,
      enableRemoteUpdateCheck: false,
      enableAppUpdateCheck: false,
      codexPrewarmOptions: {
        nowFn: () => makeLocalTime(2026, 12, 15, 22, 0), // after work, so toggling on won't auto-fire
        resolveCliImpl: () => ({ found: true, command: process.execPath, prefixArgs: ['codex.js'], displayPath: 'codex.js', kind: 'node-script' }),
        runProbeImpl: async () => {
          probeCount++;
          return {
            ok: true,
            exitCode: 0,
            parsed: { inputTokens: 90, cachedInputTokens: 0, outputTokens: 1, totalTokens: 91, resetsAtMs: null, errorMessage: '' }
          };
        }
      }
    });

    const stRes = await fetch(`${daemon.url}/api/status`);
    assert.equal(stRes.status, 200);
    const stJson = await stRes.json();
    assert.equal(stJson.ok, true);
    assert.equal(stJson.data.codexPrewarm.enabled, false);
    assert.equal(stJson.data.codexPrewarm.config.accountId, 'codex');
    assert.equal(stJson.data.codexPrewarm.quota.found, true);
    assert.equal(stJson.data.codexPrewarm.quota.session.remainingPercent, 60);
    assert.equal(stJson.data.codexPrewarm.quota.weekly.remainingPercent, 66);
    assert.deepEqual(stJson.data.codexPrewarm.anchors, ['07:00', '12:05', '17:10']);

    // Enable via POST /api/codex/prewarm/apply
    const applyRes = await fetch(`${daemon.url}/api/codex/prewarm/apply`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-T3Tools-Token': daemon.authToken
      },
      body: JSON.stringify({ enabled: true, workStart: '10:00', workEnd: '20:00', burnDurationMinutes: 120 })
    });
    assert.equal(applyRes.status, 200);
    const applyJson = await applyRes.json();
    assert.equal(applyJson.ok, true);
    assert.equal(applyJson.data.enabled, true);
    assert.equal(probeCount, 0);

    // Manual trigger via POST /api/codex/prewarm/trigger
    const trigRes = await fetch(`${daemon.url}/api/codex/prewarm/trigger`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-T3Tools-Token': daemon.authToken
      },
      body: JSON.stringify({ force: true })
    });
    assert.equal(trigRes.status, 200);
    const trigJson = await trigRes.json();
    assert.equal(trigJson.ok, true);
    assert.equal(trigJson.data.triggered, true);
    assert.equal(trigJson.data.tokens.totalTokens, 91);
    assert.equal(probeCount, 1);

    // Verify UI rendering includes codex prewarm slot & switch
    const sharedSrc = readFileSync(new URL('../src/ui/shared-views.js', import.meta.url), 'utf8');
    const sandbox = { console, Date, Intl, Math, Number, String, Array, Object, Set, Map, JSON, RegExp, URL, Error, isFinite, isNaN, parseInt, parseFloat, encodeURIComponent, decodeURIComponent };
    vm.runInNewContext(`${sharedSrc}\nthis.__exports = { renderSettingsViewHtml };`, sandbox);
    const html = sandbox.__exports.renderSettingsViewHtml(
      { ...stJson.data, codexPrewarm: trigJson.data.status },
      null,
      { embedded: false, version: '0.1.23', section: 'general' }
    );
    assert.match(html, /id="settings-codex-prewarm-slot"/);
    assert.match(html, /data-codex-prewarm-setting="enabled"/);
    assert.match(html, /07:00/);
    assert.match(html, /12:05/);
    assert.match(html, /17:10/);
    assert.match(html, /trigger-codex-prewarm/);
  } finally {
    if (daemon) await daemon.stop('test-cleanup');
    rmSync(tmp, { recursive: true, force: true });
  }
});
