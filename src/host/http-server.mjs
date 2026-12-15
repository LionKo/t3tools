import http from 'node:http';
import { URL } from 'node:url';
import { randomBytes, timingSafeEqual } from 'node:crypto';

const bridgeActions = {
  '/api/remote-bridge/pairing-code':'getRemoteBridgePairingCode',
  '/api/remote-bridge/rotate-token':'rotateRemoteBridgeToken',
  '/api/remote-bridge/parse-code':'parseRemoteBridgePairingCode',
  '/api/remote-bridge/test-peer':'testRemoteBridgePeer',
  '/api/remote-bridge/peers/upsert':'upsertRemoteBridgePeer',
  '/api/remote-bridge/peers/rename':'renameRemoteBridgePeer',
  '/api/remote-bridge/peers/remove':'removeRemoteBridgePeer',
  '/api/remote-bridge/peers/toggle':'toggleRemoteBridgePeer'
};

const ALLOWED_BRIDGE_ERROR_CODES = new Set([
  'serverUnavailable',
  'Invalid pairing code',
  'Invalid bridge configuration',
  'identityMismatch',
  'invalidAddress',
  'unauthorized',
  'incompatible',
  'offline',
  'unpaired',
  'disabled',
  'reconfigured',
  'secretStoreUnavailable'
]);

const MAX_BODY_BYTES = 64 * 1024;

