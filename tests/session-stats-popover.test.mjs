import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  attributeSessionCacheDrop,
  calibrateSessionCacheWindow,
  mergeDurationIntervals,
  summarizeSessionStats
} from '../src/analytics/usage-metrics.mjs';
import { createT3StateAdapter } from '../src/adapters/t3-state.mjs';
import { buildSanitizedRemoteLivePayload } from '../src/host/remote-bridge-protocol.mjs';
import { buildClientBundle } from '../src/ui/bundle.mjs';

const sharedViewsSrc = readFileSync(new URL('../src/ui/shared-views.js', import.meta.url), 'utf8');
const uiHelpers = new Function(
  `${sharedViewsSrc}\nreturn { fmtSessionTokens, fmtDurationZh, renderSessionSpeedSparklineHtml, renderSessionStatsPopoverHtml, renderCachePopoverHtml, renderTtftSparklineHtml, renderTtftPopoverHtml, renderContextSparklineHtml, renderContextPopoverHtml, renderComposerBarHtml };`
)();

test('mergeDurationIntervals merges overlapping tool intervals and ignores invalid spans', () => {
  const merged = mergeDurationIntervals([
    [1000, 5000],   // 4000ms
    [3000, 8000],   // overlaps -> [1000, 8000] = 7000ms
    [10000, 12500], // separate -> +2500ms = 9500ms
    [20000, 15000], // invalid reversed
    [0, 30 * 60 * 60 * 1000] // >24h ignored
  ]);
  assert.equal(merged, 9500);
  assert.equal(mergeDurationIntervals([]), null);
});

test('summarizeSessionStats aggregates tokens, cost, avg/peak/latest TPS, 14-point series, cache hit, and timings', () => {
  const baseTs = 1796000000000;
  const rows = [];
  for (let i = 0; i < 16; i += 1) {
    // Decode speed varies from 100 tok/s up to 250 tok/s
    const speed = 100 + i * 10;
    const outputTokens = speed * 2; // 2000ms streamingMs -> exact `speed` tok/s
    rows.push({
      status: 'success',
      modelId: 'gemini-4-neon',
      timestampMs: baseTs + i * 10_000,
      inputTokens: 1000,
      cacheReadTokens: 19000,
      cacheWriteTokens: 0,
      outputTokens,
      thinkingTokens: 50,
      costUsd: 0.25,
      ttftMs: 1500,
      streamingMs: 2000,
      durationMs: 3500
    });
  }
  // Add an error row and an anomalous timing row that must not corrupt peak speed
  rows.push({
    status: 'error',
    modelId: 'gemini-4-neon',
    timestampMs: baseTs + 160_000,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    ttftMs: null,
    streamingMs: null,
    durationMs: null
  });
  rows.push({
    status: 'success',
    modelId: 'gemini-4-neon',
    timestampMs: baseTs + 170_000,
    inputTokens: 1000,
    cacheReadTokens: 19000,
    cacheWriteTokens: 0,
    outputTokens: 9000,
    costUsd: 0.1,
    ttftMs: 500,
    streamingMs: 100, // 90000 tok/s -> implausible, excluded from speed stats
    durationMs: 600
  });

  const stats = summarizeSessionStats(rows, {
    turnCount: 5,
    stepCount: 234,
    toolCount: 42,
    toolTimeMs: 301_000
  });

  assert.equal(stats.turnCount, 5);
  assert.equal(stats.stepCount, 234);
  assert.equal(stats.toolCount, 42);
  assert.equal(stats.toolTimeMs, 301_000);
  assert.equal(stats.requestCount, 18);
  assert.equal(stats.errorCount, 1);
  assert.equal(stats.thinkingTokens, 800);
  assert.equal(stats.costUsd, 4.1);
  assert.equal(stats.cacheHitPercent, 95);
  assert.equal(stats.peakTps, 250);
  assert.equal(stats.latestTps, 250);
  assert.equal(stats.avgTps, 175);
  assert.equal(stats.speedSeries.length, 14);
  assert.equal(stats.speedSeries[0].idx, 3);
  assert.equal(stats.speedSeries[0].tps, 120);
  assert.equal(stats.speedSeries[13].idx, 16);
  assert.equal(stats.speedSeries[13].tps, 250);
  assert.equal(stats.recentAvgTps, 185);
  assert.equal(stats.modelTimeMs, 16 * 3500 + 600);
  assert.equal(stats.avgTtftMs, Math.round((16 * 1500 + 500) / 17));
});

