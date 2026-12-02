import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createTelemetryStore } from '../src/core/telemetry-store.mjs';
import { createT3StateAdapter } from '../src/adapters/t3-state.mjs';
import { createCodexAdapter } from '../src/adapters/codex.mjs';
import { createPricingResolver } from '../src/core/pricing.mjs';
import { DEFAULT_SETTINGS, sanitizeSettingsPatch } from '../src/core/settings.mjs';
import { createErrorAlerts } from '../src/analytics/error-alerts.mjs';
import { createAnalyticsEngine } from '../src/analytics/engine.mjs';
import { formatLocalDay } from '../src/analytics/heatmap-health.mjs';
import { createHttpServer } from '../src/host/http-server.mjs';
import { buildClientBundle } from '../src/ui/bundle.mjs';
import { buildFallbackHtml } from '../src/ui/fallback-page.mjs';
import { runInNewContext } from 'node:vm';

test('smart alerts ignore history, detect critical failures and bursts, deduplicate polling and coalesce cooldowns', () => {
  const monitor = createErrorAlerts(1000);
  const cfg = DEFAULT_SETTINGS.alertConfig;
  const event = (id, timestampMs, modelId, errorCode = 'eof') => ({id,timestampMs,modelId,errorCode});
  const first = event('1',1100,'a');
  monitor.evaluate([event('old',800,'b','region'),first],cfg,1200);
  assert.equal(monitor.snapshot().latestSeq,0);
  monitor.evaluate([first,event('2',1300,'a')],cfg,1300);
  assert.equal(monitor.snapshot().latestAlert.countInWindow,2);
  monitor.evaluate([event('3',1500,'a')],cfg,1500);
  assert.equal(monitor.snapshot().latestSeq,1);
  assert.equal(monitor.snapshot().latestAlert.countInWindow,3);
  for (const code of ['region','rate-limit','failed']) monitor.evaluate([event(code,1800,code,code)],cfg,1800);
  assert.equal(monitor.snapshot().latestSeq,4);
  monitor.evaluate([event('4',125000,'a')],cfg,125000);
  assert.equal(monitor.snapshot().latestSeq,5);
  monitor.evaluate([event('quiet',126000,'q')],{...cfg, mode:'quiet'},126000);
  assert.equal(monitor.snapshot().latestAlert.desktopNotify,false);
  monitor.evaluate([event('off',127000,'z','region')],{...cfg,enabled:false},127000);
  assert.equal(monitor.snapshot().latestSeq,6);
});

test('dashboard filters preserve later recovery; failed and retry detail, heatmap, unread watermark and v2 migration', () => {
  const dir = mkdtempSync(join(tmpdir(),'t3-errors-')), file = join(dir,'store.sqlite');
  let store = createTelemetryStore(file);
  try {
    const day1 = +new Date(2025,5,18,12), day2 = +new Date(2025,5,19,12);
    const base = {accountId:'acct',providerDriver:'codex',modelId:'a',nativeSessionId:'n',t3ThreadId:'thread',t3ThreadTitle:'first'};
    store.replaceSourceRequests('test','1',[
      {...base,id:'1',timestampMs:day1,status:'error',errorCode:'timeout',errorText:'x'.repeat(900)},
      {...base,id:'2',timestampMs:day1+10,status:'success',retries:1,errorCode:'timeout',nativeSessionId:'recovered',t3ThreadId:null},
      {...base,id:'3',timestampMs:day2,status:'success'},
      {...base,id:'4',timestampMs:day2,status:'error',errorCode:'eof',nativeSessionId:'broken',t3ThreadId:null}
    ]);
    const adapter = {syncAll(){}};
    const engine = createAnalyticsEngine({store,settings:{get:()=>DEFAULT_SETTINGS},antigravityAdapter:adapter,codexAdapter:adapter,
      quotaAdapter:{readAllQuotas:()=>({flatWindows:[]})},t3State:{}});
    const query = {preset:'all',day:formatLocalDay(day1),status:'error_or_retried',errorCode:'timeout'};
    const {requests,errorInsights,heatmap} = engine.getDashboardData(query,{now:day2+10});
    assert.deepEqual(requests.items.map(r=>r.id),['2','1']);
    assert.equal(errorInsights.summary.totalErrors,1);
    assert.equal(errorInsights.summary.totalRetried,1);
    assert.equal(errorInsights.recentErrors[1].errorText.length,900);
    assert.equal(errorInsights.affectedSessions.find(s=>s.sessionKey==='thread').lastSuccessAfterErrorAtMs,day2);
    assert.ok(errorInsights.affectedSessions.every(s=>s.state==='recovered'));
    assert.equal(heatmap.maxErrors,1);
    const all = engine.getDashboardData({preset:'all',includeRetried:'false',errorOnlyToday:'false'},{now:day2+1}).errorInsights;
    assert.equal(all.affectedSessions[0].sessionKey,'broken');
    assert.equal(all.summary.totalRetried,0);
    // Default errorOnlyToday=true scopes Model Analysis tracker to today only and counts both failed + recovered retries
    store.replaceSourceRequests('test-today','2',[
      {...base,id:'5',timestampMs:day2+1000,status:'success',retries:2,errorCode:'eof',errorText:'recovered eof',nativeSessionId:'retry-today',t3ThreadId:'t-retry',t3ThreadTitle:'今日重试恢复对话'}
    ]);
    const todayDash = engine.getDashboardData({preset:'all'},{now:day2+2000});
    assert.equal(todayDash.errorInsights.summary.isTodayScope,true);
    assert.equal(todayDash.errorInsights.summary.totalErrors,1);
    assert.equal(todayDash.errorInsights.summary.totalRetriedRecovered,1);
    assert.equal(todayDash.errorInsights.summary.totalIncidents,2);
    assert.equal(todayDash.errorInsights.hourlyTrend.length,1);
    assert.equal(todayDash.errorInsights.hourlyTrend[0].failed,1);
    assert.equal(todayDash.errorInsights.hourlyTrend[0].recovered,1);
    assert.equal(todayDash.errorInsights.affectedSessions.find(s=>s.sessionKey==='t-retry').onlyRecoveredRetry,true);
    assert.equal(todayDash.summary.models[0].retryErrorCodes.eof,1);
    assert.equal(engine.acknowledgeErrors().unreadCount,0);
    const watermark = store.getMeta('error_ack_ts_ms');
    store.close();
    const db = new DatabaseSync(file);
    db.prepare("UPDATE store_meta SET value='2' WHERE key='schema_version'").run();
    db.close();
    store = createTelemetryStore(file);
    assert.equal(store.getMeta('error_ack_ts_ms'),watermark);
    assert.equal(store.listAllRequests().length,0);
  } finally {store.close();rmSync(dir,{recursive:true,force:true});}
});

