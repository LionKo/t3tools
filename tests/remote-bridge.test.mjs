import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { renameSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createSettingsStore } from '../src/core/settings.mjs';
import { createRemoteBridge } from '../src/host/remote-bridge.mjs';
import * as protocol from '../src/host/remote-bridge-protocol.mjs';
import { startDaemon } from '../src/host/daemon.mjs';

function directory(t) {
  const root = mkdtempSync(join(tmpdir(), 't3-bridge-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
async function listen() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}
async function freePort() {
  const server = await listen(),
    port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
function fixture(name, n, threadId = 'same') {
  return {
    updatedAtMs: 10,
    thread: {
      threadId,
      accountId: name,
      title: name,
      recentThreads: ['hidden'],
      streaming: { text: 'hidden' },
      natives: ['hidden'],
      steps: [{ id: name, type: 'command_execution', title: 'hidden command line' }],
      unresolved: false
    },
    context: { accountId: name, tps: n, usedTokens: n * 100, nativeSessionId: 'hidden' },
    quotas: {
      groups: [
        { accountId: name, windows: [{ remainingPercent: n }] },
        { accountId: 'hidden', windows: [] }
      ]
    },
    threadErrors: [{ id: name, errorText: 'hidden', nativeSessionId: 'hidden' }]
  };
}

test('pairing, literal address restrictions and receive-side allowlist', () => {
  const pair = {
    v: 1,
    token: '1'.repeat(64),
    environmentId: 'A',
    url: 'http://machine:9000',
    label: 'Machine'
  };
  const code = protocol.encodePairingCode(pair);
  assert.deepEqual(protocol.decodePairingCode(code), pair);
  for (const invalid of [code + '!', code.slice(0, -6), 't3bridge://v2/', null])
    assert.throws(() => protocol.decodePairingCode(invalid));
  for (const id of ['../foo', 'a%5c', 'a/b', 'a\n', 'a..b', 'a%2fb', null]) assert.equal(protocol.isValidThreadId(id), false);
  for (const id of [
    'same',
    '5b18183f-32d6-4b4b-ad0a-c72c9197b311',
    'thread:subagent:634a8ee92aa62147',
    'thread:delegated-task:command%3Amcp%3Af0c0714e-6542-4c87-b90e-c5591a887666%3Adelegate-task%3Aimplement-t3tools-reliability-fixes-1'
  ]) {
    assert.equal(protocol.isValidThreadId(id), true);
  }
  for (const url of [
    'http://169.254.169.254',
    'http://[::ffff:a9fe:a9fe]',
    'http://[fe80::1]',
    'http://0.0.0.0',
    'http://[::]',
    'http://224.0.0.1',
    'https://user@host',
    'http://host/?',
    'http://host#',
    'http://host/..',
    'ftp://host'
  ]) {
    assert.throws(() => protocol.validateRemoteOrigin(url, { allowLoopbackTunnel: true }));
  }
  for (const host of ['127.3.2.1', '[::ffff:127.0.0.1]', '[::1]', 'localhost']) {
    const url = 'http://' + host + ':9000';
    assert.throws(() => protocol.validateRemoteOrigin(url));
    assert.doesNotThrow(() => protocol.validateRemoteOrigin(url, { allowLoopbackTunnel: true }));
    assert.throws(() =>
      protocol.validateRemoteOrigin(url, { allowLoopbackTunnel: true, blockedPorts: [9000] })
    );
  }
  const payload = protocol.buildSanitizedRemoteLivePayload(fixture('A', 1), {
    environmentId: 'A',
    requestedThreadId: 'same',
    machineLabel: 'A'
  });
  payload.thread.natives = ['hidden'];
  const clean = protocol.validateRemoteLivePayload(payload, {
    expectedEnvironmentId: 'A',
    expectedThreadId: 'same'
  });
  assert.ok(!JSON.stringify(clean).includes('hidden'));
  assert.equal(clean.context.accountId, clean.quotas.groups[0].accountId);
  assert.throws(
    () => protocol.validateRemoteLivePayload(clean, { expectedEnvironmentId: 'B', expectedThreadId: 'same' }),
    /identityMismatch/
  );
});

test('disabled lifecycle, environment file discovery, Tailscale retries and port collision', async (t) => {
  const root = directory(t),
    settings = createSettingsStore(join(root, 'settings.json'));
  const paths = {
    environmentIdPath: join(root, 'environment-id'),
    remoteBridgeSecretsPath: join(root, 'secrets')
  };
  let clock = 0,
    scans = 0,
    addresses = {},
    scheduled = null;
  const bridge = createRemoteBridge({
    paths,
    settings,
    engine: {},
    now: () => clock,
    createHttpListener: (...args) => {
      const server = http.createServer(...args);
      const listen = server.listen.bind(server);
      server.listen = (port, address, done) =>
        listen(port, address === '100.70.1.1' ? '127.0.0.1' : address, done);
      return server;
    },
    networkInterfaces: () => {
      scans++;
      return addresses;
    },
    setTimeout: (fn, delay) => (scheduled = { fn, delay }),
    clearTimeout: () => {
      scheduled = null;
    }
  });
  try {
    await bridge.configure();
    assert.equal(scans, 0);
    assert.equal(scheduled, null);
    assert.equal(existsSync(paths.remoteBridgeSecretsPath), false);
    assert.equal(bridge.localEnvironmentId(), '');
    writeFileSync(paths.environmentIdPath, 'A');
    clock += 501;
    assert.equal(bridge.localEnvironmentId(), 'A');
    settings.update({ remoteBridge: { server: { enabled: true, port: await freePort() } } });
    await bridge.configure();
    assert.equal(bridge.getStatus().state, 'waiting_interface');
    assert.equal(scheduled.delay, 2000);
    await scheduled.fn();
    assert.equal(scheduled.delay, 5000);
    addresses = { vpn: [{ address: '100.70.1.1' }] };
    await scheduled.fn();
    assert.equal(bridge.getStatus().state, 'ambiguous_interface');
    addresses = { Tailscale: [{ address: '100.70.1.1' }] };
    await scheduled.fn();
    assert.equal(bridge.getStatus().state, 'listening');
    addresses = {};
    await scheduled.fn();
    assert.equal(bridge.getStatus().state, 'waiting_interface');
    const occupied = await listen();
    try {
      settings.update({
        remoteBridge: { server: { bindMode: 'custom', bindHost: '127.0.0.1', port: occupied.address().port } }
      });
      await bridge.configure();
      assert.equal(bridge.getStatus().state, 'port_in_use');
    } finally {
      await new Promise((resolve) => occupied.close(resolve));
    }
    await scheduled.fn();
    assert.equal(bridge.getStatus().state, 'listening');
  } finally {
    await bridge.stop();
  }
  assert.equal(scheduled, null);
});

test('two daemons isolate same-ID threads, inherit CDP target, guard mutations and clear disconnected metrics', async (t) => {
  const root = directory(t);
  async function machine(name, n) {
    const home = join(root, name);
    const userdata = join(home, '.t3', 'userdata');
    mkdirSync(userdata, { recursive: true });
    writeFileSync(join(userdata, 'environment-id'), name);
    const db = new DatabaseSync(join(userdata, 'statev2.sqlite'));
    const iso = new Date().toISOString();
    db.exec(`
      CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT,environment_id TEXT,title TEXT,default_provider TEXT,provider_instance_id TEXT,updated_at TEXT,archived_at TEXT,deleted_at TEXT);
      CREATE TABLE orchestration_v2_projection_runs(run_id TEXT,thread_id TEXT,ordinal INTEGER,provider TEXT,provider_instance_id TEXT,provider_thread_id TEXT,status TEXT,requested_at TEXT,completed_at TEXT,payload_json TEXT);
      CREATE TABLE orchestration_v2_projection_turn_items(turn_item_id TEXT,thread_id TEXT,run_id TEXT,ordinal INTEGER,type TEXT,status TEXT,updated_at TEXT,payload_json TEXT);
    `);
    db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?,?,?,?,?,?,NULL,NULL)').run(
      'same',
      name,
      name,
      'codex',
      name,
      iso
    );
    db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      'run',
      'same',
      1,
      'codex',
      name,
      null,
      'completed',
      iso,
      iso,
      '{}'
    );
    db.prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?,?,?,?,?,?)').run(
      name,
      'same',
      'run',
      1,
      'reasoning',
      'completed',
      iso,
      '{}'
    );
    db.close();
    const caches = join(home, '.t3', 'caches');
    mkdirSync(caches);
    writeFileSync(
      join(caches, name + '.json'),
      JSON.stringify({
        instanceId: name,
        driver: 'codex',
        enabled: true,
        usageLimits: { checkedAt: iso, windows: [{ id: 'weekly', label: 'Weekly', usedPercent: 100 - n }] }
      })
    );
    const daemon = await startDaemon({
      pathOverrides: {
        home,
        t3Root: join(home, '.t3'),
        codexHome: join(home, '.codex'),
        appData: home,
        localAppData: home,
        pluginDataDir: join(home, '.t3tools')
      },
      portOverride: 0,
      enableCdp: false,
      enableRemoteUpdateCheck: false
    });
    daemon.ctx.store.replaceSourceRequests(
      'bridge-fixture',
      '1',
      Array.from({ length: n / 11 }, (_, i) => ({
        id: name + i,
        timestampMs: Date.now() - i,
        accountId: name,
        providerDriver: 'codex',
        modelId: name,
        t3ThreadId: 'same',
        nativeSessionId: name,
        inputTokens: n * 100,
        outputTokens: n,
        contextUsedTokens: n * 100,
        streamingMs: 1000,
        durationMs: 1000,
        tps: n,
        tpsKind: 'generation',
        status: 'error',
        errorCode: 'timeout',
        errorText: 'hidden diagnostic'
      }))
    );
    daemon.ctx.engine.tickAlerts();
    return daemon;
  }
  const a = await machine('A', 11),
    b = await machine('B', 22);
  try {
    async function enable(d, name) {
      await d.handleRpc('updateSettings', {
        remoteBridge: {
          server: {
            enabled: true,
            bindMode: 'custom',
            bindHost: '127.0.0.1',
            port: await freePort(),
            machineLabel: name
          }
        }
      });
      return (await d.handleRpc('getRemoteBridgePairingCode')).code;
    }
    const codeA = await enable(a, 'A'),
      codeB = await enable(b, 'B');
    const pair = async (d, code) =>
      d.handleRpc('upsertRemoteBridgePeer', { code, allowLoopbackTunnel: true, verify: true });
    const peer = await pair(a, codeB);
    assert.equal(peer.verified, true);
    assert.equal((await pair(b, codeA)).verified, true);
    const live = (d, env, threadId = 'same') => d.handleRpc('getLive', { environmentId: env, threadId });
    for (const [d, env, n, local] of [
      [a, 'B', 22, 11],
      [b, 'A', 11, 22]
    ]) {
      const snap = await live(d, env);
      assert.equal(snap.context.tps, n);
      assert.equal(snap.context.usedTokens, n * 100);
      assert.equal(snap.thread.steps[0].id, env);
      assert.equal(snap.quotas.groups[0].windows[0].remainingPercent, n);
      assert.equal(snap.globalAlerts.otherUnreadCount, local / 11);
      assert.equal(snap.sidebarUsage.totalTokens, local * 101 * (local / 11));
      const inherited = await (await fetch(d.url + '/api/live')).json();
      assert.equal(inherited.data.target.environmentId, env);
      assert.equal(inherited.data.context.tps, n);
      for (const action of ['focusThread', 'resolveErrors'])
        assert.equal((await d.handleRpc(action, { environmentId: env, threadId: 'same' })).ok, false);
    }
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 31000;
      const expired = await (await fetch(a.url + '/api/live')).json();
      assert.equal(expired.data.remote, null);
      assert.equal(expired.data.target.environmentId, 'A');
    } finally {
      Date.now = realNow;
    }
    assert.equal((await live(a, 'B', 'missing')).remote.status, 'threadNotFound');
    assert.equal((await live(a, 'B', 'same')).context.tps, 22);
    const known = [codeA, codeB].map((code) => protocol.decodePairingCode(code).token);
    await assert.rejects(
      a.handleRpc('updateSettings', { remoteBridge: { server: { machineLabel: known[0] } } })
    );
    const responses = [
      await (await fetch(a.url + '/api/live?environmentId=' + known[1])).text(),
      await a.handleRpc('updateSettings', { remoteBridge: { server: { machineLabel: 'A' } } }),
      readFileSync(a.ctx.paths.pluginSettingsPath, 'utf8')
    ];
    for (const path of ['/api/status', '/api/settings', '/api/live'])
      responses.push(await (await fetch(a.url + path)).text());
    responses.push(await a.handleRpc('parseRemoteBridgePairingCode', { code: codeB }));
    const post = (path, body, auth) =>
      fetch(a.url + '/api/remote-bridge/' + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(auth ? { 'X-T3Tools-Token': a.authToken } : {}) },
        body: JSON.stringify(body)
      });
    assert.equal((await post('pairing-code', {}, false)).status, 401);
    responses.push(await (await post('parse-code', { code: known[0] }, true)).text());
    for (const token of known) assert.ok(!JSON.stringify(responses).includes(token));
    const bUrl = protocol.decodePairingCode(codeB).url;
    const remote = (path, method = 'GET') =>
      fetch(bUrl + path, { method, headers: { Authorization: 'Bearer ' + known[1] } });
    assert.equal((await fetch(bUrl + '/unknown')).status, 401);
    assert.equal((await remote('/unknown')).status, 404);
    assert.equal((await remote('/api/remote/info', 'POST')).status, 405);
    assert.equal((await remote('/api/remote/live')).status, 400);
    const dbPath = b.ctx.paths.stateDbPath;
    b.ctx.t3State.close();
    renameSync(dbPath, dbPath + '.away');
    try {
      const unavailable = await remote('/api/remote/live?threadId=same');
      assert.equal(unavailable.status, 503);
      assert.equal((await unavailable.json()).code, 'DATA_UNAVAILABLE');
    } finally {
      renameSync(dbPath + '.away', dbPath);
    }
    const unknown = protocol.decodePairingCode(codeB);
    const mismatched = protocol.encodePairingCode({ ...unknown, environmentId: 'C' });
    await a.handleRpc('upsertRemoteBridgePeer', { code: mismatched, allowLoopbackTunnel: true });
    assert.equal((await live(a, 'C')).remote.status, 'identityMismatch');
    assert.equal((await live(a, 'C', 'missing')).remote.status, 'identityMismatch');
    await b.handleRpc('rotateRemoteBridgeToken');
    assert.equal((await remote('/api/remote/info')).status, 401);
    assert.equal((await live(a, 'B', 'new')).remote.status, 'unauthorized');
    assert.equal((await live(a, 'B', 'different')).remote.status, 'unauthorized');
    const repaired = await pair(a, (await b.handleRpc('getRemoteBridgePairingCode')).code);
    assert.equal(repaired.id, peer.id);
    assert.equal((await live(a, 'B')).context.tps, 22);
    await b.stop();
    await new Promise((resolve) => setTimeout(resolve, 550));
    const failed = await (await fetch(a.url + '/api/live?environmentId=B&threadId=same')).json();
    assert.equal(failed.ok, true);
    assert.equal(failed.data.remote.status, 'offline');
    assert.equal(failed.data.context, null);
    assert.deepEqual(failed.data.quotas.groups, []);
    assert.equal(failed.data.globalAlerts.otherUnreadCount, 1);
    await a.handleRpc('toggleRemoteBridgePeer', { peerId: peer.id, enabled: false });
    assert.equal((await live(a, 'B')).remote.status, 'disabled');
    await a.handleRpc('removeRemoteBridgePeer', { peerId: peer.id });
    assert.equal((await live(a, 'B')).remote.status, 'unpaired');
    writeFileSync(a.ctx.paths.environmentIdPath, 'invalid/id');
    await new Promise((resolve) => setTimeout(resolve, 510));
    assert.equal((await live(a, 'B')).remote.status, 'localEnvUnknown');
    assert.equal((await live(a, 'A')).context.tps, 11);
    assert.equal((await live(a, 'A', 'missing')).remote.status, 'localEnvUnknown');
  } finally {
    await b.stop();
    await a.stop();
  }
});

