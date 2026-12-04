import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import {
  computeWindowForecast,
  attachQuotaForecasts,
  summarizePoolUsageForWindow
} from '../src/analytics/quota-forecast.mjs';
import { createTelemetryStore } from '../src/core/telemetry-store.mjs';
import { createAnalyticsEngine } from '../src/analytics/engine.mjs';
import { buildSanitizedRemoteLivePayload } from '../src/host/remote-bridge-protocol.mjs';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

function loadSharedViews() {
  const src = readFileSync(new URL('../src/ui/shared-views.js', import.meta.url), 'utf8');
  const ctx = { console, Math, Date, Number, String, Array, Object, Map, Set, Boolean, RegExp, JSON, Intl, isFinite, isNaN, parseFloat, parseInt };
  runInNewContext(src, ctx);
  return ctx;
}

test('computeWindowForecast computes surplus pace and Magpie-style implied total capacity', () => {
  const cycleStart = Date.parse('2026-12-01T06:00:00Z');
  const resetsAt = cycleStart + WEEK_MS;
  const now = cycleStart + 3 * DAY_MS; // 3 / 7 = 42.857% elapsed

  const fc = computeWindowForecast(
    {
      accountId: 'Ultra',
      driver: 'antigravity',
      poolKey: 'gemini',
      kind: 'weekly',
      windowDurationMins: 10080,
      usedPercent: 18.2,
      usedPercentExact: 18.225,
      remainingPercent: 81.8,
      resetsAtMs: resetsAt,
      observedAtMs: now - 60_000
    },
    {
      requests: 5000,
      pricedRequests: 5000,
      costUsd: 410.0625,
      totalTokens: 866_000_000,
      includesRemoteSync: true,
      maxBillingTsMs: now - 30_000
    },
    { now }
  );

  assert.equal(fc.paceStatus, 'surplus');
  assert.equal(fc.paceTone, 'success');
  assert.equal(fc.willExhaustBeforeReset, false);
  assert.equal(fc.depletesAtMs, null);
  assert.equal(fc.elapsedPercent, 42.9);
  assert.equal(fc.remainingTimePercent, 57.1);
  assert.equal(fc.projectedUsedPercent, 42.5);
  assert.equal(fc.projectedSurplusPercent, 57.5);
  assert.equal(fc.burnRatePerDayPct, 6.1);
  assert.equal(fc.safeDailyBudgetPct, 20.4);
  assert.equal(fc.paceRatio, 0.43);

  assert.equal(fc.capacityStatus, 'ok');
  assert.equal(fc.estimatedTotalCostUsd, 2250);
  assert.equal(fc.estimatedRemainingCostUsd, 1839.94);
  assert.equal(fc.estimatedCostPer1PctUsd, 22.5);
  assert.equal(fc.includesRemoteSync, true);
  assert.equal(fc.quotaObservationStale, false);
});

test('computeWindowForecast predicts early depletion date when pace exceeds 7-day budget', () => {
  const cycleStart = Date.parse('2026-12-01T00:00:00Z');
  const resetsAt = cycleStart + WEEK_MS;
  const now = cycleStart + 2 * DAY_MS; // 2 days elapsed

  const fc = computeWindowForecast(
    {
      accountId: 'pro-1',
      driver: 'antigravity',
      poolKey: 'gemini',
      kind: 'weekly',
      windowDurationMins: 10080,
      usedPercent: 50,
      usedPercentExact: 50,
      remainingPercent: 50,
      resetsAtMs: resetsAt,
      observedAtMs: now
    },
    {
      requests: 300,
      pricedRequests: 300,
      costUsd: 55,
      totalTokens: 120_000_000,
      includesRemoteSync: false,
      maxBillingTsMs: now
    },
    { now }
  );

  assert.equal(fc.paceStatus, 'will_exhaust');
  assert.equal(fc.paceTone, 'danger'); // 175% >= 120%
  assert.equal(fc.willExhaustBeforeReset, true);
  assert.equal(fc.projectedUsedPercent, 175);
  assert.equal(fc.projectedSurplusPercent, 0);
  assert.equal(fc.burnRatePerDayPct, 25);
  assert.equal(fc.timeToDepleteMs, 2 * DAY_MS);
  assert.equal(fc.depletesAtMs, now + 2 * DAY_MS);
  assert.equal(fc.earlyDepleteMs, 3 * DAY_MS);
  assert.equal(fc.capacityStatus, 'ok');
  assert.equal(fc.estimatedTotalCostUsd, 110);
  assert.equal(fc.estimatedRemainingCostUsd, 55);
});