test('new error mutations share Host, Origin, token and JSON checks and reject GET',async () => {
  const actions = [];
  const server = createHttpServer({port:0,authToken:'secret',handleRpc:async(action,params)=>{actions.push([action,params]);return {action};}});
  const {port} = await server.listen();
  try {
    for (const [path,action] of [['errors/ack','ackErrors'],['errors/resolve','resolveErrors'],['alerts/test','testAlert'],['t3/focus-thread','focusThread']]) {
      const url = 'http://127.0.0.1:'+port+'/api/'+path;
      const headers = {'Content-Type':'application/json','X-T3Tools-Token':'secret'};
      function send(method, extra) {
        return new Promise((resolve,reject) => {
          const req = request(url,{method,headers:{...headers,...extra}},res=>{
            let body = '';
            res.on('data',chunk=>{body += chunk;});
            res.on('end',()=>resolve({status:res.statusCode,json:()=>JSON.parse(body)}));
          });
          req.on('error',reject);
          req.end(method === 'POST' ? '{"threadId":"th"}' : undefined);
        });
      }
      const post = extra => send('POST',extra);
      assert.equal((await post({Host:'example.org'})).status,403);
      assert.equal((await send('GET',{})).status,404);
      assert.equal((await post({Origin:'https://example.org'})).status,403);
      assert.equal((await post({'X-T3Tools-Token':'bad'})).status,401);
      assert.equal((await post({'Content-Type':'text/plain'})).status,415);
      assert.equal((await (await post({})).json()).data.action,action);
    }
    assert.equal(actions.length,4);
  } finally {await server.close();}
});

test('alert config rejects incorrect types and out of range settings',()=>{
  for (const patch of [{enabled:1},{mode:'none'},{burstThreshold:'2'},{burstWindowMs:500},{cooldownMs:1800001}])
    assert.throws(()=>sanitizeSettingsPatch({alertConfig:patch}));
  assert.deepEqual(sanitizeSettingsPatch({alertConfig:{mode:'quiet'}}),{alertConfig:{mode:'quiet'}});
});