test('outbound DNS pinning, single flight, deadlines, blocked ports and config invalidation', async (t) => {
  const root = directory(t),
    settings = createSettingsStore(join(root, 'settings'));
  const paths = {
    environmentIdPath: join(root, 'environment'),
    remoteBridgeSecretsPath: join(root, 'private')
  };
  writeFileSync(paths.environmentIdPath, 'A');
  let lookups = 0,
    clock = 1000,
    answer = [{ address: '127.0.0.1' }],
    pending,
    calls = 0,
    portBlock = 0;
  let gate = null,
    response = null;
  const listener = http.createServer((req, res) => {
    calls++;
    const id = new URL(req.url, 'http://localhost').searchParams.get('threadId');
    const payload = protocol.buildSanitizedRemoteLivePayload(fixture('B', 20, id), {
      environmentId: 'B',
      machineLabel: 'B',
      requestedThreadId: id
    });
    res.end(response ?? JSON.stringify({ ok: true, data: payload }));
  });
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  const bridge = createRemoteBridge({
    paths,
    settings,
    engine: { getLocalCommonShell: () => ({}) },
    getLocalPort: () => portBlock,
    now: () => clock,
    dnsLookup: async (host) => {
      assert.equal(host, 'peer.invalid');
      lookups++;
      if (gate) await gate.promise;
      return answer;
    },
    setTimeout: (fn, delay) => {
      assert.equal(delay, 7000);
      pending = fn;
      return 1;
    },
    clearTimeout: () => {}
  });
  try {
    await bridge.manage('upsertRemoteBridgePeer', {
      environmentId: 'B',
      url: 'http://peer.invalid:' + port,
      label: 'B',
      token: 'a'.repeat(64),
      allowLoopbackTunnel: true
    });
    const read = (id) => bridge.fetchRemoteLive('B', id);
    const results = await Promise.all([read('same'), read('same')]);
    assert.ok(results.every((r) => r.context.tps === 20));
    assert.equal(calls, 1);
    assert.equal(lookups, 1);
    await read('same');
    assert.equal(calls, 1);
    clock += 501;
    await read('same');
    assert.equal(calls, 2);
    portBlock = port;
    assert.equal((await read('blocked')).remote.status, 'offline');
    assert.equal(calls, 2);
    portBlock = 0;
    await bridge.configure();
    answer = [{ address: '::ffff:169.254.169.254' }];
    assert.equal((await read('metadata')).remote.status, 'offline');
    assert.equal(calls, 2);
    answer = [{ address: '127.0.0.1' }];
    clock += 1999;
    await read('different');
    assert.equal(calls, 2);
    clock++;
    await read('different');
    assert.equal(calls, 3);
    response = 'x'.repeat(524289);
    assert.equal((await read('oversize')).remote.status, 'incompatible');
    response = null;
    assert.equal((await read('again')).remote.status, 'incompatible');
    await bridge.configure();
    gate = Promise.withResolvers();
    const expires = read('deadline');
    pending();
    assert.equal((await expires).remote.status, 'offline');
    gate.resolve();
    gate = null;
    await bridge.configure();
    gate = Promise.withResolvers();
    const stale = read('stale');
    await bridge.configure();
    assert.equal((await stale).remote.status, 'reconfigured');
    gate.resolve();
    gate = null;
    assert.equal((await read('fresh')).remote.status, 'connected');
  } finally {
    await bridge.stop();
    await new Promise((resolve) => listener.close(resolve));
  }
});

