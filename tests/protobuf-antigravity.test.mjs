import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, mkdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { computeAntigravityRetryDelayMs, createAntigravityAdapter, decodeAntigravityGeneration, readAntigravityConversationDb } from '../src/adapters/antigravity.mjs';
import { createTelemetryStore } from '../src/core/telemetry-store.mjs';
import { createPricingResolver } from '../src/core/pricing.mjs';
import { ProtobufDecodeError } from '../src/core/protobuf.mjs';
import { antigravityInstanceHash } from '../src/core/paths.mjs';
import { isModelMismatch } from '../src/analytics/request-ledger.mjs';

function encodeVarint(val) {
  let n = BigInt(val);
  const out = [];
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) b |= 0x80;
    out.push(b);
  } while (n > 0n);
  return Buffer.from(out);
}
function pbVarint(fn, val) {
  return Buffer.concat([encodeVarint((fn << 3) | 0), encodeVarint(val)]);
}
function pbBytes(fn, buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  return Buffer.concat([encodeVarint((fn << 3) | 2), encodeVarint(b.length), b]);
}
function pbDuration(ms) {
  const sec = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1e6;
  return Buffer.concat([pbVarint(1, sec), pbVarint(2, nanos)]);
}

test('antigravityInstanceHash matches T3 Code sha256 directory scheme', () => {
  assert.equal(
    antigravityInstanceHash('work'),
    createHash('sha256').update('work').digest('hex')
  );
  assert.equal(
    antigravityInstanceHash('antigravity'),
    'ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32'
  );
});

test('decodeAntigravityGeneration decodes usage, context, timings, and requestId', () => {
  const usage = Buffer.concat([
    pbVarint(2, 2500),
    pbVarint(3, 800),
    pbVarint(5, 17500),
    pbVarint(9, 300),
    pbVarint(10, 500)
  ]);
  const catGroup = Buffer.concat([pbBytes(1, 'System Prompt'), pbVarint(4, 5000)]);
  const breakdown = pbBytes(1, catGroup);
  const context = Buffer.concat([pbVarint(1, 19800), pbBytes(3, breakdown), pbVarint(4, 512000)]);
  const start = pbBytes(10, context);
  const reqIdEntry = Buffer.concat([pbBytes(1, 'request_id'), pbBytes(2, 'req_abc123')]);
  const chat = Buffer.concat([
    pbBytes(4, usage),
    pbBytes(9, start),
    pbBytes(11, pbDuration(1200)),
    pbBytes(12, pbDuration(3800)),
    pbVarint(14, 1),
    pbBytes(20, reqIdEntry),
    pbBytes(21, 'Gemini 4 Neon (High)')
  ]);
  const gen = Buffer.concat([
    pbBytes(1, chat),
    pbVarint(2, 5),
    pbBytes(4, 'exec_1')
  ]);

  const decoded = decodeAntigravityGeneration(gen);
  assert.equal(decoded.modelRaw, 'Gemini 4 Neon (High)');
  assert.equal(decoded.requestId, 'req_abc123');
  assert.equal(decoded.inputTokens, 2500);
  assert.equal(decoded.cacheReadTokens, 17500);
  assert.equal(decoded.providerInputTokens, 20000);
  assert.equal(decoded.outputTokens, 800);
  assert.equal(decoded.thinkingTokens, 300);
  assert.equal(decoded.ttftMs, 1200);
  assert.equal(decoded.streamingMs, 3800);
  assert.equal(decoded.retries, 1);
  assert.equal(decoded.context.maxTokens, 512000);
  assert.equal(decoded.context.categories[0].label, 'System Prompt');
  assert.deepEqual(decoded.stepIndices, [5]);
});

test('decodeAntigravityGeneration rejects truncated / malformed protobuf and uint64 10th-byte overflow', () => {
  // Unterminated varint (high bit set at end of buffer)
  assert.throws(() => decodeAntigravityGeneration(Buffer.from([0x08, 0x80])), ProtobufDecodeError);
  // Truncated length-delimited field claiming 50 bytes when only 2 exist
  assert.throws(() => decodeAntigravityGeneration(Buffer.from([0x0a, 50, 0x01, 0x02])), ProtobufDecodeError);
  // 10-byte varint with 10th byte = 0x02 (exceeds uint64 max)
  assert.throws(
    () => decodeAntigravityGeneration(Buffer.from([0x08, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02])),
    ProtobufDecodeError
  );
});