function sendJson(res, status, payload, redact = value => value) {
  const body = redact(JSON.stringify(payload));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function sendText(res, status, contentType, text) {
  res.writeHead(status, {
    'Content-Type': contentType,
    'X-Frame-Options': 'DENY',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(text);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    let oversized = false;
    req.setEncoding('utf8');
    req.on('data', chunk => {
      if (oversized) return;
      size += Buffer.byteLength(chunk);
      if (size > MAX_BODY_BYTES) {
        oversized = true;
        reject(Object.assign(new Error('请求体过大'), { statusCode: 413 }));
        return;
      }
      raw += chunk;
    });
    req.on('end', () => {
      if (oversized) return;
      if (!raw.trim()) return resolve({});
      try {
        const body = JSON.parse(raw);
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
        resolve(body);
      } catch { reject(Object.assign(new Error('请求体必须为 JSON 对象'), { statusCode: 400 })); }
    });
    req.on('error', reject);
  });
}

function safeTokenMatch(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Hardened localhost-only HTTP API + Independent Web Fallback server (fixes P1 #5):
 * - Enforces Host header check (prevents DNS rebinding)
 * - Enforces exact Origin allowlist BEFORE dispatch (blocks cross-origin localhost reads/writes)
 * - Requires per-daemon X-T3Tools-Token + application/json on all mutating POST endpoints
 * - Removes forced rescan side-effects from GET endpoints
 */
export function createHttpServer({
  port = 17373,
  authToken = randomBytes(24).toString('hex'),
  getAllowedOrigins = () => [],
  getActiveThreadId = () => '',
  resolveLiveTargetSnapshot = ({threadId,allowFallback}) => engine.getLiveThreadSnapshot(
    threadId || (allowFallback ? getActiveThreadId() : ''), {allowFallback}
  ),
  redactBridgeText = value => value,
  validatePublicSettings = () => {},
  engine,
  dashboard,
  settings,
  handleRpc,
  getDaemonStatus,
  getAppUpdate = null,
  getHealth,
  buildClientBundle,
  buildFallbackHtml,
  onSettingsUpdated = null,
  onReattachCdp = null,
  onToggleCdp = null,
  onPatchDebugShortcuts = null,
  onLaunchT3 = null,
  onRelaunchT3 = null,
  onWaitT3WindowEvent = null,
  onT3WindowAction = null,
  onShutdown = null
}) {
  let boundPort = port;

  function allowedOriginSet(localOnly) {
    const set = new Set([
      `http://127.0.0.1:${boundPort}`,
      `http://localhost:${boundPort}`,
      `http://[::1]:${boundPort}`
    ]);
    // Health probes only need local origins and must never read the T3 runtime file.
    for (const o of localOnly ? [] : getAllowedOrigins() || []) {
      if (o) set.add(o);
    }
    return set;
  }

  function isValidHost(hostHeader) {
    if (!hostHeader) return false;
    const h = String(hostHeader).toLowerCase().trim();
    return (
      h === `127.0.0.1:${boundPort}` ||
      h === `localhost:${boundPort}` ||
      h === `[::1]:${boundPort}`
    );
  }

  const json = (res,status,data) => sendJson(res,status,data,redactBridgeText);
  const server = http.createServer(async (req, res) => {
    try {
      // 1. Host header validation (blocks DNS rebinding)
      if (!isValidHost(req.headers.host)) {
        json(res, 403, { ok: false, error: 'Forbidden Host' });
        return;
      }

      // 2. Strict Origin validation BEFORE dispatch
      const origin = req.headers.origin;
      const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`);
      const pathname = reqUrl.pathname;
      if (origin) {
        const localOnlyOrigin = pathname === '/api/health' || pathname === '/' || pathname === '/api/remote-bridge/pairing-code';
        if (!allowedOriginSet(localOnlyOrigin).has(origin)) {
          json(res, 403, { ok: false, error: 'Forbidden Origin' });
          return;
        }
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-T3Tools-Token');
      }

      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method === 'GET' && pathname === '/api/health') {
        json(res, 200, { ok: true, data: getHealth() });
        return;
      }

      if (req.method === 'GET' && pathname === '/') {
        const currentSettings = settings.get();
        const html = buildFallbackHtml({
          apiBase: '',
          authToken,
          theme: currentSettings?.theme === 'light' ? 'light' : 'dark'
        });
        sendText(res, 200, 'text/html; charset=utf-8', html);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/status') {
        const fresh = reqUrl.searchParams.get('fresh') === '1';
        json(res, 200, { ok: true, data: getDaemonStatus({ fresh }) });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/live') {
        const requestedThreadId = reqUrl.searchParams.get('threadId') || '';
        const allowFallback = reqUrl.searchParams.get('allowFallback') !== '0';
        const data = await resolveLiveTargetSnapshot({threadId:requestedThreadId,environmentId:reqUrl.searchParams.get('environmentId') || '',allowFallback});
        if (typeof getAppUpdate === 'function') data.appUpdate = getAppUpdate();
        json(res, 200, { ok: true, data });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/requests.csv') {
        const { csv, filename } = engine.exportRequestsCsv(Object.fromEntries(reqUrl.searchParams));
        res.writeHead(200, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${filename}"` });
        res.end(redactBridgeText(csv));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/dashboard-snapshot') {
        json(res, 200, { ok: true, data: dashboard?.snapshot(Object.fromEntries(reqUrl.searchParams)) ?? null });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/dashboard') {
        const query = Object.fromEntries(reqUrl.searchParams.entries());
        // Never trigger forced rescans from GET requests (fixes P1 #5)
        const data = dashboard ? await dashboard.get(query) : engine.getDashboardData(query, { forceSync: false });
        json(res, 200, { ok: true, data });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/settings') {
        json(res, 200, { ok: true, data: settings.get() });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/t3/window-events') {
        if (origin) {
          json(res, 403, { ok: false, error: 'Forbidden Origin' });
          return;
        }
        const token = req.headers['x-t3tools-token'];
        if (!safeTokenMatch(token, authToken)) {
          json(res, 401, { ok: false, error: 'Unauthorized: missing or invalid X-T3Tools-Token' });
          return;
        }
        if (typeof onWaitT3WindowEvent !== 'function') {
          json(res, 200, { ok: true, data: { timeout: true, seq: 0, action: '', trayReady: false, hidden: false } });
          return;
        }
        const since = Math.max(0, Math.trunc(Number(reqUrl.searchParams.get('since') || '0') || 0));
        const rawTimeout = Number(reqUrl.searchParams.get('timeout') || '20000');
        const timeoutMs = Number.isFinite(rawTimeout) ? Math.min(30000, Math.max(100, Math.trunc(rawTimeout))) : 20000;
        const abortCtrl = new AbortController();
        const onClose = () => abortCtrl.abort();
        req.on('close', onClose);
        res.on('close', onClose);
        try {
          const data = await onWaitT3WindowEvent({ since, timeoutMs, signal: abortCtrl.signal });
          if (!res.writableEnded && !res.destroyed) {
            json(res, 200, { ok: true, data });
          }
        } finally {
          req.off('close', onClose);
          res.off('close', onClose);
        }
        return;
      }

      if (req.method === 'GET' && pathname === '/api/bundle.js') {
        // Never embed the daemon mutation token inside a JS asset (fixes P2 #5)
        const js = buildClientBundle({
          transport: 'http',
          apiBase: `http://127.0.0.1:${boundPort}`
        });
        sendText(res, 200, 'application/javascript; charset=utf-8', js);
        return;
      }

      // Mutating endpoints require per-daemon token + exact application/json media type (fixes P2 #5)
      const mutatingPaths = new Set([
        ...Object.keys(bridgeActions),
        '/api/settings',
        '/api/errors/ack', '/api/errors/resolve', '/api/t3/focus-thread', '/api/alerts/test',
        '/api/runtime-updates/check',
        '/api/app-update/check',
        '/api/app-update/install',
        '/api/app-update/skip',
        '/api/sync',
        '/api/sync/multi-machine',
        '/api/sync/multi-machine/clear-remote',
        '/api/cdp/reattach',
        '/api/cdp/toggle',
        '/api/launcher/patch-debug',
        '/api/t3/launch',
        '/api/t3/relaunch',
        '/api/t3/window-action',
        '/api/t3/typography/apply',
        '/api/t3/typography/reset',
        '/api/antigravity/rules/apply',
        '/api/antigravity/rules/reset',
        '/api/codex/prewarm/apply',
        '/api/codex/prewarm/trigger',
        '/api/shutdown'
      ]);
      if (req.method === 'POST' && mutatingPaths.has(pathname)) {
        const token = req.headers['x-t3tools-token'];
        if (!safeTokenMatch(token, authToken)) {
          json(res, 401, { ok: false, error: 'Unauthorized: missing or invalid X-T3Tools-Token' });
          return;
        }
        const mediaType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (mediaType !== 'application/json') {
          json(res, 415, { ok: false, error: 'Unsupported Media Type: expected application/json' });
          return;
        }
        const action = {
          ...bridgeActions,
          '/api/errors/ack': 'ackErrors',
          '/api/errors/resolve': 'resolveErrors',
          '/api/t3/focus-thread': 'focusThread',
          '/api/alerts/test': 'testAlert',
          '/api/runtime-updates/check': 'checkRuntimeUpdates',
          '/api/app-update/check': 'checkAppUpdate',
          '/api/app-update/install': 'installAppUpdate',
          '/api/app-update/skip': 'skipAppUpdate',
          '/api/sync/multi-machine': 'triggerMultiMachineSync',
          '/api/sync/multi-machine/clear-remote': 'clearRemoteSyncData',
          '/api/t3/typography/apply': 'applyT3Typography',
          '/api/t3/typography/reset': 'resetT3Typography',
          '/api/antigravity/rules/apply': 'applyAntigravityRules',
          '/api/antigravity/rules/reset': 'resetAntigravityRules',
          '/api/codex/prewarm/apply': 'applyCodexPrewarm',
          '/api/codex/prewarm/trigger': 'triggerCodexPrewarm'
        }[pathname];
        if (action) {
          const body = await readJsonBody(req);
          if (Object.hasOwn(bridgeActions,pathname)) {
            try {
              const result = await handleRpc(action,body);
              if (pathname === '/api/remote-bridge/pairing-code') {
                sendJson(res, 200, { ok: true, data: result });
              } else {
                json(res, 200, { ok: true, data: result });
              }
            } catch (bridgeErr) {
              const code = ALLOWED_BRIDGE_ERROR_CODES.has(bridgeErr?.message) ? bridgeErr.message : 'BRIDGE_ACTION_FAILED';
              const msg = code === 'BRIDGE_ACTION_FAILED' ? 'Bridge action failed' : code;
              json(res, 400, { ok: false, code, error: msg });
            }
            return;
          }
          json(res, 200, { ok: true, data: await handleRpc(action, body) });
          return;
        }
        if (pathname === '/api/settings') {
          const body = await readJsonBody(req);
          try {
            validatePublicSettings(body);
            const updated = settings.update(body);
            if (typeof onSettingsUpdated === 'function') {
              await onSettingsUpdated(updated, body);
            }
            json(res, 200, { ok: true, data: updated });
          } catch (validationErr) {
            json(res, 400, { ok: false, error: validationErr?.message || '配置校验失败' });
          }
          return;
        }
        if (pathname === '/api/sync') {
          await readJsonBody(req);
          const data = typeof handleRpc === 'function'
            ? await handleRpc('forceSync', {})
            : (engine.syncAll({ force: true }), { syncedAtMs: Date.now() });
          json(res, 200, { ok: true, data });
          return;
        }
        if (pathname === '/api/cdp/reattach') {
          await readJsonBody(req);
          const data = typeof onReattachCdp === 'function' ? await onReattachCdp() : getDaemonStatus().cdp;
          json(res, 200, { ok: true, data });
          return;
        }
        if (pathname === '/api/cdp/toggle') {
          const body = await readJsonBody(req);
          if (typeof body?.enabled !== 'boolean') {
            json(res, 400, { ok: false, error: 'enabled 必须为布尔值' });
            return;
          }
          const data = typeof onToggleCdp === 'function' ? await onToggleCdp(body.enabled) : getDaemonStatus().cdp;
          json(res, 200, { ok: true, data });
          return;
        }
        if (pathname === '/api/launcher/patch-debug') {
          await readJsonBody(req);
          const data = typeof onPatchDebugShortcuts === 'function' ? await onPatchDebugShortcuts() : { ok: false, error: '未启用' };
          json(res, data?.ok === false ? 400 : 200, { ok: data?.ok !== false, data, error: data?.error || '' });
          return;
        }
        if (pathname === '/api/t3/launch') {
          const body = await readJsonBody(req);
          const data = typeof onLaunchT3 === 'function' ? await onLaunchT3(body) : { ok: false, error: '未启用' };
          json(res, data?.ok === false ? 400 : 200, { ok: data?.ok !== false, code: data?.code || '', data, error: data?.error || '' });
          return;
        }
        if (pathname === '/api/t3/relaunch') {
          await readJsonBody(req);
          const data = typeof onRelaunchT3 === 'function' ? await onRelaunchT3() : { ok: false, error: '未启用' };
          json(res, data?.ok === false ? 400 : 200, { ok: data?.ok !== false, data, error: data?.error || '' });
          return;
        }
        if (pathname === '/api/t3/window-action') {
          const body = await readJsonBody(req);
          const data = typeof onT3WindowAction === 'function' ? await onT3WindowAction(body) : { ok: false, error: '未启用' };
          json(res, data?.ok === false ? 400 : 200, { ok: data?.ok !== false, data, error: data?.error || '' });
          return;
        }
        if (pathname === '/api/shutdown') {
          await readJsonBody(req);
          json(res, 200, { ok: true, data: { shuttingDown: true } });
          if (typeof onShutdown === 'function') {
            setTimeout(() => { onShutdown(); }, 40);
          }
          return;
        }
      }

      json(res, 404, { ok: false, error: 'Not Found' });
    } catch (err) {
      json(res, [400, 413].includes(err?.statusCode) ? err.statusCode : 500, { ok: false, error: err?.message || 'Internal Server Error' });
    }
  });

  function listen() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        server.on('error', err => console.error(new Date().toISOString(), '[http]', err.stack || err));
        const addr = server.address();
        boundPort = typeof addr === 'object' && addr ? addr.port : port;
        resolve({ host: '127.0.0.1', port: boundPort });
      });
    });
  }

  function close() {
    return new Promise(resolve => {
      try {
        server.close(() => resolve());
        server.closeAllConnections();
      } catch {
        resolve();
      }
    });
  }

  return { server, authToken, listen, close };
}