test('review regressions: origin restriction, missing local env on old DB, encoded pairing redaction, ackErrors guard, port range and HTTP error codes', async (t) => {
  // P2-4: port validation rejects < 1024 and fractional ports
  assert.throws(() => protocol.sanitizeBridgeConfig({ server: { port: 80 } }));
  assert.throws(() => protocol.sanitizeBridgeConfig({ server: { port: 17374.9 } }));
  assert.equal(protocol.sanitizeBridgeConfig({ server: { port: 17374 } }).server.port, 17374);

  const root = directory(t);
  const t3Root = join(root, '.t3');
  const userData = join(t3Root, 'userdata');
  mkdirSync(userData, { recursive: true });
  writeFileSync(join(userData, 'server-runtime.json'), JSON.stringify({ origin: 'http://127.0.0.1:3773' }));

  // Older DB WITHOUT environment_id column and WITHOUT environment-id file
  const db = new DatabaseSync(join(userData, 'statev2.sqlite'));
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads(
      thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, default_provider TEXT,
      provider_instance_id TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT
    );
    INSERT INTO orchestration_v2_projection_threads VALUES ('t-old','p1','Local Old','codex','codex','2026-01-01T00:00:00Z',NULL,NULL);
  `);
  db.close();

  const daemon = await startDaemon({
    pathOverrides: {
      home: root,
      appData: root,
      localAppData: root,
      t3Root,
      codexHome: join(root, '.codex'),
      pluginDataDir: join(root, '.t3tools')
    },
    portOverride: 0,
    enableCdp: false,
    enableRemoteUpdateCheck: false,
    enableAppUpdateCheck: false
  });
  let unauthSrv = null;
  try {
    const base = daemon.url;
    const authHeaders = { 'Content-Type': 'application/json', 'X-T3Tools-Token': daemon.authToken };

    // P1-4: missing local environment-id + old DB without environment_id column must return localEnvUnknown for explicit env
    const oldDbRes = await fetch(`${base}/api/live?environmentId=remote-env-1&threadId=t-old&allowFallback=0`);
    const oldDbJson = await oldDbRes.json();
    assert.equal(oldDbJson.ok, true);
    assert.equal(oldDbJson.data.remote?.status, 'localEnvUnknown');
    assert.equal(oldDbJson.data.thread?.unresolved, true);
    assert.equal(oldDbJson.data.context, null);

    // Legacy thread-only request without environmentId still works locally
    const localOnlyRes = await fetch(`${base}/api/live?threadId=t-old&allowFallback=0`);
    const localOnlyJson = await localOnlyRes.json();
    assert.equal(localOnlyJson.ok, true);
    assert.equal(localOnlyJson.data.remote, null);
    assert.equal(localOnlyJson.data.thread?.threadId, 't-old');

    // Now create local environment-id file and enable bridge server
    writeFileSync(join(userData, 'environment-id'), '11111111-1111-4111-8111-111111111111');
    const bridgePort = await freePort();
    const enableRes = await fetch(`${base}/api/settings`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        remoteBridge: {
          server: { enabled: true, bindMode: 'custom', bindHost: '127.0.0.1', port: bridgePort, machineLabel: 'HostA' }
        }
      })
    });
    assert.equal(enableRes.status, 200);

    // P1-2: cross-origin T3 runtime origin MUST be rejected on GET / and POST /api/remote-bridge/pairing-code
    const htmlCross = await fetch(`${base}/`, { headers: { Origin: 'http://127.0.0.1:3773' } });
    assert.equal(htmlCross.status, 403);
    const codeCross = await fetch(`${base}/api/remote-bridge/pairing-code`, {
      method: 'POST',
      headers: { ...authHeaders, Origin: 'http://127.0.0.1:3773' },
      body: '{}'
    });
    assert.equal(codeCross.status, 403);

    // Same-origin (daemon origin) pairing-code request succeeds and returns unredacted code
    const codeSame = await fetch(`${base}/api/remote-bridge/pairing-code`, {
      method: 'POST',
      headers: { ...authHeaders, Origin: base },
      body: '{}'
    });
    assert.equal(codeSame.status, 200);
    const codeJson = await codeSame.json();
    assert.ok(codeJson.ok && codeJson.data?.code?.startsWith('t3bridge://v1/'));

    // P1-5: encoded pairing code pasted into public settings MUST be rejected
    const leakAttempt = await fetch(`${base}/api/settings`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ multiMachineSync: { syncDir: codeJson.data.code } })
    });
    assert.equal(leakAttempt.status, 400);
    const settingsGet = await (await fetch(`${base}/api/settings`)).text();
    assert.ok(!settingsGet.includes('t3bridge://v1/'));

    // P1-6: remote-scoped ackErrors is blocked as read-only
    const ackRes = await fetch(`${base}/api/errors/ack`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ environmentId: '22222222-2222-4222-8222-222222222222' })
    });
    const ackJson = await ackRes.json();
    assert.equal(ackJson.data?.ok, false);
    assert.match(String(ackJson.data?.reason || ''), /read-only/i);

    // P2-3: allowlisted bridge error codes are preserved over HTTP 400
    const badParse = await fetch(`${base}/api/remote-bridge/parse-code`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ code: 'not-a-valid-code' })
    });
    assert.equal(badParse.status, 400);
    const badParseJson = await badParse.json();
    assert.equal(badParseJson.code, 'Invalid pairing code');

    // P2-1: upsertRemoteBridgePeer returns verifyStatus for permanent failure (unauthorized)
    unauthSrv = http.createServer((_req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ ok: false, code: 'UNAUTHORIZED' }));
    });
    await new Promise((resolve) => unauthSrv.listen(0, '127.0.0.1', resolve));
    const peerCode401 = protocol.encodePairingCode({
      v: 1,
      environmentId: '22222222-2222-4222-8222-222222222222',
      label: 'UnauthPeer',
      url: `http://127.0.0.1:${unauthSrv.address().port}`,
      token: 'b'.repeat(64)
    });
    const upsertRes = await fetch(`${base}/api/remote-bridge/peers/upsert`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ code: peerCode401, allowLoopbackTunnel: true, verify: true })
    });
    assert.equal(upsertRes.status, 200);
    const upsertJson = await upsertRes.json();
    assert.equal(upsertJson.data?.verified, false);
    assert.equal(upsertJson.data?.verifyStatus, 'unauthorized');
  } finally {
    if (unauthSrv) {
      await new Promise((resolve) => {
        unauthSrv.close(resolve);
        unauthSrv.closeAllConnections?.();
      });
    }
    await daemon.stop('test done');
  }
});