test('readAntigravityConversationDb detects compaction checkpoints and counts malformed generations', () => {
  const dir = mkdtempSync(join(tmpdir(), 't3tools-agy-'));
  try {
    const dbPath = join(dir, 'conv1.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);
    `);
    const ts = pbDuration(1795000000000);
    const stepMeta = pbBytes(1, ts);
    db.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)').run(1, 1, stepMeta);
    db.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)').run(2, 23, stepMeta);
    // Insert one corrupted blob
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, Buffer.from([0x0a, 80, 0x01]));
    db.close();

    const parsed = readAntigravityConversationDb(dbPath);
    assert.ok(parsed);
    assert.deepEqual(parsed.compactionStepIndices, [2]);
    assert.equal(parsed.stepTimes.get(1).createdMs, 1795000000000);
    assert.equal(parsed.malformedGenerations, 1);
    assert.equal(parsed.generations.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Antigravity failed generations without stepIndices anchor to last_step_index instead of drifting with db mtimeMs', () => {
  const dir = mkdtempSync(join(tmpdir(), 't3tools-agy-ts-'));
  const store = createTelemetryStore(join(dir, 'store.sqlite'));
  try {
    const accountId = 'antigravity';
    const convDir = join(dir, 'providers', antigravityInstanceHash(accountId), 'antigravity-acp', 'conversations');
    mkdirSync(convDir, { recursive: true });
    const dbPath = join(convDir, 'conv-stable.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);
    `);

    const tStep0 = 1795696065000;
    const tStep2 = 1795696120000;
    db.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)').run(0, 1, pbBytes(1, pbDuration(tStep0)));
    db.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)').run(2, 2, pbBytes(1, pbDuration(tStep2)));

    const retryErr = pbBytes(3, 'request failed: context canceled by user');
    const chatFail = Buffer.concat([
      pbBytes(17, retryErr),
      pbBytes(20, Buffer.concat([pbBytes(1, 'request_id'), pbBytes(2, 'req-fail-0')])),
      pbBytes(20, Buffer.concat([pbBytes(1, 'last_step_index'), pbBytes(2, '0')])),
      pbBytes(21, 'Gemini 4 Neon (High)')
    ]);
    const genFail = Buffer.concat([
      pbBytes(1, chatFail),
      pbBytes(5, 'request failed: context canceled by user')
    ]);
    const chatOk = Buffer.concat([
      pbBytes(4, Buffer.concat([pbVarint(2, 100), pbVarint(3, 50)])),
      pbBytes(20, Buffer.concat([pbBytes(1, 'request_id'), pbBytes(2, 'req-ok-1')])),
      pbBytes(21, 'Gemini 4 Neon (High)')
    ]);
    const genOk = Buffer.concat([
      pbBytes(1, chatOk),
      pbVarint(2, 2)
    ]);

    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, genFail);
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(1, genOk);
    db.close();

    const adapter = createAntigravityAdapter({
      paths: { t3AntigravityProvidersDir: join(dir, 'providers') },
      store,
      pricing: createPricingResolver(''),
      t3State: {
        readProviderInstances: () => new Map(),
        readThreadIndex: () => ({ nativeToThread: new Map([['conv-stable', { threadId: 'th-stable', title: '稳定会话', accountId }]]) })
      }
    });

    const decodedFail = decodeAntigravityGeneration(genFail);
    assert.equal(decodedFail.lastStepIndex, 0);

    // First sync with mtime far after step 0
    const mtime1 = new Date(tStep2 + 60000);
    utimesSync(dbPath, mtime1, mtime1);
    adapter.syncAll();
    let failRow = store.listAllRequests().find(r => r.id === 'req-fail-0');
    assert.equal(failRow.timestampMs, tStep0);
    assert.equal(failRow.retries, 0);
    assert.equal(failRow.status, 'canceled');
    assert.equal(failRow.errorCode, 'canceled');
    assert.equal(failRow.outcomeKnown, false);

    // Touch mtime again (simulating later conversation activity) and re-sync
    const mtime2 = new Date(tStep2 + 300000);
    utimesSync(dbPath, mtime2, mtime2);
    adapter.syncAll();
    failRow = store.listAllRequests().find(r => r.id === 'req-fail-0');
    assert.equal(failRow.timestampMs, tStep0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Antigravity native subagents resolve parent T3 thread title via conversation_summaries.db without polluting parent t3ThreadId', () => {
  const dir = mkdtempSync(join(tmpdir(), 't3tools-agy-subagent-'));
  const store = createTelemetryStore(join(dir, 'store.sqlite'));
  try {
    const accountId = 'Ultra';
    const acpDir = join(dir, 'providers', antigravityInstanceHash(accountId), 'antigravity-acp');
    const convDir = join(acpDir, 'conversations');
    mkdirSync(convDir, { recursive: true });

    // Create conversation_summaries.db with parent -> child -> grandchild + standalone session
    const sumDb = new DatabaseSync(join(acpDir, 'conversation_summaries.db'));
    sumDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        agent_name TEXT,
        parent_conversation_id TEXT
      );
    `);
    const ins = sumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)');
    ins.run('conv-root', 'Root Fallback Title', '', '', '');
    ins.run('conv-child', '', '', 'monitor', 'conv-root');
    ins.run('conv-grandchild', '', '', 'verifier', 'conv-child');
    ins.run('conv-standalone', '', '帮我排查一个问题\n第二行', '', '');
    sumDb.close();

    // Create child conversation .db with one failed generation
    const childDb = new DatabaseSync(join(convDir, 'conv-child.db'));
    childDb.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);
    `);
    childDb.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)').run(0, 1, pbBytes(1, pbDuration(1795700000000)));
    const chatFail = Buffer.concat([
      pbBytes(20, Buffer.concat([pbBytes(1, 'request_id'), pbBytes(2, 'req-sub-err')])),
      pbBytes(20, Buffer.concat([pbBytes(1, 'last_step_index'), pbBytes(2, '0')])),
      pbBytes(21, 'Gemini 4 Carbon')
    ]);
    childDb.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, Buffer.concat([pbBytes(1, chatFail), pbBytes(5, 'upstream timeout')]));
    childDb.close();

    const threadIndex = {
      nativeToThread: new Map([
        ['conv-root', { threadId: 'th-main-1', title: '第三人称修仙法术战斗重制', accountId }]
      ])
    };
    const adapter = createAntigravityAdapter({
      paths: { t3AntigravityProvidersDir: join(dir, 'providers') },
      store,
      pricing: createPricingResolver(''),
      t3State: {
        readProviderInstances: () => new Map([[accountId, { instanceId: accountId, driver: 'antigravity', displayName: accountId }]]),
        readThreadIndex: () => threadIndex
      }
    });

    adapter.syncAll();
    const childRow = store.listAllRequests().find(r => r.id === 'req-sub-err');
    assert.ok(childRow);
    assert.equal(childRow.t3ThreadId, null, 'subagent must not overwrite/pollute parent t3ThreadId');
    assert.equal(childRow.t3ThreadTitle, '第三人称修仙法术战斗重制 · monitor');

    // Verify nested grandchild + standalone preview + focus resolution
    const titles = adapter.collectSessionTitles(threadIndex);
    assert.equal(titles.get('conv-child'), '第三人称修仙法术战斗重制 · monitor');
    assert.equal(titles.get('conv-grandchild'), '第三人称修仙法术战斗重制 · verifier');
    assert.equal(titles.get('conv-standalone'), '帮我排查一个问题 第二行');
    assert.equal(titles.has('conv-root'), false, 'directly linked parent is handled by nativeToThread');
    assert.equal(adapter.resolveFocusThreadId('conv-child', threadIndex), 'th-main-1');
    assert.equal(adapter.resolveFocusThreadId('conv-grandchild', threadIndex), 'th-main-1');

    // Verify syncThreadLinks backfills previously untitled historical records without touching linked rows
    store.replaceSourceRequests('legacy-hist', '1', [
      { id: 'hist-grand', providerDriver: 'antigravity', accountId, nativeSessionId: 'conv-grandchild', t3ThreadId: null, t3ThreadTitle: '', modelId: 'gemini-4-carbon', modelRaw: 'Gemini 4 Carbon', timestampMs: 1795700010000, status: 'error', errorCode: 'timeout' },
      { id: 'hist-root', providerDriver: 'antigravity', accountId, nativeSessionId: 'conv-root', t3ThreadId: 'th-main-1', t3ThreadTitle: '第三人称修仙法术战斗重制', modelId: 'gemini-4-carbon', modelRaw: 'Gemini 4 Carbon', timestampMs: 1795700020000, status: 'success' }
    ]);
    const updated = store.syncThreadLinks(threadIndex.nativeToThread, titles);
    assert.equal(updated, 1);
    const grandRow = store.listAllRequests().find(r => r.id === 'hist-grand');
    assert.equal(grandRow.t3ThreadTitle, '第三人称修仙法术战斗重制 · verifier');
    assert.equal(grandRow.t3ThreadId, null);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('decodeAntigravityGeneration & computeAntigravityRetryDelayMs accurately measure fast EOF, 10m timeout, and boundary retry delays', () => {
  const mkAttempt = (err, backoffMs) => Buffer.concat([
    ...(err ? [pbBytes(3, err)] : []),
    ...(backoffMs != null ? [pbBytes(7, pbDuration(backoffMs))] : [])
  ]);
  const chat = Buffer.concat([
    pbBytes(11, pbDuration(6623)),
    pbBytes(12, pbDuration(312)),
    pbVarint(14, 1),
    pbBytes(17, mkAttempt('request failed: Post "...": EOF', 4000)),
    pbBytes(17, mkAttempt('', null)),
    pbBytes(20, Buffer.concat([pbBytes(1, 'request_id'), pbBytes(2, 'req-eof-1')])),
    pbBytes(20, Buffer.concat([pbBytes(1, 'last_step_index'), pbBytes(2, '2')])),
    pbBytes(21, 'Gemini 4 Neon (High)')
  ]);
  const decoded = decodeAntigravityGeneration(Buffer.concat([pbBytes(1, chat), pbVarint(2, 3)]));
  assert.equal(decoded.retries, 1);
  assert.equal(decoded.retryAttempts[0].backoffMs, 4000);

  // 1) Fast EOF: prev step completes at t0, type=17 fails at t0+61ms, target starts at t0+4067ms
  const t0 = 1796200000000;
  const fastSteps = new Map([
    [1, { stepType: 101, createdMs: t0 - 1, completedMs: t0 }],
    [2, { stepType: 17, createdMs: t0 + 61, completedMs: t0 + 61 }],
    [3, { stepType: 15, createdMs: t0 + 4067, completedMs: t0 + 11002 }]
  ]);
  assert.equal(computeAntigravityRetryDelayMs(decoded, fastSteps, 1), 4067);

  // 2) Slow 10m timeout retry: type=17 fails after 600s, backoff 4s -> 604060ms
  const slowSteps = new Map([
    [1, { stepType: 132, createdMs: t0 - 5000, completedMs: t0 }],
    [2, { stepType: 17, createdMs: t0 + 600040, completedMs: t0 + 600040 }],
    [3, { stepType: 15, createdMs: t0 + 604060, completedMs: t0 + 613000 }]
  ]);
  assert.equal(computeAntigravityRetryDelayMs(decoded, slowSteps, 1), 604060);

  // 3) Consecutive failed generations: must walk back at most `effectiveRetries` type=17 steps
  //    so an earlier generation's type=17 at idx=1 is NOT absorbed into this generation's delay.
  const chainedSteps = new Map([
    [0, { stepType: 15, createdMs: t0 - 700000, completedMs: t0 - 10000 }],
    [1, { stepType: 17, createdMs: t0, completedMs: t0 }],
    [2, { stepType: 17, createdMs: t0 + 4354, completedMs: t0 + 4354 }],
    [3, { stepType: 15, createdMs: t0 + 11781, completedMs: t0 + 700000 }]
  ]);
  const chainedGen = {
    ...decoded,
    retryAttempts: [
      { errorText: 'attempt 1 eof', backoffMs: 7227 },
      { errorText: 'final stream reading error', backoffMs: 9813 }
    ]
  };
  assert.equal(computeAntigravityRetryDelayMs(chainedGen, chainedSteps, 1), 11781);

  // 4) Background prevStep finishing after firstErrStep: falls back to max(target - firstErr, backoff)
  const asyncPrevSteps = new Map([
    [1, { stepType: 132, createdMs: t0 - 15000, completedMs: t0 + 12000 }],
    [2, { stepType: 17, createdMs: t0, completedMs: t0 }],
    [3, { stepType: 15, createdMs: t0 + 4088, completedMs: t0 + 45000 }]
  ]);
  assert.equal(computeAntigravityRetryDelayMs(decoded, asyncPrevSteps, 1), 4088);

  // 5) Missing steps: falls back to protobuf backoffMs
  assert.equal(computeAntigravityRetryDelayMs(decoded, new Map(), 1), 4000);
  assert.equal(computeAntigravityRetryDelayMs(decoded, fastSteps, 0), null);
});