test('high-severity alerts bypass warning cooldown on same model and failedRuns day filter works without ReferenceError', () => {
  const monitor = createErrorAlerts(1000);
  const cfg = DEFAULT_SETTINGS.alertConfig;
  monitor.evaluate([
    { id: 'e1', timestampMs: 1100, modelId: 'gemini-4-neon', errorCode: 'eof' },
    { id: 'e2', timestampMs: 1200, modelId: 'gemini-4-neon', errorCode: 'eof' }
  ], cfg, 1200);
  assert.equal(monitor.snapshot().latestSeq, 1);
  // High-severity 429 on the same model inside warning cooldown must still alert immediately
  monitor.evaluate([
    { id: 'e3', timestampMs: 1500, modelId: 'gemini-4-neon', errorCode: 'rate-limit' }
  ], cfg, 1500);
  assert.equal(monitor.snapshot().latestSeq, 2);
  assert.equal(monitor.snapshot().latestAlert.errorCode, 'rate-limit');

  // Verify getDashboardData({ day }) with active failedRuns does not throw ReferenceError
  const dir = mkdtempSync(join(tmpdir(), 't3-failed-day-'));
  const file = join(dir, 'store.sqlite');
  const store = createTelemetryStore(file);
  try {
    const now = Date.now();
    const adapter = { syncAll() {} };
    const engine = createAnalyticsEngine({
      store,
      settings: { get: () => DEFAULT_SETTINGS },
      antigravityAdapter: adapter,
      codexAdapter: adapter,
      quotaAdapter: { readAllQuotas: () => ({ flatWindows: [] }) },
      t3State: {
        readFailedRuns: () => [{
          id: 'run:r1',
          timestampMs: now + 50,
          modelId: 'gemini-4-neon',
          errorCode: 'failed',
          t3ThreadId: 'thread:subagent:xyz',
          t3ThreadTitle: 'Subagent task',
          accountId: 'Ultra'
        }]
      }
    });
    engine.tickAlerts(now + 100);
    const dash = engine.getDashboardData({ preset: 'all', day: formatLocalDay(now + 100) }, { now: now + 100 });
    assert.equal(dash.errorInsights.failedRuns.length, 1);
    assert.equal(dash.errorInsights.failedRuns[0].t3ThreadId, 'thread:subagent:xyz');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolving errors clears unread/red badge counts while keeping all error history inspectable across restarts', () => {
  const dir = mkdtempSync(join(tmpdir(), 't3-resolve-'));
  const file = join(dir, 'store.sqlite');
  let store = createTelemetryStore(file);
  try {
    const baseNow = +new Date(2026, 4, 10, 12, 0, 0);
    const base = { accountId: 'acct', providerDriver: 'antigravity', modelId: 'gemini-4-neon', inputTokens: 100, outputTokens: 50 };
    store.replaceSourceRequests('src-1', '1', [
      { ...base, id: 'err-a1', timestampMs: baseNow - 3000, status: 'error', errorCode: 'eof', errorText: 'eof 1', nativeSessionId: 'nat-a', t3ThreadId: 'th-a', t3ThreadTitle: '对话 A' },
      { ...base, id: 'err-a2', timestampMs: baseNow - 2000, status: 'success', retries: 1, errorCode: 'timeout', errorText: 'retry 1', nativeSessionId: 'nat-a', t3ThreadId: 'th-a', t3ThreadTitle: '对话 A' },
      { ...base, id: 'err-b1', timestampMs: baseNow - 1000, status: 'error', errorCode: 'rate-limit', errorText: '429', nativeSessionId: 'nat-b', t3ThreadId: 'th-b', t3ThreadTitle: '对话 B' }
    ]);
    const adapter = { syncAll() {} };
    const makeEngine = s => createAnalyticsEngine({
      store: s,
      settings: { get: () => DEFAULT_SETTINGS },
      antigravityAdapter: adapter,
      codexAdapter: adapter,
      quotaAdapter: { readAllQuotas: () => ({ flatWindows: [] }) },
      t3State: {}
    });

    let engine = makeEngine(store);
    engine.tickAlerts(baseNow);
    assert.equal(engine.getAlerts().unreadIncidents, 3);
    assert.equal(engine.getAlerts().unreadCount, 2);

    // 1. Resolve single item: red badge decrements, but all 3 error records remain visible
    const itemRes = engine.resolveErrors({ scope: 'item', id: 'err-a1' }, baseNow);
    assert.equal(itemRes.unreadCount, 1);
    assert.equal(itemRes.unreadIncidents, 2);
    let dash = engine.getDashboardData({ preset: 'all' }, { now: baseNow });
    assert.equal(dash.errorInsights.summary.totalErrors, 2);
    assert.equal(dash.errorInsights.summary.totalIncidents, 3);
    assert.equal(dash.errorInsights.summary.resolvedCount, 1);
    assert.equal(dash.errorInsights.recentErrors.length, 3);
    assert.equal(dash.errorInsights.recentErrors.find(r => r.id === 'err-a1').resolved, true);
    assert.equal(dash.errorInsights.recentErrors.find(r => r.id === 'err-b1').resolved, false);

    // 2. Resolve session: clears session unresolved count, keeps session card, new error in same session still triggers badge
    const sessRes = engine.resolveErrors({ scope: 'session', sessionKey: 'th-a', t3ThreadId: 'th-a', nativeSessionId: 'nat-a' }, baseNow);
    assert.equal(sessRes.unreadIncidents, 1);
    dash = engine.getDashboardData({ preset: 'all' }, { now: baseNow });
    assert.equal(dash.errorInsights.affectedSessions.find(s => s.sessionKey === 'th-a').resolved, true);
    assert.equal(dash.errorInsights.summary.activeBrokenThreads, 1);

    store.replaceSourceRequests('src-2', '2', [
      { ...base, id: 'err-a3', timestampMs: baseNow + 5000, status: 'error', errorCode: 'eof', errorText: 'new eof', nativeSessionId: 'nat-a', t3ThreadId: 'th-a', t3ThreadTitle: '对话 A' }
    ]);
    engine.tickAlerts(baseNow + 6000);
    assert.equal(engine.getAlerts().unreadIncidents, 2);
    dash = engine.getDashboardData({ preset: 'all' }, { now: baseNow + 6000 });
    assert.equal(dash.errorInsights.affectedSessions.find(s => s.sessionKey === 'th-a').resolved, false);

    // 3. Resolve all (ack): clears red badge and broken-thread alarm while keeping all 4 errors inspectable
    const allRes = engine.resolveErrors({ scope: 'all' }, baseNow + 7000);
    assert.equal(allRes.unreadCount, 0);
    assert.equal(allRes.unreadRecoveredCount, 0);
    assert.equal(allRes.unreadIncidents, 0);
    assert.equal(allRes.activeBrokenThreads, 0);
    dash = engine.getDashboardData({ preset: 'all' }, { now: baseNow + 7000 });
    assert.equal(dash.errorInsights.summary.totalIncidents, 4);
    assert.equal(dash.errorInsights.summary.resolvedCount, 4);
    assert.equal(dash.errorInsights.summary.unreadIncidents, 0);
    assert.equal(dash.errorInsights.summary.activeBrokenThreads, 0);
    assert.equal(dash.errorInsights.affectedSessions.length, 2);
    assert.ok(dash.errorInsights.affectedSessions.every(s => s.resolved));
    assert.equal(dash.errorInsights.recentErrors.length, 4);
    assert.ok(dash.errorInsights.recentErrors.every(r => r.resolved));

    // 4. Persistence across store/engine restart
    store.close();
    store = createTelemetryStore(file);
    engine = makeEngine(store);
    engine.tickAlerts(baseNow + 8000);
    assert.equal(engine.getAlerts().unreadIncidents, 0);
    dash = engine.getDashboardData({ preset: 'all' }, { now: baseNow + 8000 });
    assert.equal(dash.errorInsights.summary.totalIncidents, 4);
    assert.equal(dash.errorInsights.summary.resolvedCount, 4);

    // 5. Newer error after resolve-all triggers unread badge again
    store.replaceSourceRequests('src-3', '3', [
      { ...base, id: 'err-new', timestampMs: baseNow + 10000, status: 'error', errorCode: 'timeout', errorText: 'fresh error', nativeSessionId: 'nat-c', t3ThreadId: 'th-c', t3ThreadTitle: '新对话' }
    ]);
    engine.tickAlerts(baseNow + 11000);
    assert.equal(engine.getAlerts().unreadCount, 1);
    assert.equal(engine.getAlerts().unreadIncidents, 1);
    assert.equal(engine.getAlerts().activeBrokenThreads, 1);

    // 6. Validation errors carry statusCode 400
    assert.throws(() => engine.resolveErrors({ scope: 'item' }), err => err.statusCode === 400);
    assert.throws(() => engine.resolveErrors({ scope: 'session' }), err => err.statusCode === 400);
    assert.throws(() => engine.resolveErrors({ scope: 'bogus' }), err => err.statusCode === 400);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('injected overlay immediately clears red badge on ackErrors/resolveErrors while keeping error rows visible', async () => {
  const html = buildFallbackHtml({ version: '0.1.0', authToken: 'tok' });
  assert.match(html, /\/api\/errors\/resolve/);
  assert.match(html, /全部标记已解决/);

  const rpcCalls = [];
  let unread = 3;
  const listeners = new Map();
  const makeEl = tag => ({
    tagName: String(tag || 'DIV').toUpperCase(),
    style: { setProperty() {}, removeProperty() {} },
    setAttribute() {},
    getAttribute() { return ''; },
    addEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    attachShadow() { return { append(_, contentEl) { this.contentEl = contentEl; } }; },
    appendChild(el) { el.isConnected = true; el.parentElement = this; },
    remove() { this.isConnected = false; }
  });
  let createdOverlayContent = null;
  const body = makeEl('body');
  const context = {
    document: {
      body,
      documentElement: { getAttribute: () => 'dark' },
      createElement(tag) {
        const el = makeEl(tag);
        el.attachShadow = () => ({
          append(_style, content) {
            if (el.id === 't3tools-dashboard-overlay') {
              createdOverlayContent = content;
              content.addEventListener = (type, fn) => listeners.set(type, fn);
            }
          }
        });
        return el;
      },
      querySelector: () => null,
      querySelectorAll: () => []
    },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    location: { hash: '#/env/th', pathname: '/', search: '', href: 'http://localhost/' },
    window: new EventTarget(),
    MutationObserver: class { observe() {} disconnect() {} },
    AbortController,
    URLSearchParams,
    clearTimeout() {},
    setTimeout() { return 0; },
    fetch: async (url, opts) => {
      rpcCalls.push({ url, method: opts?.method || 'GET', body: opts?.body });
      if (url.includes('/api/errors/ack')) {
        unread = 0;
        return { ok: true, json: async () => ({ ok: true, data: { ackTsMs: Date.now(), unreadCount: 0, unreadRecoveredCount: 0, unreadIncidents: 0, activeBrokenThreads: 0 } }) };
      }
      if (url.includes('/api/status')) {
        return { ok: true, json: async () => ({ ok: true, data: { alerts: { unreadCount: unread, unreadRecoveredCount: 0, unreadIncidents: unread, activeBrokenThreads: unread ? 1 : 0 }, settings: {} } }) };
      }
      if (url.includes('/api/dashboard')) {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            data: {
              summary: { models: [] },
              quotas: { groups: [] },
              anomalySummary: { total: 0 },
              facets: { accounts: [] },
              errorInsights: {
                summary: { totalErrors: 3, totalRetriedRecovered: 0, totalIncidents: 3, unreadCount: unread, unreadRecoveredCount: 0, unreadIncidents: unread, resolvedCount: unread ? 0 : 3, activeBrokenThreads: unread ? 1 : 0, todayDay: '2026-11-25', scopeDay: '2026-11-25' },
                dailyTrend: [], hourlyTrend: [], affectedSessions: [], recentErrors: [], failedRuns: []
              }
            }
          })
        };
      }
      return { ok: true, json: async () => ({ ok: true, data: { settings: {}, thread: { unresolved: true }, quotas: { groups: [] }, globalAlerts: { unreadCount: unread, unreadRecoveredCount: 0, unreadIncidents: unread } } }) };
    }
  };
  runInNewContext(buildClientBundle({ transport: 'http', authToken: 'tok' }), context);
  context.__t3Tools.openDashboard();
  await new Promise(r => setTimeout(r, 20));
  assert.ok(createdOverlayContent.innerHTML.includes('data-tone="danger">3</span>'));

  const clickHandler = listeners.get('click');
  const fakeBtn = {
    disabled: false,
    dataset: { errorAction: 'ack' },
    closest(sel) { return sel.includes('data-error-action') ? this : null; }
  };
  await clickHandler({ target: fakeBtn });
  await new Promise(r => setTimeout(r, 20));
  assert.ok(rpcCalls.some(c => c.url.endsWith('/api/errors/ack') && c.method === 'POST'));
  assert.ok(!createdOverlayContent.innerHTML.includes('data-tone="danger">3</span>'));
  context.__t3Tools.dispose();
});

test('resolved session incidents never resurrect or re-alert, failedRuns align with unread counts, and tracker headings match unresolved counts', () => {
  const dir = mkdtempSync(join(tmpdir(), 't3-resolve-stable-'));
  const file = join(dir, 'store.sqlite');
  const store = createTelemetryStore(file);
  try {
    const baseNow = Date.now();
    const base = { accountId: 'acct', providerDriver: 'antigravity', modelId: 'gemini-4-neon', inputTokens: 100, outputTokens: 50 };
    store.replaceSourceRequests('src-a', '1', [
      { ...base, id: 'err-x1', timestampMs: baseNow - 4000, status: 'error', errorCode: 'other', errorText: 'canceled 1', nativeSessionId: 'nat-x', t3ThreadId: 'th-x', t3ThreadTitle: '会话 X' },
      { ...base, id: 'err-x2', timestampMs: baseNow - 3000, status: 'error', errorCode: 'other', errorText: 'canceled 2', nativeSessionId: 'nat-x', t3ThreadId: 'th-x', t3ThreadTitle: '会话 X' },
      { ...base, id: 'err-y1', timestampMs: baseNow - 2000, status: 'error', errorCode: 'eof', errorText: 'eof y', nativeSessionId: 'nat-y', t3ThreadId: 'th-y', t3ThreadTitle: '会话 Y' }
    ]);
    let failedRunEmitted = false;
    const adapter = { syncAll() {} };
    const engine = createAnalyticsEngine({
      store,
      settings: { get: () => DEFAULT_SETTINGS },
      antigravityAdapter: adapter,
      codexAdapter: adapter,
      quotaAdapter: { readAllQuotas: () => ({ flatWindows: [] }) },
      t3State: {
        readFailedRuns: () => failedRunEmitted ? [] : ((failedRunEmitted = true), [{
          id: 'run:fr1',
          timestampMs: baseNow + 20,
          modelId: 'gemini-4-neon',
          errorCode: 'failed',
          t3ThreadId: 'th-run',
          t3ThreadTitle: '失败运行',
          accountId: 'acct'
        }])
      }
    });

    // Tick alerts: 3 request errors + 1 failedRun => unreadIncidents = 4 in both status & dashboard
    engine.tickAlerts(baseNow + 50);
    assert.equal(engine.getAlerts().unreadIncidents, 4);
    let dash = engine.getDashboardData({ preset: 'all' }, { now: baseNow + 50 });
    assert.equal(dash.errorInsights.summary.unreadIncidents, 4);
    assert.equal(dash.errorInsights.summary.unresolvedFailedRuns, 1);

    // Resolve session X
    const resX = engine.resolveErrors({ scope: 'session', sessionKey: 'th-x', t3ThreadId: 'th-x', nativeSessionId: 'nat-x' }, baseNow + 100);
    assert.equal(resX.unreadIncidents, 2); // err-y1 + failedRun
    const seqAfterResolve = engine.getAlerts().latestSeq;

    // Even if an external rewrite somehow bumps err-x1/err-x2 timestamps later, resolved IDs stay resolved and never re-alert
    store.replaceSourceRequests('src-a', '2', [
      { ...base, id: 'err-x1', timestampMs: baseNow + 500, status: 'error', errorCode: 'other', errorText: 'canceled 1', nativeSessionId: 'nat-x', t3ThreadId: 'th-x', t3ThreadTitle: '会话 X' },
      { ...base, id: 'err-x2', timestampMs: baseNow + 500, status: 'error', errorCode: 'other', errorText: 'canceled 2', nativeSessionId: 'nat-x', t3ThreadId: 'th-x', t3ThreadTitle: '会话 X' },
      { ...base, id: 'err-y1', timestampMs: baseNow - 2000, status: 'error', errorCode: 'eof', errorText: 'eof y', nativeSessionId: 'nat-y', t3ThreadId: 'th-y', t3ThreadTitle: '会话 Y' }
    ]);
    engine.tickAlerts(baseNow + 600);
    assert.equal(engine.getAlerts().latestSeq, seqAfterResolve);
    assert.equal(engine.getAlerts().unreadIncidents, 2);
    dash = engine.getDashboardData({ preset: 'all' }, { now: baseNow + 600 });
    assert.equal(dash.errorInsights.affectedSessions.find(s => s.sessionKey === 'th-x').resolved, true);
    assert.equal(dash.errorInsights.summary.unresolvedThreads, 1);

    // Resolve the failedRun item -> both status & dashboard drop to 1
    const runResolveId = dash.errorInsights.failedRuns[0].resolveId;
    const resRun = engine.resolveErrors({ scope: 'item', id: runResolveId }, baseNow + 700);
    assert.equal(resRun.unreadIncidents, 1);
    dash = engine.getDashboardData({ preset: 'all' }, { now: baseNow + 700 });
    assert.equal(dash.errorInsights.summary.unreadIncidents, 1);

    // Verify rendered HTML shows "受影响对话 (1 待处理 / 共 2)"
    const bundleSrc = buildClientBundle({ transport: 'http', authToken: 'tok' });
    assert.match(bundleSrc, /待处理 \/ 共/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('indexed tickAlerts matches full-history recovery when an unlinked native session recovers before a later linked success', () => {
  const dir = mkdtempSync(join(tmpdir(), 't3-native-recover-'));
  const file = join(dir, 'store.sqlite');
  const store = createTelemetryStore(file);
  try {
    const baseNow = +new Date(2026, 10, 26, 12, 0, 0);
    const base = { accountId: 'acct', providerDriver: 'antigravity', modelId: 'gemini-4-neon', inputTokens: 100, outputTokens: 50 };
    store.replaceSourceRequests('src-nat', '1', [
      // Unlinked native failure on session S (empty-string t3ThreadId)
      { ...base, id: 'e1', timestampMs: baseNow - 3000, status: 'error', errorCode: 'eof', nativeSessionId: 'S', t3ThreadId: '' },
      // Unlinked native recovery on session S (empty-string t3ThreadId)
      { ...base, id: 's1', timestampMs: baseNow - 2000, status: 'success', nativeSessionId: 'S', t3ThreadId: '' },
      // Newer linked success on thread T sharing native session S
      { ...base, id: 's2', timestampMs: baseNow - 1000, status: 'success', nativeSessionId: 'S', t3ThreadId: 'T' }
    ]);
    const adapter = { syncAll() {} };
    const engine = createAnalyticsEngine({
      store,
      settings: { get: () => DEFAULT_SETTINGS },
      antigravityAdapter: adapter,
      codexAdapter: adapter,
      quotaAdapter: { readAllQuotas: () => ({ flatWindows: [] }) },
      t3State: { readFailedRuns: () => [] }
    });
    engine.tickAlerts(baseNow);
    const dash = engine.getDashboardData({ preset: 'all' }, { now: baseNow });
    assert.equal(dash.errorInsights.summary.activeBrokenThreads, 0);
    assert.equal(engine.getAlerts().activeBrokenThreads, 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('subagent titles enrich with parent thread, Codex session_index backfills historical errors, and opaque UUIDs render with readable fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 't3-error-titles-'));
  const storePath = join(dir, 'store.sqlite');
  const statePath = join(dir, 'statev2.sqlite');
  const codexHome = join(dir, 'codex-home');
  const store = createTelemetryStore(storePath);
  let t3State = null;
  try {
    // 1. Build a minimal T3 statev2.sqlite with parent thread, subagent thread, and deleted thread
    const sdb = new DatabaseSync(statePath);
    sdb.exec(`
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY,
        title TEXT,
        default_provider TEXT,
        provider_instance_id TEXT,
        updated_at TEXT,
        archived_at TEXT,
        deleted_at TEXT
      );
      CREATE TABLE orchestration_v2_projection_subagents (
        subagent_id TEXT PRIMARY KEY,
        thread_id TEXT,
        child_thread_id TEXT
      );
      CREATE TABLE orchestration_v2_projection_provider_threads (
        provider_thread_id TEXT PRIMARY KEY,
        thread_id TEXT,
        provider TEXT,
        driver TEXT,
        provider_instance_id TEXT,
        provider_session_id TEXT,
        status TEXT,
        updated_at TEXT,
        payload_json TEXT
      );
    `);
    sdb.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)').run('th-parent', '主任务对话', 'antigravity', 'Ultra', '2026-11-30T00:00:00Z', null, null);
    sdb.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)').run('thread:subagent:abc12345', 'Code Reviewer', 'codex', 'codex', '2026-11-30T00:01:00Z', null, null);
    sdb.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)').run('th-deleted', '已删除的历史对话', 'antigravity', 'Ultra', '2026-11-29T00:00:00Z', null, '2026-11-29T12:00:00Z');
    sdb.prepare('INSERT INTO orchestration_v2_projection_subagents VALUES (?, ?, ?)').run('sub-1', 'th-parent', 'thread:subagent:abc12345');
    sdb.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'pt-sub', 'thread:subagent:abc12345', 'codex', 'codex', 'codex', '', 'idle', '2026-11-30T00:01:00Z',
      JSON.stringify({ nativeThreadRef: { nativeId: 'nat-sub-1' } })
    );
    sdb.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'pt-del', 'th-deleted', 'antigravity', 'antigravity', 'Ultra', '', 'idle', '2026-11-29T00:00:00Z',
      JSON.stringify({ nativeThreadRef: { nativeId: 'nat-del-1' } })
    );
    sdb.close();

    t3State = createT3StateAdapter({ stateDbPath: statePath, settingsPath: '' });
    const idx = t3State.readThreadIndex();
    assert.equal(idx.nativeToThread.get('nat-sub-1')?.title, '主任务对话 · Code Reviewer');
    assert.equal(idx.nativeToThread.get('nat-sub-1')?.parentThreadId, 'th-parent');
    assert.equal(idx.subagentToParent.get('thread:subagent:abc12345'), 'th-parent');
    assert.equal(idx.nativeToThread.get('nat-del-1')?.title, '已删除的历史对话');
    assert.equal(idx.threadsById.has('th-deleted'), false, 'deleted thread stays out of active threadsById');

    // 2. Codex session_index.jsonl backfills previously untitled historical Codex error via engine.syncAll()
    const codexNativeId = '01a22807-53a3-77f2-abb2-d6167739bf53';
    writeFileSync(join(dir, 'session_index.jsonl'), JSON.stringify({ id: codexNativeId, thread_name: 'Codex 桌面独立对话' }) + '\n');
    const codexAdapter = createCodexAdapter({
      paths: { codexHome: dir, codexSessionsDir: join(codexHome, 'sessions'), codexArchivedSessionsDir: join(codexHome, 'archived'), t3UserData: dir },
      store,
      pricing: createPricingResolver(''),
      t3State
    });
    const now = Date.now();
    store.replaceSourceRequests('codex-hist', '1', [
      { id: 'cx-err-1', providerDriver: 'codex', accountId: 'codex', nativeSessionId: codexNativeId, t3ThreadId: null, t3ThreadTitle: '', modelId: 'gpt-6.2-astra', modelRaw: 'gpt-6.2-astra', timestampMs: now - 5000, status: 'error', errorCode: 'timeout', errorText: 'timed out' },
      { id: 'rem-err-1', isRemote: true, machineId: 'm-peer', machineLabel: 'MacBook', providerDriver: 'antigravity', accountId: 'Ultra', nativeSessionId: '653002f0-67e4-4525-b43e-4aad8b7c8dba', t3ThreadId: null, t3ThreadTitle: '', modelId: 'gemini-4-hydrogen', modelRaw: 'gemini-4-hydrogen', timestampMs: now - 4000, status: 'error', errorCode: 'eof', errorText: 'unexpected eof' }
    ]);

    const engine = createAnalyticsEngine({
      store,
      settings: { get: () => DEFAULT_SETTINGS },
      antigravityAdapter: { syncAll() {}, collectSessionTitles: () => new Map() },
      codexAdapter,
      quotaAdapter: { readAllQuotas: () => ({ flatWindows: [] }) },
      t3State
    });
    const dash = engine.getDashboardData({ preset: 'all', errorOnlyToday: 'false' }, { now, forceSync: true });
    const cxSession = dash.errorInsights.affectedSessions.find(s => s.sessionKey === codexNativeId);
    assert.equal(cxSession?.title, 'Codex 桌面独立对话');
    assert.equal(cxSession?.hasTitle, true);
    const remSession = dash.errorInsights.affectedSessions.find(s => s.sessionKey === '653002f0-67e4-4525-b43e-4aad8b7c8dba');
    assert.equal(remSession?.hasTitle, false);

    // 3. Verify UI renders friendly fallback instead of raw 36-char UUID and includes data-native on focus button
    const sharedViewsSrc = readFileSync(new URL('../src/ui/shared-views.js', import.meta.url), 'utf8');
    const renderCtx = { console, Date, Math, Number, String, Array, Object, Set, Map, RegExp, JSON, Intl };
    runInNewContext(
      `${sharedViewsSrc}\n;this.__render = (d) => renderErrorTracker(d, { errorOnlyToday: false, includeRetried: true });`,
      renderCtx
    );
    const html = renderCtx.__render(dash);
    assert.match(html, /Codex 桌面独立对话/);
    assert.match(html, /未关联对话 · MacBook \(653002f0\)/);
    assert.match(html, /data-native="01a22807-53a3-77f2-abb2-d6167739bf53"/);
  } finally {
    t3State?.close?.();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('user-canceled requests do not trigger alerts, error insights, unread badges, or degrade model health', () => {
  const monitor = createErrorAlerts(1000);
  const cfg = { ...DEFAULT_SETTINGS.alertConfig, mode: 'every' };
  monitor.evaluate([
    { id: 'c1', timestampMs: 1100, modelId: 'gemini-4-neon', status: 'canceled', errorCode: 'canceled', errorText: 'request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": context canceled by user' },
    { id: 'c2', timestampMs: 1200, modelId: 'gemini-4-neon', status: 'error', errorCode: 'other', errorText: 'context canceled' },
    { id: 'c3', timestampMs: 1300, modelId: 'gemini-4-carbon', status: 'error', errorCode: 'other', errorText: 'request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": context canceled by user', retries: 2 }
  ], cfg, 1400);
  assert.equal(monitor.snapshot().latestSeq, 0);
  assert.equal(monitor.snapshot().latestAlert, null);

  // Real timeout must still alert normally (must not be misclassified as canceled)
  monitor.evaluate([
    { id: 't1', timestampMs: 1500, modelId: 'gemini-4-neon', status: 'error', errorCode: 'timeout', errorText: 'stream reading error: context deadline exceeded' }
  ], cfg, 1600);
  assert.equal(monitor.snapshot().latestSeq, 1);
  assert.equal(monitor.snapshot().latestAlert.errorCode, 'timeout');

  const dir = mkdtempSync(join(tmpdir(), 't3-user-cancel-'));
  const file = join(dir, 'store.sqlite');
  const store = createTelemetryStore(file);
  try {
    const baseNow = +new Date(2026, 10, 30, 10, 0, 0);
    const base = { accountId: 'Ultra', providerDriver: 'antigravity', modelId: 'gemini-4-neon', nativeSessionId: 'nat-c', t3ThreadId: 'th-c', t3ThreadTitle: '用户取消测试会话' };
    store.replaceSourceRequests('src-cancel', '1', [
      { ...base, id: 'ok-1', timestampMs: baseNow - 5000, status: 'success', inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 200 },
      { ...base, id: 'cancel-new', timestampMs: baseNow - 3000, status: 'canceled', outcomeKnown: false, retries: 1, errorCode: 'canceled', errorText: 'request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": context canceled by user', inputTokens: 0, outputTokens: 0 },
      { ...base, id: 'cancel-legacy', timestampMs: baseNow - 2000, status: 'error', outcomeKnown: true, retries: 0, errorCode: 'other', errorText: 'context canceled', inputTokens: 500, cacheReadTokens: 8000, outputTokens: 120 }
    ]);
    const adapter = { syncAll() {} };
    const engine = createAnalyticsEngine({
      store,
      settings: { get: () => ({ ...DEFAULT_SETTINGS, alertConfig: { ...DEFAULT_SETTINGS.alertConfig, mode: 'every' } }) },
      antigravityAdapter: adapter,
      codexAdapter: adapter,
      quotaAdapter: { readAllQuotas: () => ({ flatWindows: [] }) },
      t3State: { readFailedRuns: () => [] }
    });
    engine.tickAlerts(baseNow);
    const alerts = engine.getAlerts();
    assert.equal(alerts.latestSeq, 0);
    assert.equal(alerts.unreadCount, 0);
    assert.equal(alerts.unreadRecoveredCount, 0);
    assert.equal(alerts.unreadIncidents, 0);
    assert.equal(alerts.activeBrokenThreads, 0);

    const dash = engine.getDashboardData({ preset: 'all' }, { now: baseNow });
    assert.equal(dash.errorInsights.summary.totalErrors, 0);
    assert.equal(dash.errorInsights.summary.totalRetriedRecovered, 0);
    assert.equal(dash.errorInsights.summary.totalIncidents, 0);
    assert.equal(dash.errorInsights.affectedSessions.length, 0);
    assert.equal(dash.heatmap.maxErrors, 0);
    assert.equal(dash.summary.models[0].errors, 0);
    assert.equal(dash.summary.models[0].successRate, 100);
    assert.equal(dash.requestsLedger.totals.calls, 3);
    assert.equal(dash.requestsLedger.totals.errors, 0);
    assert.equal(dash.requestsLedger.totals.retried, 0);
    assert.equal(dash.anomalySummary.total, 0);

    const errOnly = engine.getDashboardData({ preset: 'all', status: 'error_or_retried' }, { now: baseNow });
    assert.equal(errOnly.requests.items.length, 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('retryDelayMs aggregates severity tiers in errorInsights, renders graded badges in UI, and exports to CSV', () => {
  const dir = mkdtempSync(join(tmpdir(), 't3-retry-delay-'));
  const file = join(dir, 'store.sqlite');
  const store = createTelemetryStore(file);
  try {
    const baseNow = +new Date(2026, 11, 2, 16, 0, 0);
    const base = { accountId: 'Ultra', providerDriver: 'antigravity', modelId: 'gemini-4-neon', modelRaw: 'Gemini 4 Neon (High)' };
    store.replaceSourceRequests('src-retry', '1', [
      { ...base, id: 'r-minor', nativeSessionId: 's-minor', t3ThreadId: 't-minor', t3ThreadTitle: '短延迟重试会话', timestampMs: baseNow - 30000, status: 'success', retries: 1, retryDelayMs: 4067, durationMs: 6935, ttftMs: 6623, streamingMs: 312, errorCode: 'eof', errorText: 'EOF' },
      { ...base, id: 'r-warn', nativeSessionId: 's-warn', t3ThreadId: 't-warn', t3ThreadTitle: '分钟级重试会话', timestampMs: baseNow - 20000, status: 'success', retries: 1, retryDelayMs: 64110, durationMs: 6800, ttftMs: 5920, streamingMs: 880, errorCode: 'eof', errorText: 'EOF after 1m' },
      { ...base, id: 'r-crit', nativeSessionId: 's-crit', t3ThreadId: 't-crit', t3ThreadTitle: '十分钟超时重试会话', timestampMs: baseNow - 10000, status: 'success', retries: 1, retryDelayMs: 604060, durationMs: 9000, ttftMs: 5000, streamingMs: 4000, errorCode: 'timeout', errorText: 'stream idle timeout (10m0s)' }
    ]);

    const adapter = { syncAll() {} };
    const engine = createAnalyticsEngine({
      store,
      settings: { get: () => DEFAULT_SETTINGS },
      antigravityAdapter: adapter,
      codexAdapter: adapter,
      quotaAdapter: { readAllQuotas: () => ({ flatWindows: [] }) },
      t3State: { readFailedRuns: () => [] }
    });

    const dash = engine.getDashboardData({ preset: 'all' }, { now: baseNow });
    const s = dash.errorInsights.summary;
    assert.equal(s.totalRetryDelayMs, 4067 + 64110 + 604060);
    assert.equal(s.maxRetryDelayMs, 604060);
    assert.equal(s.severeRetryCount, 2);
    assert.equal(s.criticalRetryCount, 1);

    const critSess = dash.errorInsights.affectedSessions.find(x => x.sessionKey === 't-crit');
    assert.equal(critSess.maxRetryDelayMs, 604060);
    assert.equal(critSess.totalRetryDelayMs, 604060);

    // CSV export contains retryDelayMs column and values
    const csvRes = engine.exportRequestsCsv({ preset: 'all' }, { now: baseNow });
    assert.match(csvRes.csv, /"retryDelayMs"/);
    assert.match(csvRes.csv, /"604060"/);

    // UI renders severity-colored badges across error tracker, requests table, and detail view
    const sharedViewsSrc = readFileSync(join(process.cwd(), 'src', 'ui', 'shared-views.js'), 'utf8');
    const ctx = { console };
    runInNewContext(
      `${sharedViewsSrc}\n;this.__err = d => renderErrorTracker(d, { errorOnlyToday: true, includeRetried: true });\n;this.__tbl = d => renderRequestsTableCardHtml(d, {});\n;this.__det = (r, d) => ledDetail(r, d.requests, d);`,
      ctx
    );
    const errHtml = ctx.__err(dash);
    assert.match(errHtml, /pt-badge-muted[^>]*>耽误 4\.1s<\/span>/);
    assert.match(errHtml, /pt-badge-warn[^>]*>耽误 1m04s<\/span>/);
    assert.match(errHtml, /pt-badge-err[^>]*>严重 · 耽误 10m04s<\/span>/);
    assert.match(errHtml, /严重 · 最长重试耽误 10m04s/);
    assert.match(errHtml, /重试耽误 10m04s/);

    const tblHtml = ctx.__tbl(dash);
    assert.match(tblHtml, /重试 1 · 耽误 4\.1s/);
    assert.match(tblHtml, /重试 1 · 耽误 10m04s/);

    const detHtml = ctx.__det(dash.requests.items.find(r => r.id === 'r-crit'), dash);
    assert.match(detHtml, /1 次重试 · 耽误 10m04s/);
    assert.match(detHtml, /重试耽误 10m04s（含失败尝试与退避）/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