test('auto-resolves local and peer labels via Tailscale / remote report while allowing manual rename and reset', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 't3-bridge-labels-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const envPath = join(dir, 'environment-id');
  writeFileSync(envPath, '11111111-1111-4111-8111-111111111111');
  const settings = createSettingsStore(join(dir, 'settings.json'));
  const port = await freePort();
  settings.update({
    remoteBridge: {
      server: { enabled: true, port, bindMode: 'custom', bindHost: '127.0.0.1', advertiseUrl: `http://127.0.0.1:${port}`, machineLabel: '' }
    }
  });

  const peerToken = 'c'.repeat(64);
  const peerEnvId = '22222222-2222-4222-8222-222222222222';
  const bridge = createRemoteBridge({
    paths: { environmentIdPath: envPath, remoteBridgeSecretsPath: join(dir, 'secrets.json') },
    settings,
    engine: {
      getLocalCommonShell: () => ({ updatedAtMs: Date.now() }),
      getExactLocalThreadSnapshot: async () => ({ thread: { unresolved: true } })
    },
    version: '0.1.11',
    getLocalPort: () => 17373,
    hostnameFn: () => 'FallbackHost',
    tailscaleProbe: async () => ({
      selfName: 'ReadyToWork',
      peersByIp: new Map([['100.64.1.74', 'Knight']])
    }),
    httpRequest: (_url, _opts, cb) => {
      const listeners = new Map();
      const req = {
        on(evt, fn) { listeners.set(evt, fn); return req; },
        destroy() {},
        end() {
          queueMicrotask(() => {
            const resListeners = new Map();
            const payload = JSON.stringify({
              ok: true,
              data: {
                protocolVersion: 1,
                environmentId: peerEnvId,
                machineLabel: 'KnightRemote',
                requestedThreadId: 'thread-1',
                updatedAtMs: Date.now(),
                thread: {
                  unresolved: false,
                  threadId: 'thread-1',
                  title: 'Demo',
                  accountId: 'acc',
                  selectedModel: 'gemini-4-neon',
                  phase: 'completed',
                  phaseLabel: '已完成',
                  queuedRuns: 0,
                  totalSteps: 0,
                  run: null,
                  steps: []
                },
                context: null,
                quotas: { updatedAtMs: null, groups: [], flatWindows: [] },
                threadErrors: []
              }
            });
            const res = {
              statusCode: 200,
              on(evt, fn) { resListeners.set(evt, fn); return res; }
            };
            cb(res);
            resListeners.get('data')?.(Buffer.from(payload));
            resListeners.get('end')?.();
          });
        }
      };
      return req;
    }
  });
  t.after(() => bridge.stop());

  await bridge.configure();
  const { code: localCode } = await bridge.manage('getRemoteBridgePairingCode');
  assert.equal(protocol.decodePairingCode(localCode).label, 'ReadyToWork');
  assert.equal(bridge.getStatus().defaultMachineLabel, 'ReadyToWork');
  assert.equal(bridge.getStatus().resolvedMachineLabel, 'ReadyToWork');

  // Pairing code with empty label resolves preview + peer status from Tailscale IP automatically
  const emptyLabelPeerCode = protocol.encodePairingCode({
    v: 1,
    environmentId: peerEnvId,
    label: '',
    url: 'http://100.64.1.74:17374',
    token: peerToken
  });
  const parsed = await bridge.manage('parseRemoteBridgePairingCode', { code: emptyLabelPeerCode });
  assert.equal(parsed.label, 'Knight');

  const saved = await bridge.manage('upsertRemoteBridgePeer', { code: emptyLabelPeerCode, verify: false });
  assert.equal(saved.label, '');
  assert.equal(bridge.getStatus().peerResolvedLabels[saved.id], 'Knight');

  // After live fetch, remote-reported machineLabel overrides Tailscale when manual label is empty
  const liveAuto = await bridge.fetchRemoteLive(peerEnvId, 'thread-1');
  assert.equal(liveAuto.remote.status, 'connected');
  assert.equal(liveAuto.remote.peerLabel, 'KnightRemote');

  // Manual rename overrides both remote report and Tailscale
  const renamed = await bridge.manage('renameRemoteBridgePeer', { peerId: saved.id, label: '办公室主力机' });
  assert.equal(renamed.peer.label, '办公室主力机');
  assert.equal(bridge.getStatus().peerResolvedLabels[saved.id], '办公室主力机');
  const liveCustom = await bridge.fetchRemoteLive(peerEnvId, 'thread-1');
  assert.equal(liveCustom.remote.peerLabel, '办公室主力机');

  // Reject secret leakage in rename
  await assert.rejects(
    () => bridge.manage('renameRemoteBridgePeer', { peerId: saved.id, label: peerToken }),
    /Invalid bridge configuration|Credentials cannot appear in settings/
  );

  // Clearing custom label restores automatic detection
  await bridge.manage('renameRemoteBridgePeer', { peerId: saved.id, label: '' });
  assert.equal(bridge.getStatus().peerResolvedLabels[saved.id], 'KnightRemote');
});