test('computeWindowForecast enforces Magpie guardrails (5% sample floor, unpriced models, idle/expired, 5h skip)', () => {
  const cycleStart = Date.parse('2026-12-01T00:00:00Z');
  const resetsAt = cycleStart + WEEK_MS;
  const now = cycleStart + 2 * DAY_MS;

  // Non-weekly 5h window returns null
  assert.equal(
    computeWindowForecast({ kind: 'session', windowDurationMins: 300, usedPercent: 20, resetsAtMs: now + HOUR_MS }, null, { now }),
    null
  );

  // < 5% used refuses noisy capacity extrapolation while still forecasting pace (>= 1% & >= 30m)
  const lowSample = computeWindowForecast(
    { kind: 'weekly', windowDurationMins: 10080, usedPercent: 4.4, resetsAtMs: resetsAt, observedAtMs: now },
    { requests: 14, pricedRequests: 14, costUsd: 1.86, totalTokens: 1_830_000 },
    { now }
  );
  assert.equal(lowSample.paceStatus, 'surplus');
  assert.equal(lowSample.capacityStatus, 'low_sample');
  assert.equal(lowSample.estimatedTotalCostUsd, null);

  // Unpriced models preserve token capacity while leaving USD null
  const unpriced = computeWindowForecast(
    { kind: 'weekly', windowDurationMins: 10080, usedPercent: 10, resetsAtMs: resetsAt, observedAtMs: now },
    { requests: 50, pricedRequests: 0, costUsd: 0, totalTokens: 50_000_000 },
    { now }
  );
  assert.equal(unpriced.capacityStatus, 'unpriced');
  assert.equal(unpriced.estimatedTotalCostUsd, null);
  assert.equal(unpriced.estimatedTotalTokens, 500_000_000);

  // Stale observation detection when requests occur > 30m after snapshot
  const stale = computeWindowForecast(
    { kind: 'weekly', windowDurationMins: 10080, usedPercent: 10, resetsAtMs: resetsAt, observedAtMs: now - 2 * HOUR_MS },
    { requests: 20, pricedRequests: 20, costUsd: 20, totalTokens: 10_000_000, maxBillingTsMs: now },
    { now }
  );
  assert.equal(stale.quotaObservationStale, true);

  // Idle / unstarted window
  const idle = computeWindowForecast(
    { kind: 'weekly', windowDurationMins: 10080, usedPercent: 0, resetsAtMs: null, isIdleFull: true },
    null,
    { now }
  );
  assert.equal(idle.paceStatus, 'idle');
  assert.equal(idle.capacityStatus, 'idle');

  // Exhausted window still computes exact 100% total capacity
  const exhausted = computeWindowForecast(
    { kind: 'weekly', windowDurationMins: 10080, usedPercent: 100, resetsAtMs: resetsAt, observedAtMs: now },
    { requests: 800, pricedRequests: 800, costUsd: 120, totalTokens: 200_000_000 },
    { now }
  );
  assert.equal(exhausted.paceStatus, 'exhausted');
  assert.equal(exhausted.willExhaustBeforeReset, true);
  assert.equal(exhausted.estimatedTotalCostUsd, 120);
  assert.equal(exhausted.estimatedRemainingCostUsd, 0);
});

