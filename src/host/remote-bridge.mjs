import http from 'node:http';
import https from 'node:https';
import { gunzipSync, gzipSync } from 'node:zlib';
import { lookup } from 'node:dns/promises';
import { networkInterfaces as interfaces, hostname as osHostname } from 'node:os';
import { isIP } from 'node:net';
import { createHash, randomBytes as bytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { authenticate, challenge, discoverMesh, isMeshIp, nodeName, routesFor } from './bridge-mesh.mjs';
import { execFileSync } from 'node:child_process';
import {
  buildSanitizedRemoteLivePayload,
  validateRemoteLivePayload,
  buildSanitizedRemoteSidebarStatusesPayload,
  validateRemoteSidebarStatusesPayload,
  encodePairingCode,
  decodePairingCode,
  isValidEnvironmentId,
  isValidThreadId,
  validateRemoteOrigin,
  isAllowedResolvedIp,
  sanitizeBridgeConfig
} from './remote-bridge-protocol.mjs';

const delays = [2000, 5000, 15000, 30000];
const REQUEST_TIMEOUT_MS = 7000;
const TRANSIENT_RETRY_DELAY_MS = 150;
const STALE_GRACE_MS = 30000;
const MAX_STALE_STREAK = 4;
const MAX_RESPONSE_BYTES = 524288;
const GZIP_MIN_BYTES = 1024;
const SERVER_KEEPALIVE_TIMEOUT_MS = 35000;
const SERVER_HEADERS_TIMEOUT_MS = 8000;
const SERVER_REQUEST_TIMEOUT_MS = 12000;
const MAX_FALLBACK_PROBES = 24;
const FALLBACK_PROBE_CONCURRENCY = 4;
const TRANSIENT_SOCKET_CODES = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNABORTED']);
const digest = (s) => createHash('sha256').update(s).digest();
const fail = (status) => {
  throw new Error(status);
};
const permanent = new Set(['unauthorized', 'identityMismatch', 'incompatible']);
const validSecret = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s) && s.length === 64;
const isTransientError = (err) => Boolean(err && (err.transient === true || TRANSIENT_SOCKET_CODES.has(err.code)));
const isRetryableError = (err) =>
  Boolean(err && (err.retryable === true || err.reusedSocket === true || err.code === 'ECONNRESET' || err.code === 'EPIPE'));

function computeLivePayloadEtag(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const stableContext = payload.context
    ? { ...payload.context, cacheAgeMs: null, cacheRemainingMs: null }
    : null;
  const stableQuotas = payload.quotas
    ? {
        ...payload.quotas,
        updatedAtMs: null,
        groups: Array.isArray(payload.quotas.groups)
          ? payload.quotas.groups.map((g) => ({
              ...g,
              windows: Array.isArray(g?.windows)
                ? g.windows.map((w) => ({ ...w, remainingTimeMs: null }))
                : []
            }))
          : []
      }
    : null;
  const canonical = JSON.stringify({
    ...payload,
    updatedAtMs: null,
    context: stableContext,
    quotas: stableQuotas
  });
  return '"' + createHash('sha256').update(canonical).digest('hex').slice(0, 16) + '"';
}

function advanceCachedLivePayload(data, elapsedMs) {
  if (!data || typeof data !== 'object' || !Number.isFinite(elapsedMs) || elapsedMs <= 0) return data;
  const next = {
    ...data,
    updatedAtMs: Number.isFinite(data.updatedAtMs) ? data.updatedAtMs + elapsedMs : data.updatedAtMs
  };
  if (data.context && typeof data.context === 'object') {
    const ctx = { ...data.context };
    if (Number.isFinite(ctx.cacheAgeMs)) ctx.cacheAgeMs = ctx.cacheAgeMs + elapsedMs;
    if (Number.isFinite(ctx.cacheRemainingMs)) ctx.cacheRemainingMs = Math.max(0, ctx.cacheRemainingMs - elapsedMs);
    next.context = ctx;
  }
  if (data.quotas && typeof data.quotas === 'object') {
    next.quotas = {
      ...data.quotas,
      updatedAtMs: Number.isFinite(data.quotas.updatedAtMs) ? data.quotas.updatedAtMs + elapsedMs : data.quotas.updatedAtMs,
      groups: Array.isArray(data.quotas.groups)
        ? data.quotas.groups.map((g) => ({
            ...g,
            windows: Array.isArray(g?.windows)
              ? g.windows.map((w) =>
                  Number.isFinite(w?.remainingTimeMs)
                    ? { ...w, remainingTimeMs: Math.max(0, w.remainingTimeMs - elapsedMs) }
                    : w
                )
              : []
          }))
        : []
    };
  }
  return next;
}

function cleanLabelCandidate(raw) {
  const text = String(raw || '')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .trim()
    .slice(0, 64);
  return text;
}

function readT3EnvironmentLabel(paths) {
  const files = [paths?.serverRuntimePath, paths?.settingsPath].filter(Boolean);
  for (const file of files) {
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      const found = cleanLabelCandidate(data?.environmentLabel || data?.label || data?.environment?.label);
      if (found) return found;
    } catch {}
  }
  return '';
}

function savePrivate(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, '', { mode: 0o600, flag: 'wx' });
    if (process.platform === 'win32') {
      const run = (exe, args) =>
        execFileSync(join(process.env.SystemRoot, 'System32', exe), args, {
          windowsHide: true,
          encoding: 'utf8',
          timeout: 5000
        });
      const sid = run('whoami.exe', ['/user', '/fo', 'csv', '/nh']).match(/S-1-[\d-]+/i)?.[0];
      if (!sid) fail('secretStoreUnavailable');
      run('icacls.exe', [tmp, '/inheritance:r', '/grant:r', '*' + sid + ':F']);
    }
    writeFileSync(tmp, JSON.stringify(data));
    renameSync(tmp, path);
  } finally {
    try {
      unlinkSync(tmp);
    } catch {}
  }
}