test('transient 503 fast-retry and stale-grace prevent brief TPS/panel drops without cross-thread leakage', async (t) => {
  const root = directory(t);
  const settings = createSettingsStore(join(root, 'settings.json'));
  const paths = {
    environmentIdPath: join(root, 'environment-id'),
    remoteBridgeSecretsPath: join(root, 'secrets.json')
  };
  writeFileSync(paths.environmentIdPath, 'local-env');

  let clock = 10000;
  let calls = 0;
  let mode = 'ok'; // 'ok' | '503-once' | '503-always' | '404' | '401'
  let tpsVal = 128;

  const listener = http.createServer((req, res) => {
    calls++;
    const id = new URL(req.url, 'http://localhost').searchParams.get('threadId');
    if (mode === '503-once') {
      mode = 'ok';
      res.writeHead(503, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ ok: false, code: 'DATA_UNAVAILABLE' }));
      return;
    }
    if (mode === '503-always') {
      res.writeHead(503, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ ok: false, code: 'DATA_UNAVAILABLE' }));
      return;
    }
    if (mode === '404') {
      res.writeHead(404, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ ok: false, code: 'THREAD_NOT_FOUND' }));
      return;
    }
    if (mode === '401') {
      res.writeHead(401, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ ok: false, code: 'UNAUTHORIZED' }));
      return;
    }
    const payload = protocol.buildSanitizedRemoteLivePayload(fixture('Knight', tpsVal, id), {
      environmentId: 'remote-knight',
      machineLabel: 'Knight',
      requestedThreadId: id
    });
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({ ok: true, data: payload }));
  });
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;

  const bridge = createRemoteBridge({
    paths,
    settings,
    engine: { getLocalCommonShell: () => ({}) },
    now: () => clock,
    setTimeout: (fn, delay) => globalThis.setTimeout(fn, delay === 150 ? 10 : delay),
    clearTimeout: (id) => globalThis.clearTimeout(id)
  });
  t.after(async () => {
    await bridge.stop();
    await new Promise((resolve) => listener.close(resolve));
  });

  await bridge.manage('upsertRemoteBridgePeer', {
    environmentId: 'remote-knight',
    url: `http://127.0.0.1:${port}`,
    label: 'Knight',
    token: 'c'.repeat(64),
    allowLoopbackTunnel: true
  });

  // 1. Initial fetch establishes lastGood for th-1
  const first = await bridge.fetchRemoteLive('remote-knight', 'th-1');
  assert.equal(first.remote.status, 'connected');
  assert.equal(first.context.tps, 128);
  assert.equal(calls, 1);

  // 2. Single 503 DATA_UNAVAILABLE auto-retries once and returns fresh connected snapshot
  clock += 1000;
  tpsVal = 144;
  mode = '503-once';
  const retried = await bridge.fetchRemoteLive('remote-knight', 'th-1');
  assert.equal(retried.remote.status, 'connected');
  assert.equal(retried.context.tps, 144);
  assert.equal(calls, 3); // 1 initial + 1 failed 503 + 1 fast retry

  // 3. Persistent 503 holds lastGood for exact same thread up to 2 transient misses (within 10s),
  //    never leaks to another threadId, and transitions to offline on the 3rd consecutive miss
  mode = '503-always';
  clock += 1000;
  const grace1 = await bridge.fetchRemoteLive('remote-knight', 'th-1');
  assert.equal(grace1.remote.status, 'connected');
  assert.equal(grace1.context.tps, 144);

  // Different thread must NOT inherit th-1's lastGood snapshot
  const otherThread = await bridge.fetchRemoteLive('remote-knight', 'th-2');
  assert.equal(otherThread.remote.status, 'offline');
  assert.equal(otherThread.context, null);

  // After backoff expires and connection recovers, th-1 refreshes cleanly
  mode = 'ok';
  tpsVal = 160;
  clock += 2500;
  const recovered = await bridge.fetchRemoteLive('remote-knight', 'th-1');
  assert.equal(recovered.remote.status, 'connected');
  assert.equal(recovered.context.tps, 160);

  // Verify 4 grace misses followed by 5th miss -> offline
  mode = '503-always';
  for (let i = 0; i < 4; i++) {
    clock += 1000;
    const grace = await bridge.fetchRemoteLive('remote-knight', 'th-1');
    assert.equal(grace.remote.status, 'connected');
    assert.equal(grace.remote.stale, true);
  }
  clock += 1000;
  const fifthMiss = await bridge.fetchRemoteLive('remote-knight', 'th-1');
  assert.equal(fifthMiss.remote.status, 'offline');
  assert.equal(fifthMiss.context, null);

  // 4. Permanent auth failure never serves stale data
  mode = 'ok';
  clock += 2500;
  assert.equal((await bridge.fetchRemoteLive('remote-knight', 'th-1')).remote.status, 'connected');
  mode = '401';
  clock += 1000;
  const unauth = await bridge.fetchRemoteLive('remote-knight', 'th-1');
  assert.equal(unauth.remote.status, 'unauthorized');
  assert.equal(unauth.context, null);
});