test('attachQuotaForecasts isolates pools and engine keeps account-wide spend under machine filter', () => {
  const store = createTelemetryStore(':memory:');
  try {
    const cycleStart = Date.parse('2026-12-01T06:00:00Z');
    const resetsAt = cycleStart + WEEK_MS;
    const now = cycleStart + 3 * DAY_MS;

    // Local Gemini request ($60) + Remote Gemini request ($40) + Local Claude 3P request ($30)
    store.replaceSourceRequests('src-local-1', 's1', [
      {
        id: 'r1',
        nativeSessionId: 'sess-local-1',
        providerDriver: 'antigravity',
        accountId: 'Ultra',
        modelId: 'gemini-4-neon',
        modelRaw: 'gemini-4-neon',
        timestampMs: cycleStart + DAY_MS,
        billingTsMs: cycleStart + DAY_MS,
        inputTokens: 10_000_000,
        cacheReadTokens: 90_000_000,
        cacheWriteTokens: 0,
        outputTokens: 1_000_000,
        thinkingTokens: 200_000,
        costUsd: 60,
        savedUsd: 200,
        status: 'ok'
      },
      {
        id: 'r2',
        nativeSessionId: 'sess-local-2',
        providerDriver: 'antigravity',
        accountId: 'Ultra',
        modelId: 'claude-sonnet-4',
        modelRaw: 'claude-sonnet-4',
        timestampMs: cycleStart + DAY_MS + 1000,
        billingTsMs: cycleStart + DAY_MS + 1000,
        inputTokens: 5_000_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 500_000,
        thinkingTokens: 0,
        costUsd: 30,
        savedUsd: 0,
        status: 'ok'
      }
    ]);
    store.replaceRemoteSourcesBatch([
      {
        sourceKey: 'remote:peer-1:2026-12',
        stamp: 's-remote',
        rows: [
          {
            id: 'r3',
            nativeSessionId: 'sess-remote-1',
            machineId: 'peer-1',
            machineLabel: 'Knight',
            isRemote: true,
            providerDriver: 'antigravity',
            accountId: 'Ultra',
            modelId: 'gemini-4-neon',
            modelRaw: 'gemini-4-neon',
            timestampMs: cycleStart + 2 * DAY_MS,
            billingTsMs: cycleStart + 2 * DAY_MS,
            inputTokens: 8_000_000,
            cacheReadTokens: 50_000_000,
            cacheWriteTokens: 0,
            outputTokens: 500_000,
            thinkingTokens: 100_000,
            costUsd: 40,
            savedUsd: 100,
            status: 'ok'
          }
        ]
      }
    ], { machineId: 'peer-1', machineLabel: 'Knight', platform: 'win32', appVersion: '0.1.20', requestCount: 1 });

    const makeQuotas = () => ({
      updatedAtMs: now,
      groups: [
        {
          accountId: 'Ultra',
          displayName: 'Ultra (20x)',
          shortName: 'Ultra',
          driver: 'antigravity',
          windows: [
            {
              accountId: 'Ultra',
              driver: 'antigravity',
              windowId: 'gemini-weekly',
              poolKey: 'gemini',
              poolLabel: 'Gemini',
              windowTag: '周额度 (7d)',
              label: 'Gemini Models · Weekly',
              kind: 'weekly',
              usedPercent: 10,
              usedPercentExact: 10,
              remainingPercent: 90,
              resetsAtMs: resetsAt,
              windowDurationMins: 10080,
              observedAtMs: now
            },
            {
              accountId: 'Ultra',
              driver: 'antigravity',
              windowId: '3p-weekly',
              poolKey: '3p',
              poolLabel: 'Claude & GPT',
              windowTag: '周额度 (7d)',
              label: 'Claude and GPT · Weekly',
              kind: 'weekly',
              usedPercent: 25,
              usedPercentExact: 25,
              remainingPercent: 75,
              resetsAtMs: resetsAt,
              windowDurationMins: 10080,
              observedAtMs: now
            }
          ]
        }
      ],
      flatWindows: []
    });

    const engine = createAnalyticsEngine({
      store,
      settings: { get: () => ({ defaultRangePreset: 'weeklyQuota', anomalyConfig: {}, alertConfig: {} }) },
      t3State: { readThreadExecution: () => null },
      antigravityAdapter: { sync: () => {}, readLiveContext: () => null },
      codexAdapter: { sync: () => {}, readLiveContext: () => null },
      quotaAdapter: { readAllQuotas: () => makeQuotas() }
    });

    // Even when dashboard is filtered to local machine only, quota capacity uses ALL machines ($60 + $40 = $100)
    const dash = engine.getDashboardData({ preset: 'weeklyQuota', machine: 'local' }, { now });
    const geminiWin = dash.quotas.groups[0].windows.find(w => w.windowId === 'gemini-weekly');
    const claudeWin = dash.quotas.groups[0].windows.find(w => w.windowId === '3p-weekly');

    assert.equal(geminiWin.forecast.spentCostUsd, 100);
    assert.equal(geminiWin.forecast.includesRemoteSync, true);
    assert.equal(geminiWin.forecast.estimatedTotalCostUsd, 1000);
    assert.equal(geminiWin.forecast.paceStatus, 'surplus');

    assert.equal(claudeWin.forecast.spentCostUsd, 30);
    assert.equal(claudeWin.forecast.includesRemoteSync, false);
    assert.equal(claudeWin.forecast.estimatedTotalCostUsd, 120);

    // Remote bridge sanitization forwards forecast fields and strips extraneous keys
    const bridged = buildSanitizedRemoteLivePayload(
      {
        updatedAtMs: now,
        thread: { threadId: 't-1', unresolved: false, accountId: 'Ultra', phase: 'idle', phaseLabel: '空闲', steps: [] },
        context: null,
        quotas: {
          updatedAtMs: now,
          groups: [
            {
              ...dash.quotas.groups[0],
              windows: [
                {
                  ...geminiWin,
                  forecast: { ...geminiWin.forecast, secretLeak: 'should-strip' }
                }
              ]
            }
          ]
        },
        threadErrors: []
      },
      { environmentId: 'env-1', machineLabel: 'Knight', requestedThreadId: 't-1' }
    );
    const bridgedFc = bridged.quotas.groups[0].windows[0].forecast;
    assert.equal(bridgedFc.estimatedTotalCostUsd, 1000);
    assert.equal(bridgedFc.paceStatus, 'surplus');
    assert.equal('secretLeak' in bridgedFc, false);
  } finally {
    store.close();
  }
});