test('antigravity readLiveContext exposes category children, TTFT series, context series, and compaction recovery', () => {
  const dir = mkdtempSync(join(tmpdir(), 't3tools-agy-live-'));
  try {
    const hash = antigravityInstanceHash('antigravity');
    const convDir = join(dir, hash, 'antigravity-acp', 'conversations');
    mkdirSync(convDir, { recursive: true });
    const dbPath = join(convDir, 'conv-live.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);
    `);

    const makeGen = ({ stepIdx, inTok, cacheTok, outTok, ttftMs, streamMs, maxTok, groups }) => {
      const usage = Buffer.concat([
        pbVarint(2, inTok),
        pbVarint(3, outTok),
        pbVarint(5, cacheTok)
      ]);
      const breakdown = Buffer.concat(groups.map(g => {
        const kids = (g.children || []).map(ch => pbBytes(5, Buffer.concat([pbBytes(1, ch.label), pbVarint(3, ch.tokens)])));
        return pbBytes(1, Buffer.concat([pbBytes(1, g.label), pbVarint(4, g.tokens), ...kids]));
      }));
      const context = Buffer.concat([pbVarint(1, inTok + cacheTok), pbBytes(3, breakdown), pbVarint(4, maxTok)]);
      const chat = Buffer.concat([
        pbBytes(4, usage),
        pbBytes(9, pbBytes(10, context)),
        pbBytes(11, pbDuration(ttftMs)),
        pbBytes(12, pbDuration(streamMs)),
        pbBytes(21, 'Gemini 4 Neon (High)')
      ]);
      return Buffer.concat([pbBytes(1, chat), pbVarint(2, stepIdx)]);
    };

    const g1 = makeGen({
      stepIdx: 1,
      inTok: 120_000,
      cacheTok: 0,
      outTok: 400,
      ttftMs: 2800,
      streamMs: 2000,
      maxTok: 500_000,
      groups: [{ label: 'Conversation', tokens: 120_000 }]
    });
    const g2 = makeGen({
      stepIdx: 3,
      inTok: 4_000,
      cacheTok: 36_000,
      outTok: 500,
      ttftMs: 950,
      streamMs: 2500,
      maxTok: 500_000,
      groups: [
        {
          label: 'System Prompt',
          tokens: 15_000,
          children: [
            { label: 'Core Rules', tokens: 10_000 },
            { label: 'Tools', tokens: 5_000 }
          ]
        },
        { label: 'Conversation', tokens: 25_000 }
      ]
    });

    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, g1);
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, g2);
    db.prepare('INSERT INTO steps VALUES (?, ?, ?)').run(1, 15, pbBytes(1, pbDuration(1796000000000)));
    db.prepare('INSERT INTO steps VALUES (?, ?, ?)').run(2, 23, pbBytes(1, pbDuration(1796000010000)));
    db.prepare('INSERT INTO steps VALUES (?, ?, ?)').run(3, 15, pbBytes(1, pbDuration(1796000020000)));
    db.close();

    const adapter = createAntigravityAdapter({
      paths: { t3AntigravityProvidersDir: dir },
      store: null,
      pricing: null,
      t3State: { readProviderInstances: () => new Map(), readThreadIndex: () => ({ nativeToThread: new Map() }) }
    });
    const liveCtx = adapter.readLiveContext('antigravity', 'conv-live');
    assert.ok(liveCtx);
    assert.equal(liveCtx.usedTokens, 40_000);
    assert.equal(liveCtx.maxTokens, 500_000);
    assert.equal(liveCtx.compactions, 1);
    assert.equal(liveCtx.categories.length, 2);
    assert.equal(liveCtx.categories[0].label, 'Conversation');
    assert.equal(liveCtx.categories[1].label, 'System Prompt');
    assert.equal(liveCtx.categories[1].children.length, 2);
    assert.equal(liveCtx.categories[1].children[0].label, 'Core Rules');
    assert.equal(liveCtx.sessionStats.ttftSeries.length, 2);
    assert.equal(liveCtx.sessionStats.contextSeries.length, 2);
    assert.equal(liveCtx.sessionStats.lastCompaction.beforeTokens, 120_000);
    assert.equal(liveCtx.sessionStats.lastCompaction.afterTokens, 40_000);
    assert.equal(liveCtx.sessionStats.lastCompaction.freedTokens, 80_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Antigravity separates requested model (chat.21) and server-returned actual model (chat.19) without false-positive mismatches', () => {
  const dir = mkdtempSync(join(tmpdir(), 't3tools-agy-realmodel-'));
  try {
    const hash = antigravityInstanceHash('antigravity');
    const convDir = join(dir, hash, 'antigravity-acp', 'conversations');
    mkdirSync(convDir, { recursive: true });
    const dbPath = join(convDir, 'conv-models.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);');

    const makeGen = ({ reqId, displayModel, serverModel = '', err = '' }) => {
      const usage = Buffer.concat([pbVarint(2, 1000), pbVarint(3, 200), pbVarint(5, 500)]);
      const parts = [
        pbBytes(4, usage),
        pbBytes(20, Buffer.concat([pbBytes(1, 'request_id'), pbBytes(2, reqId)])),
        pbBytes(21, displayModel)
      ];
      if (serverModel) parts.push(pbBytes(19, serverModel));
      const genParts = [pbBytes(1, Buffer.concat(parts)), pbVarint(2, 1)];
      if (err) genParts.push(pbBytes(5, err));
      return Buffer.concat(genParts);
    };

    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, makeGen({
      reqId: 'req-neon-ok',
      displayModel: 'Gemini Neon (High)',
      serverModel: 'gemini-4-neon'
    }));
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, makeGen({
      reqId: 'req-hydrogen-ok',
      displayModel: 'Gemini 4 Hydrogen (High)',
      serverModel: 'gemini-4-hydrogen-tiered-high'
    }));
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(2, makeGen({
      reqId: 'req-routed-flash',
      displayModel: 'Gemini 4 Hydrogen (Orchestrator)',
      serverModel: 'gemini-flash-worker-agy'
    }));
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(3, makeGen({
      reqId: 'req-failed-no-resp',
      displayModel: 'Gemini 4 Neon (High)',
      serverModel: '',
      err: 'transport error (NotFound, HTTP 404)'
    }));
    for (const [i, suffix] of ['b', 's'].entries()) {
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(4 + i, makeGen({
        reqId: 'req-neon-' + suffix,
        displayModel: 'Gemini Neon (XHigh)',
        serverModel: 'gemini-4-neon-' + suffix
      }));
    }
    const responseOnly = decodeAntigravityGeneration(pbBytes(1, pbBytes(19, 'gemini-4-neon-s')));
    assert.equal(responseOnly.requestedModel, '');
    assert.equal(responseOnly.actualModel, 'gemini-4-neon-s');
    assert.equal(isModelMismatch(responseOnly), false);
    db.prepare('INSERT INTO steps VALUES (?, ?, ?)').run(1, 15, pbBytes(1, pbDuration(1796000000000)));
    db.close();

    const store = createTelemetryStore(':memory:');
    const adapter = createAntigravityAdapter({
      paths: { t3AntigravityProvidersDir: dir },
      store,
      pricing: createPricingResolver(),
      t3State: { readProviderInstances: () => new Map(), readThreadIndex: () => ({ nativeToThread: new Map() }) }
    });
    adapter.syncAll();

    const byId = new Map(store.listAllRequests().map(r => [r.id, r]));

    const neon = byId.get('req-neon-ok');
    assert.equal(neon.requestedModel, 'Gemini Neon (High)');
    assert.equal(neon.actualModel, 'gemini-4-neon');
    assert.equal(neon.modelSource, 'agy-gen-metadata');
    assert.equal(isModelMismatch(neon), false);
    for (const suffix of ['b', 's']) {
      const variant = byId.get('req-neon-' + suffix);
      assert.equal(variant.requestedModel, 'Gemini Neon (XHigh)');
      assert.equal(variant.actualModel, 'gemini-4-neon-' + suffix);
      assert.equal(isModelMismatch(variant), true);
    }

    const hydro = byId.get('req-hydrogen-ok');
    assert.equal(hydro.requestedModel, 'Gemini 4 Hydrogen (High)');
    assert.equal(hydro.actualModel, 'gemini-4-hydrogen-tiered-high');
    assert.equal(isModelMismatch(hydro), false);

    const routed = byId.get('req-routed-flash');
    assert.equal(routed.requestedModel, 'Gemini 4 Hydrogen (Orchestrator)');
    assert.equal(routed.actualModel, 'gemini-flash-worker-agy');
    assert.equal(routed.modelSource, 'agy-gen-metadata');
    assert.equal(isModelMismatch(routed), true);

    const failed = byId.get('req-failed-no-resp');
    assert.equal(failed.requestedModel, 'Gemini 4 Neon (High)');
    assert.equal(failed.actualModel, '');
    assert.equal(failed.modelSource, '');
    assert.equal(isModelMismatch(failed), false);

    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