function selectInterface(cfg, getInterfaces, directory) {
  if (cfg.bindMode === 'custom') return { host: cfg.bindHost };
  if (cfg.bindMode === 'all') return { host: '0.0.0.0' };
  const candidates = [];
  for (const [name, addresses] of Object.entries(getInterfaces())) {
    const ips = (addresses || []).filter((a) => !a.internal).map((a) => a.address);
    const tail = ips.filter(isMeshIp);
    const lan = ips.filter((ip) => /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip));
    const choices = cfg.bindMode === 'lan' ? lan : tail;
    if (choices.length) {
      const address = choices.find((ip) => isIP(ip) === 4) || choices[0];
      const provider = directory.local?.find(n => choices.includes(n.ip))?.provider?.toLowerCase() ||
        name.toLowerCase().replace(/\s+\d+$/, '');
      candidates.push({
        name,
        address,
        trusted: cfg.bindMode === 'lan' || (['tailscale', 'prismdesk'].includes(provider) &&
          (cfg.bindMode === 'auto' || cfg.bindMode === provider))
      });
    }
  }
  const trusted = candidates.filter((c) => c.trusted);
  if (trusted.length && cfg.bindMode !== 'lan') return { hosts: trusted.map(c => c.address), candidates };
  if (trusted.length === 1) return { host: trusted[0].address, candidates };
  return { state: candidates.length ? 'ambiguous_interface' : 'waiting_interface', candidates };
}