test('shared-views renders pace marker, surplus/depletion copy, and estimated total budget across all quota views', () => {
  const ui = loadSharedViews();
  const cycleStart = Date.parse('2026-12-01T06:00:00Z');
  const resetsAt = cycleStart + WEEK_MS;
  const now = cycleStart + 3 * DAY_MS;

  const surplusWin = {
    accountId: 'Ultra',
    driver: 'antigravity',
    windowId: 'gemini-weekly',
    poolKey: 'gemini',
    poolLabel: 'Gemini',
    windowTag: '周额度 (7d)',
    label: 'Gemini Models · Weekly',
    kind: 'weekly',
    usedPercent: 20.3,
    usedPercentExact: 20.285,
    remainingPercent: 79.7,
    resetsAtMs: resetsAt,
    windowDurationMins: 10080,
    observedAtMs: now
  };
  surplusWin.forecast = computeWindowForecast(
    surplusWin,
    { requests: 5600, pricedRequests: 5600, costUsd: 434.36, totalTokens: 918_000_000, includesRemoteSync: true },
    { now }
  );

  const exhaustWin = {
    accountId: 'FastBurn',
    driver: 'codex',
    windowId: 'codex-weekly',
    poolKey: 'codex',
    poolLabel: 'Codex',
    windowTag: '周额度 (7d)',
    label: 'Codex · Weekly',
    kind: 'weekly',
    usedPercent: 60,
    usedPercentExact: 60,
    remainingPercent: 40,
    resetsAtMs: resetsAt,
    windowDurationMins: 10080,
    observedAtMs: now
  };
  exhaustWin.forecast = computeWindowForecast(
    exhaustWin,
    { requests: 400, pricedRequests: 400, costUsd: 90, totalTokens: 200_000_000 },
    { now }
  );

  const ultraGroup = {
    accountId: 'Ultra',
    displayName: 'Ultra (20x)',
    shortName: 'Ultra',
    driverLabel: '20x',
    driver: 'antigravity',
    health: 'healthy',
    minRemainingPercent: 79.7,
    checkedAtMs: now,
    windows: [surplusWin],
    pools: [{ poolKey: 'gemini', poolLabel: 'Gemini', minRemainingPercent: 79.7, windows: [surplusWin] }]
  };
  const fastGroup = {
    accountId: 'FastBurn',
    displayName: 'FastBurn',
    shortName: 'FastBurn',
    driverLabel: 'Codex',
    driver: 'codex',
    health: 'warning',
    minRemainingPercent: 40,
    checkedAtMs: now,
    windows: [exhaustWin],
    pools: [{ poolKey: 'codex', poolLabel: 'Codex', minRemainingPercent: 40, windows: [exhaustWin] }]
  };

  // 1. Account card
  const cardSurplusHtml = ui.renderAccountQuotaCardHtml(ultraGroup, { now, hideEmail: false, usage: { requests: 5600, totalTokens: 918_000_000, costUsd: 434.36 } });
  assert.match(cardSurplusHtml, /pt-win-pace-mark/);
  assert.match(cardSurplusHtml, /期末富余/);
  assert.match(cardSurplusHtml, /推算周总额 ≈ \$2,141/);

  const cardExhaustHtml = ui.renderAccountQuotaCardHtml(fastGroup, { now, hideEmail: false, usage: { requests: 400, totalTokens: 200_000_000, costUsd: 90 } });
  assert.match(cardExhaustHtml, /预计 .* 用完/);
  assert.match(cardExhaustHtml, /提前 /);
  assert.match(cardExhaustHtml, /推算周总额 ≈ \$150/);

  // 2. Matrix table
  const matrixHtml = ui.renderQuotaMatrixTableHtml([ultraGroup, fastGroup], { now, hideEmail: false, accountUsage: {} });
  assert.match(matrixHtml, /周预测 \/ 推算总额/);
  assert.match(matrixHtml, /期末余/);
  assert.match(matrixHtml, /总额 ≈\$2\.14k/);
  assert.match(matrixHtml, /预计 .* 用完/);

  // 3. Compact overview card stays clean without weekly forecast row or pace tick
  const ovHtml = ui.renderCompactOverviewQuotasHtml([ultraGroup], { preferredPool: 'gemini', now, unresolved: false, activeAccountId: 'Ultra' });
  assert.equal(ovHtml.includes('pt-ov-pace-mark'), false);
  assert.equal(ovHtml.includes('pt-ov-forecast'), false);
  assert.equal(ovHtml.includes('期末余'), false);
  assert.equal(ovHtml.includes('总额 ≈'), false);
});