test('remote bridge reuses keep-alive connections, gzips large payloads, serves 304 Not Modified, and supports colon thread IDs', async (t) => {
  const root = directory(t);
  const srvSettings = createSettingsStore(join(root, 'srv-settings.json'));
  const cliSettings = createSettingsStore(join(root, 'cli-settings.json'));
  const srvEnvPath = join(root, 'srv-env');
  const cliEnvPath = join(root, 'cli-env');
  writeFileSync(srvEnvPath, 'env-work');
  writeFileSync(cliEnvPath, 'env-knight');

  const subagentId = 'thread:delegated-task:command%3Amcp%3Af0c0714e-6542-4c87-b90e-c5591a887666%3Adelegate-task%3Afix-1';
  let clock = 50000;
  let tpsVal = 152;
  let serverConnCount = 0;
  let observedRequests = [];

  const port = await freePort();
  srvSettings.update({
    remoteBridge: {
      server: { enabled: true, bindMode: 'custom', bindHost: '127.0.0.1', port, machineLabel: 'Work' }
    }
  });

  const makeLargeSnapshot = () => ({
    updatedAtMs: clock,
    thread: {
      threadId: subagentId,
      accountId: 'Ultra',
      title: 'Subagent task',
      phase: 'completed',
      phaseLabel: '已完成',
      unresolved: false,
      run: { runId: 'r1', ordinal: 1, status: 'completed', startedAtMs: 1000, completedAtMs: 2000, durationMs: 1000 },
      steps: Array.from({ length: 80 }, (_, i) => ({
        id: `step-${i}`,
        ordinal: i + 1,
        type: 'reasoning',
        status: 'completed',
        phase: 'thinking',
        phaseLabel: '思考',
        title: `Analyzing remote bridge performance step ${i} with detailed context`,
        durationMs: 120
      }))
    },
    context: {
      accountId: 'Ultra',
      providerDriver: 'antigravity',
      modelId: 'gemini-4-neon',
      tps: tpsVal,
      usedTokens: 42000,
      maxTokens: 512000,
      usedPercent: 8.2,
      cacheAgeMs: 5000,
      cacheRemainingMs: 295000,
      cacheWindowMs: 300000
    },
    quotas: {
      updatedAtMs: clock,
      groups: [{ accountId: 'Ultra', displayName: 'Ultra', driver: 'antigravity', windows: [{ windowId: 'w1', remainingPercent: 88, remainingTimeMs: 3600000 }] }]
    },
    threadErrors: []
  });

  const serverBridge = createRemoteBridge({
    paths: { environmentIdPath: srvEnvPath, remoteBridgeSecretsPath: join(root, 'srv-secrets.json') },
    settings: srvSettings,
    engine: {
      getLocalCommonShell: () => ({}),
      getExactLocalThreadSnapshot: async (tid) => (tid === subagentId ? makeLargeSnapshot() : { thread: { unresolved: true } })
    },
    now: () => clock,
    createHttpListener: (...args) => {
      const srv = http.createServer(...args);
      srv.on('connection', () => { serverConnCount++; });
      srv.on('request', (req, res) => {
        const origWriteHead = res.writeHead.bind(res);
        res.writeHead = (statusCode, headers) => {
          observedRequests.push({
            url: req.url,
            ifNoneMatch: req.headers['if-none-match'] || '',
            acceptEncoding: req.headers['accept-encoding'] || '',
            statusCode,
            contentEncoding: headers?.['Content-Encoding'] || '',
            etag: headers?.ETag || ''
          });
          return origWriteHead(statusCode, headers);
        };
      });
      return srv;
    }
  });

  const clientBridge = createRemoteBridge({
    paths: { environmentIdPath: cliEnvPath, remoteBridgeSecretsPath: join(root, 'cli-secrets.json') },
    settings: cliSettings,
    engine: { getLocalCommonShell: () => ({}) },
    now: () => clock
  });

  t.after(async () => {
    await clientBridge.stop();
    await serverBridge.stop();
  });

  await serverBridge.configure();
  const { code } = await serverBridge.manage('getRemoteBridgePairingCode');
  await clientBridge.manage('upsertRemoteBridgePeer', { code, allowLoopbackTunnel: true, verify: true });

  // 1. First live fetch gets gzipped 200 OK with ETag for colon-containing delegated threadId
  const first = await clientBridge.fetchRemoteLive('env-work', subagentId);
  assert.equal(first.remote.status, 'connected');
  assert.equal(first.context.tps, 152);
  assert.equal(first.thread.steps.length, 80);
  assert.equal(first.quotas.groups.length, 1);
  const live1 = observedRequests.find((r) => r.url.startsWith('/api/remote/live'));
  assert.equal(live1.statusCode, 200);
  assert.equal(live1.contentEncoding, 'gzip');
  assert.ok(live1.etag.startsWith('"'));

  // 2. Second live fetch after cache TTL with unchanged state hits 304 Not Modified over reused Keep-Alive socket
  clock += 2500;
  const second = await clientBridge.fetchRemoteLive('env-work', subagentId);
  assert.equal(second.remote.status, 'connected');
  assert.equal(second.context.tps, 152);
  assert.equal(second.context.cacheRemainingMs, 292500);
  assert.equal(second.quotas.groups[0].windows[0].remainingTimeMs, 3597500);
  const liveReqs = observedRequests.filter((r) => r.url.startsWith('/api/remote/live'));
  assert.equal(liveReqs.length, 2);
  assert.equal(liveReqs[1].statusCode, 304);
  assert.equal(liveReqs[1].ifNoneMatch, live1.etag);

  // 3. When remote metrics change, ETag changes and server returns fresh gzipped 200 OK over the same socket
  clock += 2500;
  tpsVal = 178;
  const third = await clientBridge.fetchRemoteLive('env-work', subagentId);
  assert.equal(third.remote.status, 'connected');
  assert.equal(third.context.tps, 178);
  const liveReqs3 = observedRequests.filter((r) => r.url.startsWith('/api/remote/live'));
  assert.equal(liveReqs3.length, 3);
  assert.equal(liveReqs3[2].statusCode, 200);
  assert.equal(liveReqs3[2].contentEncoding, 'gzip');
  assert.notEqual(liveReqs3[2].etag, live1.etag);

  // Keep-alive reused the TCP connection across /info + 3x /live polls (at most 2 connections: verify + peer live)
  assert.ok(serverConnCount <= 2, `Expected keep-alive socket reuse (<= 2 connections), got ${serverConnCount}`);
});