export function createRemoteBridge({
  paths,
  settings,
  engine,
  version = '',
  getLocalPort = () => 0,
  now = Date.now,
  networkInterfaces = interfaces,
  hostnameFn = osHostname,
  tailscaleProbe = discoverMesh,
  createHttpListener = http.createServer,
  dnsLookup = lookup,
  httpRequest = (url, opts, cb) => (url.protocol === 'https:' ? https : http).request(url, opts, cb),
  randomBytes = bytes,
  setTimeout: schedule = globalThis.setTimeout,
  clearTimeout: cancel = globalThis.clearTimeout
}) {
  let cfg = settings.get().remoteBridge,
    epoch = 0,
    timer,
    state = 'disabled',
    boundHost = '',
    candidates = [],
    attempt = 0;
  let secret,
    environmentId = '',
    envExpires = -Infinity,
    stopped = false,
    lifecycle = Promise.resolve();
  let tsDirectory = { selfName: '', peersByIp: new Map() },
    tsFetchedAt = -Infinity,
    tsInflight = null;
  const listeners = new Map(), routes = new Map(), seenNonces = new Map();
  const checks = new Map(), retryAt = new Map();
  const inflight = new Map(),
    cache = new Map(),
    penalties = new Map(),
    lastGood = new Map(),
    transientStreaks = new Map(),
    sidebarStatusCache = new Map(),
    sidebarInflight = new Map(),
    peerAgents = new Map(),
    controllers = new Set(),
    retryTimers = new Set(),
    observedPeerLabels = new Map(),
    observedPeerHosts = new Map();

  function getPeerAgent(peerId, url, address, port) {
    const agentKey = `${peerId}|${url.protocol}|${address}|${port}`;
    let agent = peerAgents.get(agentKey);
    if (!agent) {
      const AgentCtor = url.protocol === 'https:' ? https.Agent : http.Agent;
      agent = new AgentCtor({
        keepAlive: true,
        keepAliveMsecs: 15000,
        maxSockets: 2,
        maxFreeSockets: 1,
        timeout: 30000
      });
      peerAgents.set(agentKey, agent);
    }
    return agent;
  }

  function destroyPeerAgents(peerId = null) {
    for (const [k, agent] of peerAgents.entries()) {
      if (peerId === null || k.startsWith(`${peerId}|`)) {
        peerAgents.delete(k);
        try {
          agent.destroy();
        } catch {}
      }
    }
  }

  function clearPeerLastGood(peerId) {
    transientStreaks.delete(peerId);
    for (const [k, entry] of lastGood.entries()) {
      if (entry.peerId === peerId) lastGood.delete(k);
    }
  }

  function waitRetry(ms, generation) {
    return new Promise((resolve) => {
      if (stopped || generation !== epoch) return resolve(false);
      const entry = {
        id: null,
        cancel() {
          if (entry.id !== null) {
            cancel(entry.id);
            entry.id = null;
          }
          retryTimers.delete(entry);
          resolve(false);
        }
      };
      entry.id = schedule(() => {
        entry.id = null;
        retryTimers.delete(entry);
        resolve(!stopped && generation === epoch);
      }, ms);
      entry.id?.unref?.();
      retryTimers.add(entry);
    });
  }

  function refreshTailscaleDirectory(force = false) {
    if (stopped || typeof tailscaleProbe !== 'function') return Promise.resolve(tsDirectory);
    if (!force && now() - tsFetchedAt < 12000) return Promise.resolve(tsDirectory);
    if (tsInflight) return tsInflight;
    const p = Promise.resolve()
      .then(() => tailscaleProbe())
      .then((res) => {
        if (!stopped && res && typeof res === 'object') {
          tsDirectory = {
            selfName: cleanLabelCandidate(res.selfName),
            nodes: res.nodes || [], local: res.local || [],
            peersByIp: res.peersByIp instanceof Map ? res.peersByIp : new Map(Object.entries(res.peersByIp || {}))
          };
          tsFetchedAt = now();
        }
        return tsDirectory;
      })
      .catch(() => tsDirectory)
      .finally(() => {
        if (tsInflight === p) tsInflight = null;
      });
    tsInflight = p;
    return p;
  }

  function defaultLocalMachineLabel() {
    const t3Label = readT3EnvironmentLabel(paths);
    if (t3Label) return t3Label;
    if (tsDirectory.selfName) return tsDirectory.selfName;
    try {
      const host = cleanLabelCandidate(hostnameFn?.());
      if (host && !/^localhost(?:\.localdomain)?$/i.test(host)) return host;
    } catch {}
    return '';
  }

  function effectiveLocalMachineLabel() {
    return cleanLabelCandidate(cfg.server.machineLabel) || defaultLocalMachineLabel();
  }

  function peerTailscaleName(peer) {
    if (!peer?.url || !tsDirectory.peersByIp?.size) return '';
    try {
      const host = new URL(routes.get(peer.id)?.url || peer.url).hostname.replace(/^\[|\]$/g, '').toLowerCase();
      return cleanLabelCandidate(tsDirectory.peersByIp.get(host));
    } catch {
      return '';
    }
  }

  function resolvePeerLabel(peer, remoteReportedLabel = '') {
    const manual = cleanLabelCandidate(peer?.label);
    if (manual) return manual;
    const reported = cleanLabelCandidate(remoteReportedLabel);
    if (reported) return reported;
    const observed = cleanLabelCandidate(observedPeerLabels.get(peer?.id));
    if (observed) return observed;
    return peerTailscaleName(peer) || peer?.autoHost || '';
  }

  function localEnvironmentId(fresh = false) {
    if (fresh || now() >= envExpires) {
      envExpires = now() + 500;
      try {
        environmentId = readFileSync(paths.environmentIdPath, 'utf8').trim();
      } catch {
        environmentId = '';
      }
      if (!isValidEnvironmentId(environmentId)) environmentId = '';
    }
    return environmentId;
  }
  function secrets() {
    if (!secret) {
      try {
        secret = JSON.parse(readFileSync(paths.remoteBridgeSecretsPath, 'utf8'));
      } catch (e) {
        if (e.code !== 'ENOENT') fail('secretStoreUnavailable');
        secret = { serverToken: '', peers: {} };
      }
    }
    return secret;
  }
  function persist(next) {
    try {
      savePrivate(paths.remoteBridgeSecretsPath, next);
    } catch {
      fail('secretStoreUnavailable');
    }
    secret = next;
  }
  // A peer can echo its bearer or an encoded pairing code in an otherwise displayable field.
  const PAIRING_CODE_PATTERN = /t3bridge:\/\/v1\/[A-Za-z0-9_-]+/gi;
  function redactText(text) {
    if (!text) return text;
    if (PAIRING_CODE_PATTERN.test(text)) {
      text = text.replace(PAIRING_CODE_PATTERN, '[redacted]');
    }
    if (!/[0-9a-f]{64}/.test(text)) return text;
    const data = secrets();
    const tokens = [data.serverToken, ...Object.values(data.peers).map((entry) => entry.token)];
    for (const token of tokens)
      if (validSecret(token) && text.includes(token)) text = text.replaceAll(token, '[redacted]');
    return text;
  }
  function validatePublicSettings(patch) {
    const raw = JSON.stringify(patch);
    if (/t3bridge:\/\/v1\//i.test(raw) || raw !== redactText(raw)) fail('Credentials cannot appear in settings');
  }
  function publicData(data) {
    if (data == null) return data;
    const raw = JSON.stringify(data);
    if (!secret && !cfg.server.enabled && !cfg.peers.length && !/t3bridge:\/\/v1\//i.test(raw)) return data;
    const clean = redactText(raw);
    return clean === raw ? data : JSON.parse(clean);
  }
  function serverToken(rotate = false) {
    const data = secrets();
    if (rotate || !validSecret(data.serverToken))
      persist({ ...data, serverToken: randomBytes(32).toString('hex') });
    return secret.serverToken;
  }
  function getStatus() {
    if (cfg.server.enabled || cfg.peers.length) refreshTailscaleDirectory();
    const peerResolvedLabels = {};
    for (const p of cfg.peers) {
      const resolved = resolvePeerLabel(p);
      if (resolved) peerResolvedLabels[p.id] = resolved;
    }
    return {
      state,
      boundHost,
      boundHosts: [...listeners.keys()],
      peerRoutes: Object.fromEntries(routes),
      message:
        {
          port_in_use: 'Bridge port is already in use',
          waiting_interface: 'Waiting for the selected interface',
          ambiguous_interface: 'Select an interface address',
          unavailable: 'Bridge unavailable'
        }[state] || '',
      port: cfg.server.port,
      candidates,
      environmentId: localEnvironmentId(),
      defaultMachineLabel: defaultLocalMachineLabel(),
      resolvedMachineLabel: effectiveLocalMachineLabel(),
      peerResolvedLabels,
      tokenFingerprint: secret?.serverToken ? digest(secret.serverToken).toString('hex').slice(0, 8) : ''
    };
  }
  function makeServer() {
    let count = 0,
      rate = 0,
      reset = now();
    const generation = epoch;
    const listener = createHttpListener(
      {
        requestTimeout: SERVER_REQUEST_TIMEOUT_MS,
        headersTimeout: SERVER_HEADERS_TIMEOUT_MS,
        keepAliveTimeout: SERVER_KEEPALIVE_TIMEOUT_MS,
        maxHeaderSize: 8192
      },
      async (req, res) => {
        let auth;
        const send = (n, obj, { etag = '' } = {}) => {
          const headers = {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff'
          };
          if (n >= 400) headers.Connection = 'close';
          if (etag && n === 200) headers.ETag = etag;
          let bodyBuf = Buffer.from(redactText(JSON.stringify(obj)), 'utf8');
          if (
            n === 200 &&
            bodyBuf.length >= GZIP_MIN_BYTES &&
            /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))
          ) {
            bodyBuf = gzipSync(bodyBuf, { level: 1 });
            headers['Content-Encoding'] = 'gzip';
            headers.Vary = 'Accept-Encoding';
          }
          if (auth) headers['x-bridge-proof'] = auth.response(n, etag, bodyBuf);
          res.writeHead(n, headers);
          res.end(bodyBuf);
        };
        const error = (n, code) => send(n, { ok: false, code, error: code });
        const token = req.headers.authorization?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
        if (req.headers['x-bridge-nonce']) auth = authenticate(req, secret.serverToken, localEnvironmentId(), seenNonces);
        if (!auth && (!token || !timingSafeEqual(digest(token), digest(secret.serverToken))))
          return error(401, 'UNAUTHORIZED');
        if (generation !== epoch || stopped) return error(503, 'DATA_UNAVAILABLE');
        if (now() - reset >= 1000) {
          reset = now();
          rate = 0;
        }
        if (++rate > 40 || count >= 8) return error(429, 'RATE_LIMIT');
        if (req.method !== 'GET') return error(405, 'METHOD_NOT_ALLOWED');
        count++;
        try {
          const url = new URL(req.url, 'http://localhost');
          const env = localEnvironmentId(),
            machineLabel = effectiveLocalMachineLabel();
          if (!['/api/remote/info', '/api/remote/live', '/api/remote/sidebar-statuses'].includes(url.pathname))
            return error(404, 'NOT_FOUND');
          if (!env) return error(503, 'DATA_UNAVAILABLE');
          if (url.pathname === '/api/remote/info')
            return send(200, {
              ok: true,
              data: { protocolVersion: 1, environmentId: env, machineLabel, version }
            });
          if (url.pathname === '/api/remote/sidebar-statuses') {
            const raw = engine.getLocalSidebarThreadStatuses?.() || null;
            if (generation !== epoch) return error(503, 'DATA_UNAVAILABLE');
            const payload = buildSanitizedRemoteSidebarStatusesPayload(raw, { environmentId: env });
            const etag = '"' + createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 24) + '"';
            if (req.headers['if-none-match'] === etag) {
              res.writeHead(304, {
                ...(auth ? { 'x-bridge-proof': auth.response(304, etag, '') } : {}),
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
                ETag: etag
              });
              res.end();
              return;
            }
            return send(200, { ok: true, data: payload }, { etag });
          }
          const threadId = url.searchParams.get('threadId');
          if (!isValidThreadId(threadId)) return error(400, 'INVALID_THREAD');
          const snapshot = await engine.getExactLocalThreadSnapshot(threadId, { allowFallback: false });
          if (generation !== epoch || snapshot.dbUnavailable) return error(503, 'DATA_UNAVAILABLE');
          if (!snapshot.thread || snapshot.thread.unresolved) return error(404, 'THREAD_NOT_FOUND');
          const payload = buildSanitizedRemoteLivePayload(snapshot, {
            environmentId: env,
            machineLabel,
            requestedThreadId: threadId
          });
          const etag = computeLivePayloadEtag(payload);
          if (etag && req.headers['if-none-match'] === etag) {
            res.writeHead(304, {
              ...(auth ? { 'x-bridge-proof': auth.response(304, etag, '') } : {}),
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
              ETag: etag
            });
            res.end();
            return;
          }
          send(200, { ok: true, data: payload }, { etag });
        } catch {
          error(503, 'DATA_UNAVAILABLE');
        } finally {
          count--;
        }
      }
    );
    listener.keepAliveTimeout = SERVER_KEEPALIVE_TIMEOUT_MS;
    listener.headersTimeout = SERVER_HEADERS_TIMEOUT_MS;
    listener.requestTimeout = SERVER_REQUEST_TIMEOUT_MS;
    listener.setTimeout(SERVER_KEEPALIVE_TIMEOUT_MS + 5000, (socket) => socket.destroy());
    listener.maxConnections = 32;
    return listener;
  }
  async function closeServer(keep = []) {
    for (const [host, old] of listeners) {
      if (keep.includes(host)) continue;
      listeners.delete(host);
      await new Promise((resolve) => {
        old.close(resolve);
        old.closeAllConnections();
      });
    }
    boundHost = listeners.keys().next().value || '';
  }
  async function reconcile(generation) {
    if (generation !== epoch) return;
    if (stopped || (!cfg.server.enabled && !cfg.peers.some(p => p.enabled && p.autoDiscover))) {
      await closeServer();
      state = 'disabled';
      if (!stopped && cfg.peers.length) refreshTailscaleDirectory();
      return;
    }
    await refreshTailscaleDirectory(true);
    if (generation !== epoch) return;
    try {
      if (!cfg.server.enabled) state = 'disabled';
      else {
        if (cfg.server.port === getLocalPort()) fail('EADDRINUSE');
        serverToken();
        const selected = selectInterface(cfg.server, networkInterfaces, tsDirectory);
        candidates = selected.candidates || [];
        const hosts = selected.hosts || (selected.host ? [selected.host] : []);
        await closeServer(hosts);
        state = selected.state || 'waiting_interface';
        for (const host of hosts) {
          if (generation !== epoch) return;
          if (listeners.has(host)) continue;
          const s = makeServer();
          try {
            await new Promise((resolve, reject) => {
              s.once('error', reject);
              s.listen(cfg.server.port, host, resolve);
            });
            listeners.set(host, s);
          } catch (e) {
            s.close();
            state = e.code === 'EADDRINUSE' ? 'port_in_use' :
              e.code === 'EADDRNOTAVAIL' ? 'waiting_interface' : 'unavailable';
          }
        }
        boundHost = listeners.keys().next().value || '';
        if (boundHost) {
          state = 'listening';
          attempt = 0;
        }
      }
    } catch (e) {
      await closeServer();
      state = (e.code || e.message) === 'EADDRINUSE' ? 'port_in_use' : 'unavailable';
    }
    if (generation !== epoch || stopped) return;
    let delay = !cfg.server.enabled || state === 'listening' ? 15000 : delays[Math.min(attempt++, 3)];
    for (const p of cfg.peers) {
      if (!p.enabled || !p.autoDiscover) continue;
      const retry = retryAt.get(p.id);
      const changed = retry?.ips !== routesFor(p, tsDirectory, routes.get(p.id)?.url, observedPeerHosts.get(p.id)).map(r => r.url).sort().join(',');
      if (!retry || changed || retry.time <= now()) {
        try { checkPeer(p, peerToken(p)).catch(() => {}); } catch { routes.delete(p.id); }
      }
      if (!routes.has(p.id)) delay = Math.min(delay, retry && !changed && retry.time > now()
        ? Math.max(500, retry.time - now()) : delays[0]);
    }
    timer = schedule(() => (lifecycle = lifecycle.then(() => reconcile(generation))), delay);
    timer?.unref?.();
  }
  function configure() {
    const generation = ++epoch;
    if (!stopped) cfg = settings.get().remoteBridge;
    if (timer !== undefined && timer !== null) cancel(timer);
    candidates = [];
    attempt = 0;
    timer = null;
    for (const c of controllers) c.abort();
    for (const rt of [...retryTimers]) rt.cancel();
    destroyPeerAgents();
    checks.clear();
    retryAt.clear();
    routes.clear();
    cache.clear();
    inflight.clear();
    penalties.clear();
    lastGood.clear();
    transientStreaks.clear();
    sidebarStatusCache.clear();
    sidebarInflight.clear();
    lifecycle = lifecycle.then(async () => {
      await closeServer();
      await reconcile(generation);
    });
    return lifecycle;
  }
  async function stop() {
    stopped = true;
    await configure();
  }

  async function request(peer, token, path, { etag = '', withMeta = false, signal: outerSignal = null, ephemeral = false } = {}) {
    if (!validSecret(token) || stopped) fail('unauthorized');
    if (outerSignal?.aborted) fail('offline');
    const blockedPorts = [getLocalPort(), ...(cfg.server.enabled ? [cfg.server.port] : [])];
    const origin = validateRemoteOrigin(peer.url, { ...peer, blockedPorts });
    const url = new URL(path, origin);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const c = new AbortController();
    controllers.add(c);
    const onOuterAbort = () => c.abort();
    outerSignal?.addEventListener('abort', onOuterAbort, { once: true });
    const timeout = schedule(() => c.abort(), peer.autoHost && !withMeta ? 3000 : REQUEST_TIMEOUT_MS);
    try {
      const work = async () => {
        const ips = isIP(host) ? [{ address: host }] : await dnsLookup(host, { all: true, verbatim: true });
        c.signal.throwIfAborted();
        const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
        if (
          !ips.length ||
          ips.some(
            ({ address }) =>
              !isAllowedResolvedIp(address, peer) ||
              (!isAllowedResolvedIp(address) && blockedPorts.includes(port))
          )
        )
          fail('invalidAddress');
        const address = ips[0].address;
        const auth = peer.autoHost ? challenge(token, localEnvironmentId(), peer.environmentId, path, etag) : null;
        const headers = {
          ...(auth ? auth.headers : { Authorization: 'Bearer ' + token }),
          'Accept-Encoding': 'gzip'
        };
        if (etag) headers['If-None-Match'] = etag;
        const agent = !ephemeral && peer?.id ? getPeerAgent(peer.id, url, address, port) : false;
        return new Promise((resolve, reject) => {
          const req = httpRequest(
            url,
            {
              agent,
              signal: c.signal,
              autoSelectFamily: false,
              lookup: (_host, opts, cb) =>
                opts.all ? cb(null, [{ address, family: isIP(address) }]) : cb(null, address, isIP(address)),
              headers
            },
            (res) => {
              let size = 0;
              const chunks = [];
              res.on('error', reject);
              res.on('data', (chunk) => {
                size += chunk.length;
                if (size > MAX_RESPONSE_BYTES) {
                  req.destroy();
                  reject(new Error('incompatible'));
                } else chunks.push(chunk);
              });
              res.on('end', () => {
                const wire = Buffer.concat(chunks);
                if (auth && !auth.verify(res.statusCode, res.headers?.etag || '', wire, res.headers?.['x-bridge-proof']))
                  return reject(new Error('identityMismatch'));
                if (res.statusCode === 401) return reject(new Error('unauthorized'));
                if (res.statusCode === 304) {
                  if (!etag || !withMeta) return reject(new Error('incompatible'));
                  const resEtag = typeof res.headers?.etag === 'string' ? res.headers.etag : etag;
                  return resolve({ notModified: true, etag: resEtag });
                }
                let rawBuf = wire;
                const enc = String(res.headers?.['content-encoding'] || '').toLowerCase().trim();
                if (enc === 'gzip') {
                  try {
                    rawBuf = gunzipSync(rawBuf, { maxOutputLength: MAX_RESPONSE_BYTES });
                  } catch {
                    return reject(new Error('incompatible'));
                  }
                } else if (enc && enc !== 'identity') {
                  return reject(new Error('incompatible'));
                }
                let body;
                try {
                  body = JSON.parse(rawBuf.toString('utf8'));
                } catch {}
                if (res.statusCode === 404 && body?.code === 'THREAD_NOT_FOUND')
                  return reject(new Error('threadNotFound'));
                if (res.statusCode === 404 && body?.code === 'NOT_FOUND')
                  return reject(Object.assign(new Error('offline'), { endpointNotFound: true }));
                if (res.statusCode !== 200) {
                  const err = new Error('offline');
                  if (res.statusCode === 503 || res.statusCode === 429 || res.statusCode >= 500) {
                    err.transient = true;
                    err.retryable = res.statusCode === 503;
                    err.httpStatus = res.statusCode;
                  }
                  return reject(err);
                }
                if (body?.ok !== true || !body.data) return reject(new Error('incompatible'));
                const resEtag = typeof res.headers?.etag === 'string' ? res.headers.etag : '';
                resolve(withMeta ? { notModified: false, data: body.data, etag: resEtag } : body.data);
              });
            }
          );
          req.on('error', (err) => {
            if (req.reusedSocket && (err?.code === 'ECONNRESET' || err?.code === 'EPIPE')) {
              err.reusedSocket = true;
              err.retryable = true;
            }
            reject(err);
          });
          req.end();
        });
      };
      return await Promise.race([
        work(),
        new Promise((_, reject) =>
          c.signal.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('offline'), { transient: true, retryable: false, timedOut: true })),
            { once: true }
          )
        )
      ]);
    } finally {
      cancel(timeout);
      outerSignal?.removeEventListener('abort', onOuterAbort);
      controllers.delete(c);
    }
  }
  function peerToken(p) {
    const entry = secrets().peers?.[p.id];
    return entry?.environmentId === p.environmentId && entry.url === p.url ? entry.token : '';
  }
  // Keep the original URL as the credential anchor. Discovered routes live only in memory.
  async function checkPeer(peer, token, force = false) {
    if (!peer.autoDiscover) return verify(peer, token);
    if (checks.has(peer.id)) return checks.get(peer.id);
    const generation = epoch;
    const job = (async () => {
      const directory = await refreshTailscaleDirectory(force);
      const options = routesFor(peer, directory, routes.get(peer.id)?.url, observedPeerHosts.get(peer.id));
      const claimedUrls = new Set();
      for (const [otherId, activeRoute] of routes.entries()) {
        if (otherId !== peer.id && activeRoute?.url) claimedUrls.add(activeRoute.url);
      }
      const primary = options.filter((r) => r.matched);
      const fallback = options
        .filter((r) => !r.matched && !claimedUrls.has(r.url))
        .slice(0, MAX_FALLBACK_PROBES);
      let failure = 'offline';
      const accept = (route, info) => {
        if (generation !== epoch) fail('reconfigured');
        if (peer.id) {
          if (routes.has(peer.id) && routes.get(peer.id).url !== route.url) destroyPeerAgents(peer.id);
          routes.set(peer.id, { url: route.url, provider: route.provider });
          if (route.name) observedPeerHosts.set(peer.id, route.name);
          penalties.delete(peer.id);
          retryAt.delete(peer.id);
          if (info.machineLabel) observedPeerLabels.set(peer.id, cleanLabelCandidate(info.machineLabel));
        }
        return info;
      };
      for (const route of primary) {
        if (generation !== epoch) fail('reconfigured');
        try {
          const info = await verify({ ...peer, url: route.url }, token);
          return accept(route, info);
        } catch (error) {
          if (route.exact && permanent.has(error.message)) failure = error.message;
        }
      }
      if (fallback.length && generation === epoch && !stopped) {
        const probeCtrl = new AbortController();
        let winner = null;
        let idx = 0;
        const workerCount = Math.min(FALLBACK_PROBE_CONCURRENCY, fallback.length);
        const workers = Array.from({ length: workerCount }, async () => {
          while (!winner && !probeCtrl.signal.aborted && generation === epoch && !stopped) {
            const route = fallback[idx++];
            if (!route) break;
            try {
              const info = await verify({ ...peer, url: route.url }, token, {
                signal: probeCtrl.signal,
                ephemeral: true
              });
              if (!winner) {
                winner = { route, info };
                probeCtrl.abort();
              }
            } catch {
              // Unrelated online mesh node; ignore and keep searching.
            }
          }
        });
        await Promise.all(workers);
        if (winner) return accept(winner.route, winner.info);
      }
      if (generation === epoch && peer.id) {
        routes.delete(peer.id);
        destroyPeerAgents(peer.id);
        const attempt = Math.min((retryAt.get(peer.id)?.attempt ?? -1) + 1, 3);
        retryAt.set(peer.id, { attempt, time: now() + delays[attempt], ips: options.map(r => r.url).sort().join(',') });
      }
      fail(failure);
    })();
    if (peer.id) checks.set(peer.id, job);
    try { return await job; }
    finally { if (checks.get(peer.id) === job) checks.delete(peer.id); }
  }
  async function remoteData(peer, threadId) {
    const key = JSON.stringify([peer.id, threadId]);
    const penalty = penalties.get(peer.id);
    if (penalty?.until > now()) return { status: penalty.status };
    if (cache.get(key)?.until > now()) return cache.get(key).result;
    if (inflight.has(key)) return inflight.get(key);
    const generation = epoch;
    const pending = (async () => {
      let result, ttl;
      const prevGood = lastGood.get(key) || null;
      const fetchOnce = async (useEtag = true) => {
        if (peer.autoDiscover && !routes.has(peer.id)) await checkPeer(peer, peerToken(peer), true);
        if (generation !== epoch) fail('reconfigured');
        const res = await request(
          peer.autoDiscover ? { ...peer, url: routes.get(peer.id).url } : peer,
          peerToken(peer),
          '/api/remote/live?threadId=' + encodeURIComponent(threadId),
          { etag: useEtag ? (prevGood?.etag || '') : '', withMeta: true }
        );
        if (res.notModified) {
          if (!prevGood) throw new Error('incompatible');
          const elapsed = Math.max(0, now() - prevGood.receivedAtMs);
          return {
            data: advanceCachedLivePayload(prevGood.data, elapsed),
            etag: res.etag || prevGood.etag || ''
          };
        }
        return {
          data: validateRemoteLivePayload(res.data, {
            expectedEnvironmentId: peer.environmentId,
            expectedThreadId: threadId
          }),
          etag: res.etag || ''
        };
      };
      try {
        let fetched;
        try {
          fetched = await fetchOnce(true);
        } catch (firstErr) {
          if (generation !== epoch || stopped) throw firstErr;
          if (peer.autoDiscover && firstErr.message !== 'threadNotFound' && routes.has(peer.id)) {
            routes.delete(peer.id);
            await checkPeer(peer, peerToken(peer), true);
          } else if (!isRetryableError(firstErr)) throw firstErr;
          if (firstErr.reusedSocket) {
            destroyPeerAgents(peer.id);
          } else {
            const proceed = await waitRetry(TRANSIENT_RETRY_DELAY_MS, generation);
            if (!proceed) throw firstErr;
          }
          fetched = await fetchOnce(!firstErr.reusedSocket);
        }
        const { data, etag } = fetched;
        const reportedLabel = cleanLabelCandidate(data?.machineLabel);
        if (reportedLabel) observedPeerLabels.set(peer.id, reportedLabel);
        const receivedAtMs = now();
        transientStreaks.delete(peer.id);
        if (lastGood.size >= 64) lastGood.delete(lastGood.keys().next().value);
        lastGood.set(key, { peerId: peer.id, data, receivedAtMs, etag });
        result = { status: 'connected', data, receivedAtMs };
        ttl = 500;
      } catch (e) {
        if (e?.timedOut || permanent.has(e?.message) || e?.message === 'invalidAddress') {
          destroyPeerAgents(peer.id);
        }
        const status = permanent.has(e.message) || e.message === 'threadNotFound' ? e.message : 'offline';
        if (status === 'threadNotFound') {
          lastGood.delete(key);
          result = { status };
          ttl = 2000;
        } else if (
          status === 'offline' &&
          generation === epoch &&
          !stopped &&
          !permanent.has(penalties.get(peer.id)?.status) &&
          isTransientError(e)
        ) {
          const streak = (transientStreaks.get(peer.id) || 0) + 1;
          const prev = lastGood.get(key);
          if (prev && streak <= MAX_STALE_STREAK && now() - prev.receivedAtMs <= STALE_GRACE_MS) {
            transientStreaks.set(peer.id, streak);
            result = { status: 'connected', data: prev.data, receivedAtMs: prev.receivedAtMs, stale: true };
            ttl = 250;
          } else {
            destroyPeerAgents(peer.id);
            clearPeerLastGood(peer.id);
            result = { status };
            const n = Math.min((penalties.get(peer.id)?.attempt ?? -1) + 1, 3);
            penalties.set(peer.id, {
              status,
              attempt: n,
              until: now() + delays[n]
            });
          }
        } else {
          destroyPeerAgents(peer.id);
          clearPeerLastGood(peer.id);
          result = { status };
          if (generation === epoch && !permanent.has(penalties.get(peer.id)?.status)) {
            const n = Math.min((penalties.get(peer.id)?.attempt ?? -1) + 1, 3);
            penalties.set(peer.id, {
              status,
              attempt: n,
              until: permanent.has(status) && !peer.autoDiscover ? Infinity : now() + delays[n]
            });
          }
        }
      }
      if (generation !== epoch) return { status: 'reconfigured' };
      const paused = penalties.get(peer.id);
      if (paused && permanent.has(paused.status)) return { status: paused.status };
      if (ttl) {
        if (result.data && !result.stale) penalties.delete(peer.id);
        if (cache.size >= 256) cache.delete(cache.keys().next().value);
        cache.set(key, { result, until: now() + ttl });
      }
      return result;
    })();
    inflight.set(key, pending);
    try {
      return await pending;
    } finally {
      if (inflight.get(key) === pending) inflight.delete(key);
    }
  }
  function refreshPeerSidebarStatuses(peer) {
    if (stopped || !peer?.enabled) return Promise.resolve(null);
    const token = peerToken(peer);
    if (!token) return Promise.resolve(null);
    if (sidebarInflight.has(peer.id)) return sidebarInflight.get(peer.id);
    const generation = epoch;
    const prev = sidebarStatusCache.get(peer.id) || null;
    const job = (async () => {
      const fetchOnce = async (useEtag = true) => {
        if (peer.autoDiscover && !routes.has(peer.id)) await checkPeer(peer, token, true);
        if (generation !== epoch || stopped) fail('reconfigured');
        const targetPeer = peer.autoDiscover ? { ...peer, url: routes.get(peer.id).url } : peer;
        const res = await request(targetPeer, token, '/api/remote/sidebar-statuses', {
          etag: useEtag ? (prev?.etag || '') : '',
          withMeta: true
        });
        if (res.notModified) {
          if (!prev?.data) throw new Error('incompatible');
          return { data: prev.data, etag: res.etag || prev.etag || '' };
        }
        return {
          data: validateRemoteSidebarStatusesPayload(res.data, { expectedEnvironmentId: peer.environmentId }),
          etag: res.etag || ''
        };
      };
      try {
        let fetched;
        try {
          fetched = await fetchOnce(true);
        } catch (firstErr) {
          if (generation !== epoch || stopped || firstErr?.endpointNotFound) throw firstErr;
          if (peer.autoDiscover && !permanent.has(firstErr?.message) && routes.has(peer.id)) {
            routes.delete(peer.id);
            await checkPeer(peer, token, true);
          } else if (!isRetryableError(firstErr)) throw firstErr;
          if (firstErr.reusedSocket) destroyPeerAgents(peer.id);
          fetched = await fetchOnce(!firstErr.reusedSocket);
        }
        if (generation !== epoch || stopped) return null;
        const t = now();
        sidebarStatusCache.set(peer.id, {
          data: fetched.data,
          etag: fetched.etag,
          receivedAtMs: t,
          until: t + 2000,
          unsupportedUntil: 0
        });
        return fetched.data;
      } catch (err) {
        if (generation !== epoch || stopped) return null;
        const t = now();
        if (err?.endpointNotFound) {
          sidebarStatusCache.set(peer.id, {
            data: null,
            etag: '',
            receivedAtMs: 0,
            until: t + 60000,
            unsupportedUntil: t + 60000
          });
          return null;
        }
        sidebarStatusCache.set(peer.id, {
          data: prev?.data && t - prev.receivedAtMs <= 15000 ? prev.data : null,
          etag: prev?.etag || '',
          receivedAtMs: prev?.receivedAtMs || 0,
          until: t + 5000,
          unsupportedUntil: 0
        });
        return null;
      }
    })();
    sidebarInflight.set(peer.id, job);
    return job.finally(() => {
      if (sidebarInflight.get(peer.id) === job) sidebarInflight.delete(peer.id);
    });
  }

  function getRemoteSidebarThreadStatuses({ triggerRefresh = true } = {}) {
    const out = Object.create(null);
    if (stopped || !Array.isArray(cfg.peers) || cfg.peers.length === 0) return out;
    const t = now();
    for (const peer of cfg.peers) {
      if (!peer?.enabled || !peer.environmentId || !peerToken(peer)) continue;
      const entry = sidebarStatusCache.get(peer.id);
      if (entry?.data && t - entry.receivedAtMs <= STALE_GRACE_MS) {
        out[peer.environmentId] = entry.data;
      }
      if (!triggerRefresh) continue;
      const blockedByPenalty = penalties.get(peer.id)?.until > t;
      const unsupported = entry?.unsupportedUntil > t;
      if (!blockedByPenalty && !unsupported && (!entry || t >= entry.until) && !sidebarInflight.has(peer.id)) {
        refreshPeerSidebarStatuses(peer).catch(() => {});
      }
    }
    return out;
  }

  async function refreshRemoteSidebarThreadStatuses() {
    if (stopped || !Array.isArray(cfg.peers) || cfg.peers.length === 0) return Object.create(null);
    const enabledPeers = cfg.peers.filter((p) => p?.enabled && p.environmentId && peerToken(p));
    await Promise.all(enabledPeers.map((p) => refreshPeerSidebarStatuses(p).catch(() => null)));
    return getRemoteSidebarThreadStatuses({ triggerRefresh: false });
  }

  async function fetchRemoteLive(environmentId, threadId, override) {
    const peer = cfg.peers.find((p) => p.environmentId === environmentId);
    const status =
      override ||
      (!peer ? 'unpaired' : !peer.enabled ? 'disabled' : !isValidThreadId(threadId) ? 'invalidThread' : '');
    const result = status ? { status } : await remoteData(peer, threadId);
    const data = result.data;
    return {
      ...engine.getLocalCommonShell(),
      target: { environmentId, threadId },
      thread: data?.thread ?? { unresolved: true, requestedThreadId: threadId, reason: result.status },
      context: data?.context ?? null,
      quotas: data?.quotas ?? { updatedAtMs: null, groups: [], flatWindows: [] },
      threadErrors: data?.threadErrors ?? [],
      remote: {
        isRemote: true,
        status: result.status,
        stale: Boolean(result.stale),
        environmentId,
        peerId: peer?.id || '',
        peerLabel: resolvePeerLabel(peer, data?.machineLabel),
        message: result.status,
        receivedAtMs: result.receivedAtMs || null,
        remoteUpdatedAtMs: data?.updatedAtMs ?? null
      }
    };
  }
  async function verify(peer, token, opts) {
    const info = await request(peer, token, '/api/remote/info', opts);
    if (info.protocolVersion !== 1) fail('incompatible');
    if (info.environmentId !== peer.environmentId) fail('identityMismatch');
    return info;
  }
  function decodeInput(params) {
    const p = params.code
      ? decodePairingCode(params.code)
      : decodePairingCode(
          encodePairingCode({
            v: 1,
            environmentId: params.environmentId,
            label: params.label || '',
            url: params.url,
            token: params.token
          })
        );
    const allowLoopbackTunnel = params.allowLoopbackTunnel === true;
    return {
      ...p,
      ...(p.autoHost ? { autoDiscover: true } : {}),
      allowLoopbackTunnel,
      url: validateRemoteOrigin(p.url, {
        allowLoopbackTunnel,
        blockedPorts: [getLocalPort(), cfg.server.enabled && cfg.server.port]
      })
    };
  }
  async function savePeers(peers) {
    settings.update({ remoteBridge: { peers } });
    await configure();
  }
  async function manage(action, params = {}) {
    if (stopped) fail('disabled');
    if (action === 'rotateRemoteBridgeToken') {
      serverToken(true);
      return getStatus();
    }
    if (action === 'getRemoteBridgePairingCode') {
      if (state !== 'listening') fail('serverUnavailable');
      await refreshTailscaleDirectory();
      const address = isIP(boundHost) === 6 ? '[' + boundHost + ']' : boundHost;
      const url = cfg.server.advertiseUrl || 'http://' + address + ':' + cfg.server.port;
      const rawAutoHost = [tsDirectory.selfName, ...(tsDirectory.local?.[0]?.aliases || []), hostnameFn()]
        .map(nodeName)
        .find((candidate) => /^[a-z0-9_-]+$/.test(candidate)) || '';
      return {
        code: encodePairingCode({
          v: 1,
          url,
          environmentId: localEnvironmentId(true),
          label: effectiveLocalMachineLabel(),
          ...(['auto', 'tailscale', 'prismdesk'].includes(cfg.server.bindMode) && !cfg.server.advertiseUrl &&
            rawAutoHost ? { autoHost: rawAutoHost } : {}),
          token: serverToken()
        })
      };
    }
    if (action === 'parseRemoteBridgePairingCode') {
      const { environmentId, label, url } = decodePairingCode(params.code);
      return { environmentId, label: label || peerTailscaleName({ url }), url };
    }
    const peer = cfg.peers.find((p) => p.id === params.peerId);
    const generation = epoch;
    if (action === 'testRemoteBridgePeer' || action === 'upsertRemoteBridgePeer') {
      const byId = action === 'testRemoteBridgePeer' && params.peerId;
      if (byId && !peer) fail('unpaired');
      const input = byId ? peer : decodeInput(params);
      const token = byId ? peerToken(peer) : input.token;
      if (input.environmentId === localEnvironmentId()) fail('identityMismatch');
      const test = action === 'testRemoteBridgePeer' || params.verify === true;
      let status = 'untested';
      let verifiedInfo = null;
      if (test) {
        try {
          verifiedInfo = await checkPeer(input, token, true);
          status = 'verified';
        } catch (e) {
          status = permanent.has(e.message) ? e.message : 'offline';
        }
      }
      if (generation !== epoch) fail('reconfigured');
      if (action === 'testRemoteBridgePeer') {
        if (byId) {
          const reportedLabel = cleanLabelCandidate(verifiedInfo?.machineLabel);
          if (reportedLabel) observedPeerLabels.set(peer.id, reportedLabel);
          await savePeers(
            cfg.peers.map((p) =>
              p !== peer
                ? p
                : {
                    ...p,
                    verified: status === 'verified',
                    lastVerifiedAtMs: status === 'verified' ? now() : null
                  }
            )
          );
          if (!peer.autoDiscover && permanent.has(status)) penalties.set(peer.id, { status, until: Infinity, attempt: 0 });
        }
        return { verified: status === 'verified', status };
      }
      const old = cfg.peers.find((p) => p.environmentId === input.environmentId);
      const next = {
        id: old?.id || randomUUID(),
        environmentId: input.environmentId,
        label: cleanLabelCandidate(params.label ?? input.label ?? old?.label ?? ''),
        url: input.url,
        ...(input.autoHost ? { autoHost: input.autoHost, autoDiscover: true } : {}),
        enabled: params.enabled ?? old?.enabled ?? true,
        allowLoopbackTunnel: input.allowLoopbackTunnel,
        verified: status === 'verified',
        lastVerifiedAtMs: status === 'verified' ? now() : null
      };
      const reportedLabel = cleanLabelCandidate(verifiedInfo?.machineLabel);
      if (reportedLabel) observedPeerLabels.set(next.id, reportedLabel);
      if (old && old.autoHost !== next.autoHost) observedPeerHosts.delete(next.id);
      const peers = [...cfg.peers.filter((p) => p !== old), next];
      sanitizeBridgeConfig({ peers });
      validatePublicSettings({ peers });
      if (JSON.stringify(next).includes(token)) fail('Invalid peer metadata');
      const previous = secrets();
      persist({
        ...previous,
        peers: { ...previous.peers, [next.id]: { environmentId: next.environmentId, url: next.url, token } }
      });
      try {
        await savePeers(peers);
        if (!next.autoDiscover && permanent.has(status)) penalties.set(next.id, { status, until: Infinity, attempt: 0 });
      } catch (e) {
        persist(previous);
        throw e;
      }
      return { ...next, verifyStatus: status };
    }
    if (!peer) fail('unpaired');
    if (action === 'renameRemoteBridgePeer') {
      if (typeof params.label !== 'string') fail('Invalid bridge configuration');
      const nextLabel = params.label.trim();
      const peers = cfg.peers.map((p) => (p !== peer ? p : { ...p, label: nextLabel }));
      sanitizeBridgeConfig({ peers });
      validatePublicSettings({ peers });
      const tok = peerToken(peer);
      if (tok && nextLabel.includes(tok)) fail('Invalid bridge configuration');
      await savePeers(peers);
      const updatedPeer = cfg.peers.find((p) => p.id === peer.id);
      return { peer: updatedPeer, status: getStatus() };
    }
    if (action === 'toggleRemoteBridgePeer') {
      const patch = typeof params.autoDiscover === 'boolean' ? { autoDiscover: params.autoDiscover } : { enabled: params.enabled };
      if (patch.autoDiscover === false && routes.has(peer.id) && peer.autoHost) {
        // Pin only a route authenticated in this process, never an address supplied by the UI.
        patch.url = routes.get(peer.id).url;
        const previous = secrets(), token = peerToken(peer);
        if (!token) fail('unauthorized');
        persist({ ...previous, peers: { ...previous.peers, [peer.id]: { ...previous.peers[peer.id], url: patch.url } } });
        try { await savePeers(cfg.peers.map(p => p === peer ? { ...p, ...patch } : p)); }
        catch (err) { persist(previous); throw err; }
      } else {
        await savePeers(cfg.peers.map(p => p === peer ? { ...p, ...patch } : p));
      }
      return getStatus();
    }
    if (action === 'removeRemoteBridgePeer') {
      const data = secrets(),
        remaining = { ...data.peers };
      delete remaining[peer.id];
      persist({ ...data, peers: remaining });
      observedPeerLabels.delete(peer.id);
      observedPeerHosts.delete(peer.id);
      try {
        await savePeers(cfg.peers.filter((p) => p !== peer));
      } catch (e) {
        persist(data);
        throw e;
      }
      return getStatus();
    }
    fail('unsupported');
  }
  return {
    configure,
    stop,
    validatePublicSettings,
    publicData,
    redactText,
    getStatus,
    localEnvironmentId,
    fetchRemoteLive,
    resolveLiveSnapshot: fetchRemoteLive,
    getRemoteSidebarThreadStatuses,
    refreshRemoteSidebarThreadStatuses,
    manage
  };
}
