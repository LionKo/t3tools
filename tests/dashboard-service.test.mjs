import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTelemetryStore } from '../src/core/telemetry-store.mjs';
import { createAnalyticsEngine } from '../src/analytics/engine.mjs';
import { createDashboardService, dashboardKey } from '../src/host/dashboard-service.mjs';

test('snapshot identity includes filters and local day, independent of display state and transport', () => {
  const day = new Date(2026, 11, 12, 12).getTime();
  const key = (q, now = day) => dashboardKey(q, 'weeklyQuota', now);
  assert.equal(key({}), key({ account:'all', page:'1', onlyAnomalies:false, tab:'requests', force:true }));
  for (const field of ['account','machine','model','preset','session','day','onlyAnomalies','onlyModelMismatch','errorSession','errorModel','includeRetried','sourceGroup','page']) {
    assert.notEqual(key({}), key({[field]:'different'}));
  }
  assert.notEqual(key({}), key({}, day + 86400000));
});

test('worker snapshots and incremental source replacements match full analysis, including session baselines and corrections', async () => {
  const dir = mkdtempSync(join(tmpdir(), 't3-dashboard-'));
  const telemetryDbPath = join(dir, 'stats.sqlite');
  const store = createTelemetryStore(telemetryDbPath);
  const ctx = {
    paths: { telemetryDbPath }, store, settings: {get:()=>({})},
    t3State:{}, antigravityAdapter:{}, codexAdapter:{},
    quotaAdapter:{readAllQuotas:()=>({flatWindows:[], groups:[]})},
    folderSync:{getStatus:()=>null}, deferFolderSync:true
  };
  ctx.engine = createAnalyticsEngine(ctx);
  ctx.engine.getDashboardData = () => assert.fail('unexpected synchronous fallback');
  const service = createDashboardService(ctx);
  const q = { preset:'all' };
  const ts = Date.now() - 10000;
  const row = (id, extra={}) => ({ id, nativeSessionId:'s', modelId:'alpha', providerDriver:'codex',
    accountId:'a', timestampMs:ts, inputTokens:18000, costUsd:0.01, status:'success', ...extra });
  const compare = async (query=q) => {
    const data = await service.get(query);
    const full = createAnalyticsEngine(ctx).getDashboardData(query, {now:data.updatedAtMs});
    assert.deepEqual(JSON.parse(JSON.stringify(data)), JSON.parse(JSON.stringify(full)));
    return data;
  };
  try {
    store.replaceSourceRequests('A','1',[row('a',{timestampMs:ts-1000,inputTokens:2000,cacheReadTokens:16000})]);
    store.replaceSourceRequests('B','1',[row('b'),row('c',{nativeSessionId:'other'})]);
    assert.equal(service.snapshot(q), null);
    const first = service.get(q);
    assert.equal(first, service.get({...q, tab:'models', machine:'all'}));
    assert.equal((await first).anomalySummary.total,1);
    assert.equal(service.snapshot(q),await first);
    assert.equal(service.snapshot({...q, account:'a'}),null);
    const rev = store.getRevision();
    store.replaceSourceRequests('A','2',[row('a',{timestampMs:ts-86400000})]);
    assert.deepEqual(store.dashboardChangesSince(rev),['A']);
    assert.equal((await compare()).anomalySummary.total,0);
    store.replaceSourceRequests('B','2',[row('c'),row('b',{status:'error', errorCode:'failed'})]);
    await compare();
    await compare({...q,status:'error',machine:'local'});
    store.replaceSourceRequests('A','3',[]);
    await compare();
    const before = store.getRevision();
    store.deleteSourcesByPrefix('B');
    assert.equal(store.dashboardChangesSince(before),null);
    assert.equal((await compare()).requests.total,0);
    service.invalidate();
    assert.equal(service.snapshot(q),null);
  } finally {
    service.close();
    store.close();
    rmSync(dir,{ recursive:true, force:true, maxRetries:5 });
  }
});