test('mesh auto discovery authenticates the target before switching, rejects replay and never forwards a bearer', async t => {
  const { mergeDirectory, challenge, authenticate } = await import('../src/host/bridge-mesh.mjs');
  const key = 'a'.repeat(64);
  const req = { method: 'GET', url: '/api/remote/info', headers: challenge(key, 'A', 'B', '/api/remote/info', '').headers };
  const seen = new Map();
  assert.equal(authenticate(req, key, 'C', seen), null);
  assert.ok(authenticate(req, key, 'B', seen));
  assert.equal(authenticate(req, key, 'B', seen), null);
  const root = directory(t);
  const port = await freePort();
  const make = (id, opts) => {
    const paths = { environmentIdPath: join(root, id), remoteBridgeSecretsPath: join(root, id + '.private') };
    writeFileSync(paths.environmentIdPath, id);
    const settings = createSettingsStore(join(root, id + '.json'));
    if (id === 'B') settings.update({remoteBridge:{server:{enabled:true,port}}});
    const bridge = createRemoteBridge({ paths, settings, engine:{
      getExactLocalThreadSnapshot: async id => fixture('B', 17, id), getLocalCommonShell: () => ({})
    }, ...opts });
    t.after(() => bridge.stop());
    return bridge;
  };
  const ts = {BackendState:'Running',Peer:{one:{HostName:'Knight',TailscaleIPs:['100.64.1.74'],Online:true}}};
  const prism = {tun_active:true,logged_in:true,backend_state:'Running',peers:[
    {hostname:'prismdesk-knight',tailscale_ip:'100.64.2.104',online:true},
    {hostname:'prismdesk-knight',tailscale_ip:'100.64.2.106',online:true}
  ]};
  assert.equal(mergeDirectory(null, {...prism,tun_active:false}).nodes.length, 0);
  let directoryData = mergeDirectory(ts,null), tick = 0;
  const b = make('B', {
    hostnameFn: () => 'KNIGHT', tailscaleProbe: async () => ({selfName:'prismdesk-knight'}),
    networkInterfaces: () => ({PrismDesk:[{address:'100.64.2.106'}],Tailscale:[{address:'100.64.1.74'}]}),
    createHttpListener: (...args) => {
      const s = http.createServer(...args), listen = s.listen.bind(s);
      s.listen = (p,host,done) => listen(p,host.endsWith('.74') ? '127.0.0.2' : '127.0.0.1',done);
      return s;
    }
  });
  await b.configure();
  assert.equal(b.getStatus().boundHosts.length,2);
  const {code} = await b.manage('getRemoteBridgePairingCode');
  assert.equal(protocol.decodePairingCode(code).autoHost,'knight');
  const sent = [];
  const impostor = http.createServer((req,res) => res.end(JSON.stringify({ok:true,data:{protocolVersion:1,environmentId:'B'}})));
  await new Promise(resolve => impostor.listen(0,'127.0.0.1',resolve));
  t.after(() => { impostor.closeAllConnections(); impostor.close(); });
  const a = make('A', {
    now: () => tick, tailscaleProbe: async () => directoryData,
    httpRequest(url, opts, cb) {
      sent.push({host:url.hostname,headers:opts.headers});
      const copy = new URL(url);
      const wrong = url.hostname.endsWith('.104') || !directoryData.nodes.some(n => n.ip === url.hostname);
      if (wrong) copy.port = impostor.address().port;
      copy.hostname = url.hostname.endsWith('.74') ? '127.0.0.2' : '127.0.0.1';
      return http.request(copy,opts,cb);
    }
  });
  await a.configure();
  const peer = await a.manage('upsertRemoteBridgePeer',{code,verify:true});
  assert.equal(peer.verifyStatus,'verified');
  const live = () => a.fetchRemoteLive('B','thread:x');
  assert.equal((await live()).context.tps,17);
  assert.equal(a.getStatus().peerRoutes[peer.id].provider,'Tailscale');
  tick += 1000;
  assert.equal((await live()).remote.status,'connected');
  assert.ok(sent.some(r => r.headers['If-None-Match']));
  directoryData = mergeDirectory(null,prism);
  tick += 1000;
  // The old address now answers as a different device. No settings changes or restart.
  assert.equal((await live()).context.tps,17);
  assert.equal(a.getStatus().peerRoutes[peer.id].url,'http://100.64.2.106:' + port);
  assert.ok(sent.some(r=>r.host.endsWith('.104')));
  assert.ok(sent.every(r=>!r.headers.Authorization && r.headers['x-bridge-mac']));
  directoryData = mergeDirectory(null,{...prism, peers:prism.peers.slice(0,1)});
  await a.configure();
  assert.equal((await live()).remote.status,'identityMismatch');
  assert.equal(a.getStatus().peerRoutes[peer.id],undefined);
  directoryData = mergeDirectory(ts,null);
  tick += 5000;
  assert.equal((await live()).remote.status,'connected');
  await a.manage('toggleRemoteBridgePeer',{peerId:peer.id,autoDiscover:false});
  assert.equal(a.getStatus().peerRoutes[peer.id], undefined);
  assert.equal((await live()).remote.status,'connected');
  await a.manage('toggleRemoteBridgePeer',{peerId:peer.id,autoDiscover:true});
  assert.equal((await live()).remote.status,'connected');
  assert.ok(sent.every(r=>!r.headers.Authorization && r.headers['x-bridge-mac']));
});