test('t3-state readThreadExecution aggregates multi-run turnCount, stepCount, toolCount, and merged toolTimeMs', () => {
  const dir = mkdtempSync(join(tmpdir(), 't3tools-ss-'));
  try {
    const dbPath = join(dir, 'statev2.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, default_provider TEXT, provider_instance_id TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT);
      CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, provider TEXT, provider_instance_id TEXT, provider_thread_id TEXT, status TEXT, requested_at TEXT, completed_at TEXT, payload_json TEXT);
      CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, ordinal INTEGER, type TEXT, status TEXT, updated_at TEXT, payload_json TEXT);
    `);
    db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?,?,?,?,?,?,?)')
      .run('th-1', 'Test Thread', 'antigravity', 'antigravity', '2026-12-02T10:00:00.000Z', null, null);
    db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run('run-1', 'th-1', 1, 'antigravity', 'antigravity', '', 'completed', '2026-12-02T10:00:00.000Z', '2026-12-02T10:01:00.000Z', '{}');
    db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run('run-2', 'th-1', 2, 'antigravity', 'antigravity', '', 'completed', '2026-12-02T10:02:00.000Z', '2026-12-02T10:03:00.000Z', '{}');
    db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run('run-3', 'th-1', 3, 'antigravity', 'antigravity', '', 'queued', '2026-12-02T10:03:05.000Z', null, '{}');

    // Run 1: 1 user_message (excluded), 1 reasoning, 2 overlapping tool calls [0s..5s] & [2s..8s] -> merged 8s
    db.prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?,?,?,?,?,?)')
      .run('i-1', 'th-1', 'run-1', 1, 'user_message', 'completed', '2026-12-02T10:00:00.000Z', '{}');
    db.prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?,?,?,?,?,?)')
      .run('i-2', 'th-1', 'run-1', 2, 'reasoning', 'completed', '2026-12-02T10:00:01.000Z', '{}');
    db.prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?,?,?,?,?,?)')
      .run('i-3', 'th-1', 'run-1', 3, 'command_execution', 'completed', '2026-12-02T10:00:05.000Z', JSON.stringify({ startedAt: '2026-12-02T10:00:00.000Z', completedAt: '2026-12-02T10:00:05.000Z' }));
    db.prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?,?,?,?,?,?)')
      .run('i-4', 'th-1', 'run-1', 4, 'file_search', 'completed', '2026-12-02T10:00:08.000Z', JSON.stringify({ startedAt: '2026-12-02T10:00:02.000Z', completedAt: '2026-12-02T10:00:08.000Z' }));
    // Run 2: 1 tool call [10s..14s] (+4s -> total 12s) + 1 assistant_message
    db.prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?,?,?,?,?,?)')
      .run('i-5', 'th-1', 'run-2', 1, 'file_change', 'completed', '2026-12-02T10:02:14.000Z', JSON.stringify({ startedAt: '2026-12-02T10:02:10.000Z', completedAt: '2026-12-02T10:02:14.000Z' }));
    db.prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?,?,?,?,?,?)')
      .run('i-6', 'th-1', 'run-2', 2, 'assistant_message', 'completed', '2026-12-02T10:02:20.000Z', '{}');
    db.close();

    const adapter = createT3StateAdapter({ stateDbPath: dbPath, settingsPath: join(dir, 'settings.json') });
    try {
      const exec = adapter.readThreadExecution('th-1', Date.parse('2026-12-02T10:04:00.000Z'), { allowFallback: false });
      assert.equal(exec.unresolved, false);
      assert.equal(exec.threadStats.turnCount, 2); // queued run-3 excluded
      assert.equal(exec.threadStats.stepCount, 5); // i-2..i-6 (excludes user_message i-1)
      assert.equal(exec.threadStats.toolCount, 3); // i-3, i-4, i-5
      assert.equal(exec.threadStats.toolTimeMs, 12_000);
    } finally {
      adapter.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('remote bridge protocol sanitizes sessionStats and threadStats while capping speedSeries to 14 points', () => {
  const speedSeries = Array.from({ length: 20 }, (_, i) => ({
    idx: i + 1,
    tps: 100 + i,
    model: 'gemini-4-neon',
    timestampMs: 1796000000000 + i * 1000,
    secretField: 'must-strip'
  }));
  const payload = buildSanitizedRemoteLivePayload({
    updatedAtMs: 1796000100000,
    thread: {
      unresolved: false,
      threadId: 'th-remote-1',
      title: 'Remote Session',
      accountId: 'antigravity',
      selectedModel: 'gemini-4-neon',
      phase: 'completed',
      phaseLabel: '已完成',
      queuedRuns: 0,
      totalSteps: 10,
      threadStats: { turnCount: 5, stepCount: 234, toolCount: 20, toolTimeMs: 301000, secret: 'x' },
      steps: []
    },
    context: {
      accountId: 'antigravity',
      providerDriver: 'antigravity',
      modelId: 'gemini-4-neon',
      tps: 186.3,
      sessionStats: {
        turnCount: 5,
        stepCount: 234,
        requestCount: 20,
        errorCount: 0,
        toolCount: 20,
        totalTokens: 15_700_000,
        inputTokens: 700_000,
        cacheReadTokens: 14_800_000,
        cacheWriteTokens: 0,
        outputTokens: 200_000,
        thinkingTokens: 50_000,
        costUsd: 6.17,
        avgTps: 163.1,
        peakTps: 191.2,
        latestTps: 186.3,
        recentAvgTps: 159.5,
        cacheHitPercent: 95.4,
        latestCacheHitPercent: 96.2,
        modelTimeMs: 1_959_000,
        toolTimeMs: 301_000,
        avgTtftMs: 17_000,
        speedSeries,
        privateNote: 'must-strip'
      }
    },
    quotas: { updatedAtMs: 1796000100000, groups: [] },
    threadErrors: []
  }, {
    environmentId: 'env-remote-1',
    machineLabel: 'Workstation',
    requestedThreadId: 'th-remote-1'
  });

  assert.equal(payload.thread.threadStats.turnCount, 5);
  assert.equal(payload.thread.threadStats.secret, undefined);
  assert.equal(payload.context.sessionStats.avgTps, 163.1);
  assert.equal(payload.context.sessionStats.costUsd, 6.17);
  assert.equal(payload.context.sessionStats.privateNote, undefined);
  assert.equal(payload.context.sessionStats.speedSeries.length, 14);
  assert.equal(payload.context.sessionStats.speedSeries[0].idx, 7);
  assert.equal(payload.context.sessionStats.speedSeries[0].secretField, undefined);
});

test('renderSessionStatsPopoverHtml renders all session telemetry rows, sparkline, Chinese durations, and collapsible details', () => {
  assert.equal(uiHelpers.fmtSessionTokens(15_700_000), '15.7M');
  assert.equal(uiHelpers.fmtDurationZh(1_959_000), '32分39秒');
  assert.equal(uiHelpers.fmtDurationZh(301_000), '5分1秒');
  assert.equal(uiHelpers.fmtDurationZh(17_000), '17秒');
  assert.equal(uiHelpers.fmtDurationZh(1460), '1.5秒');
  assert.equal(uiHelpers.fmtDurationZh(420), '420ms');

  const live = {
    thread: { unresolved: false },
    context: {
      decodeSpeed: 186.3,
      ttftMs: 17_000,
      cacheHitPercent: 95.4,
      usedPercent: 89.7,
      sessionStats: {
        turnCount: 5,
        stepCount: 234,
        requestCount: 14,
        errorCount: 1,
        toolCount: 38,
        totalTokens: 15_700_000,
        inputTokens: 700_000,
        cacheReadTokens: 14_800_000,
        cacheWriteTokens: 0,
        outputTokens: 200_000,
        thinkingTokens: 45_000,
        costUsd: 6.17,
        avgTps: 163.1,
        peakTps: 191.2,
        latestTps: 186.3,
        recentAvgTps: 159.5,
        speedSeries: Array.from({ length: 14 }, (_, i) => ({
          idx: i + 1,
          tps: 145 + (i % 4) * 12,
          model: 'gemini-4-neon',
          timestampMs: 1796000000000 + i * 5000
        })),
        cacheHitPercent: 95.4,
        latestCacheHitPercent: 96.1,
        modelTimeMs: 1_959_000,
        toolTimeMs: 301_000,
        avgTtftMs: 17_000
      }
    }
  };

  const collapsedHtml = uiHelpers.renderSessionStatsPopoverHtml(live, { moreExpanded: false });
  const collapsedHtmlRepeat = uiHelpers.renderSessionStatsPopoverHtml(live, { moreExpanded: false });
  assert.equal(collapsedHtmlRepeat, collapsedHtml, 'repeated renders with identical live data must produce deterministic HTML to prevent popover animation jitter');
  assert.ok(collapsedHtml.includes('会话统计'));
  assert.ok(collapsedHtml.includes('轮次 / 步数'));
  assert.ok(collapsedHtml.includes('5 / 234'));
  assert.ok(collapsedHtml.includes('15.7M'));
  assert.ok(collapsedHtml.includes('$6.17'));
  assert.ok(collapsedHtml.includes('163.1 tok/s'));
  assert.ok(collapsedHtml.includes('191.2 tok/s'));
  assert.ok(collapsedHtml.includes('186.3 tok/s'));
  assert.ok(collapsedHtml.includes('近期吞吐趋势'));
  assert.ok(collapsedHtml.includes('近 14 次 均值 159.5 tok/s'));
  assert.ok(collapsedHtml.includes('data-pt-spark-svg="1"'));
  assert.ok(collapsedHtml.includes('95.4%'));
  assert.ok(collapsedHtml.includes('更多统计'));
  assert.ok(collapsedHtml.includes('aria-expanded="false"'));
  assert.ok(collapsedHtml.includes('class="pt-ss-more-list" hidden'));
  assert.ok(collapsedHtml.includes('32分39秒'));
  assert.ok(collapsedHtml.includes('5分1秒'));
  assert.ok(collapsedHtml.includes('17秒'));

  const expandedHtml = uiHelpers.renderSessionStatsPopoverHtml(live, { moreExpanded: true });
  assert.ok(expandedHtml.includes('aria-expanded="true"'));
  assert.ok(expandedHtml.includes('class="pt-ss-more-list">'));
  assert.ok(expandedHtml.includes('思考 Token'));
  assert.ok(expandedHtml.includes('45.0k'));
  assert.ok(expandedHtml.includes('工具调用'));
  assert.ok(expandedHtml.includes('>38<'));

  // Composer bar exposes clickable speed button with toggle-session-stats action and open state
  const openBarHtml = uiHelpers.renderComposerBarHtml(live, { inline: true, statsOpen: true });
  assert.ok(openBarHtml.includes('data-pt-action="toggle-session-stats"'));
  assert.ok(openBarHtml.includes('data-open="true"'));
  assert.ok(openBarHtml.includes('aria-expanded="true"'));

  // Empty session renders clean placeholder without sparkline
  const emptyHtml = uiHelpers.renderSessionStatsPopoverHtml({ thread: { unresolved: false }, context: null });
  assert.ok(emptyHtml.includes('当前会话暂无请求统计'));
  assert.equal(emptyHtml.includes('data-pt-spark-svg="1"'), false);

  // Bundled injected client remains syntactically valid and wires session stats & cache popover controls
  const bundleCode = buildClientBundle({ version: '0.1.16', transport: 'cdp' });
  assert.doesNotThrow(() => new Function(bundleCode));
  assert.ok(bundleCode.includes('toggleSessionStatsPopover'));
  assert.ok(bundleCode.includes('toggle-cache-popover'));
  assert.ok(bundleCode.includes('renderCachePopoverHtml'));
  assert.ok(bundleCode.includes('tickCachePopoverCountdown'));
  assert.ok(bundleCode.includes('t3tools-session-stats'));
});

test('calibrateSessionCacheWindow promotes/tightens TTL empirically and attributeSessionCacheDrop identifies all causes', () => {
  const t0 = 1796000000000;
  // Warm survival across 6 minutes promotes window from 5m (300s) -> 8m (480s)
  const learned = calibrateSessionCacheWindow([
    { status: 'success', modelId: 'gemini-4-neon', timestampMs: t0, inputTokens: 2000, cacheReadTokens: 18000, cacheWriteTokens: 0 },
    { status: 'success', modelId: 'gemini-4-neon', timestampMs: t0 + 360_000, inputTokens: 1500, cacheReadTokens: 18500, cacheWriteTokens: 0 }
  ]);
  assert.equal(learned.source, 'learned');
  assert.equal(learned.windowMs, 480_000);
  assert.equal(learned.samples, 1);

  // Drop attribution: short-interval same-model drop -> prefix_changed
  const prefixDrop = attributeSessionCacheDrop([
    { status: 'success', modelId: 'gemini-4-neon', accountId: 'a1', timestampMs: t0, inputTokens: 1000, cacheReadTokens: 19000 },
    { status: 'success', modelId: 'gemini-4-neon', accountId: 'a1', timestampMs: t0 + 45_000, inputTokens: 20000, cacheReadTokens: 0 }
  ], { windowMs: 300_000 });
  assert.equal(prefixDrop?.cause, 'prefix_changed');
  assert.equal(prefixDrop?.prevHit, 95);
  assert.equal(prefixDrop?.curHit, 0);

  // Model switch drop -> model_switch
  const modelDrop = attributeSessionCacheDrop([
    { status: 'success', modelId: 'gemini-4-neon', accountId: 'a1', timestampMs: t0, inputTokens: 1000, cacheReadTokens: 19000 },
    { status: 'success', modelId: 'claude-sonnet-4-6', accountId: 'a1', timestampMs: t0 + 30_000, inputTokens: 20000, cacheReadTokens: 0 }
  ], { windowMs: 300_000 });
  assert.equal(modelDrop?.cause, 'model_switch');

  // Idle gap past TTL -> ttl_expired
  const ttlDrop = attributeSessionCacheDrop([
    { status: 'success', modelId: 'gemini-4-neon', accountId: 'a1', timestampMs: t0, inputTokens: 1000, cacheReadTokens: 19000 },
    { status: 'success', modelId: 'gemini-4-neon', accountId: 'a1', timestampMs: t0 + 400_000, inputTokens: 20000, cacheReadTokens: 0 }
  ], { windowMs: 300_000 });
  assert.equal(ttlDrop?.cause, 'ttl_expired');

  // Compaction drop -> compacted
  const compactDrop = attributeSessionCacheDrop([
    { status: 'success', modelId: 'gemini-4-neon', accountId: 'a1', timestampMs: t0, inputTokens: 1000, cacheReadTokens: 19000 },
    { status: 'success', modelId: 'gemini-4-neon', accountId: 'a1', timestampMs: t0 + 20_000, inputTokens: 10000, cacheReadTokens: 0, compactionBefore: true }
  ], { windowMs: 300_000 });
  assert.equal(compactDrop?.cause, 'compacted');
});

test('renderCachePopoverHtml renders warmth header, countdown, TTL calibration, saved cost, sparkline, and drop attribution deterministically', () => {
  const now = 1796000100000;
  const live = {
    updatedAtMs: now,
    thread: { unresolved: false },
    context: {
      cacheHitPercent: 95.4,
      cacheReadTokens: 148_200,
      inputTokens: 7_100,
      lastRequestAtMs: now - 30_000,
      cacheWindowMs: 480_000,
      sessionStats: {
        cacheHitPercent: 92.8,
        latestCacheHitPercent: 95.4,
        cacheReadTokens: 14_800_000,
        cacheWriteTokens: 120_000,
        savedUsd: 12.4,
        cacheWindowMs: 480_000,
        cacheTtlSource: 'learned',
        cacheTtlSamples: 4,
        cacheAnomalyCount: 1,
        cacheSeries: Array.from({ length: 6 }, (_, i) => ({
          idx: i + 1,
          hitPercent: 85 + i * 2,
          cacheReadTokens: 100_000 + i * 10_000,
          totalInputTokens: 120_000 + i * 10_000,
          model: 'gemini-4-neon',
          timestampMs: now - (6 - i) * 15_000
        })),
        cacheDropAttribution: {
          cause: 'prefix_changed',
          gapMs: 45_000,
          prevHit: 95.0,
          curHit: 12.5,
          prevModel: 'gemini-4-neon',
          curModel: 'gemini-4-neon'
        }
      }
    }
  };

  const html = uiHelpers.renderCachePopoverHtml(live);
  assert.ok(html.includes('隐式缓存热度'));
  assert.ok(html.includes('热缓存 (95.4%)'));
  assert.ok(html.includes('07:30'));
  assert.ok(html.includes('观察窗口 8分钟（实测校准）'));
  assert.ok(html.includes('已校准 4 次'));
  assert.ok(html.includes('14.8M'));
  assert.ok(html.includes('$12.40'));
  assert.ok(html.includes('1 次'));
  assert.ok(html.includes('近期命中趋势'));
  assert.ok(html.includes('data-pt-spark-unit="%"'));
  assert.ok(html.includes('短间隔缓存骤降'));

  // staticClock mode produces identical HTML even when live.updatedAtMs advances on idle polls (anti-jitter)
  const static1 = uiHelpers.renderCachePopoverHtml(live, { staticClock: true });
  const static2 = uiHelpers.renderCachePopoverHtml({ ...live, updatedAtMs: now + 5000 }, { staticClock: true });
  assert.equal(static2, static1);

  // Composer bar marks cache item as interactive and reflects openPopover: 'cache'
  const cacheOpenBar = uiHelpers.renderComposerBarHtml(live, { inline: true, openPopover: 'cache' });
  assert.ok(cacheOpenBar.includes('data-usage="cache" data-pt-action="toggle-cache-popover" data-open="true"'));
  assert.ok(cacheOpenBar.includes('data-usage="speed" data-live="false" data-pt-action="toggle-session-stats" data-open="false"'));

  // Remote bridge preserves cacheSeries and cacheDropAttribution while stripping extra fields
  const remotePayload = buildSanitizedRemoteLivePayload({
    updatedAtMs: now,
    thread: {
      unresolved: false,
      threadId: 'th-cache-1',
      title: 'Cache Session',
      accountId: 'antigravity',
      selectedModel: 'gemini-4-neon',
      phase: 'completed',
      phaseLabel: '已完成',
      queuedRuns: 0,
      totalSteps: 2,
      steps: []
    },
    context: {
      accountId: 'antigravity',
      providerDriver: 'antigravity',
      modelId: 'gemini-4-neon',
      lastRequestAtMs: now - 30_000,
      cacheWindowMs: 480_000,
      sessionStats: {
        ...live.context.sessionStats,
        cacheDropAttribution: { ...live.context.sessionStats.cacheDropAttribution, secret: 'drop-me' }
      }
    },
    quotas: { updatedAtMs: now, groups: [] },
    threadErrors: []
  }, {
    environmentId: 'env-remote-2',
    machineLabel: 'RemotePC',
    requestedThreadId: 'th-cache-1'
  });
  assert.equal(remotePayload.context.sessionStats.cacheTtlSource, 'learned');
  assert.equal(remotePayload.context.sessionStats.savedUsd, 12.4);
  assert.equal(remotePayload.context.sessionStats.cacheSeries.length, 6);
  assert.equal(remotePayload.context.sessionStats.cacheDropAttribution.cause, 'prefix_changed');
  assert.equal(remotePayload.context.sessionStats.cacheDropAttribution.secret, undefined);
});

test('summarizeSessionStats computes TTFT quantiles, warm/cold split, retries, context growth, and compaction recovery', () => {
  const baseTs = 1796000000000;
  const rows = [
    // Cold start #1: 3000ms TTFT, 2000ms streaming, 20k context
    {
      status: 'success',
      modelId: 'gemini-4-neon',
      timestampMs: baseTs,
      inputTokens: 20_000,
      cacheReadTokens: 0,
      outputTokens: 500,
      contextUsedTokens: 20_000,
      contextMaxTokens: 200_000,
      ttftMs: 3000,
      streamingMs: 2000,
      durationMs: 5000,
      retries: 1,
      retryDelayMs: 4200
    },
    // Warm #2: 1000ms TTFT, 3000ms streaming, 50k context
    {
      status: 'success',
      modelId: 'gemini-4-neon',
      timestampMs: baseTs + 10_000,
      inputTokens: 5_000,
      cacheReadTokens: 45_000,
      outputTokens: 600,
      contextUsedTokens: 50_000,
      contextMaxTokens: 200_000,
      ttftMs: 1000,
      streamingMs: 3000,
      durationMs: 4000
    },
    // Warm #3: 1200ms TTFT, 2800ms streaming, 120k context
    {
      status: 'success',
      modelId: 'gemini-4-neon',
      timestampMs: baseTs + 20_000,
      inputTokens: 10_000,
      cacheReadTokens: 110_000,
      outputTokens: 700,
      contextUsedTokens: 120_000,
      contextMaxTokens: 200_000,
      ttftMs: 1200,
      streamingMs: 2800,
      durationMs: 4000
    },
    // Post-compaction #4: cold cache 4000ms TTFT, context drops 120k -> 35k (freed 85k)
    {
      status: 'success',
      modelId: 'gemini-4-neon',
      timestampMs: baseTs + 30_000,
      inputTokens: 35_000,
      cacheReadTokens: 0,
      outputTokens: 400,
      contextUsedTokens: 35_000,
      contextMaxTokens: 200_000,
      ttftMs: 4000,
      streamingMs: 2000,
      durationMs: 6000,
      compactionBefore: true
    },
    // Warm #5: 800ms TTFT, context grows 35k -> 47k (+12k)
    {
      status: 'success',
      modelId: 'gemini-4-neon',
      timestampMs: baseTs + 40_000,
      inputTokens: 4_000,
      cacheReadTokens: 43_000,
      outputTokens: 500,
      contextUsedTokens: 47_000,
      contextMaxTokens: 200_000,
      ttftMs: 800,
      streamingMs: 3200,
      durationMs: 4000
    }
  ];

  const stats = summarizeSessionStats(rows);
  assert.equal(stats.ttftSamples, 5);
  assert.equal(stats.latestTtftMs, 800);
  assert.equal(stats.minTtftMs, 800);
  assert.equal(stats.maxTtftMs, 4000);
  assert.equal(stats.p50TtftMs, 1200);
  assert.equal(stats.p95TtftMs, 4000);
  assert.equal(stats.avgTtftMs, 2000);
  assert.equal(stats.warmTtftCount, 3);
  assert.equal(stats.warmAvgTtftMs, 1000);
  assert.equal(stats.coldTtftCount, 2);
  assert.equal(stats.coldAvgTtftMs, 3500);
  assert.equal(stats.ttftTimeMs, 10_000);
  assert.equal(stats.streamingTimeMs, 13_000);
  assert.equal(stats.ttftSharePercent, Number(((10_000 / 23_000) * 100).toFixed(1)));
  assert.equal(stats.retryCount, 1);
  assert.equal(stats.retryDelayMs, 4200);
  assert.equal(stats.ttftSeries.length, 5);
  assert.equal(stats.ttftSeries[0].retries, 1);

  assert.equal(stats.compactionCount, 1);
  assert.equal(stats.peakContextTokens, 120_000);
  assert.equal(stats.latestContextTokens, 47_000);
  assert.equal(stats.lastStepContextDelta, 12_000);
  assert.equal(stats.avgContextGrowthPerStep, 12_000);
  assert.deepEqual(stats.lastCompaction, {
    idx: 4,
    beforeTokens: 120_000,
    afterTokens: 35_000,
    freedTokens: 85_000,
    timestampMs: baseTs + 30_000
  });
  assert.equal(stats.contextSeries.length, 5);
  assert.equal(stats.contextSeries[3].compactionBefore, true);

  // Codex-like rows without ttftMs still produce durationSeries fallback stats
  const codexStats = summarizeSessionStats([
    { status: 'success', modelId: 'gpt-6.2-astra', timestampMs: baseTs, inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 200, durationMs: 3200, ttftMs: null, streamingMs: null },
    { status: 'success', modelId: 'gpt-6.2-astra', timestampMs: baseTs + 5000, inputTokens: 1500, cacheReadTokens: 10500, outputTokens: 300, durationMs: 5400, ttftMs: null, streamingMs: null }
  ]);
  assert.equal(codexStats.avgTtftMs, null);
  assert.equal(codexStats.ttftSeries.length, 0);
  assert.equal(codexStats.avgDurationMs, 4300);
  assert.equal(codexStats.latestDurationMs, 5400);
  assert.equal(codexStats.maxDurationMs, 5400);
  assert.equal(codexStats.durationSeries.length, 2);
});

test('renderTtftPopoverHtml and renderContextPopoverHtml render rich details, Codex fallbacks, composer triggers, and remote bridge sanitization', () => {
  const now = 1796000200000;
  const agyLive = {
    updatedAtMs: now,
    thread: { unresolved: false },
    context: {
      providerDriver: 'antigravity',
      accountId: 'antigravity',
      modelId: 'gemini-4-neon',
      ttftMs: 1450,
      ttftSamples: 5,
      usedTokens: 185_000,
      maxTokens: 1_000_000,
      usedPercent: 18.5,
      compactions: 1,
      categories: [
        {
          label: 'System Prompt',
          tokens: 45_000,
          percent: 4.5,
          children: [
            { label: 'identity', tokens: 30_000, percent: 3.0 },
            { label: 'read_file', tokens: 15_000, percent: 1.5 }
          ]
        },
        {
          label: 'Chat Messages',
          tokens: 140_000,
          percent: 14.0,
          children: [
            { label: '0: USER_INPUT', tokens: 20_000, percent: 2.0 },
            { label: '1: PLANNER_RESPONSE', tokens: 120_000, percent: 12.0 }
          ]
        }
      ],
      sessionStats: {
        avgTtftMs: 2000,
        latestTtftMs: 800,
        minTtftMs: 800,
        maxTtftMs: 4000,
        p50TtftMs: 1200,
        p95TtftMs: 4000,
        ttftSamples: 5,
        recentAvgTtftMs: 2000,
        warmAvgTtftMs: 1000,
        warmTtftCount: 3,
        coldAvgTtftMs: 3500,
        coldTtftCount: 2,
        ttftSharePercent: 43.5,
        ttftTimeMs: 10_000,
        streamingTimeMs: 13_000,
        retryCount: 1,
        retryDelayMs: 4200,
        ttftSeries: Array.from({ length: 6 }, (_, i) => ({
          idx: i + 1,
          ttftMs: 900 + i * 300,
          streamingMs: 2000,
          cacheHitPercent: i === 0 ? 10 : 92,
          retries: i === 0 ? 1 : 0,
          model: 'gemini-4-neon',
          timestampMs: now - (6 - i) * 10_000
        })),
        compactionCount: 1,
        peakContextTokens: 320_000,
        latestContextTokens: 185_000,
        lastStepContextDelta: 15_000,
        avgContextGrowthPerStep: 20_000,
        lastCompaction: {
          idx: 4,
          beforeTokens: 320_000,
          afterTokens: 120_000,
          freedTokens: 200_000,
          timestampMs: now - 30_000
        },
        contextSeries: [
          { idx: 1, usedTokens: 140_000, usedPercent: 14.0, compactionBefore: false, model: 'gemini-4-neon', timestampMs: now - 50_000 },
          { idx: 2, usedTokens: 220_000, usedPercent: 22.0, compactionBefore: false, model: 'gemini-4-neon', timestampMs: now - 40_000 },
          { idx: 3, usedTokens: 320_000, usedPercent: 32.0, compactionBefore: false, model: 'gemini-4-neon', timestampMs: now - 35_000 },
          { idx: 4, usedTokens: 120_000, usedPercent: 12.0, compactionBefore: true, model: 'gemini-4-neon', timestampMs: now - 30_000 },
          { idx: 5, usedTokens: 185_000, usedPercent: 18.5, compactionBefore: false, model: 'gemini-4-neon', timestampMs: now - 10_000 }
        ]
      }
    }
  };

  // TTFT popover (Antigravity)
  const ttftHtml = uiHelpers.renderTtftPopoverHtml(agyLive);
  assert.equal(uiHelpers.renderTtftPopoverHtml(agyLive), ttftHtml, 'TTFT popover HTML must be deterministic');
  assert.ok(ttftHtml.includes('首字响应详情'));
  assert.ok(ttftHtml.includes('响应迅速（共 5 次实测）'));
  assert.ok(ttftHtml.includes('1.5s'));
  assert.ok(ttftHtml.includes('P50 / P95'));
  assert.ok(ttftHtml.includes('1.2秒 / 4秒'));
  assert.ok(ttftHtml.includes('近期首字趋势'));
  assert.ok(ttftHtml.includes('热缓存首字'));
  assert.ok(ttftHtml.includes('冷缓存首字'));
  assert.ok(ttftHtml.includes('冷缓存拉长首字等待'));
  assert.ok(ttftHtml.includes('首字耗时占比'));
  assert.ok(ttftHtml.includes('43.5%'));
  assert.ok(ttftHtml.includes('重试次数 / 耽误'));

  // TTFT popover (Codex fallback without native ttftMs)
  const codexLive = {
    updatedAtMs: now,
    thread: { unresolved: false },
    context: {
      providerDriver: 'codex',
      accountId: 'codex',
      modelId: 'gpt-6.2-astra',
      ttftMs: null,
      usedTokens: 48_000,
      maxTokens: 256_000,
      usedPercent: 18.8,
      compactions: 0,
      categories: [
        { label: '缓存命中', tokens: 40_000, percent: 15.6 },
        { label: '新增输入', tokens: 8_000, percent: 3.1 }
      ],
      sessionStats: {
        avgTtftMs: null,
        avgDurationMs: 4300,
        latestDurationMs: 5400,
        p50DurationMs: 4300,
        maxDurationMs: 5400,
        modelTimeMs: 8600,
        durationSeries: [
          { idx: 1, durationMs: 3200, retries: 0, model: 'gpt-6.2-astra', timestampMs: now - 10_000 },
          { idx: 2, durationMs: 5400, retries: 0, model: 'gpt-6.2-astra', timestampMs: now - 5_000 }
        ]
      }
    }
  };
  const codexTtftHtml = uiHelpers.renderTtftPopoverHtml(codexLive);
  assert.ok(codexTtftHtml.includes('Codex 在每轮完成后更新首字时间'));
  assert.ok(uiHelpers.renderTtftPopoverHtml({ context: { providerDriver: 'codex', ttftMs: 2180 } }).includes('近 10 轮均值'));
  assert.ok(codexTtftHtml.includes('最近整步耗时'));
  assert.ok(codexTtftHtml.includes('近期整步耗时'));

  // Context popover (Antigravity with stacked bar, Chinese category/child labels, collapsible children, growth sparkline, compaction card)
  const ctxCollapsed = uiHelpers.renderContextPopoverHtml(agyLive, { childrenExpanded: false });
  assert.equal(uiHelpers.renderContextPopoverHtml(agyLive, { childrenExpanded: false }), ctxCollapsed, 'Context popover HTML must be deterministic');
  assert.ok(ctxCollapsed.includes('上下文窗口'));
  assert.ok(ctxCollapsed.includes('18.5%'));
  assert.ok(ctxCollapsed.includes('data-pt-ctx-bar="stacked"'));
  assert.ok(ctxCollapsed.includes('系统提示词'));
  assert.ok(ctxCollapsed.includes('title="系统提示词 (System Prompt)"'));
  assert.ok(ctxCollapsed.includes('对话消息'));
  assert.ok(ctxCollapsed.includes('title="对话消息 (Chat Messages)"'));
  assert.ok(ctxCollapsed.includes('细分明细'));
  assert.ok(ctxCollapsed.includes('data-pt-ctx-children="1" hidden'));
  assert.ok(ctxCollapsed.includes('近期上下文趋势'));
  assert.ok(ctxCollapsed.includes('+15.0k'));
  assert.ok(ctxCollapsed.includes('+20.0k / 步'));
  assert.ok(ctxCollapsed.includes('约 40 步'));
  assert.ok(ctxCollapsed.includes('最近一次压缩（第 #4 步）'));
  assert.ok(ctxCollapsed.includes('释放 200k'));

  const ctxExpanded = uiHelpers.renderContextPopoverHtml(agyLive, { childrenExpanded: true });
  assert.ok(ctxExpanded.includes('aria-expanded="true"'));
  assert.ok(ctxExpanded.includes('data-pt-ctx-children="1">'));
  assert.ok(ctxExpanded.includes('身份设定'));
  assert.ok(ctxExpanded.includes('title="身份设定 (identity)"'));
  assert.ok(ctxExpanded.includes('read_file'));
  assert.ok(ctxExpanded.includes('#0 用户输入'));
  assert.ok(ctxExpanded.includes('#1 模型规划'));

  // Context popover (Codex input cache breakdown note)
  const codexCtxHtml = uiHelpers.renderContextPopoverHtml(codexLive);
  assert.ok(codexCtxHtml.includes('输入缓存构成'));
  assert.ok(codexCtxHtml.includes('缓存命中'));
  assert.ok(codexCtxHtml.includes('Codex 本地日志仅提供缓存与新增输入维度拆解'));

  // Composer bar exposes clickable TTFT and Context buttons and open states
  const ttftOpenBar = uiHelpers.renderComposerBarHtml(agyLive, { inline: true, openPopover: 'ttft' });
  assert.ok(ttftOpenBar.includes('data-usage="ttft" data-pt-action="toggle-ttft-popover" data-open="true"'));
  assert.ok(ttftOpenBar.includes('data-usage="context" data-pt-action="toggle-context-popover" data-open="false"'));
  const ctxOpenBar = uiHelpers.renderComposerBarHtml(agyLive, { inline: true, openPopover: 'context' });
  assert.ok(ctxOpenBar.includes('data-usage="context" data-pt-action="toggle-context-popover" data-open="true"'));

  // Remote bridge preserves new TTFT/context stats, series, lastCompaction, and category children while stripping extras
  const remotePayload = buildSanitizedRemoteLivePayload({
    updatedAtMs: now,
    thread: {
      unresolved: false,
      threadId: 'th-ttft-ctx-1',
      title: 'Detail Session',
      accountId: 'antigravity',
      selectedModel: 'gemini-4-neon',
      phase: 'completed',
      phaseLabel: '已完成',
      queuedRuns: 0,
      totalSteps: 5,
      steps: []
    },
    context: {
      ...agyLive.context,
      categories: [
        {
          label: 'System Prompt',
          tokens: 45_000,
          percent: 4.5,
          secret: 'strip',
          children: Array.from({ length: 15 }, (_, i) => ({ label: `Item ${i + 1}`, tokens: 1000, percent: 0.1, secret: 'strip' }))
        }
      ],
      sessionStats: {
        ...agyLive.context.sessionStats,
        ttftSeries: Array.from({ length: 18 }, (_, i) => ({
          idx: i + 1,
          ttftMs: 1000 + i * 50,
          streamingMs: 2000,
          cacheHitPercent: 90,
          retries: 0,
          model: 'gemini-4-neon',
          timestampMs: now + i * 1000,
          secret: 'strip'
        })),
        contextSeries: Array.from({ length: 18 }, (_, i) => ({
          idx: i + 1,
          usedTokens: 20_000 + i * 5000,
          usedPercent: 2 + i * 0.5,
          compactionBefore: i === 10,
          model: 'gemini-4-neon',
          timestampMs: now + i * 1000,
          secret: 'strip'
        })),
        lastCompaction: { ...agyLive.context.sessionStats.lastCompaction, secret: 'strip' }
      }
    },
    quotas: { updatedAtMs: now, groups: [] },
    threadErrors: []
  }, {
    environmentId: 'env-remote-3',
    machineLabel: 'RemotePC',
    requestedThreadId: 'th-ttft-ctx-1'
  });

  assert.equal(remotePayload.context.categories[0].percent, 4.5);
  assert.equal(remotePayload.context.categories[0].secret, undefined);
  assert.equal(remotePayload.context.categories[0].children.length, 12);
  assert.equal(remotePayload.context.categories[0].children[0].secret, undefined);
  assert.equal(remotePayload.context.sessionStats.p95TtftMs, 4000);
  assert.equal(remotePayload.context.sessionStats.warmAvgTtftMs, 1000);
  assert.equal(remotePayload.context.sessionStats.ttftSeries.length, 14);
  assert.equal(remotePayload.context.sessionStats.ttftSeries[0].secret, undefined);
  assert.equal(remotePayload.context.sessionStats.contextSeries.length, 14);
  assert.equal(remotePayload.context.sessionStats.contextSeries[0].secret, undefined);
  assert.equal(remotePayload.context.sessionStats.lastCompaction.freedTokens, 200_000);
  assert.equal(remotePayload.context.sessionStats.lastCompaction.secret, undefined);

  // Bundled client compiles cleanly and wires all 4 composer popovers
  const bundleCode = buildClientBundle({ version: '0.1.20', transport: 'cdp' });
  assert.doesNotThrow(() => new Function(bundleCode));
  assert.ok(bundleCode.includes('renderTtftPopoverHtml'));
  assert.ok(bundleCode.includes('renderContextPopoverHtml'));
  assert.ok(bundleCode.includes('toggle-ttft-popover'));
  assert.ok(bundleCode.includes('toggle-context-popover'));
  assert.ok(bundleCode.includes('toggle-context-children'));
});