test('mesh discovery handles renamed Tailscale/PrismDesk DNS names, p-/s- prefixes, and arbitrary renames safely', async (t) => {
  const { mergeDirectory, routesFor, baseNodeName } = await import('../src/host/bridge-mesh.mjs');
  assert.equal(baseNodeName('p-knight'), 'knight');
  assert.equal(baseNodeName('s-macbook-pro'), 'macbook-pro');
  assert.equal(baseNodeName('prismdesk-knight'), 'knight');

  // Renamed Tailscale DNSName overrides stale OS HostName while keeping HostName as alias
  const tsRenamed = {
    BackendState: 'Running',
    Self: { HostName: 'ReadyToWork', DNSName: 's-work.tail1b516f.ts.net.', TailscaleIPs: ['100.98.34.10'], Online: true },
    Peer: {
      one: { HostName: 'Knight', DNSName: 's-knight.tail1b516f.ts.net.', TailscaleIPs: ['100.106.7.10'], Online: true },
      two: { HostName: 'DSM-GU', DNSName: 'dsm-gu.tail1b516f.ts.net.', TailscaleIPs: ['100.86.24.52'], Online: true }
    }
  };
  const prismRenamed = {
    tun_active: true,
    logged_in: true,
    backend_state: 'Running',
    self_node: { hostname: 'p-work', dns_name: 'p-work.tail1b516f.ts.net.', tailscale_ip: '100.98.34.107', online: true },
    peers: [
      { hostname: 'DSM-GU', dns_name: 'dsm-gu.tail1b516f.ts.net.', tailscale_ip: '100.86.24.52', online: true },
      { hostname: 'p-knight', dns_name: 'p-knight.tail1b516f.ts.net.', tailscale_ip: '100.106.7.106', online: true }
    ]
  };
  const dir = mergeDirectory(tsRenamed, prismRenamed);
  assert.equal(dir.selfName, 's-work');
  assert.equal(dir.peersByIp.get('100.106.7.10'), 's-knight');
  assert.equal(dir.peersByIp.get('100.86.24.52'), 'DSM-GU');

  // Legacy autoHost "knight" matches both s-knight (via HostName alias) and p-knight (via p- prefix) before DSM-GU
  const legacyRoutes = routesFor({ url: 'http://100.71.86.74:17374', autoHost: 'knight' }, dir);
  assert.equal(legacyRoutes[0].url, 'http://100.106.7.10:17374');
  assert.equal(legacyRoutes[0].exact, true);
  assert.equal(legacyRoutes[1].url, 'http://100.106.7.106:17374');
  assert.equal(legacyRoutes[1].matched, true);
  assert.equal(legacyRoutes[2].url, 'http://100.86.24.52:17374');
  assert.equal(legacyRoutes[2].matched, false);

  // Full end-to-end recovery when a peer was paired as "readytowork" and later renamed to "p-work" on a new IP
  const root = directory(t);
  const port = await freePort();
  const make = (id, opts) => {
    const paths = { environmentIdPath: join(root, id), remoteBridgeSecretsPath: join(root, id + '.private') };
    writeFileSync(paths.environmentIdPath, id);
    const settings = createSettingsStore(join(root, id + '.json'));
    if (id === 'WORK') settings.update({ remoteBridge: { server: { enabled: true, port } } });
    const bridge = createRemoteBridge({
      paths,
      settings,
      engine: {
        getExactLocalThreadSnapshot: async (tid) => fixture('WORK', 23, tid),
        getLocalCommonShell: () => ({})
      },
      ...opts
    });
    t.after(() => bridge.stop());
    return bridge;
  };

  let workDir = mergeDirectory(null, {
    tun_active: true,
    logged_in: true,
    backend_state: 'Running',
    self_node: { hostname: 'prismdesk-readytowork', dns_name: 'prismdesk-readytowork.ts.net.', tailscale_ip: '100.98.34.107', online: true },
    peers: []
  });
  const work = make('WORK', {
    hostnameFn: () => 'ReadyToWork',
    tailscaleProbe: async () => workDir,
    networkInterfaces: () => ({ PrismDesk: [{ address: '100.98.34.107' }] }),
    createHttpListener: (...args) => {
      const s = http.createServer(...args);
      const listen = s.listen.bind(s);
      s.listen = (p, _host, done) => listen(p, '127.0.0.1', done);
      return s;
    }
  });
  await work.configure();
  const { code } = await work.manage('getRemoteBridgePairingCode');
  assert.equal(protocol.decodePairingCode(code).autoHost, 'readytowork');

  // Unrelated bridge on another Tailscale node returns 401 (no valid proof)
  const otherNode = http.createServer((_req, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, code: 'UNAUTHORIZED' }));
  });
  await new Promise((resolve) => otherNode.listen(0, '127.0.0.1', resolve));
  t.after(() => { otherNode.closeAllConnections(); otherNode.close(); });

  // Now remote machine is renamed to "p-work" and moves to a brand-new IP 100.98.34.200
  workDir = mergeDirectory(null, {
    tun_active: true,
    logged_in: true,
    backend_state: 'Running',
    self_node: { hostname: 'p-work', dns_name: 'p-work.tail1b516f.ts.net.', tailscale_ip: '100.98.34.200', online: true },
    peers: []
  });
  let clientDir = mergeDirectory(null, {
    tun_active: true,
    logged_in: true,
    backend_state: 'Running',
    self_node: { hostname: 'p-knight', dns_name: 'p-knight.tail1b516f.ts.net.', tailscale_ip: '100.106.7.106', online: true },
    peers: [
      { hostname: 'DSM-GU', dns_name: 'dsm-gu.tail1b516f.ts.net.', tailscale_ip: '100.86.24.52', online: true },
      { hostname: 'p-work', dns_name: 'p-work.tail1b516f.ts.net.', tailscale_ip: '100.98.34.200', online: true }
    ]
  });

  const sent = [];
  let tick = 0;
  const knight = make('KNIGHT', {
    now: () => tick,
    tailscaleProbe: async () => clientDir,
    httpRequest(url, opts, cb) {
      sent.push({ host: url.hostname, headers: opts.headers });
      const copy = new URL(url);
      copy.hostname = '127.0.0.1';
      if (url.hostname === '100.86.24.52') copy.port = otherNode.address().port;
      return http.request(copy, opts, cb);
    }
  });
  await knight.configure();
  const peer = await knight.manage('upsertRemoteBridgePeer', { code, verify: true });
  assert.equal(peer.verifyStatus, 'verified');

  const live = await knight.fetchRemoteLive('WORK', 'thread:renamed');
  assert.equal(live.remote.status, 'connected');
  assert.equal(live.context.tps, 23);
  assert.equal(knight.getStatus().peerRoutes[peer.id].url, 'http://100.98.34.200:' + port);
  assert.equal(knight.getStatus().peerRoutes[peer.id].provider, 'PrismDesk');
  assert.ok(sent.every((r) => !r.headers.Authorization && r.headers['x-bridge-mac']));

  // If the renamed peer goes offline while an unrelated node returning 401 stays online, report "offline" (not identityMismatch)
  clientDir = mergeDirectory(null, {
    tun_active: true,
    logged_in: true,
    backend_state: 'Running',
    self_node: { hostname: 'p-knight', dns_name: 'p-knight.tail1b516f.ts.net.', tailscale_ip: '100.106.7.106', online: true },
    peers: [
      { hostname: 'DSM-GU', dns_name: 'dsm-gu.tail1b516f.ts.net.', tailscale_ip: '100.86.24.52', online: true }
    ]
  });
  await knight.configure();
  const offlineLive = await knight.fetchRemoteLive('WORK', 'thread:renamed');
  assert.equal(offlineLive.remote.status, 'offline');
});
