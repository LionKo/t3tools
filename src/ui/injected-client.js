/**
 * Self-contained client injected into Windows T3 Code renderer via CDP isolated world.
 * Fixes from Codex Astra review:
 * - Backdrop click closes ONLY when backdrop itself is clicked (does not hijack tabs/heatmap/pagination!) (P1 #1)
 * - Route detection supports /$environmentId/$threadId, /threads/$envId/$threadId, and sidebar descendant aria-current (P1 #2)
 * - Preserves session search input focus by updating only the results table container & tracks monotonic response order (P2 #20)
 * - Unregisters detached mounts from themeSync so no stale hosts leak (P3)
 */
(function bootT3Tools(config) {
  const VERSION = config.version || '0.1.0';
  const BOOT_ID = config.bootId || '';
  if (
    globalThis.__t3Tools?.version === VERSION &&
    globalThis.__t3Tools?.bootId === BOOT_ID &&
    globalThis.__t3Tools.healthy && typeof globalThis.__t3ToolsReceive === 'function'
  ) {
    return;
  }
  try { globalThis.__t3Tools?.dispose?.(); } catch {}

  const selectors = config.selectors || { anchors: {}, routeThreadPatterns: [], theme: {} };
  const transport = config.transport || 'cdp';
  const apiBase = config.apiBase || 'http://127.0.0.1:17373';
  const authToken = config.authToken || '';

  const pendingRpc = new Map();
  let rpcSeq = 0;

  globalThis.__t3ToolsReceive = function (id, reply) {
    const entry = pendingRpc.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pendingRpc.delete(id);
    if (reply?.ok) entry.resolve(reply.data);
    else entry.reject(Object.assign(new Error(reply?.error || 'RPC 调用失败'), { receivedReply: true }));
  };

  const httpRequests = new Set();
  let transportState = 'waiting';
  let transportFailures = 0;

  async function callRpc(action, params = {}) {
    let controller;
    let timeout;
    const rpcTimeoutMs = ['checkAppUpdate', 'installAppUpdate', 'checkRuntimeUpdates'].includes(action)
      ? 20000
      : action === 'getLive'
        ? 12000
        : 8000;
    try {
      if (transport !== 'cdp') {
        controller = new AbortController();
        httpRequests.add(controller);
        timeout = setTimeout(() => controller.abort(), rpcTimeoutMs);
      }
      const data = await requestRpc(action, params, controller?.signal, rpcTimeoutMs);
      transportFailures = 0;
      transportState = 'connected';
      return data;
    } catch (err) {
      if (err.receivedReply) {
        transportFailures = 0;
        transportState = 'connected';
      } else if (++transportFailures >= 2) {
        transportState = 'disconnected';
      }
      throw err;
    } finally {
      clearTimeout(timeout);
      httpRequests.delete(controller);
    }
  }

  async function requestRpc(action, params, signal, rpcTimeoutMs = 8000) {
    async function http(url, options) {
      const response = await fetch(url, { ...options, signal });
      if (!response.ok) {
        let msg = 'HTTP ' + response.status;
        try {
          const errJson = await response.json();
          if (errJson?.code || errJson?.error) msg = String(errJson.code || errJson.error);
        } catch {}
        throw Object.assign(new Error(msg), { receivedReply: response.status < 500 });
      }
      return response;
    }
    if (transport === 'cdp') {
      if (typeof globalThis.__t3ToolsBridge !== 'function') throw new Error('CDP 桥接已断开');
      return new Promise((resolve, reject) => {
        const id = `rpc_${++rpcSeq}_${Date.now()}`;
        const timer = setTimeout(() => {
          pendingRpc.delete(id);
          reject(new Error(`RPC ${action} 超时`));
        }, rpcTimeoutMs);
        pendingRpc.set(id, { resolve, reject, timer });
        globalThis.__t3ToolsBridge(JSON.stringify({ id, action, params }));
      });
    }
    const headers = authToken ? { 'X-T3Tools-Token': authToken } : {};
    if (action === 'getLive') {
      const qs = new URLSearchParams({ allowFallback: '0' });
      if (params.threadId) qs.set('threadId', params.threadId);
      if (params.environmentId) qs.set('environmentId', params.environmentId);
      const r = await http(`${apiBase}/api/live?${qs.toString()}`);
      const j = await r.json();
      if (!j.ok) throw Object.assign(new Error(j.error || '请求失败'), { receivedReply: true });
      return j.data;
    }
    if (action === 'exportRequestsCsv') {
      const res = await http(apiBase + '/api/requests.csv?' + new URLSearchParams(params));
      return { csv: '\uFEFF' + await res.text(), filename: 't3tools-requests.csv' };
    }
    if (action === 'getDashboard' || action === 'getDashboardSnapshot') {
      const sp = new URLSearchParams();
      const skip = new Set(['force', 'tab', 'heatmapMetric', 'quotaDriver', 'quotaSort', 'quotaView', 'hideEmail', 'detailId', 'ledgerScroll', 'ledgerFocus', 'speedSort', 'speedDir', 'modelSort', 'modelSortDir', '_chartW']);
      for (const [k, v] of Object.entries(params || {})) {
        if (!skip.has(k) && v !== undefined && v !== null && v !== '') sp.set(k, String(v));
      }
      if (params.force) {
        await requestRpc('forceSync', {}, signal);
      }
      const path = action === 'getDashboardSnapshot' ? 'dashboard-snapshot' : 'dashboard';
      const r = await http(`${apiBase}/api/${path}?${sp.toString()}`);
      const j = await r.json();
      if (!j.ok) throw Object.assign(new Error(j.error || '请求失败'), { receivedReply: true });
      return j.data;
    }
    if ([
      'focusThread','ackErrors','resolveErrors','testAlert','checkRuntimeUpdates',
      'checkAppUpdate','installAppUpdate','skipAppUpdate','triggerMultiMachineSync','clearRemoteSyncData',
      'getRemoteBridgePairingCode','rotateRemoteBridgeToken','parseRemoteBridgePairingCode',
      'testRemoteBridgePeer','upsertRemoteBridgePeer','renameRemoteBridgePeer','removeRemoteBridgePeer','toggleRemoteBridgePeer',
      'applyCodexPrewarm','triggerCodexPrewarm'
    ].includes(action)) {
      const path = {
        focusThread: '/api/t3/focus-thread',
        ackErrors: '/api/errors/ack',
        resolveErrors: '/api/errors/resolve',
        testAlert: '/api/alerts/test',
        checkRuntimeUpdates: '/api/runtime-updates/check',
        checkAppUpdate: '/api/app-update/check',
        installAppUpdate: '/api/app-update/install',
        skipAppUpdate: '/api/app-update/skip',
        triggerMultiMachineSync: '/api/sync/multi-machine',
        clearRemoteSyncData: '/api/sync/multi-machine/clear-remote',
        getRemoteBridgePairingCode: '/api/remote-bridge/pairing-code',
        rotateRemoteBridgeToken: '/api/remote-bridge/rotate-token',
        parseRemoteBridgePairingCode: '/api/remote-bridge/parse-code',
        testRemoteBridgePeer: '/api/remote-bridge/test-peer',
        upsertRemoteBridgePeer: '/api/remote-bridge/peers/upsert',
        renameRemoteBridgePeer: '/api/remote-bridge/peers/rename',
        removeRemoteBridgePeer: '/api/remote-bridge/peers/remove',
        toggleRemoteBridgePeer: '/api/remote-bridge/peers/toggle',
        applyCodexPrewarm: '/api/codex/prewarm/apply',
        triggerCodexPrewarm: '/api/codex/prewarm/trigger'
      }[action];
      const res = await http(apiBase + path,{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(params)});
      const json = await res.json();
      if (!json.ok) throw Object.assign(new Error(json.error), { receivedReply: true });
      return json.data;
    }
    if (action === 'updateSettings') {
      const r = await http(`${apiBase}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(params || {})
      });
      const j = await r.json();
      if (!j.ok) throw Object.assign(new Error(j.error || '保存失败'), { receivedReply: true });
      return j.data;
    }
    if (action === 'forceSync') {
      const response = await http(apiBase + '/api/sync', {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{}'
      });
      const result = await response.json();
      if (!result.ok) throw Object.assign(new Error(result.error || '刷新失败'), { receivedReply: true });
      return result.data;
    }
    const r = await http(`${apiBase}/api/status${params?.fresh ? '?fresh=1' : ''}`);
    const reply = await r.json();
    if (!reply.ok) throw Object.assign(new Error(reply.error || '请求失败'), { receivedReply: true });
    return reply.data;
  }

  function safeComputedStyle(el) {
    try {
      return typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
    } catch {
      return null;
    }
  }

  function getElementRect(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return null;
    try {
      const rect = el.getBoundingClientRect();
      if (!rect || !Number.isFinite(rect.width) || !Number.isFinite(rect.height)) return null;
      return rect;
    } catch {
      return null;
    }
  }

  function isVisibleElement(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    if (el.closest?.('[data-t3tools]')) return false;
    const cs = safeComputedStyle(el);
    if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
    const rect = getElementRect(el);
    return Boolean(rect && rect.width > 0 && rect.height > 0);
  }

  function findAnchor(key) {
    const list = selectors.anchors?.[key] || [];
    for (const sel of list) {
      try {
        const el = document.querySelector(sel);
        if (el) return el;
      } catch {}
    }
    return null;
  }

  function findVisibleAnchor(key) {
    const list = selectors.anchors?.[key] || [];
    for (const sel of list) {
      try {
        const nodes = typeof document.querySelectorAll === 'function'
          ? document.querySelectorAll(sel)
          : (document.querySelector?.(sel) ? [document.querySelector(sel)] : []);
        for (const el of nodes) {
          if (isVisibleElement(el)) return el;
        }
      } catch {}
    }
    return null;
  }

  const EXCLUDED_DOCK_TAGS = new Set([
    'IFRAME', 'WEBVIEW', 'CANVAS', 'SVG', 'VIDEO', 'IMG',
    'INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'DIALOG', 'HEADER', 'FOOTER', 'NAV'
  ]);
  const TRANSIENT_POPUP_SELECTOR = '[role="menu"],[role="listbox"],[role="tooltip"],[data-t3tools]';
  const CHAT_STREAM_NODE_SELECTOR = '[data-message-role],[data-chat-composer-form],[data-chat-composer-footer]';

  function isVerticalFlexContainer(el) {
    const cs = safeComputedStyle(el);
    if (!cs) return false;
    const disp = String(cs.display || '');
    const dir = String(cs.flexDirection || '');
    const wrap = String(cs.flexWrap || '');
    return (disp === 'flex' || disp === 'inline-flex') && dir === 'column' && wrap !== 'wrap';
  }

  function isSingleColumnGrid(el) {
    const cs = safeComputedStyle(el);
    if (!cs) return false;
    const disp = String(cs.display || '');
    if (disp !== 'grid' && disp !== 'inline-grid') return false;
    const cols = String(cs.gridTemplateColumns || '').trim();
    if (!cols || cols === 'none') return true;
    return cols.split(/\s+/).filter(Boolean).length <= 1;
  }

  function hasVisualCardChrome(el) {
    const cs = safeComputedStyle(el);
    if (!cs) return false;
    const bg = String(cs.backgroundColor || '').trim();
    const isTransparentBg = !bg || bg === 'transparent' || /rgba\([^)]*,\s*0(?:\.0+)?\s*\)/i.test(bg);
    const hasBg = !isTransparentBg;
    const bw = parseFloat(cs.borderTopWidth || '0') + parseFloat(cs.borderLeftWidth || '0') +
      parseFloat(cs.borderRightWidth || '0') + parseFloat(cs.borderBottomWidth || '0');
    const ow = parseFloat(cs.outlineWidth || '0');
    const radius = parseFloat(cs.borderTopLeftRadius || cs.borderRadius || '0');
    const hasShadow = Boolean(cs.boxShadow && cs.boxShadow !== 'none');
    const hasBackdrop = Boolean(cs.backdropFilter && cs.backdropFilter !== 'none');
    return (hasBg && (bw > 0 || ow > 0 || hasShadow || hasBackdrop || radius >= 6)) || bw >= 2 || hasShadow;
  }

  function isVerticallyStackedBlock(el) {
    const cs = safeComputedStyle(el);
    if (!cs) return false;
    const disp = String(cs.display || '');
    if (disp !== 'block' && disp !== 'flow-root' && !isSingleColumnGrid(el)) return false;
    const kids = Array.from(el.children || []).filter(ch => {
      if (!ch || ch.getAttribute?.('data-t3tools') === '1') return false;
      return isVisibleElement(ch);
    });
    if (!kids.length) return false;
    for (const ch of kids) {
      const tag = String(ch.tagName || '').toUpperCase();
      if (['IFRAME', 'WEBVIEW', 'CANVAS', 'VIDEO'].includes(tag)) return false;
    }
    return true;
  }

  function getMaxChildBottom(el) {
    let maxBottom = -Infinity;
    const kids = Array.from(el?.children || []).filter(ch =>
      ch && ch.getAttribute?.('data-t3tools') !== '1' && isVisibleElement(ch)
    );
    for (const ch of kids) {
      const r = getElementRect(ch);
      if (r && r.bottom > maxBottom) maxBottom = r.bottom;
    }
    return Number.isFinite(maxBottom) ? maxBottom : null;
  }

  function findPanelContentSummary(panelEl, vh) {
    const panelRect = getElementRect(panelEl);
    if (!panelRect) return null;
    // Descend through full-height transparent scroll/padding wrappers (including header + scroll-body layouts)
    let listContainer = panelEl;
    for (let depth = 0; depth < 5 && listContainer; depth++) {
      const curRect = getElementRect(listContainer) || panelRect;
      const kids = Array.from(listContainer.children || []).filter(ch =>
        ch && ch.getAttribute?.('data-t3tools') !== '1' && isVisibleElement(ch)
      );
      if (!kids.length) break;
      let nextContainer = null;
      if (kids.length === 1) {
        const only = kids[0];
        const onlyRect = getElementRect(only);
        if (onlyRect && onlyRect.height >= curRect.height - 80 && !hasVisualCardChrome(only)) {
          nextContainer = only;
        }
      } else {
        // Handle [header/tabs or thin resize handle, full-height scroll body] inside a right panel
        const dominantBody = kids.find(ch => {
          if (hasVisualCardChrome(ch)) return false;
          const r = getElementRect(ch);
          if (!r || r.width < curRect.width * 0.75 || r.height < curRect.height * 0.65) return false;
          const innerBottom = getMaxChildBottom(ch);
          return innerBottom !== null && innerBottom < r.bottom - 80;
        });
        if (dominantBody) nextContainer = dominantBody;
      }
      if (!nextContainer) break;
      const tag = String(nextContainer.tagName || '').toUpperCase();
      if (EXCLUDED_DOCK_TAGS.has(tag)) break;
      listContainer = nextContainer;
    }

    const contentKids = Array.from(listContainer.children || []).filter(ch =>
      ch && ch.getAttribute?.('data-t3tools') !== '1' && isVisibleElement(ch)
    );
    if (!contentKids.length) {
      return {
        listContainer,
        visualCard: hasVisualCardChrome(panelEl) ? panelEl : null,
        contentBottom: panelRect.bottom,
        contentLeft: panelRect.left,
        contentRight: panelRect.right,
        contentWidth: panelRect.width,
        hasSpaceBelow: vh > 0 && (vh - panelRect.bottom) >= 90
      };
    }

    let minLeft = Infinity;
    let maxRight = -Infinity;
    let maxBottom = -Infinity;
    for (const ch of contentKids) {
      const r = getElementRect(ch);
      if (!r) continue;
      if (r.left < minLeft) minLeft = r.left;
      if (r.right > maxRight) maxRight = r.right;
      if (r.bottom > maxBottom) maxBottom = r.bottom;
    }
    if (!Number.isFinite(maxBottom)) maxBottom = panelRect.bottom;
    if (!Number.isFinite(minLeft)) minLeft = panelRect.left;
    if (!Number.isFinite(maxRight)) maxRight = panelRect.right;

    const singleVisualCard = contentKids.length === 1 && hasVisualCardChrome(contentKids[0]) ? contentKids[0] : null;
    return {
      listContainer,
      visualCard: singleVisualCard || (hasVisualCardChrome(listContainer) ? listContainer : null),
      contentBottom: maxBottom,
      contentLeft: minLeft,
      contentRight: maxRight,
      contentWidth: Math.max(0, maxRight - minLeft),
      hasSpaceBelow: vh > 0 && (vh - maxBottom) >= 90
    };
  }

  function resolveDockableContainer(candidateEl, { isCompactCard = false, contentSummary = null } = {}) {
    // If this is a right rail holding stacked cards with vertical room below, prefer docking as a stacked card inside the rail!
    if (contentSummary?.hasSpaceBelow && contentSummary.listContainer && !hasVisualCardChrome(contentSummary.listContainer)) {
      if (isVerticalFlexContainer(contentSummary.listContainer) || isVerticallyStackedBlock(contentSummary.listContainer)) {
        return { container: contentSummary.listContainer, dockStyle: 'stack' };
      }
    }

    let cur = candidateEl;
    let blockFallback = null;
    const allowBlock = Boolean(isCompactCard || contentSummary?.hasSpaceBelow);
    for (let depth = 0; depth <= 5 && cur; depth++) {
      if (isVerticalFlexContainer(cur)) {
        if (allowBlock && !hasVisualCardChrome(cur)) {
          const kids = Array.from(cur.children || []).filter(ch => ch && ch.getAttribute?.('data-t3tools') !== '1' && isVisibleElement(ch));
          if (kids.length === 1 && hasVisualCardChrome(kids[0]) && (isVerticalFlexContainer(kids[0]) || isVerticallyStackedBlock(kids[0]))) {
            return { container: kids[0], dockStyle: 'flush' };
          }
        }
        return { container: cur, dockStyle: contentSummary?.hasSpaceBelow && !hasVisualCardChrome(cur) ? 'stack' : 'flush' };
      }
      if (allowBlock && isVerticallyStackedBlock(cur)) {
        if (hasVisualCardChrome(cur) || !blockFallback) {
          blockFallback = cur;
        }
      }
      const parentRect = getElementRect(cur);
      const kids = Array.from(cur.children || []).filter(ch => {
        if (!ch || ch.getAttribute?.('data-t3tools') === '1') return false;
        return isVisibleElement(ch);
      });
      if (!kids.length) break;
      let dominant = null;
      if (kids.length === 1) {
        dominant = kids[0];
      } else if (parentRect) {
        dominant = kids.find(ch => {
          const r = getElementRect(ch);
          return r && r.width >= parentRect.width * 0.85 && r.height >= parentRect.height * 0.85;
        }) || null;
      }
      if (!dominant) break;
      const tag = String(dominant.tagName || '').toUpperCase();
      if (EXCLUDED_DOCK_TAGS.has(tag)) break;
      cur = dominant;
    }
    if (allowBlock && blockFallback) {
      return {
        container: blockFallback,
        dockStyle: hasVisualCardChrome(blockFallback) ? 'flush' : 'stack'
      };
    }
    return null;
  }

  function findInnerChatAnchor() {
    return (
      findVisibleAnchor('composerCard') ||
      findVisibleAnchor('composerHost') ||
      findVisibleAnchor('composerFooter') ||
      findVisibleAnchor('assistantMessages') ||
      findVisibleAnchor('chatHeader') ||
      null
    );
  }

  function isCompactTopRightCardRect(rect, vw, vh) {
    if (!rect || vw <= 0 || vh <= 0) return false;
    return (
      rect.width >= 180 &&
      rect.width <= Math.min(540, vw * 0.58) &&
      rect.height >= 72 &&
      rect.height < Math.max(360, vh * 0.72) &&
      rect.top >= 0 &&
      rect.top <= 180 &&
      rect.right >= vw - 64 &&
      rect.right <= vw + 24 &&
      rect.left >= vw * 0.35
    );
  }

  function isTallRightPanelRect(rect, refLeftBound, convRect, vw, vh, isOverlay) {
    if (!rect || vw <= 0 || vh <= 0) return false;
    if (rect.width < 180 || rect.width > vw * 0.78) return false;
    if (rect.height < Math.min(220, vh * 0.35)) return false;
    if (rect.left < Math.max(vw * 0.24, refLeftBound)) return false;
    if (rect.right > vw + 24 || rect.right < vw - 80) return false;
    if (convRect && convRect.height > 0) {
      const overlapY = Math.min(rect.bottom, convRect.bottom) - Math.max(rect.top, convRect.top);
      if (overlapY < Math.min(160, convRect.height * 0.35)) return false;
      if (!isOverlay && convRect.right < vw - 160) {
        if (rect.left < convRect.right - 36) return false;
      }
    }
    return true;
  }

  function isModalOrPopupNode(el, rect, vw, vh) {
    if (!el) return true;
    if (el.closest?.(TRANSIENT_POPUP_SELECTOR)) return true;
    const dialogAncestor = el.closest?.('[role="dialog"],[aria-modal="true"]');
    if (dialogAncestor) {
      const dRect = getElementRect(dialogAncestor) || rect;
      const isRightDrawer = Boolean(
        dRect &&
        dRect.right >= vw - 48 &&
        dRect.left >= vw * 0.25 &&
        dRect.width <= vw * 0.75 &&
        (dRect.height >= Math.min(320, vh * 0.55) || isCompactTopRightCardRect(dRect, vw, vh))
      );
      if (!isRightDrawer) return true;
    }
    return false;
  }

  function containsChatStreamContent(el) {
    if (!el) return false;
    if (el.closest?.(CHAT_STREAM_NODE_SELECTOR)) return true;
    try {
      if (typeof el.querySelector === 'function' && el.querySelector(CHAT_STREAM_NODE_SELECTOR)) return true;
    } catch {}
    return false;
  }

  function isExcludedRightPanelCandidate(el, chatAnchorEl, convEl, sidebarEl, rect, vw, vh) {
    if (!el || !isVisibleElement(el)) return true;
    if (el === document.body || el === document.documentElement || el === sidebarEl) return true;
    if (chatAnchorEl && (el === chatAnchorEl || el.contains?.(chatAnchorEl) || chatAnchorEl.contains?.(el))) return true;
    if (convEl && (el === convEl || el.contains?.(convEl))) return true;
    if (sidebarEl && (el.contains?.(sidebarEl) || sidebarEl.contains?.(el))) return true;
    if (containsChatStreamContent(el)) return true;
    const tag = String(el.tagName || '').toUpperCase();
    if (EXCLUDED_DOCK_TAGS.has(tag)) return true;
    if (isModalOrPopupNode(el, rect, vw, vh)) return true;
    return false;
  }

  function hasPositionedAncestor(el, stopAt) {
    let cur = el;
    for (let depth = 0; depth < 6 && cur && cur !== stopAt && cur !== document.documentElement; depth++) {
      const pos = String(safeComputedStyle(cur)?.position || '');
      if (pos === 'fixed' || pos === 'absolute' || pos === 'sticky') return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function detectWorkspaceLayout(convEl, sidebarEl, vw, vh) {
    const convRect = getElementRect(convEl);
    const sidebarRect = getElementRect(sidebarEl);
    const chatAnchorEl = findInnerChatAnchor();
    const minPanelLeft = sidebarRect && sidebarRect.right < vw * 0.45
      ? Math.round(sidebarRect.right) + 140
      : 0;

    if (vw <= 0 || vh <= 0) {
      return { effectiveConvEl: convEl, effectiveConvRect: convRect, rightPanelInfo: null };
    }

    const candidates = [];
    const seen = new Set();
    let splitConvEl = null;
    let splitConvRect = null;

    const probeDiag = [];
    const addCandidate = (el, priority, matchedConvEl = null, matchedConvRect = null, { allowCompact = true } = {}) => {
      if (!el || seen.has(el)) return;
      seen.add(el);
      const rect = getElementRect(el);
      if (!rect) return;
      if (isExcludedRightPanelCandidate(el, chatAnchorEl, convEl, sidebarEl, rect, vw, vh)) {
        if (priority === 0 && probeDiag.length < 3) probeDiag.push({ tag: el.tagName, w: Math.round(rect.width), h: Math.round(rect.height), reason: 'excluded' });
        return;
      }
      const cs = safeComputedStyle(el);
      const pos = String(cs?.position || '');
      const isOverlay = pos === 'fixed' || pos === 'absolute' || hasPositionedAncestor(el, document.body);
      const refConvRect = matchedConvRect || convRect;
      const isCompactCard = Boolean(
        allowCompact &&
        isCompactTopRightCardRect(rect, vw, vh) &&
        (vh - rect.bottom) >= 90 &&
        (isOverlay || hasVisualCardChrome(el) || Boolean(matchedConvEl) || priority === 0)
      );
      const isTall = !isCompactCard && isTallRightPanelRect(rect, minPanelLeft, refConvRect, vw, vh, isOverlay);
      if (!isTall && !isCompactCard) {
        if (priority === 0 && probeDiag.length < 3) probeDiag.push({ tag: el.tagName, l: Math.round(rect.left), t: Math.round(rect.top), r: Math.round(rect.right), b: Math.round(rect.bottom), w: Math.round(rect.width), h: Math.round(rect.height), reason: 'geometry' });
        return;
      }
      const isModal = Boolean(el.closest?.('[aria-modal="true"]'));
      const contentSummary = findPanelContentSummary(el, vh);
      const hasVerticalStackRoom = Boolean(
        rect.width <= Math.min(540, vw * 0.58) &&
        (isCompactCard || contentSummary?.hasSpaceBelow)
      );
      const dockMatch = isModal ? null : resolveDockableContainer(el, { isCompactCard, contentSummary });
      candidates.push({
        panelEl: el,
        dockContainer: dockMatch?.container || null,
        dockStyle: dockMatch?.dockStyle || 'flush',
        contentSummary,
        hasVerticalStackRoom,
        rect,
        isOverlay,
        isCompactCard,
        isModal,
        priority,
        matchedConvEl,
        matchedConvRect
      });
    };

    // 1. Walk UP from inner chat anchor (composer / messages / header) to find true chat column & right sibling
    const walkStart = chatAnchorEl || convEl;
    if (walkStart) {
      let cur = walkStart;
      for (let depth = 0; depth < 10 && cur && cur.parentElement && cur.parentElement !== document.documentElement; depth++) {
        const parent = cur.parentElement;
        const curRect = getElementRect(cur);
        if (curRect && curRect.width >= 180 && curRect.height >= Math.min(220, vh * 0.35)) {
          for (const sib of Array.from(parent.children || [])) {
            if (sib === cur) continue;
            const sibRect = getElementRect(sib);
            if (!sibRect || sibRect.width < 180 || sibRect.left < curRect.right - 36) continue;
            const overlapY = Math.min(sibRect.bottom, curRect.bottom) - Math.max(sibRect.top, curRect.top);
            if (overlapY < Math.min(100, curRect.height * 0.25)) continue;
            if (!splitConvEl && sibRect.height >= Math.min(220, vh * 0.35)) {
              splitConvEl = cur;
              splitConvRect = curRect;
            }
            addCandidate(sib, 1 + depth * 0.1, cur, curRect);
          }
        }
        cur = parent;
      }
    }

    // 2. Explicit configurable rightPanel selectors
    for (const sel of (selectors.anchors?.rightPanel || [])) {
      try {
        const nodes = typeof document.querySelectorAll === 'function'
          ? document.querySelectorAll(sel)
          : (document.querySelector?.(sel) ? [document.querySelector(sel)] : []);
        for (const el of nodes) addCandidate(el, 0, splitConvEl, splitConvRect);
      } catch {}
    }

    // 3. Universal right-edge & top-right card hit-testing via elementsFromPoint
    if (typeof document.elementsFromPoint === 'function') {
      const probePoints = [
        // Top-right zone (catches compact workspace/git/scripts cards like T3 Code's [≡] card at any resolution)
        [Math.max(0, vw - 40), 64],
        [Math.max(0, vw - 60), 80],
        [Math.max(0, vw - 140), 110],
        [Math.max(0, vw - 180), 140],
        [Math.max(0, vw - 60), 170],
        [Math.max(0, vw - 140), 220],
        // Mid & lower right zone (catches full-height Diff / Preview / Files panels)
        [Math.max(0, vw - 60), Math.round(vh * 0.45)],
        [Math.max(0, vw - 60), Math.round(vh * 0.72)]
      ];
      for (const [px, py] of probePoints) {
        if (py <= 0 || py >= vh) continue;
        let hits = [];
        try { hits = document.elementsFromPoint(px, py) || []; } catch { hits = []; }
        for (const hit of hits) {
          if (!hit || hit.closest?.('[data-t3tools]') || hit.closest?.(CHAT_STREAM_NODE_SELECTOR)) continue;
          let bestPanel = null;
          let cur = hit;
          for (let depth = 0; depth < 14 && cur && cur !== document.body && cur !== document.documentElement; depth++) {
            if (chatAnchorEl && (cur === chatAnchorEl || cur.contains?.(chatAnchorEl))) break;
            if (convEl && (cur === convEl || cur.contains?.(convEl))) break;
            if (sidebarEl && (cur === sidebarEl || cur.contains?.(sidebarEl))) break;
            if (containsChatStreamContent(cur)) break;
            const r = getElementRect(cur);
            if (r && !EXCLUDED_DOCK_TAGS.has(String(cur.tagName || '').toUpperCase())) {
              const cs = safeComputedStyle(cur);
              const pos = String(cs?.position || '');
              const isOverlay = pos === 'fixed' || pos === 'absolute' || hasPositionedAncestor(cur, document.body);
              const validCompact = isCompactTopRightCardRect(r, vw, vh) && (vh - r.bottom) >= 90 && (isOverlay || hasVisualCardChrome(cur));
              const validTall = !validCompact && isTallRightPanelRect(r, minPanelLeft, splitConvRect || convRect, vw, vh, isOverlay);
              if (!isModalOrPopupNode(cur, r, vw, vh) && (validTall || validCompact)) {
                // For compact floating cards, prefer the actual card with visible chrome over a bare positioning wrapper
                if (!bestPanel || !validCompact || hasVisualCardChrome(cur) || !hasVisualCardChrome(bestPanel)) {
                  bestPanel = cur;
                }
              }
            }
            cur = cur.parentElement;
          }
          if (bestPanel) addCandidate(bestPanel, 2.5, splitConvEl, splitConvRect);
        }
      }
    }

    if (!candidates.length) {
      return {
        effectiveConvEl: splitConvEl || convEl,
        effectiveConvRect: splitConvRect || convRect,
        rightPanelInfo: null,
        probeDiag
      };
    }

    candidates.sort((a, b) => {
      // Prefer a card directly occupying the top-right slot where the overview card lives, then dockability
      const dockDiff = (b.dockContainer ? 1 : 0) - (a.dockContainer ? 1 : 0);
      if (dockDiff !== 0) return dockDiff;
      const modalDiff = (a.isModal ? 1 : 0) - (b.isModal ? 1 : 0);
      if (modalDiff !== 0) return modalDiff;
      if (a.priority !== b.priority) return a.priority - b.priority;
      return b.rect.height - a.rect.height;
    });

    const chosen = candidates[0];
    return {
      effectiveConvEl: chosen.matchedConvEl || splitConvEl || convEl,
      effectiveConvRect: chosen.matchedConvRect || splitConvRect || convRect,
      rightPanelInfo: chosen,
      probeDiag
    };
  }

  function findComposerMountTarget() {
    const footerSelectors = selectors.anchors?.composerFooter || [];
    const rightSelectors = selectors.anchors?.composerFooterRightActions || [];
    for (const sel of footerSelectors) {
      try {
        for (const footer of document.querySelectorAll(sel)) {
          if (!isVisibleElement(footer)) continue;
          let beforeEl = null;
          for (const rSel of rightSelectors) {
            try {
              const found = footer.querySelector(rSel);
              if (found && found.parentElement === footer) {
                beforeEl = found;
                break;
              }
            } catch {}
          }
          return { mode: 'footer-inline', container: footer, beforeEl };
        }
      } catch {}
    }

    const cardSelectors = selectors.anchors?.composerCard || [];
    for (const sel of cardSelectors) {
      try {
        for (const el of document.querySelectorAll(sel)) {
          if (!isVisibleElement(el) || !el.parentElement) continue;
          const parentStyle = getComputedStyle(el.parentElement);
          const isHorizontalFlex = parentStyle.display.includes('flex') && parentStyle.flexDirection.startsWith('row');
          if (!isHorizontalFlex) return { mode: 'below-card', anchor: el };
        }
      } catch {}
    }
    const hostSelectors = selectors.anchors?.composerHost || [];
    for (const sel of hostSelectors) {
      try {
        for (const el of document.querySelectorAll(sel)) {
          if (isVisibleElement(el) && el.parentElement) return { mode: 'below-card', anchor: el };
        }
      } catch {}
    }
    const fallback = findAnchor('composerHost');
    return fallback ? { mode: 'below-card', anchor: fallback } : null;
  }

  const ENV_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const SAFE_ENV_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
  const SAFE_THREAD_ID_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9._:-]|%3[aA]){0,255}$/;
  const NON_THREAD_SEGMENT_RE = /^(new|draft|settings|usage|projects|themes|home)$/i;
  const DEFAULT_ROUTE_TARGET_PATTERNS = [
    '^/threads?/([^/?#]+)/([^/?#]+)/?$',
    '^/(?!settings(?:/|$)|usage(?:/|$)|projects?(?:/|$)|themes?(?:/|$)|login(?:/|$)|auth(?:/|$)|draft(?:/|$)|threads?(?:/|$)|c(?:/|$))([^/?#]+)/([^/?#]+)/?$'
  ];

  function isNonThreadRoutePath(pathname = '') {
    return /^\/(draft|settings|usage|projects?|themes?|login|auth)(?:\/|$)/i.test(String(pathname || ''));
  }

  function decodeTargetSegmentOnce(raw, { allowThreadChars = false } = {}) {
    const s = String(raw || '');
    const maxRaw = allowThreadChars ? 768 : 384;
    const maxDecoded = allowThreadChars ? 256 : 128;
    if (!s || s.length > maxRaw) return '';
    let decoded;
    try {
      decoded = decodeURIComponent(s).trim();
    } catch {
      return '';
    }
    if (!decoded || decoded.length > maxDecoded) return '';
    if (/[\x00-\x1f\x7f/\\]/.test(decoded) || decoded.includes('..')) return '';
    const re = allowThreadChars ? SAFE_THREAD_ID_RE : SAFE_ENV_ID_RE;
    if (!re.test(decoded)) return '';
    return decoded;
  }

  function parseTargetAttrCandidate(raw) {
    const val = String(raw || '').trim();
    if (!val || val === 'true' || val === '1') return { environmentId: '', threadId: '' };
    // T3 Code sidebar data-thread-item uses "<envUuid>:<threadId>"
    const envPrefixMatch = val.match(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i);
    if (envPrefixMatch && envPrefixMatch[1] && envPrefixMatch[2]) {
      const envId = decodeTargetSegmentOnce(envPrefixMatch[1]);
      const threadId = decodeTargetSegmentOnce(envPrefixMatch[2], { allowThreadChars: true });
      if (envId && threadId && !NON_THREAD_SEGMENT_RE.test(threadId)) {
        return { environmentId: envId, threadId };
      }
      return { environmentId: '', threadId: '' };
    }
    const threadId = decodeTargetSegmentOnce(val, { allowThreadChars: true });
    if (threadId && !NON_THREAD_SEGMENT_RE.test(threadId)) {
      return { environmentId: '', threadId };
    }
    return { environmentId: '', threadId: '' };
  }

  function matchRouteTarget(pathname, search = '') {
    const cleanPath = String(pathname || '');
    if (isNonThreadRoutePath(cleanPath)) return { environmentId: '', threadId: '', invalidRoute: true };
    const pairedPatterns = Array.isArray(selectors.routeTargetPatterns) && selectors.routeTargetPatterns.length
      ? selectors.routeTargetPatterns
      : DEFAULT_ROUTE_TARGET_PATTERNS;
    let sawMalformed = false;
    for (const pattern of pairedPatterns) {
      try {
        const re = new RegExp(pattern, 'i');
        const m = cleanPath.match(re);
        if (m && m[1] && m[2]) {
          const envId = decodeTargetSegmentOnce(m[1]);
          const threadId = decodeTargetSegmentOnce(m[2], { allowThreadChars: true });
          if (envId && !NON_THREAD_SEGMENT_RE.test(envId) && threadId && !NON_THREAD_SEGMENT_RE.test(threadId)) {
            return { environmentId: envId, threadId };
          }
          sawMalformed = true;
        }
      } catch {}
    }
    if (sawMalformed) return { environmentId: '', threadId: '', invalidRoute: true };

    const pathAndQuery = `${cleanPath}${search || ''}`;
    for (const pattern of selectors.routeThreadPatterns || []) {
      try {
        const re = new RegExp(pattern, 'i');
        const target = pattern.startsWith('[?&]') ? pathAndQuery : cleanPath;
        const m = target.match(re);
        if (m && m[1]) {
          const threadId = decodeTargetSegmentOnce(m[1], { allowThreadChars: true });
          if (threadId && !NON_THREAD_SEGMENT_RE.test(threadId)) {
            return { environmentId: '', threadId };
          }
          sawMalformed = true;
        }
      } catch {}
    }
    return { environmentId: '', threadId: '', invalidRoute: sawMalformed };
  }

  function detectSidebarActiveTarget() {
    const activeEl = findAnchor('activeThreadItem');
    if (!activeEl) return { environmentId: '', threadId: '' };
    const container = activeEl.closest?.('[data-thread-item]') || activeEl;
    const itemParsed = parseTargetAttrCandidate(container.getAttribute?.('data-thread-item'));
    const idParsed = parseTargetAttrCandidate(container.getAttribute?.('data-thread-id'));
    const link = activeEl.tagName === 'A' ? activeEl : (container.querySelector?.('a[href]') || activeEl.closest?.('a[href]'));
    let hrefParsed = { environmentId: '', threadId: '' };
    const href = link?.getAttribute?.('href') || '';
    if (href) {
      try {
        const cleanHref = href.startsWith('#') ? href.slice(1) : href;
        const u = new URL(cleanHref, 'http://localhost');
        hrefParsed = matchRouteTarget(u.pathname, u.search);
      } catch {}
    }

    const threadId = idParsed.threadId || itemParsed.threadId || hrefParsed.threadId || '';
    if (!threadId) return { environmentId: '', threadId: '' };
    let environmentId = '';
    if (itemParsed.environmentId && (!itemParsed.threadId || itemParsed.threadId === threadId)) {
      environmentId = itemParsed.environmentId;
    } else if (hrefParsed.environmentId && hrefParsed.threadId === threadId) {
      environmentId = hrefParsed.environmentId;
    }
    return { environmentId, threadId };
  }

  function detectActiveTarget() {
    let routeTarget = { environmentId: '', threadId: '' };

    // 1. Electron desktop uses Hash routing: t3code://app/#/<envId>/<threadId>
    const rawHash = String(location.hash || '').replace(/^#/, '');
    if (rawHash) {
      const qIdx = rawHash.indexOf('?');
      const hashPath = qIdx >= 0 ? rawHash.slice(0, qIdx) : rawHash;
      const hashSearch = qIdx >= 0 ? rawHash.slice(qIdx) : '';
      const normalizedHashPath = hashPath.startsWith('/') ? hashPath : `/${hashPath}`;
      if (isNonThreadRoutePath(normalizedHashPath)) return { environmentId: '', threadId: '' };
      routeTarget = matchRouteTarget(normalizedHashPath, hashSearch);
      if (routeTarget.invalidRoute) return { environmentId: '', threadId: '' };
    }

    // 2. Standard browser path routing: http://127.0.0.1:3773/<envId>/<threadId>
    if (!routeTarget.threadId) {
      if (isNonThreadRoutePath(location.pathname)) return { environmentId: '', threadId: '' };
      routeTarget = matchRouteTarget(location.pathname, location.search);
      if (routeTarget.invalidRoute) return { environmentId: '', threadId: '' };
    }

    // 3. Explicit route environmentId wins; if route only gave threadId, allow active sidebar item
    //    for the SAME threadId to fill missing environmentId; otherwise fall back to active sidebar item.
    if (routeTarget.threadId) {
      if (routeTarget.environmentId) return routeTarget;
      const sidebarTarget = detectSidebarActiveTarget();
      if (sidebarTarget.environmentId && sidebarTarget.threadId === routeTarget.threadId) {
        return { environmentId: sidebarTarget.environmentId, threadId: routeTarget.threadId };
      }
      return routeTarget;
    }

    return detectSidebarActiveTarget();
  }

  function detectActiveThreadId() {
    return detectActiveTarget().threadId;
  }

  function targetKey(target) {
    const env = String(target?.environmentId || '').trim();
    const tid = String(target?.threadId || '').trim();
    return tid ? `${env}::${tid}` : '';
  }

  const themeSync = createThemeSynchronizer(selectors.theme);
  themeSync.start();

  function destroyMount(mount) {
    mount?.contentEl?._ledResize?.disconnect();
    mount?.contentEl?._ovResize?.disconnect();
    if (!mount) return;
    themeSync.unregister(mount.host);
    try { mount.host.remove(); } catch {}
  }

  function createShadowMount(id, hostStyle = '') {
    const host = document.createElement('div');
    host.id = id;
    host.setAttribute('data-t3tools', '1');
    if (hostStyle) host.style.cssText = hostStyle;
    const shadow = host.attachShadow({ mode: 'open' });
    const styleEl = document.createElement('style');
    styleEl.textContent = PT_SHARED_CSS;
    const contentEl = document.createElement('div');
    contentEl.className = 'pt-root';
    shadow.append(styleEl, contentEl);
    themeSync.register(host);
    return { host, shadow, contentEl };
  }

  // Live widgets have delegated events and no editable fields. Keep their buttons,
  // tooltips, animations and scroll containers alive across telemetry updates.
  function patchWidgetChildren(parent, next) {
    const children = [...next.childNodes];
    if (parent.childNodes.length !== children.length) {
      // An optional section appeared or disappeared. Rebuild just this branch.
      parent.replaceChildren(...children);
      return;
    }
    for (const [index, wanted] of children.entries()) {
      const node = parent.childNodes[index];
      if (node.isEqualNode(wanted)) continue;
      if (node.nodeName !== wanted.nodeName || node.namespaceURI !== wanted.namespaceURI) {
        node.replaceWith(wanted);
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) {
        node.nodeValue = wanted.nodeValue;
        continue;
      }
      for (const name of node.getAttributeNames()) {
        if (!wanted.hasAttribute(name)) node.removeAttribute(name);
      }
      for (const { name, value } of wanted.attributes) {
        if (node.getAttribute(name) !== value) node.setAttribute(name, value);
      }
      patchWidgetChildren(node, wanted);
    }
  }

  function updateLiveWidget(mount, html) {
    if (mount.rendered === html) return;
    if (!mount.contentEl.firstChild) {
      mount.contentEl.innerHTML = html;
    } else {
      const template = document.createElement('template');
      template.innerHTML = html;
      patchWidgetChildren(mount.contentEl, template.content);
    }
    mount.rendered = html;
  }

  let disposed = false;
  let lastLive = null;
  let lastLiveThreadId = '';
  let lastLiveTargetKey = '';
  let lastSettings = null;
  let settingsRevision = 0;
  let lastTodayUsage = null;
  let lastSidebarUsage = null;
  let lastRuntimeUpdates = null;
  let lastAppUpdate = null;
  let lastSidebarThreadStatuses = null;
  const seenSidebarCompletedAt = new Map();
  let sidebarStatusStyleEl = null;
  let dismissedRuntimeUpdateSig = '';
  let dismissedAppUpdateVer = '';
  try { dismissedRuntimeUpdateSig = localStorage.getItem('t3tools.dismissedRuntimeUpdateSig') || ''; } catch {}
  try { dismissedAppUpdateVer = localStorage.getItem('t3tools.dismissedAppUpdateVer') || ''; } catch {}
  let activeTarget = detectActiveTarget();
  let activeThreadId = activeTarget.threadId;
  let lastRouteHref = String(location.href || '');
  let remoteBridgeUi = { parsedPreview: null, previewError: '', allowLoopbackTunnel: false, peerTestStatus: {}, serverDirty: false };
  let bridgeParseTimer = null;
  let bridgeParseSeq = 0;

  function isBridgeSettingsProtected() {
    if (!dashboardOpen || dashState.tab !== 'settings') return false;
    if (remoteBridgeUi.serverDirty) return true;
    const activeEl = overlayMount?.shadow?.activeElement;
    const bridgeCard = overlayMount?.contentEl?.querySelector('[data-pt-remote-bridge-card]');
    return Boolean(activeEl && bridgeCard?.contains?.(activeEl) && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'SELECT'));
  }

  function validateBridgePortInput(rawVal) {
    const text = String(rawVal ?? '').trim();
    if (!/^\d+$/.test(text)) return { ok: false, error: '监听端口必须为 1024–65535 的整数' };
    const n = Number(text);
    if (!Number.isInteger(n) || n < 1024 || n > 65535) return { ok: false, error: '监听端口必须为 1024–65535 的整数' };
    return { ok: true, value: n };
  }

  function formatUpsertPeerToast(saved) {
    if (saved?.verified) return '已添加并验证远端电脑';
    const st = String(saved?.verifyStatus || 'offline');
    if (['unauthorized', 'identityMismatch', 'incompatible'].includes(st)) {
      return `已保存节点，但校验未通过：${formatRemoteBridgeErrorMessage(st)}（已暂停自动轮询，修复后请点击“测试”）`;
    }
    return '已保存远端电脑（当前离线，待对方上线后自动连通）';
  }

  let lastDash = null;
  let lastDashKey = '';
  let lastStatus = null;
  let dashLoading = false;
  let dashError = '';
  let dashSideCollapsed = false;
  try { dashSideCollapsed = localStorage.getItem('t3tools.sideCollapsed') === '1'; } catch {}
  let overlayToastText = '';
  let overlayToastTimer = null;
  let overviewCollapsed = false;
  let showAllSteps = false;
  let dashboardOpen = false;
  let dashRequestSeq = 0;
  let initialDashPreset = 'weeklyQuota';
  try {
    const storedPreset = localStorage.getItem('t3tools.usagePeriod');
    if (storedPreset && isKeptPeriod(storedPreset)) initialDashPreset = storedPreset;
  } catch {}
  let initialHeatmapMetric = 'tokens';
  try {
    const storedHm = localStorage.getItem('t3tools.heatmapMetric');
    if (storedHm) initialHeatmapMetric = normalizeHeatmapMetric(storedHm);
  } catch {}

  let initialSettingsSection = 'general';
  try {
    const storedSec = localStorage.getItem('t3tools.settingsSection');
    if (storedSec) initialSettingsSection = normalizeSettingsSection(storedSec);
  } catch {}
  const openSettingsDetails = new Set();

  let dashState = {
    tab: 'overview',
    settingsSection: initialSettingsSection,
    preset: initialDashPreset,
    account: 'all',
    machine: 'all',
    model: 'all',
    status: 'all',
    session: '',
    onlyAnomalies: false,
    onlyModelMismatch: false,
    heatmapMetric: initialHeatmapMetric,
    quotaDriver: 'all',
    quotaSort: 'remaining',
    quotaView: 'cards',
    hideEmail: false,
    page: 1
  };

  let composerMount = null;
  let composerMountMode = 'footer-inline';
  let statsPopoverMount = null;
  let composerPopoverKind = null; // null | 'speed' | 'ttft' | 'cache' | 'context'
  let sessionStatsMoreExpanded = false;
  let contextChildrenExpanded = false;
  const COMPOSER_POPOVER_ACTIONS = {
    'toggle-session-stats': 'speed',
    'toggle-ttft-popover': 'ttft',
    'toggle-cache-popover': 'cache',
    'toggle-context-popover': 'context'
  };
  const COMPOSER_POPOVER_ARIA = {
    speed: '会话统计',
    ttft: '首字响应详情',
    cache: '隐式缓存热度',
    context: '上下文窗口详情'
  };
  let sessionStatsThreadKey = '';
  let lastSessionStatsHtml = '';
  let sessionStatsHoveringSpark = false;
  let cacheCountdownTimer = null;
  let removeSessionStatsDocListeners = null;
  let overviewMount = null;
  let overviewPlacementMode = 'float'; // 'docked' | 'avoid' | 'float' | 'fixed'
  let overviewDockStyle = 'flush'; // 'flush' | 'stack'
  let narrowAutoCollapsed = false;
  let narrowExpandOverride = false;
  let layoutRafId = 0;
  let layoutRecheckTimer = null;
  let layoutResizeObserver = null;
  const observedLayoutEls = new Set();
  let lastLayoutDebug = { mode: 'float', docked: false, narrowAutoCollapsed: false, hasRightPanel: false, hasDockContainer: false };
  let sidebarMount = null;
  let overlayMount = null;

  const COMPOSER_INLINE_HOST_STYLE = 'display:inline-flex;align-items:center;position:relative;z-index:20;min-width:0;flex:0 1 auto;overflow:visible;margin-right:6px;';
  const COMPOSER_BLOCK_HOST_STYLE = 'display:block;width:100%;flex:none;overflow:visible;';
  const OVERVIEW_FLOAT_INIT_STYLE = 'position:fixed;top:56px;right:18px;z-index:35;';

  function updateLayoutResizeTargets(nextTargets) {
    if (typeof ResizeObserver !== 'function') return;
    if (!layoutResizeObserver) {
      layoutResizeObserver = new ResizeObserver(() => scheduleOverviewLayout());
    }
    const nextSet = new Set(nextTargets.filter(Boolean));
    for (const oldEl of observedLayoutEls) {
      if (!nextSet.has(oldEl)) {
        try { layoutResizeObserver.unobserve(oldEl); } catch {}
        observedLayoutEls.delete(oldEl);
      }
    }
    for (const el of nextSet) {
      if (!observedLayoutEls.has(el)) {
        try {
          layoutResizeObserver.observe(el);
          observedLayoutEls.add(el);
        } catch {}
      }
    }
  }

  function scheduleOverviewLayout({ withDelayedRecheck = false } = {}) {
    if (disposed) return;
    if (!layoutRafId) {
      if (typeof requestAnimationFrame === 'function') {
        layoutRafId = requestAnimationFrame(() => {
          layoutRafId = 0;
          if (!disposed) reconcileOverviewLayout({ allowRender: true });
        });
      } else {
        reconcileOverviewLayout({ allowRender: true });
      }
    }
    if (withDelayedRecheck) {
      clearTimeout(layoutRecheckTimer);
      layoutRecheckTimer = setTimeout(() => {
        layoutRecheckTimer = null;
        if (!disposed) reconcileOverviewLayout({ allowRender: true });
      }, 240);
    }
  }

  function applyFloatingHostStyle(host, topPx, rightPx, displayVal, { widthPx = 0, bodyMaxH = 0 } = {}) {
    host.style.position = 'fixed';
    host.style.top = `${topPx}px`;
    host.style.right = `${rightPx}px`;
    host.style.bottom = '';
    host.style.left = '';
    host.style.marginTop = '';
    host.style.width = widthPx > 0 ? `${widthPx}px` : '';
    host.style.flex = '';
    host.style.zIndex = '35';
    host.style.boxSizing = '';
    host.style.display = displayVal;
    if (widthPx > 0) host.style.setProperty('--pt-ov-width', `${widthPx}px`);
    else host.style.removeProperty?.('--pt-ov-width');
    if (bodyMaxH > 0) host.style.setProperty('--pt-ov-body-max-h', `${bodyMaxH}px`);
    else host.style.removeProperty?.('--pt-ov-body-max-h');
  }

  function applyDockedHostStyle(host, displayVal, { compact = false, dockStyle = 'flush', bodyMaxH = 0 } = {}) {
    const isRelativeStack = compact || dockStyle === 'stack';
    host.style.position = isRelativeStack ? 'relative' : 'sticky';
    host.style.top = '';
    host.style.right = '';
    host.style.bottom = isRelativeStack ? '' : '0px';
    host.style.left = '';
    host.style.marginTop = dockStyle === 'stack' ? '10px' : '';
    host.style.width = '100%';
    host.style.flex = 'none';
    host.style.zIndex = '5';
    host.style.boxSizing = 'border-box';
    host.style.display = displayVal;
    host.style.removeProperty?.('--pt-ov-width');
    if (bodyMaxH > 0) host.style.setProperty('--pt-ov-body-max-h', `${bodyMaxH}px`);
    else host.style.removeProperty?.('--pt-ov-body-max-h');
  }

  function getEffectiveOverviewCollapsed() {
    if (overviewPlacementMode === 'docked') return overviewCollapsed;
    return narrowAutoCollapsed ? true : overviewCollapsed;
  }

  function reconcileOverviewLayout({ allowRender = false } = {}) {
    if (disposed || !overviewMount) return false;
    const cfg = lastSettings || lastLive?.settings || {};
    const modeSetting = ['adaptive', 'avoid', 'fixed'].includes(cfg.overviewMode) ? cfg.overviewMode : 'adaptive';
    const baseTop = Number.isFinite(Number(cfg.overviewPosition?.top)) ? Number(cfg.overviewPosition.top) : 56;
    const baseRight = Number.isFinite(Number(cfg.overviewPosition?.right)) ? Number(cfg.overviewPosition.right) : 18;
    const hidden = cfg.enabled === false || cfg.showOverviewCard === false;
    const host = overviewMount.host;
    const prevMode = overviewPlacementMode;
    const prevEffectiveCollapsed = getEffectiveOverviewCollapsed();

    if (hidden) {
      if (host.parentElement !== document.body || !host.isConnected) {
        document.body.appendChild(host);
      }
      applyFloatingHostStyle(host, baseTop, baseRight, 'none');
      overviewPlacementMode = modeSetting === 'fixed' ? 'fixed' : 'float';
      updateLayoutResizeTargets([]);
      return false;
    }

    const vw = Number(window.innerWidth) || 0;
    const vh = Number(window.innerHeight) || 0;
    const rawConvEl = modeSetting !== 'fixed' ? findVisibleAnchor('conversationArea') : null;
    const sidebarEl = modeSetting !== 'fixed' ? findVisibleAnchor('sidebar') : null;
    const detected = (modeSetting !== 'fixed' && vw > 0 && vh > 0)
      ? detectWorkspaceLayout(rawConvEl, sidebarEl, vw, vh)
      : { effectiveConvEl: rawConvEl, effectiveConvRect: getElementRect(rawConvEl), rightPanelInfo: null };
    const convEl = detected.effectiveConvEl;
    const convRect = detected.effectiveConvRect;
    const rightPanelInfo = detected.rightPanelInfo;
    let headerEl = modeSetting !== 'fixed' ? findVisibleAnchor('chatHeader') : null;
    if (!headerEl && convEl && typeof convEl.querySelector === 'function') {
      const candidateHeader = convEl.querySelector('header');
      if (isVisibleElement(candidateHeader)) headerEl = candidateHeader;
    }
    const headerRect = getElementRect(headerEl);

    updateLayoutResizeTargets([rawConvEl, convEl, headerEl, rightPanelInfo?.panelEl, rightPanelInfo?.dockContainer]);

    // Mode A: Adaptive vertical merge into T3 Code's open right panel / right-rail card
    let dockedSuccessfully = false;
    let nextDockStyle = 'flush';
    const prevDockStyle = overviewDockStyle;
    if (modeSetting === 'adaptive' && rightPanelInfo?.dockContainer) {
      const dockEl = rightPanelInfo.dockContainer;
      nextDockStyle = rightPanelInfo.dockStyle || 'flush';
      const contentBottom = rightPanelInfo.contentSummary?.contentBottom ?? rightPanelInfo.rect.bottom;
      const dockBodyMaxH = rightPanelInfo.hasVerticalStackRoom && vh > 0
        ? Math.max(110, Math.min(340, Math.round(vh - contentBottom - 76)))
        : 250;
      if (host.parentElement !== dockEl || host.nextElementSibling !== null || !host.isConnected) {
        dockEl.appendChild(host);
      }
      applyDockedHostStyle(host, 'block', {
        compact: Boolean(rightPanelInfo.isCompactCard || rightPanelInfo.hasVerticalStackRoom),
        dockStyle: nextDockStyle,
        bodyMaxH: dockBodyMaxH
      });
      // Safety check: in real browser layouts, verify the docked card wasn't clipped off-screen by overflow:hidden
      const dockRect = getElementRect(dockEl);
      const hostRect = getElementRect(host);
      const clippedOffscreen = Boolean(
        dockRect && dockRect.height > 0 &&
        hostRect && hostRect.width > 0 &&
        (hostRect.top >= Math.min(vh, dockRect.bottom) - 4 || hostRect.bottom > vh + 12)
      );
      if (!clippedOffscreen) {
        dockedSuccessfully = true;
        overviewPlacementMode = 'docked';
        overviewDockStyle = nextDockStyle;
        narrowAutoCollapsed = false;
        narrowExpandOverride = false;
      }
    }

    if (!dockedSuccessfully) {
      // Fallback / Avoid / Fixed: float on document.body
      if (host.parentElement !== document.body || !host.isConnected) {
        document.body.appendChild(host);
      }
      overviewDockStyle = 'flush';
      let computedTop = baseTop;
      let computedRight = baseRight;
      let computedWidth = 0;
      let computedBodyMaxH = 0;
      let nextMode = modeSetting === 'fixed' ? 'fixed' : 'float';

      if (modeSetting !== 'fixed' && vw > 0 && vh > 0 && (convRect || rightPanelInfo?.rect)) {
        const contentBottom = rightPanelInfo?.contentSummary?.contentBottom ?? rightPanelInfo?.rect?.bottom ?? 0;
        const contentRight = rightPanelInfo?.contentSummary?.contentRight ?? rightPanelInfo?.rect?.right ?? vw;
        const contentWidth = rightPanelInfo?.contentSummary?.contentWidth ?? rightPanelInfo?.rect?.width ?? 0;
        const canStackVerticallyBelow = Boolean(
          rightPanelInfo?.hasVerticalStackRoom &&
          contentBottom > 0 &&
          (vh - contentBottom) >= 90
        );

        if (canStackVerticallyBelow) {
          // Always prefer vertical top-bottom layout directly beneath T3 Code's right card (never left-right!)
          narrowAutoCollapsed = false;
          narrowExpandOverride = false;
          computedTop = Math.min(Math.round(contentBottom) + 10, Math.max(baseTop, Math.round(vh - 72)));
          computedRight = Math.max(12, Math.round(vw - contentRight));
          if (contentWidth >= 220 && contentWidth <= 420) {
            computedWidth = Math.round(contentWidth);
          }
          computedBodyMaxH = Math.max(100, Math.min(380, Math.round(vh - computedTop - 68)));
          nextMode = 'avoid';
        } else {
          // Full-height non-dockable panel (no vertical space below): stay strictly to its left
          const freeRight = Math.min(
            convRect ? convRect.right : vw,
            rightPanelInfo?.rect ? rightPanelInfo.rect.left : vw
          );
          const convLeft = convRect ? convRect.left : 0;
          const usableConvWidth = Math.max(0, freeRight - convLeft);
          if (usableConvWidth > 0 && usableConvWidth < 660) {
            narrowAutoCollapsed = !narrowExpandOverride;
          } else if (usableConvWidth >= 700) {
            narrowExpandOverride = false;
            narrowAutoCollapsed = false;
          } else if (narrowExpandOverride) {
            narrowAutoCollapsed = false;
          }

          const estWidth = (overviewCollapsed || narrowAutoCollapsed) ? 210 : 304;
          const rightOffset = Math.max(baseRight, Math.round(vw - freeRight) + 14);
          const minLeftBound = Math.max(12, Math.round(convLeft) + 12);
          const maxRightInConv = Math.round(vw - minLeftBound - estWidth);
          if (maxRightInConv >= 12) {
            computedRight = Math.min(rightOffset, maxRightInConv);
          } else {
            computedRight = Math.max(12, Math.min(rightOffset, Math.max(12, Math.round(vw - estWidth - 12))));
          }

          const headerBottom = headerRect ? Math.round(headerRect.bottom) + 8 : 0;
          const convTopBound = convRect && convRect.top > 0 ? Math.round(convRect.top) + 10 : 0;
          const rawTop = Math.max(baseTop, headerBottom, convTopBound);
          computedTop = Math.min(rawTop, Math.max(baseTop, Math.round(vh - 80)));

          if (rightOffset > baseRight || rightPanelInfo) {
            nextMode = 'avoid';
          }
        }
      } else {
        narrowAutoCollapsed = false;
        narrowExpandOverride = false;
      }

      applyFloatingHostStyle(host, computedTop, computedRight, 'block', {
        widthPx: computedWidth,
        bodyMaxH: computedBodyMaxH
      });
      overviewPlacementMode = nextMode;
    }

    const summarizeRect = r => r ? {
      left: Math.round(r.left),
      top: Math.round(r.top),
      right: Math.round(r.right),
      bottom: Math.round(r.bottom),
      width: Math.round(r.width),
      height: Math.round(r.height)
    } : null;

    lastLayoutDebug = {
      mode: overviewPlacementMode,
      docked: overviewPlacementMode === 'docked',
      dockStyle: overviewDockStyle,
      narrowAutoCollapsed,
      hasRightPanel: Boolean(rightPanelInfo),
      isCompactCard: Boolean(rightPanelInfo?.isCompactCard),
      hasVerticalStackRoom: Boolean(rightPanelInfo?.hasVerticalStackRoom),
      hasDockContainer: Boolean(rightPanelInfo?.dockContainer),
      viewport: vw > 0 && vh > 0 ? { width: vw, height: vh } : null,
      convRect: summarizeRect(convRect),
      rightPanelRect: summarizeRect(rightPanelInfo?.rect),
      contentBottom: rightPanelInfo?.contentSummary?.contentBottom != null ? Math.round(rightPanelInfo.contentSummary.contentBottom) : null,
      rightPanelTag: rightPanelInfo?.panelEl?.tagName || null,
      dockTag: rightPanelInfo?.dockContainer?.tagName || null,
      probeDiag: detected.probeDiag || []
    };

    const changed = prevMode !== overviewPlacementMode || prevDockStyle !== overviewDockStyle || prevEffectiveCollapsed !== getEffectiveOverviewCollapsed();
    if (changed && allowRender) {
      renderLiveWidgets();
    }
    return changed;
  }

  function ensureMounts() {
    if (disposed) return;

    const composerTarget = findComposerMountTarget();
    if (composerTarget) {
      const nextMode = composerTarget.mode;
      let recreatedComposer = false;
      if (!composerMount || !composerMount.host.isConnected || composerMountMode !== nextMode) {
        destroyMount(composerMount);
        composerMountMode = nextMode;
        composerMount = createShadowMount(
          't3tools-composer',
          nextMode === 'footer-inline' ? COMPOSER_INLINE_HOST_STYLE : COMPOSER_BLOCK_HOST_STYLE
        );
        composerMount.contentEl.addEventListener('click', onWidgetClick);
        composerMount.contentEl.addEventListener('keydown', onComposerKeyDown);
        recreatedComposer = true;
      }
      if (nextMode === 'footer-inline') {
        const { container, beforeEl } = composerTarget;
        const alreadyPlaced = beforeEl
          ? (composerMount.host.parentElement === container && composerMount.host.nextElementSibling === beforeEl)
          : (composerMount.host.parentElement === container && composerMount.host.nextElementSibling === null);
        if (!alreadyPlaced) {
          if (beforeEl) container.insertBefore(composerMount.host, beforeEl);
          else container.appendChild(composerMount.host);
        }
      } else {
        const { anchor } = composerTarget;
        if (composerMount.host.parentElement !== anchor.parentElement || composerMount.host.previousElementSibling !== anchor) {
          anchor.insertAdjacentElement('afterend', composerMount.host);
        }
      }
      if (recreatedComposer) {
        renderLiveWidgets();
      }
    }

    let createdOverview = false;
    if (!overviewMount) {
      overviewMount = createShadowMount('t3tools-overview', OVERVIEW_FLOAT_INIT_STYLE);
      overviewMount.contentEl.addEventListener('click', onWidgetClick);
      createdOverview = true;
    }
    const layoutChanged = reconcileOverviewLayout({ allowRender: false });
    if (createdOverview || layoutChanged) {
      renderLiveWidgets();
    }

    const sidebar = findAnchor('sidebar');
    if (sidebar) {
      let createdSidebar = false;
      if (!sidebarMount || !sidebarMount.host.isConnected) {
        destroyMount(sidebarMount);
        sidebarMount = createShadowMount('t3tools-sidebar-btn', 'display:block;width:100%;flex:none;');
        sidebarMount.contentEl.addEventListener('click', onWidgetClick);
        createdSidebar = true;
      }
      if (!sidebar.contains(sidebarMount.host)) {
        sidebar.appendChild(sidebarMount.host);
      }
      if (createdSidebar) {
        renderSidebarWidget();
      }
    }
  }

  const SIDEBAR_STATUS_STYLE_ID = 't3tools-sidebar-status-style';
  const SIDEBAR_STATUS_STYLE_CSS = `
    @keyframes t3tools-row-needs-input {
      0%, 100% {
        box-shadow: inset 4px 0 0 #f59e0b, inset 0 0 0 1px rgba(245, 158, 11, 0.56);
      }
      50% {
        box-shadow: inset 4px 0 0 #fbbf24, inset 0 0 0 1px rgba(251, 191, 36, 0.84);
      }
    }
    @keyframes t3tools-row-needs-input-active {
      0%, 100% {
        box-shadow: inset 5px 0 0 #fde68a, inset 0 0 0 1.5px rgba(253, 224, 71, 0.90), inset 0 1px 0 rgba(255, 255, 255, 0.36);
      }
      50% {
        box-shadow: inset 5px 0 0 #fef3c7, inset 0 0 0 1.5px rgba(254, 240, 138, 1), inset 0 1px 0 rgba(255, 255, 255, 0.52);
      }
    }
    @keyframes t3tools-row-needs-input-light {
      0%, 100% {
        box-shadow: inset 4px 0 0 #d97706, inset 0 0 0 1px rgba(217, 119, 6, 0.48);
      }
      50% {
        box-shadow: inset 4px 0 0 #f59e0b, inset 0 0 0 1px rgba(217, 119, 6, 0.78);
      }
    }
    @keyframes t3tools-row-needs-input-active-light {
      0%, 100% {
        box-shadow: inset 5px 0 0 #b45309, inset 0 0 0 1.5px rgba(217, 119, 6, 0.88), inset 0 1px 0 rgba(255, 255, 255, 0.72);
      }
      50% {
        box-shadow: inset 5px 0 0 #d97706, inset 0 0 0 1.5px rgba(180, 83, 9, 1), inset 0 1px 0 rgba(255, 255, 255, 0.88);
      }
    }
    @keyframes t3tools-row-running {
      0%, 100% {
        box-shadow: inset 3.5px 0 0 #38bdf8, inset 0 0 0 1px rgba(56, 189, 248, 0.42);
      }
      50% {
        box-shadow: inset 3.5px 0 0 #7dd3fc, inset 0 0 0 1px rgba(125, 211, 252, 0.68);
      }
    }
    @keyframes t3tools-row-running-active {
      0%, 100% {
        box-shadow: inset 5px 0 0 #bae6fd, inset 0 0 0 1.5px rgba(125, 211, 252, 0.92), inset 0 1px 0 rgba(255, 255, 255, 0.36);
      }
      50% {
        box-shadow: inset 5px 0 0 #e0f2fe, inset 0 0 0 1.5px rgba(224, 242, 254, 1), inset 0 1px 0 rgba(255, 255, 255, 0.52);
      }
    }
    @keyframes t3tools-row-running-light {
      0%, 100% {
        box-shadow: inset 3.5px 0 0 #2563eb, inset 0 0 0 1px rgba(37, 99, 235, 0.38);
      }
      50% {
        box-shadow: inset 3.5px 0 0 #3b82f6, inset 0 0 0 1px rgba(37, 99, 235, 0.64);
      }
    }
    @keyframes t3tools-row-running-active-light {
      0%, 100% {
        box-shadow: inset 5px 0 0 #1d4ed8, inset 0 0 0 1.5px rgba(37, 99, 235, 0.88), inset 0 1px 0 rgba(255, 255, 255, 0.72);
      }
      50% {
        box-shadow: inset 5px 0 0 #2563eb, inset 0 0 0 1.5px rgba(29, 78, 216, 1), inset 0 1px 0 rgba(255, 255, 255, 0.88);
      }
    }
    [data-t3tools-row-state],
    [data-t3tools-row-active="true"] {
      position: relative !important;
      border-radius: 7px !important;
      transition: background-color 180ms ease, background-image 180ms ease !important;
    }
    [data-t3tools-row-state]::before,
    [data-t3tools-row-active="true"]::before {
      content: "" !important;
      position: absolute !important;
      inset: 0 !important;
      z-index: 3 !important;
      pointer-events: none !important;
      border-radius: inherit !important;
      transition: box-shadow 180ms ease !important;
    }
    [data-t3tools-row-state] > a,
    [data-t3tools-row-state] > button,
    [data-t3tools-row-state] > [role="button"],
    [data-t3tools-row-state] [aria-current="page"],
    [data-t3tools-row-state] [data-active="true"],
    [data-t3tools-row-state] [data-selected="true"],
    [data-t3tools-row-active="true"] > a,
    [data-t3tools-row-active="true"] > button,
    [data-t3tools-row-active="true"] > [role="button"],
    [data-t3tools-row-active="true"] [aria-current="page"],
    [data-t3tools-row-active="true"] [data-active="true"],
    [data-t3tools-row-active="true"] [data-selected="true"] {
      background-color: transparent !important;
    }
    [data-t3tools-row-active="true"]:not([data-t3tools-row-state]) {
      background-color: rgba(255, 255, 255, 0.12) !important;
      background-image: linear-gradient(90deg, rgba(255, 255, 255, 0.18) 0%, rgba(255, 255, 255, 0.08) 55%, rgba(255, 255, 255, 0.03) 100%) !important;
    }
    [data-t3tools-row-active="true"]:not([data-t3tools-row-state])::before {
      box-shadow: inset 4.5px 0 0 rgba(248, 250, 252, 0.94), inset 0 0 0 1.5px rgba(248, 250, 252, 0.56), inset 0 1px 0 rgba(255, 255, 255, 0.30) !important;
    }
    [data-t3tools-row-state="needs-input"] {
      background-color: rgba(245, 158, 11, 0.20) !important;
    }
    [data-t3tools-row-state="needs-input"]::before {
      box-shadow: inset 4px 0 0 #f59e0b, inset 0 0 0 1px rgba(245, 158, 11, 0.56) !important;
      animation: t3tools-row-needs-input 2.1s ease-in-out infinite !important;
    }
    [data-t3tools-row-state="needs-input"]:is([data-t3tools-row-active="true"], [aria-current="page"], [data-active="true"], [data-selected="true"], :has([aria-current="page"], [data-active="true"], [data-selected="true"])) {
      background-color: rgba(245, 158, 11, 0.34) !important;
      background-image: linear-gradient(90deg, rgba(254, 243, 199, 0.24) 0%, rgba(254, 243, 199, 0.11) 50%, rgba(255, 255, 255, 0.05) 100%) !important;
    }
    [data-t3tools-row-state="needs-input"]:is([data-t3tools-row-active="true"], [aria-current="page"], [data-active="true"], [data-selected="true"], :has([aria-current="page"], [data-active="true"], [data-selected="true"]))::before {
      box-shadow: inset 5px 0 0 #fde68a, inset 0 0 0 1.5px rgba(253, 224, 71, 0.92), inset 0 1px 0 rgba(255, 255, 255, 0.38) !important;
      animation: t3tools-row-needs-input-active 2.1s ease-in-out infinite !important;
    }
    [data-t3tools-row-state="running"] {
      background-color: rgba(56, 189, 248, 0.16) !important;
    }
    [data-t3tools-row-state="running"]::before {
      box-shadow: inset 3.5px 0 0 #38bdf8, inset 0 0 0 1px rgba(56, 189, 248, 0.42) !important;
      animation: t3tools-row-running 2.4s ease-in-out infinite !important;
    }
    [data-t3tools-row-state="running"]:is([data-t3tools-row-active="true"], [aria-current="page"], [data-active="true"], [data-selected="true"], :has([aria-current="page"], [data-active="true"], [data-selected="true"])) {
      background-color: rgba(56, 189, 248, 0.30) !important;
      background-image: linear-gradient(90deg, rgba(224, 242, 254, 0.24) 0%, rgba(186, 230, 253, 0.12) 50%, rgba(255, 255, 255, 0.05) 100%) !important;
    }
    [data-t3tools-row-state="running"]:is([data-t3tools-row-active="true"], [aria-current="page"], [data-active="true"], [data-selected="true"], :has([aria-current="page"], [data-active="true"], [data-selected="true"]))::before {
      box-shadow: inset 5px 0 0 #bae6fd, inset 0 0 0 1.5px rgba(125, 211, 252, 0.94), inset 0 1px 0 rgba(255, 255, 255, 0.38) !important;
      animation: t3tools-row-running-active 2.4s ease-in-out infinite !important;
    }
    [data-t3tools-row-state="unread-failed"] {
      background-color: rgba(248, 113, 113, 0.18) !important;
    }
    [data-t3tools-row-state="unread-failed"]::before {
      box-shadow: inset 3.5px 0 0 #f87171, inset 0 0 0 1px rgba(248, 113, 113, 0.46) !important;
    }
    [data-t3tools-row-state="unread-failed"]:is([data-t3tools-row-active="true"], [aria-current="page"], [data-active="true"], [data-selected="true"], :has([aria-current="page"], [data-active="true"], [data-selected="true"])) {
      background-color: rgba(248, 113, 113, 0.31) !important;
      background-image: linear-gradient(90deg, rgba(254, 226, 226, 0.22) 0%, rgba(254, 202, 202, 0.11) 50%, rgba(255, 255, 255, 0.05) 100%) !important;
    }
    [data-t3tools-row-state="unread-failed"]:is([data-t3tools-row-active="true"], [aria-current="page"], [data-active="true"], [data-selected="true"], :has([aria-current="page"], [data-active="true"], [data-selected="true"]))::before {
      box-shadow: inset 5px 0 0 #fecaca, inset 0 0 0 1.5px rgba(254, 202, 202, 0.92), inset 0 1px 0 rgba(255, 255, 255, 0.34) !important;
    }
    [data-t3tools-row-state="unread-done"] {
      background-color: rgba(34, 197, 94, 0.17) !important;
    }
    [data-t3tools-row-state="unread-done"]::before {
      box-shadow: inset 3.5px 0 0 #22c55e, inset 0 0 0 1px rgba(34, 197, 94, 0.45) !important;
    }
    [data-t3tools-row-state="unread-done"]:is([data-t3tools-row-active="true"], [aria-current="page"], [data-active="true"], [data-selected="true"], :has([aria-current="page"], [data-active="true"], [data-selected="true"])) {
      background-color: rgba(34, 197, 94, 0.30) !important;
      background-image: linear-gradient(90deg, rgba(220, 252, 231, 0.22) 0%, rgba(187, 247, 208, 0.11) 50%, rgba(255, 255, 255, 0.05) 100%) !important;
    }
    [data-t3tools-row-state="unread-done"]:is([data-t3tools-row-active="true"], [aria-current="page"], [data-active="true"], [data-selected="true"], :has([aria-current="page"], [data-active="true"], [data-selected="true"]))::before {
      box-shadow: inset 5px 0 0 #bbf7d0, inset 0 0 0 1.5px rgba(187, 247, 208, 0.92), inset 0 1px 0 rgba(255, 255, 255, 0.34) !important;
    }
    [data-t3tools-row-state="recent"] {
      background-color: rgba(156, 163, 175, 0.11) !important;
    }
    [data-t3tools-row-state="recent"]::before {
      box-shadow: inset 2.5px 0 0 rgba(156, 163, 175, 0.72), inset 0 0 0 1px rgba(156, 163, 175, 0.26) !important;
    }
    [data-t3tools-row-state="recent"]:is([data-t3tools-row-active="true"], [aria-current="page"], [data-active="true"], [data-selected="true"], :has([aria-current="page"], [data-active="true"], [data-selected="true"])) {
      background-color: rgba(203, 213, 225, 0.24) !important;
      background-image: linear-gradient(90deg, rgba(255, 255, 255, 0.22) 0%, rgba(255, 255, 255, 0.11) 55%, rgba(255, 255, 255, 0.05) 100%) !important;
    }
    [data-t3tools-row-state="recent"]:is([data-t3tools-row-active="true"], [aria-current="page"], [data-active="true"], [data-selected="true"], :has([aria-current="page"], [data-active="true"], [data-selected="true"]))::before {
      box-shadow: inset 4.5px 0 0 #f8fafc, inset 0 0 0 1.5px rgba(248, 250, 252, 0.78), inset 0 1px 0 rgba(255, 255, 255, 0.34) !important;
    }
    :root:not(.dark) [data-t3tools-row-active="true"]:not([data-t3tools-row-state]) {
      background-color: rgba(15, 23, 42, 0.10) !important;
      background-image: linear-gradient(90deg, rgba(255, 255, 255, 0.72) 0%, rgba(255, 255, 255, 0.32) 55%, rgba(255, 255, 255, 0.10) 100%) !important;
    }
    :root:not(.dark) [data-t3tools-row-active="true"]:not([data-t3tools-row-state])::before {
      box-shadow: inset 4.5px 0 0 #0f172a, inset 0 0 0 1.5px rgba(15, 23, 42, 0.46), inset 0 1px 0 rgba(255, 255, 255, 0.85) !important;
    }
    :root:not(.dark) [data-t3tools-row-state="needs-input"] {
      background-color: rgba(245, 158, 11, 0.17) !important;
    }
    :root:not(.dark) [data-t3tools-row-state="needs-input"]::before {
      box-shadow: inset 4px 0 0 #d97706, inset 0 0 0 1px rgba(217, 119, 6, 0.48) !important;
      animation: t3tools-row-needs-input-light 2.1s ease-in-out infinite !important;
    }
    :root:not(.dark) [data-t3tools-row-state="needs-input"]:is([data-t3tools-row-active="true"], [aria-current="page"], [data-active="true"], [data-selected="true"], :has([aria-current="page"], [data-active="true"], [data-selected="true"])) {
      background-color: rgba(245, 158, 11, 0.29) !important;
      background-image: linear-gradient(180deg, rgba(255, 255, 255, 0.50) 0%, rgba(255, 255, 255, 0.14) 48%, rgba(255, 255, 255, 0) 100%) !important;
    }
    :root:not(.dark) [data-t3tools-row-state="needs-input"]:is([data-t3tools-row-active="true"], [aria-current="page"], [data-active="true"], [data-selected="true"], :has([aria-current="page"], [data-active="true"], [data-selected="true"]))::before {
      box-shadow: inset 5px 0 0 #b45309, inset 0 0 0 1.5px rgba(217, 119, 6, 0.90), inset 0 1px 0 rgba(255, 255, 255, 0.75) !important;
      animation: t3tools-row-needs-input-active-light 2.1s ease-in-out infinite !important;
    }
    :root:not(.dark) [data-t3tools-row-state="running"] {
      background-color: rgba(37, 99, 235, 0.13) !important;
    }
    :root:not(.dark) [data-t3tools-row-state="running"]::before {
      box-shadow: inset 3.5px 0 0 #2563eb, inset 0 0 0 1px rgba(37, 99, 235, 0.38) !important;
      animation: t3tools-row-running-light 2.4s ease-in-out infinite !important;
    }
    :root:not(.dark) [data-t3tools-row-state="running"]:is([data-t3tools-row-active="true"], [aria-current="page"], [data-active="true"], [data-selected="true"], :has([aria-current="page"], [data-active="true"], [data-selected="true"])) {
      background-color: rgba(37, 99, 235, 0.25) !important;
      background-image: linear-gradient(180deg, rgba(255, 255, 255, 0.50) 0%, rgba(255, 255, 255, 0.14) 48%, rgba(255, 255, 255, 0) 100%) !important;
    }
    :root:not(.dark) [data-t3tools-row-state="running"]:is([data-t3tools-row-active="true"], [aria-current="page"], [data-active="true"], [data-selected="true"], :has([aria-current="page"], [data-active="true"], [data-selected="true"]))::before {
      box-shadow: inset 5px 0 0 #1d4ed8, inset 0 0 0 1.5px rgba(37, 99, 235, 0.90), inset 0 1px 0 rgba(255, 255, 255, 0.75) !important;
      animation: t3tools-row-running-active-light 2.4s ease-in-out infinite !important;
    }
    :root:not(.dark) [data-t3tools-row-state="unread-failed"] {
      background-color: rgba(220, 38, 38, 0.13) !important;
    }
    :root:not(.dark) [data-t3tools-row-state="unread-failed"]::before {
      box-shadow: inset 3.5px 0 0 #dc2626, inset 0 0 0 1px rgba(220, 38, 38, 0.42) !important;
    }
    :root:not(.dark) [data-t3tools-row-state="unread-failed"]:is([data-t3tools-row-active="true"], [aria-current="page"], [data-active="true"], [data-selected="true"], :has([aria-current="page"], [data-active="true"], [data-selected="true"])) {
      background-color: rgba(220, 38, 38, 0.25) !important;
      background-image: linear-gradient(180deg, rgba(255, 255, 255, 0.50) 0%, rgba(255, 255, 255, 0.14) 48%, rgba(255, 255, 255, 0) 100%) !important;
    }
    :root:not(.dark) [data-t3tools-row-state="unread-failed"]:is([data-t3tools-row-active="true"], [aria-current="page"], [data-active="true"], [data-selected="true"], :has([aria-current="page"], [data-active="true"], [data-selected="true"]))::before {
      box-shadow: inset 5px 0 0 #b91c1c, inset 0 0 0 1.5px rgba(220, 38, 38, 0.88), inset 0 1px 0 rgba(255, 255, 255, 0.75) !important;
    }
    :root:not(.dark) [data-t3tools-row-state="unread-done"] {
      background-color: rgba(22, 163, 74, 0.14) !important;
    }
    :root:not(.dark) [data-t3tools-row-state="unread-done"]::before {
      box-shadow: inset 3.5px 0 0 #16a34a, inset 0 0 0 1px rgba(22, 163, 74, 0.42) !important;
    }
    :root:not(.dark) [data-t3tools-row-state="unread-done"]:is([data-t3tools-row-active="true"], [aria-current="page"], [data-active="true"], [data-selected="true"], :has([aria-current="page"], [data-active="true"], [data-selected="true"])) {
      background-color: rgba(22, 163, 74, 0.26) !important;
      background-image: linear-gradient(180deg, rgba(255, 255, 255, 0.50) 0%, rgba(255, 255, 255, 0.14) 48%, rgba(255, 255, 255, 0) 100%) !important;
    }
    :root:not(.dark) [data-t3tools-row-state="unread-done"]:is([data-t3tools-row-active="true"], [aria-current="page"], [data-active="true"], [data-selected="true"], :has([aria-current="page"], [data-active="true"], [data-selected="true"]))::before {
      box-shadow: inset 5px 0 0 #15803d, inset 0 0 0 1.5px rgba(22, 163, 74, 0.88), inset 0 1px 0 rgba(255, 255, 255, 0.75) !important;
    }
    :root:not(.dark) [data-t3tools-row-state="recent"] {
      background-color: rgba(100, 116, 139, 0.09) !important;
    }
    :root:not(.dark) [data-t3tools-row-state="recent"]::before {
      box-shadow: inset 2.5px 0 0 rgba(100, 116, 139, 0.68), inset 0 0 0 1px rgba(100, 116, 139, 0.26) !important;
    }
    :root:not(.dark) [data-t3tools-row-state="recent"]:is([data-t3tools-row-active="true"], [aria-current="page"], [data-active="true"], [data-selected="true"], :has([aria-current="page"], [data-active="true"], [data-selected="true"])) {
      background-color: rgba(100, 116, 139, 0.21) !important;
      background-image: linear-gradient(180deg, rgba(255, 255, 255, 0.56) 0%, rgba(255, 255, 255, 0.18) 50%, rgba(255, 255, 255, 0) 100%) !important;
    }
    :root:not(.dark) [data-t3tools-row-state="recent"]:is([data-t3tools-row-active="true"], [aria-current="page"], [data-active="true"], [data-selected="true"], :has([aria-current="page"], [data-active="true"], [data-selected="true"]))::before {
      box-shadow: inset 4.5px 0 0 #334155, inset 0 0 0 1.5px rgba(51, 65, 85, 0.78), inset 0 1px 0 rgba(255, 255, 255, 0.78) !important;
    }
    @media (prefers-reduced-motion: reduce) {
      [data-t3tools-row-state="needs-input"]::before,
      [data-t3tools-row-state="running"]::before {
        animation: none !important;
      }
    }
  `;

  function isWindowFocusedForRead() {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
    if (typeof document !== 'undefined' && typeof document.hasFocus === 'function') {
      try { return Boolean(document.hasFocus()); } catch {}
    }
    return true;
  }

  function ensureSidebarStatusStyle() {
    if (sidebarStatusStyleEl && sidebarStatusStyleEl.isConnected) {
      if (sidebarStatusStyleEl.textContent !== SIDEBAR_STATUS_STYLE_CSS) {
        sidebarStatusStyleEl.textContent = SIDEBAR_STATUS_STYLE_CSS;
      }
      return sidebarStatusStyleEl;
    }
    try {
      const existing = typeof document.getElementById === 'function'
        ? document.getElementById(SIDEBAR_STATUS_STYLE_ID)
        : document.querySelector?.(`#${SIDEBAR_STATUS_STYLE_ID}`);
      if (existing) {
        if (existing.textContent !== SIDEBAR_STATUS_STYLE_CSS) {
          existing.textContent = SIDEBAR_STATUS_STYLE_CSS;
        }
        sidebarStatusStyleEl = existing;
        return existing;
      }
    } catch {}
    const host = document.head || document.body || document.documentElement;
    if (!host || typeof host.appendChild !== 'function' || typeof document.createElement !== 'function') return null;
    const style = document.createElement('style');
    style.id = SIDEBAR_STATUS_STYLE_ID;
    style.setAttribute?.('data-t3tools', '1');
    style.textContent = SIDEBAR_STATUS_STYLE_CSS;
    host.appendChild(style);
    sidebarStatusStyleEl = style;
    return style;
  }

  function removeSidebarRowStateAttrs(el) {
    if (!el) return;
    if (typeof el.removeAttribute === 'function') {
      if (el.getAttribute?.('data-t3tools-row-state') !== null) el.removeAttribute('data-t3tools-row-state');
      if (el.getAttribute?.('data-t3tools-row-badge') !== null) el.removeAttribute('data-t3tools-row-badge');
    } else if (el.attrs) {
      delete el.attrs['data-t3tools-row-state'];
      delete el.attrs['data-t3tools-row-badge'];
    }
  }

  function removeSidebarRowActiveAttr(el) {
    if (!el) return;
    if (typeof el.removeAttribute === 'function') {
      if (el.getAttribute?.('data-t3tools-row-active') !== null) el.removeAttribute('data-t3tools-row-active');
    } else if (el.attrs) {
      delete el.attrs['data-t3tools-row-active'];
    }
  }

  function removeSidebarRowAttrs(el) {
    removeSidebarRowStateAttrs(el);
    removeSidebarRowActiveAttr(el);
  }

  function collectSidebarThreadItems() {
    const found = new Set();
    const selList = Array.isArray(selectors.anchors?.threadItem) && selectors.anchors.threadItem.length
      ? selectors.anchors.threadItem
      : ['[data-thread-item]', '[data-thread-id]'];
    const outerSidebar = document.querySelector?.('[data-slot="sidebar"]') || findAnchor('sidebar');
    const scopes = outerSidebar ? [outerSidebar] : [document];
    for (const scope of scopes) {
      if (!scope || typeof scope.querySelectorAll !== 'function') continue;
      for (const sel of selList) {
        try {
          for (const el of scope.querySelectorAll(sel) || []) {
            if (el) found.add(el);
          }
        } catch {}
      }
    }
    if (found.size === 0 && outerSidebar && typeof document.querySelectorAll === 'function') {
      for (const sel of selList) {
        try {
          for (const el of document.querySelectorAll(sel) || []) {
            if (el) found.add(el);
          }
        } catch {}
      }
    }
    return [...found];
  }

  function parseSidebarRowTarget(el) {
    if (!el || typeof el.getAttribute !== 'function') return { environmentId: '', threadId: '' };
    const itemParsed = parseTargetAttrCandidate(el.getAttribute('data-thread-item'));
    const idParsed = parseTargetAttrCandidate(el.getAttribute('data-thread-id'));
    let hrefParsed = { environmentId: '', threadId: '' };
    if (!idParsed.threadId && !itemParsed.threadId) {
      const link = el.tagName === 'A' ? el : (el.querySelector?.('a[href]') || el.closest?.('a[href]'));
      const href = link?.getAttribute?.('href') || '';
      if (href) {
        try {
          const cleanHref = href.startsWith('#') ? href.slice(1) : href;
          const u = new URL(cleanHref, 'http://localhost');
          hrefParsed = matchRouteTarget(u.pathname, u.search);
        } catch {}
      }
    }
    const environmentId = itemParsed.environmentId || idParsed.environmentId || hrefParsed.environmentId || '';
    const threadId = idParsed.threadId || itemParsed.threadId || hrefParsed.threadId || '';
    return { environmentId, threadId };
  }

  function sidebarSeenKey(environmentId, threadId) {
    return `${String(environmentId || '').trim()}:${String(threadId || '').trim()}`;
  }

  function recordSeenSidebarThread(environmentId, threadId, completedAtMs) {
    if (!threadId || !Number.isFinite(completedAtMs) || completedAtMs <= 0) return;
    const key = sidebarSeenKey(environmentId, threadId);
    const prev = seenSidebarCompletedAt.get(key) || 0;
    if (completedAtMs > prev) {
      seenSidebarCompletedAt.set(key, completedAtMs);
      if (seenSidebarCompletedAt.size > 400) {
        const oldestKey = seenSidebarCompletedAt.keys().next().value;
        if (oldestKey) seenSidebarCompletedAt.delete(oldestKey);
      }
    }
  }

  function lookupSidebarThreadStatus(statuses, environmentId, threadId) {
    if (!statuses || !threadId) return null;
    const reqEnv = String(environmentId || '').trim();
    const localEnv = String(statuses.environmentId || '').trim();
    if (reqEnv && statuses.byEnvironment && Object.prototype.hasOwnProperty.call(statuses.byEnvironment, reqEnv)) {
      const bucket = statuses.byEnvironment[reqEnv];
      const entry = bucket?.threads?.[threadId];
      return entry ? { entry, expectedEnv: reqEnv } : null;
    }
    if (!reqEnv || !localEnv || reqEnv === localEnv) {
      const entry = statuses.threads?.[threadId];
      if (!entry) return null;
      const expectedEnv = String(entry.environmentId || localEnv || '').trim();
      if (reqEnv && expectedEnv && reqEnv !== expectedEnv) return null;
      return { entry, expectedEnv };
    }
    return null;
  }

  function clearSidebarThreadHighlights() {
    for (const el of collectSidebarThreadItems()) {
      removeSidebarRowAttrs(el);
    }
    if (typeof document.querySelectorAll === 'function') {
      try {
        for (const el of document.querySelectorAll('[data-t3tools-row-state]') || []) {
          removeSidebarRowAttrs(el);
        }
        for (const el of document.querySelectorAll('[data-t3tools-row-active]') || []) {
          removeSidebarRowAttrs(el);
        }
      } catch {}
    }
    try { sidebarStatusStyleEl?.remove?.(); } catch {}
    sidebarStatusStyleEl = null;
  }

  function isSidebarRowActive(parsed, currentTarget, localEnvId) {
    const tid = parsed?.threadId;
    const curTid = currentTarget?.threadId;
    if (!tid || !curTid || tid !== curTid) return false;
    const rowEnv = String(parsed?.environmentId || '').trim();
    const curEnv = String(currentTarget?.environmentId || '').trim();
    if (rowEnv && curEnv) return rowEnv === curEnv;
    const fallbackEnv = String(localEnvId || '').trim();
    if (rowEnv && fallbackEnv) return rowEnv === fallbackEnv;
    if (curEnv && fallbackEnv) return curEnv === fallbackEnv;
    return true;
  }

  const SIDEBAR_RECENT_WINDOW_MS = 60 * 60 * 1000;

  function resolveSidebarRowDisplay(parsed, statuses, currentTarget, focused) {
    const tid = parsed?.threadId;
    if (!tid) return null;
    const matched = lookupSidebarThreadStatus(statuses, parsed.environmentId, tid);
    if (!matched || !matched.entry?.state) return null;
    const { entry, expectedEnv } = matched;

    // Pending approval / user input NEVER reverts to normal styling until resolved!
    if (entry.state === 'needs-input') {
      return { state: 'needs-input' };
    }
    if (entry.state === 'running') {
      return { state: 'running' };
    }
    const nowMs = Date.now();
    if (entry.state === 'unread-failed' || entry.state === 'unread-done') {
      const completedAtMs = Number(entry.completedAtMs || 0);
      const isViewingThisThread = Boolean(
        focused &&
        currentTarget?.threadId === tid &&
        (!currentTarget.environmentId || !expectedEnv || currentTarget.environmentId === expectedEnv)
      );
      const seenKey = sidebarSeenKey(expectedEnv, tid);
      const alreadySeen = isViewingThisThread || (completedAtMs > 0 && (seenSidebarCompletedAt.get(seenKey) || 0) >= completedAtMs);
      if (isViewingThisThread) {
        recordSeenSidebarThread(expectedEnv, tid, completedAtMs);
      }
      if (alreadySeen) {
        // Recently completed tasks (< 1 hour) transition smoothly into 'recent' instead of plain style
        if (completedAtMs > 0 && nowMs - completedAtMs <= SIDEBAR_RECENT_WINDOW_MS) {
          return { state: 'recent' };
        }
        return null;
      }
      return { state: entry.state };
    }
    if (entry.state === 'recent') {
      const completedAtMs = Number(entry.completedAtMs || 0);
      if (completedAtMs > 0 && nowMs - completedAtMs > SIDEBAR_RECENT_WINDOW_MS) {
        return null;
      }
      return { state: 'recent' };
    }
    return null;
  }

  function syncSidebarThreadHighlights() {
    const cfg = lastSettings || lastLive?.settings || {};
    if (disposed || cfg.enabled === false || cfg.highlightSidebarStatus === false || transportState === 'disconnected') {
      clearSidebarThreadHighlights();
      return;
    }
    const statuses = lastSidebarThreadStatuses;
    if (!statuses || (!statuses.threads && !statuses.byEnvironment)) {
      clearSidebarThreadHighlights();
      return;
    }

    const currentTarget = detectActiveTarget();
    const focused = isWindowFocusedForRead();
    // Mark active unread-done/unread-failed thread as seen immediately on view (never needs-input/running)
    if (focused && currentTarget.threadId) {
      const matched = lookupSidebarThreadStatus(statuses, currentTarget.environmentId, currentTarget.threadId);
      if (
        matched?.entry &&
        (matched.entry.state === 'unread-done' || matched.entry.state === 'unread-failed')
      ) {
        recordSeenSidebarThread(matched.expectedEnv, currentTarget.threadId, Number(matched.entry.completedAtMs || 0));
      }
    }

    const rows = collectSidebarThreadItems();
    const localEnvId = String(statuses.environmentId || '').trim();
    let highlightedCount = 0;
    for (const el of rows) {
      const parsed = parseSidebarRowTarget(el);
      const display = resolveSidebarRowDisplay(parsed, statuses, currentTarget, focused);
      const isActive = isSidebarRowActive(parsed, currentTarget, localEnvId);
      if (display) {
        highlightedCount += 1;
        if (el.getAttribute?.('data-t3tools-row-state') !== display.state) {
          el.setAttribute?.('data-t3tools-row-state', display.state);
        }
        if (el.getAttribute?.('data-t3tools-row-badge') !== null) {
          el.removeAttribute?.('data-t3tools-row-badge');
        }
      } else {
        removeSidebarRowStateAttrs(el);
      }
      if (isActive) {
        highlightedCount += 1;
        if (el.getAttribute?.('data-t3tools-row-active') !== 'true') {
          el.setAttribute?.('data-t3tools-row-active', 'true');
        }
      } else {
        removeSidebarRowActiveAttr(el);
      }
    }
    if (highlightedCount > 0) {
      ensureSidebarStatusStyle();
    }
  }

  function renderSidebarWidget() {
    if (!sidebarMount) return;
    const cfg = lastSettings || lastLive?.settings || {};
    sidebarMount.host.style.display = cfg.enabled === false ? 'none' : 'block';
    const badgeStatus = transportState === 'connected' ? 'attached' : transportState;
    const activeRange = cfg.sidebarUsageRange || 'today';
    if (lastSidebarUsage?.preset !== activeRange) lastSidebarUsage = null;
    const nextHtml = renderSidebarTriggerHtml(
      {
        settings: cfg,
        todayUsage: activeRange === 'today' ? lastTodayUsage : null,
        sidebarUsage: lastSidebarUsage,
        runtimeUpdates: lastLive?.runtimeUpdates ?? lastRuntimeUpdates,
        appUpdate: lastLive?.appUpdate ?? lastAppUpdate
      },
      {
        dismissedUpdateSig: dismissedRuntimeUpdateSig,
        dismissedAppUpdateVer,
        status: badgeStatus
      }
    );
    updateLiveWidget(sidebarMount, nextHtml);
  }

  function navigateToT3Settings(targetPath = '/settings/providers') {
    if (dashboardOpen) {
      closePtPopMenu();
      dashboardOpen = false;
      renderDashboardOverlay();
    }
    if (String(location.hash || '').startsWith('#/') || location.protocol === 't3code:') {
      location.hash = `#${targetPath}`;
    } else {
      history.pushState({}, '', targetPath);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
  }

  function navigateToProviderSettings() {
    navigateToT3Settings('/settings/providers');
  }

  function doesLiveMatchTarget(live, target) {
    const reqKey = targetKey(target);
    if (!reqKey || !live || lastLiveTargetKey !== reqKey) return false;
    if (live.target) {
      if (String(live.target.threadId || '') !== target.threadId) return false;
      if (target.environmentId && String(live.target.environmentId || '') !== target.environmentId) return false;
      return true;
    }
    const liveThreadId = String(live?.thread?.threadId || live?.thread?.requestedThreadId || '');
    return !liveThreadId || liveThreadId === target.threadId;
  }

  function hasMatchingLiveForTarget(live, target) {
    return Boolean(
      doesLiveMatchTarget(live, target) &&
      !live?.thread?.unresolved &&
      live?.thread?.threadId === target.threadId &&
      lastLiveThreadId === target.threadId
    );
  }

  function onComposerKeyDown(e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const btn = e.target?.closest?.('[data-pt-action="toggle-session-stats"],[data-pt-action="toggle-ttft-popover"],[data-pt-action="toggle-cache-popover"],[data-pt-action="toggle-context-popover"]');
    if (!btn) return;
    e.preventDefault();
    const action = btn.getAttribute('data-pt-action');
    toggleSessionStatsPopover(COMPOSER_POPOVER_ACTIONS[action] || 'speed');
  }

  function formatSparkTime(tsMs) {
    if (!Number.isFinite(Number(tsMs)) || Number(tsMs) <= 0) return '';
    try {
      const d = new Date(Number(tsMs));
      const hh = String(d.getHours()).padStart(2, '0');
      const mi = String(d.getMinutes()).padStart(2, '0');
      const ss = String(d.getSeconds()).padStart(2, '0');
      return `${hh}:${mi}:${ss}`;
    } catch {
      return '';
    }
  }

  function resetSparkReadout(cardEl) {
    if (!cardEl) return;
    const leftEl = cardEl.querySelector('[data-pt-spark-left]');
    const rightEl = cardEl.querySelector('[data-pt-spark-right]');
    const lastEl = cardEl.querySelector('[data-pt-spark-last]');
    const guideEl = cardEl.querySelector('[data-pt-spark-guide]');
    const dotEl = cardEl.querySelector('[data-pt-spark-hover-dot]');
    if (leftEl) {
      leftEl.textContent = cardEl.getAttribute('data-default-left') || '近期吞吐趋势';
      leftEl.classList.remove('active');
    }
    if (rightEl) {
      rightEl.textContent = cardEl.getAttribute('data-default-right') || '';
    }
    if (lastEl) lastEl.style.display = '';
    if (guideEl) guideEl.style.display = 'none';
    if (dotEl) dotEl.style.display = 'none';
  }

  function onSessionStatsMouseMove(e) {
    const svg = e.target?.closest?.('[data-pt-spark-svg]');
    if (!svg) {
      if (sessionStatsHoveringSpark) {
        sessionStatsHoveringSpark = false;
        resetSparkReadout(statsPopoverMount?.contentEl?.querySelector('[data-pt-spark-card]'));
      }
      return;
    }
    const cardEl = svg.closest('[data-pt-spark-card]');
    if (!cardEl) return;
    let pts = svg._ptSparkPts;
    if (!pts) {
      try {
        pts = JSON.parse(svg.getAttribute('data-pt-spark-points') || '[]');
      } catch {
        pts = [];
      }
      svg._ptSparkPts = pts;
    }
    if (!Array.isArray(pts) || !pts.length) return;
    const rect = getElementRect(svg);
    const W = Number(svg.getAttribute('data-pt-spark-w')) || 240;
    const width = rect && rect.width > 0 ? rect.width : W;
    const x = ((e.clientX - (rect?.left || 0)) / width) * W;
    let best = pts[0];
    let bestDist = Math.abs(best.x - x);
    for (let i = 1; i < pts.length; i += 1) {
      const d = Math.abs(pts[i].x - x);
      if (d < bestDist) {
        best = pts[i];
        bestDist = d;
      }
    }
    sessionStatsHoveringSpark = true;
    const leftEl = cardEl.querySelector('[data-pt-spark-left]');
    const rightEl = cardEl.querySelector('[data-pt-spark-right]');
    const lastEl = cardEl.querySelector('[data-pt-spark-last]');
    const guideEl = cardEl.querySelector('[data-pt-spark-guide]');
    const dotEl = cardEl.querySelector('[data-pt-spark-hover-dot]');
    const unit = svg.getAttribute('data-pt-spark-unit') || ' tok/s';
    if (leftEl) {
      leftEl.textContent = best.label
        ? `#${best.idx} ${best.label}`
        : `#${best.idx} ${Number(best.v).toFixed(1)}${unit}`;
      leftEl.classList.add('active');
    }
    if (rightEl) {
      rightEl.textContent = [best.meta || best.model, formatSparkTime(best.ts)].filter(Boolean).join(' ');
    }
    if (lastEl) lastEl.style.display = 'none';
    if (guideEl) {
      guideEl.setAttribute('x1', String(best.x));
      guideEl.setAttribute('x2', String(best.x));
      guideEl.style.display = '';
    }
    if (dotEl) {
      dotEl.setAttribute('cx', String(best.x));
      dotEl.setAttribute('cy', String(best.y));
      dotEl.style.display = '';
    }
  }

  function onSessionStatsMouseLeave() {
    if (!sessionStatsHoveringSpark) return;
    sessionStatsHoveringSpark = false;
    resetSparkReadout(statsPopoverMount?.contentEl?.querySelector('[data-pt-spark-card]'));
  }

  function stopCacheCountdownTimer() {
    if (cacheCountdownTimer) {
      clearInterval(cacheCountdownTimer);
      cacheCountdownTimer = null;
    }
  }

  function tickCachePopoverCountdown() {
    if (composerPopoverKind !== 'cache' || !statsPopoverMount?.popEl) return;
    const root = statsPopoverMount.popEl.querySelector('[data-pt-cache-popover]');
    if (!root) return;
    const lastReqMs = Number(root.getAttribute('data-last-req-ms'));
    const windowMs = Number(root.getAttribute('data-window-ms')) || 300000;
    const hitStr = root.getAttribute('data-latest-hit') || '-';
    const countdownEl = root.querySelector('[data-pt-cache-countdown]');
    const barEl = root.querySelector('[data-pt-cache-bar]');
    const statusEl = root.querySelector('[data-pt-cache-status]');
    if (!Number.isFinite(lastReqMs) || lastReqMs <= 0) return;

    const remainingMs = Math.max(0, windowMs - Math.max(0, Date.now() - lastReqMs));
    const remainPct = windowMs > 0 ? Math.max(0, Math.min(100, (remainingMs / windowMs) * 100)) : 0;
    let statusText = hitStr !== '-' ? `已冷却 (上次 ${hitStr})` : '已冷却';
    let toneColor = 'var(--pt-muted, #9ca3af)';
    if (remainingMs > 90_000) {
      statusText = hitStr !== '-' ? `热缓存 (${hitStr})` : '热缓存';
      toneColor = 'var(--pt-success, #22c55e)';
    } else if (remainingMs > 0) {
      statusText = hitStr !== '-' ? `即将冷却 (${hitStr})` : '即将冷却';
      toneColor = 'var(--pt-warning, #f59e0b)';
    }
    const nextCountdown = fmtMmSs(remainingMs);
    if (countdownEl && countdownEl.textContent !== nextCountdown) {
      countdownEl.textContent = nextCountdown;
    }
    if (barEl) {
      const nextWidth = `${remainPct.toFixed(1)}%`;
      if (barEl.style.width !== nextWidth) barEl.style.width = nextWidth;
      if (barEl.style.background !== toneColor) barEl.style.background = toneColor;
    }
    if (statusEl) {
      if (statusEl.textContent !== statusText) statusEl.textContent = statusText;
      if (statusEl.style.color !== toneColor) statusEl.style.color = toneColor;
    }
  }

  function syncCacheCountdownTimer() {
    if (composerPopoverKind === 'cache' && statsPopoverMount?.host?.isConnected && !disposed) {
      tickCachePopoverCountdown();
      if (!cacheCountdownTimer) {
        cacheCountdownTimer = setInterval(tickCachePopoverCountdown, 1000);
      }
    } else {
      stopCacheCountdownTimer();
    }
  }

  function positionSessionStatsPopover({ force = false } = {}) {
    if (!composerPopoverKind || !statsPopoverMount) return;
    const popEl = statsPopoverMount.popEl || statsPopoverMount.contentEl.firstElementChild;
    const usageKey = composerPopoverKind || 'speed';
    const trigger = composerMount?.contentEl?.querySelector?.(`[data-usage="${usageKey}"]`);
    const rect = getElementRect(trigger);
    if (!popEl || !rect || rect.width <= 0 || rect.height <= 0) return;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const pw = popEl.offsetWidth || 288;
    const ph = popEl.offsetHeight || 360;
    let left = rect.right - pw;
    if (left < 8) left = rect.left;
    left = Math.round(Math.max(8, Math.min(left, vw - pw - 8)));
    let top = rect.top - ph - 10;
    if (top < 8) {
      top = Math.max(8, Math.min(rect.bottom + 10, vh - ph - 8));
    }
    top = Math.round(top);
    const prevLeft = Number(popEl.dataset?.ptLeft);
    const prevTop = Number(popEl.dataset?.ptTop);
    const placed = popEl.dataset?.ptPlaced === '1';
    if (!force && placed && Number.isFinite(prevLeft) && Number.isFinite(prevTop)) {
      if (Math.abs(left - prevLeft) <= 2 && Math.abs(top - prevTop) <= 2) return;
    }
    if (!placed || left !== prevLeft) {
      popEl.style.left = left + 'px';
      if (popEl.dataset) popEl.dataset.ptLeft = String(left);
    }
    if (!placed || top !== prevTop) {
      popEl.style.top = top + 'px';
      if (popEl.dataset) popEl.dataset.ptTop = String(top);
    }
    if (popEl.dataset) popEl.dataset.ptPlaced = '1';
  }

  function closeSessionStatsPopover({ restoreFocus = false, skipRender = false } = {}) {
    const prevKind = composerPopoverKind;
    const wasOpen = Boolean(prevKind) || Boolean(statsPopoverMount);
    composerPopoverKind = null;
    sessionStatsHoveringSpark = false;
    sessionStatsThreadKey = '';
    lastSessionStatsHtml = '';
    stopCacheCountdownTimer();
    if (removeSessionStatsDocListeners) {
      try { removeSessionStatsDocListeners(); } catch {}
      removeSessionStatsDocListeners = null;
    }
    if (statsPopoverMount) {
      destroyMount(statsPopoverMount);
      statsPopoverMount = null;
    }
    if (wasOpen && !skipRender && !disposed) {
      renderLiveWidgets();
    }
    if (wasOpen && restoreFocus) {
      const usageKey = prevKind || 'speed';
      composerMount?.contentEl?.querySelector?.(`[data-usage="${usageKey}"]`)?.focus?.({ preventScroll: true });
    }
    return wasOpen;
  }

  function ensureSessionStatsMount() {
    if (statsPopoverMount && statsPopoverMount.host.isConnected && statsPopoverMount.popEl) return statsPopoverMount;
    destroyMount(statsPopoverMount);
    statsPopoverMount = createShadowMount(
      't3tools-session-stats',
      'position:fixed;inset:0;pointer-events:none;z-index:99997;'
    );
    const popEl = document.createElement('div');
    popEl.className = 'pt-ss-popover';
    popEl.setAttribute('role', 'dialog');
    popEl.setAttribute('aria-label', COMPOSER_POPOVER_ARIA[composerPopoverKind] || '会话统计');
    popEl.style.pointerEvents = 'auto';
    statsPopoverMount.contentEl.appendChild(popEl);
    statsPopoverMount.popEl = popEl;
    statsPopoverMount.contentEl.addEventListener('click', onWidgetClick);
    statsPopoverMount.contentEl.addEventListener('mousemove', onSessionStatsMouseMove);
    statsPopoverMount.contentEl.addEventListener('mouseleave', onSessionStatsMouseLeave);
    document.body.appendChild(statsPopoverMount.host);

    if (removeSessionStatsDocListeners) {
      try { removeSessionStatsDocListeners(); } catch {}
    }
    const onDocPointerDown = e => {
      if (!composerPopoverKind) return;
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
      const curPopEl = statsPopoverMount?.popEl || statsPopoverMount?.contentEl?.firstElementChild;
      const triggers = composerMount?.contentEl?.querySelectorAll?.('[data-usage]') || [];
      if (
        (curPopEl && path.includes(curPopEl)) ||
        Array.from(triggers).some(el => path.includes(el))
      ) return;
      closeSessionStatsPopover();
    };
    document.addEventListener('pointerdown', onDocPointerDown, true);
    removeSessionStatsDocListeners = () => {
      document.removeEventListener('pointerdown', onDocPointerDown, true);
    };
    lastSessionStatsHtml = '';
    return statsPopoverMount;
  }

  function renderSessionStatsPopover(effectiveLive, { resolvedMatched = false, hidden = false, currentTargetKey = '', forceReposition = false } = {}) {
    if (!composerPopoverKind) {
      if (statsPopoverMount) closeSessionStatsPopover({ skipRender: true });
      return;
    }
    if (hidden || !resolvedMatched || dashboardOpen) {
      closeSessionStatsPopover({ skipRender: true });
      return;
    }
    if (sessionStatsThreadKey && currentTargetKey && currentTargetKey !== sessionStatsThreadKey) {
      closeSessionStatsPopover({ skipRender: true });
      return;
    }
    if (sessionStatsHoveringSpark && statsPopoverMount && statsPopoverMount.host.isConnected && !forceReposition) {
      return;
    }
    const isFreshMount = !statsPopoverMount || !statsPopoverMount.host.isConnected;
    const mount = ensureSessionStatsMount();
    mount.popEl.setAttribute('aria-label', COMPOSER_POPOVER_ARIA[composerPopoverKind] || '会话统计');
    const innerHtml = composerPopoverKind === 'cache'
      ? renderCachePopoverHtml(effectiveLive, { staticClock: true })
      : composerPopoverKind === 'ttft'
        ? renderTtftPopoverHtml(effectiveLive)
        : composerPopoverKind === 'context'
          ? renderContextPopoverHtml(effectiveLive, { childrenExpanded: contextChildrenExpanded })
          : renderSessionStatsPopoverHtml(effectiveLive, { moreExpanded: sessionStatsMoreExpanded });
    const changed = innerHtml !== lastSessionStatsHtml;
    if (changed) {
      const prevScrollTop = forceReposition ? 0 : (mount.popEl.scrollTop || 0);
      mount.popEl.innerHTML = innerHtml;
      mount.popEl.scrollTop = prevScrollTop;
      lastSessionStatsHtml = innerHtml;
    }
    syncCacheCountdownTimer();
    if (isFreshMount || changed || forceReposition) {
      positionSessionStatsPopover({ force: isFreshMount || forceReposition });
    }
  }

  function toggleSessionStatsPopover(kind = 'speed') {
    const nextKind = Object.prototype.hasOwnProperty.call(COMPOSER_POPOVER_ARIA, kind) ? kind : 'speed';
    if (composerPopoverKind === nextKind) {
      closeSessionStatsPopover();
      return;
    }
    const curTarget = detectActiveTarget();
    composerPopoverKind = nextKind;
    sessionStatsThreadKey = targetKey(curTarget);
    sessionStatsHoveringSpark = false;
    lastSessionStatsHtml = '';
    renderLiveWidgets({ forcePopoverReposition: true });
  }

  function renderLiveWidgets({ forcePopoverReposition = false } = {}) {
    const currentTarget = detectActiveTarget();
    const currentThreadId = currentTarget.threadId;
    const currentTargetKey = targetKey(currentTarget);
    const cfg = lastSettings || lastLive?.settings || {};
    const targetMatched = doesLiveMatchTarget(lastLive, currentTarget);
    const resolvedMatched = hasMatchingLiveForTarget(lastLive, currentTarget);
    const effectiveLive = targetMatched
      ? lastLive
      : (lastLive && !currentThreadId && lastLive?.thread?.unresolved
          ? lastLive
          : {
              settings: cfg,
              thread: {
                unresolved: true,
                reason: currentThreadId ? '正在加载会话...' : '打开会话后显示',
                steps: []
              },
              context: null,
              quotas: { groups: [] },
              remote: null
            });

    const composerHidden = cfg.enabled === false || cfg.showComposerBar === false || !resolvedMatched;
    if (composerPopoverKind && (composerHidden || dashboardOpen || (sessionStatsThreadKey && currentTargetKey && currentTargetKey !== sessionStatsThreadKey))) {
      closeSessionStatsPopover({ skipRender: true });
    }

    if (composerMount) {
      const hidden = composerHidden;
      const isInline = composerMountMode === 'footer-inline';
      const nextDisplay = hidden ? 'none' : (isInline ? 'inline-flex' : 'block');
      if (composerMount.host.style.display !== nextDisplay) {
        composerMount.host.style.display = nextDisplay;
      }
      const nextComposerHtml = renderComposerBarHtml(effectiveLive, {
        hideWhenUnresolved: true,
        inline: isInline,
        openPopover: composerPopoverKind
      });
      updateLiveWidget(composerMount, nextComposerHtml);
    }
    renderSessionStatsPopover(effectiveLive, {
      resolvedMatched,
      hidden: composerHidden,
      currentTargetKey,
      forceReposition: forcePopoverReposition
    });
    renderSidebarWidget();
    syncSidebarThreadHighlights();
    if (overviewMount) {
      reconcileOverviewLayout({ allowRender: false });
      const docked = overviewPlacementMode === 'docked';
      const effectiveCollapsed = getEffectiveOverviewCollapsed();
      const nextOverviewHtml = renderOverviewCardHtml(effectiveLive, effectiveCollapsed, showAllSteps, { docked, dockStyle: overviewDockStyle });
      updateLiveWidget(overviewMount, nextOverviewHtml);
    }
  }

  function showOverlayToast(message) {
    overlayToastText = String(message || '');
    const toastEl = overlayMount?.contentEl?.querySelector('[data-pt-overlay-toast]');
    if (toastEl) toastEl.textContent = overlayToastText;
    clearTimeout(overlayToastTimer);
    if (overlayToastText) {
      overlayToastTimer = setTimeout(() => {
        overlayToastText = '';
        const el = overlayMount?.contentEl?.querySelector('[data-pt-overlay-toast]');
        if (el) el.textContent = '';
      }, 2800);
    }
  }

  let appUpdatePollTimer = null;
  let manualAppUpdateCheckInFlight = false;
  let overlayStatusSeq = 0;
  let alertMutationSeq = 0;

  function syncAppUpdatePoll(upd) {
    const busy = Boolean(upd && ['checking', 'downloading', 'verifying', 'ready'].includes(upd.status));
    if (busy && !appUpdatePollTimer && !disposed) {
      appUpdatePollTimer = setTimeout(async () => {
        appUpdatePollTimer = null;
        if (disposed) return;
        await fetchOverlayStatus({ fresh: false });
      }, 700);
    } else if (!busy && appUpdatePollTimer) {
      clearTimeout(appUpdatePollTimer);
      appUpdatePollTimer = null;
    }
  }

  function applyAppUpdateState(nextUpd) {
    if (!nextUpd || typeof nextUpd !== 'object') return;
    lastAppUpdate = nextUpd;
    if (lastLive) lastLive.appUpdate = nextUpd;
    if (lastStatus) lastStatus = { ...lastStatus, appUpdate: nextUpd };
    else lastStatus = { appUpdate: nextUpd };
    syncAppUpdatePoll(nextUpd);
    renderSidebarWidget();
    if (dashboardOpen && !isBridgeSettingsProtected()) renderDashboardOverlay();
  }

  async function fetchOverlayStatus({ fresh = false } = {}) {
    const seq = ++overlayStatusSeq;
    const mutAtStart = alertMutationSeq;
    const initialSettings = lastSettings;
    const revision = settingsRevision;
    try {
      const st = await callRpc('getStatus', fresh ? { fresh: true } : {});
      if (disposed || seq !== overlayStatusSeq) return;
      if (manualAppUpdateCheckInFlight && lastAppUpdate) {
        st.appUpdate = lastAppUpdate;
      }
      if (mutAtStart !== alertMutationSeq && lastStatus?.alerts) {
        st.alerts = lastStatus.alerts;
      }
      lastStatus = st;
      if (st?.appUpdate) {
        lastAppUpdate = st.appUpdate;
        if (lastLive) lastLive.appUpdate = st.appUpdate;
        syncAppUpdatePoll(st.appUpdate);
        renderSidebarWidget();
      }
      if (st?.settings && revision === settingsRevision && lastSettings === initialSettings) lastSettings = st.settings;
      if (dashboardOpen) {
        const activeEl = overlayMount?.shadow?.activeElement;
        const editingSyncInput = dashState.tab === 'settings' && activeEl && (
          (activeEl.tagName === 'INPUT' && activeEl.type === 'text' && (activeEl.dataset?.syncSetting || activeEl.dataset?.t3TypoInput)) ||
          (activeEl.tagName === 'TEXTAREA' && activeEl.dataset?.agRuleInput)
        );
        if (!editingSyncInput && !isBridgeSettingsProtected()) renderDashboardOverlay();
      }
    } catch {}
  }

  let bridgeModal = null;
  function closeBridgePairingModal(result = '') {
    if (!bridgeModal) return;
    const current = bridgeModal;
    bridgeModal = null;
    clearTimeout(current.parseTimer);
    try { if (current.inputEl) current.inputEl.value = ''; } catch {}
    themeSync.unregister(current.host);
    try { current.host.remove(); } catch {}
    try { current.resolve(result); } catch {}
  }

  function openBridgePairingModal({ mode = 'add' } = {}) {
    closeBridgePairingModal('');
    return new Promise(resolve => {
      const host = document.createElement('div');
      host.id = 't3tools-bridge-modal';
      host.setAttribute('data-t3tools', '1');
      host.style.cssText = 'position:fixed;inset:0;z-index:99999;';
      const shadow = host.attachShadow({ mode: 'closed' });
      const styleEl = document.createElement('style');
      styleEl.textContent = PT_SHARED_CSS + `
        .pt-bridge-modal-backdrop {
          position: fixed;
          inset: 0;
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 16px;
          background: rgba(0, 0, 0, 0.56);
          backdrop-filter: blur(4px);
          z-index: 99999;
        }
        .pt-bridge-modal-box {
          width: min(520px, 100%);
          border-radius: 12px;
          background: var(--pt-card, #14161b);
          color: var(--pt-fg, #f3f4f6);
          border: 1px solid var(--pt-border, rgba(255, 255, 255, 0.14));
          box-shadow: var(--pt-shadow, 0 14px 36px rgba(0, 0, 0, 0.5));
          padding: 16px 18px;
          display: flex;
          flex-direction: column;
          gap: 10px;
          font-family: var(--pt-font-sans, "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif);
        }
        .pt-bridge-modal-title { font-size: 14px; font-weight: 600; }
        .pt-bridge-modal-desc { font-size: 11.5px; color: var(--pt-muted, #9ca3af); line-height: 1.5; }
        .pt-bridge-modal-row { display: flex; align-items: center; gap: 8px; }
        .pt-bridge-modal-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 4px; }
      `;
      const rootEl = document.createElement('div');
      rootEl.className = 'pt-root';

      const backdropEl = document.createElement('div');
      backdropEl.className = 'pt-bridge-modal-backdrop';
      backdropEl.setAttribute('data-pt-bridge-modal-backdrop', '1');

      const boxEl = document.createElement('div');
      boxEl.className = 'pt-bridge-modal-box';
      boxEl.setAttribute('role', 'dialog');
      boxEl.setAttribute('aria-modal', 'true');

      const titleEl = document.createElement('div');
      titleEl.className = 'pt-bridge-modal-title';
      titleEl.textContent = mode === 'test' ? '测试远端配对码' : '添加远端配对节点';

      const descEl = document.createElement('div');
      descEl.className = 'pt-bridge-modal-desc';
      descEl.textContent = '请粘贴另一台电脑复制的配对码（t3bridge://v1/...）。此输入弹窗运行在隔离的 Closed Shadow DOM 中，宿主页面无法读取。';

      const rowEl = document.createElement('div');
      rowEl.className = 'pt-bridge-modal-row';

      const inputEl = document.createElement('input');
      inputEl.type = 'text';
      inputEl.className = 'pt-input pt-mono';
      inputEl.style.cssText = 'flex:1;min-width:0;';
      inputEl.setAttribute('placeholder', '粘贴 t3bridge://v1/... 配对码');
      inputEl.setAttribute('autocomplete', 'off');
      inputEl.setAttribute('spellcheck', 'false');
      inputEl.setAttribute('data-pt-bridge-modal-input', '1');
      rowEl.appendChild(inputEl);

      const canReadClipboard = Boolean(navigator.clipboard && typeof navigator.clipboard.readText === 'function');
      let pasteBtn = null;
      if (canReadClipboard) {
        pasteBtn = document.createElement('button');
        pasteBtn.type = 'button';
        pasteBtn.className = 'pt-btn';
        pasteBtn.textContent = '粘贴';
        pasteBtn.setAttribute('data-pt-bridge-modal-paste', '1');
        rowEl.appendChild(pasteBtn);
      }

      const previewEl = document.createElement('div');
      previewEl.setAttribute('data-pt-bridge-modal-preview', '1');

      const actionsEl = document.createElement('div');
      actionsEl.className = 'pt-bridge-modal-actions';

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'pt-btn';
      cancelBtn.textContent = '取消';
      cancelBtn.setAttribute('data-pt-bridge-modal-cancel', '1');

      const submitBtn = document.createElement('button');
      submitBtn.type = 'button';
      submitBtn.className = 'pt-btn pt-btn-accent';
      submitBtn.textContent = mode === 'test' ? '测试连接' : '添加并验证';
      submitBtn.setAttribute('data-pt-bridge-modal-submit', '1');

      actionsEl.appendChild(cancelBtn);
      actionsEl.appendChild(submitBtn);

      boxEl.appendChild(titleEl);
      boxEl.appendChild(descEl);
      boxEl.appendChild(rowEl);
      boxEl.appendChild(previewEl);
      boxEl.appendChild(actionsEl);
      backdropEl.appendChild(boxEl);
      rootEl.appendChild(backdropEl);
      shadow.append(styleEl, rootEl);

      const modalState = { host, inputEl, resolve, parseTimer: null, parseSeq: 0 };
      bridgeModal = modalState;

      const setPreviewError = (msg) => {
        previewEl.innerHTML = msg
          ? `<div class="pt-text-danger" style="font-size:11.5px;">${esc(msg)}</div>`
          : '';
      };

      const scheduleParse = () => {
        const raw = String(inputEl.value || '').trim();
        clearTimeout(modalState.parseTimer);
        const seq = ++modalState.parseSeq;
        if (!raw) {
          previewEl.innerHTML = '';
          return;
        }
        modalState.parseTimer = setTimeout(async () => {
          try {
            const parsed = await callRpc('parseRemoteBridgePairingCode', { code: raw });
            if (bridgeModal !== modalState || seq !== modalState.parseSeq) return;
            previewEl.innerHTML = `<div style="padding:7px 9px;border-radius:8px;background:var(--pt-surface,rgba(255,255,255,.04));border:1px solid var(--pt-border,rgba(255,255,255,.1));font-size:11.5px;display:flex;flex-direction:column;gap:2px;"><div><strong>离线解析结果：</strong>${esc(parsed?.label || '未命名电脑')}</div><div class="pt-muted pt-mono" style="font-size:11px;">环境 ${esc(parsed?.environmentId || '')} · 地址 ${esc(parsed?.url || '')}</div></div>`;
          } catch (err) {
            if (bridgeModal !== modalState || seq !== modalState.parseSeq) return;
            setPreviewError(formatRemoteBridgeErrorMessage(err?.message || 'Invalid pairing code'));
          }
        }, 180);
      };

      const submit = () => {
        const code = String(inputEl.value || '').trim();
        if (!code) {
          setPreviewError('请先粘贴远端配对码（t3bridge://v1/...）');
          try { inputEl.focus?.(); } catch {}
          return;
        }
        closeBridgePairingModal(code);
      };

      for (const evtName of ['input', 'change', 'paste', 'keydown', 'keyup', 'keypress']) {
        boxEl.addEventListener(evtName, evt => { evt.stopPropagation?.(); });
      }
      inputEl.addEventListener('input', scheduleParse);
      inputEl.addEventListener('keydown', evt => {
        if (evt.key === 'Enter') {
          evt.preventDefault?.();
          submit();
        } else if (evt.key === 'Escape') {
          evt.preventDefault?.();
          closeBridgePairingModal('');
        }
      });
      backdropEl.addEventListener('click', evt => {
        if (evt.target === backdropEl) closeBridgePairingModal('');
      });
      cancelBtn.addEventListener('click', () => closeBridgePairingModal(''));
      submitBtn.addEventListener('click', submit);
      if (pasteBtn) {
        pasteBtn.addEventListener('click', async () => {
          try {
            const text = String(await navigator.clipboard.readText() || '').trim();
            if (!text) {
              setPreviewError('剪贴板为空，请先在另一台电脑点击“复制本机配对码”');
              return;
            }
            inputEl.value = text;
            scheduleParse();
          } catch {
            setPreviewError('无法读取剪贴板，请直接在输入框按 Ctrl+V 粘贴');
            try { inputEl.focus?.(); } catch {}
          }
        });
      }

      document.body.appendChild(host);
      themeSync.register(host);
      try { inputEl.focus?.(); } catch {}
    });
  }

  function openBridgeRenameModal({ currentLabel = '', autoLabel = '' } = {}) {
    closeBridgePairingModal(null);
    return new Promise(resolve => {
      const host = document.createElement('div');
      host.id = 't3tools-bridge-modal';
      host.setAttribute('data-t3tools', '1');
      host.style.cssText = 'position:fixed;inset:0;z-index:99999;';
      const shadow = host.attachShadow({ mode: 'closed' });
      const styleEl = document.createElement('style');
      styleEl.textContent = PT_SHARED_CSS + `
        .pt-bridge-modal-backdrop {
          position: fixed; inset: 0; display: flex; align-items: center; justify-content: center;
          padding: 16px; background: rgba(0, 0, 0, 0.56); backdrop-filter: blur(4px); z-index: 99999;
        }
        .pt-bridge-modal-box {
          width: min(440px, 100%); border-radius: 12px;
          background: var(--pt-card, #14161b); color: var(--pt-fg, #f3f4f6);
          border: 1px solid var(--pt-border, rgba(255, 255, 255, 0.14));
          box-shadow: var(--pt-shadow, 0 14px 36px rgba(0, 0, 0, 0.5));
          padding: 16px 18px; display: flex; flex-direction: column; gap: 10px;
          font-family: var(--pt-font-sans, "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif);
        }
        .pt-bridge-modal-title { font-size: 14px; font-weight: 600; }
        .pt-bridge-modal-desc { font-size: 11.5px; color: var(--pt-muted, #9ca3af); line-height: 1.5; }
        .pt-bridge-modal-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 4px; }
      `;
      const rootEl = document.createElement('div');
      rootEl.className = 'pt-root';
      const backdropEl = document.createElement('div');
      backdropEl.className = 'pt-bridge-modal-backdrop';
      const boxEl = document.createElement('div');
      boxEl.className = 'pt-bridge-modal-box';
      boxEl.setAttribute('role', 'dialog');
      boxEl.setAttribute('aria-modal', 'true');

      const titleEl = document.createElement('div');
      titleEl.className = 'pt-bridge-modal-title';
      titleEl.textContent = '修改远端电脑名称';

      const descEl = document.createElement('div');
      descEl.className = 'pt-bridge-modal-desc';
      descEl.textContent = autoLabel
        ? `当前自动识别名称：${autoLabel}。可自定义任意显示名称（最多 64 字），留空保存将恢复自动识别。`
        : '自定义此远端电脑的显示名称（最多 64 字），留空保存将自动使用 Tailscale / 远端主机名。';

      const inputEl = document.createElement('input');
      inputEl.type = 'text';
      inputEl.className = 'pt-input';
      inputEl.maxLength = 64;
      inputEl.value = String(currentLabel || '');
      inputEl.setAttribute('placeholder', autoLabel ? `自动：${autoLabel}` : '如：办公室主机 / Knight');
      inputEl.setAttribute('data-pt-bridge-rename-input', '1');

      const actionsEl = document.createElement('div');
      actionsEl.className = 'pt-bridge-modal-actions';
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'pt-btn';
      cancelBtn.textContent = '取消';
      cancelBtn.setAttribute('data-pt-bridge-modal-cancel', '1');
      const submitBtn = document.createElement('button');
      submitBtn.type = 'button';
      submitBtn.className = 'pt-btn pt-btn-accent';
      submitBtn.textContent = '保存名称';
      submitBtn.setAttribute('data-pt-bridge-rename-submit', '1');
      actionsEl.appendChild(cancelBtn);
      actionsEl.appendChild(submitBtn);

      boxEl.appendChild(titleEl);
      boxEl.appendChild(descEl);
      boxEl.appendChild(inputEl);
      boxEl.appendChild(actionsEl);
      backdropEl.appendChild(boxEl);
      rootEl.appendChild(backdropEl);
      shadow.append(styleEl, rootEl);

      bridgeModal = { host, inputEl, resolve, parseTimer: null, parseSeq: 0 };

      const submit = () => closeBridgePairingModal({ submitted: true, label: String(inputEl.value || '').trim() });
      for (const evtName of ['input', 'change', 'paste', 'keydown', 'keyup', 'keypress']) {
        boxEl.addEventListener(evtName, evt => { evt.stopPropagation?.(); });
      }
      inputEl.addEventListener('keydown', evt => {
        if (evt.key === 'Enter') { evt.preventDefault?.(); submit(); }
        else if (evt.key === 'Escape') { evt.preventDefault?.(); closeBridgePairingModal(null); }
      });
      backdropEl.addEventListener('click', evt => {
        if (evt.target === backdropEl) closeBridgePairingModal(null);
      });
      cancelBtn.addEventListener('click', () => closeBridgePairingModal(null));
      submitBtn.addEventListener('click', submit);

      document.body.appendChild(host);
      themeSync.register(host);
      try { inputEl.focus?.(); inputEl.select?.(); } catch {}
    });
  }

  let confirmModal = null;
  function closeConfirmModal(result = false) {
    if (!confirmModal) return;
    const current = confirmModal;
    confirmModal = null;
    themeSync.unregister(current.host);
    try { current.host.remove(); } catch {}
    try { current.resolve(Boolean(result)); } catch {}
  }

  function openConfirmModal({
    title = '请确认操作',
    message = '',
    confirmText = '确认',
    cancelText = '取消',
    tone = 'accent'
  } = {}) {
    closeConfirmModal(false);
    return new Promise(resolve => {
      const host = document.createElement('div');
      host.id = 't3tools-confirm-modal';
      host.setAttribute('data-t3tools', '1');
      host.style.cssText = 'position:fixed;inset:0;z-index:99999;';
      const shadow = host.attachShadow({ mode: 'closed' });
      const styleEl = document.createElement('style');
      styleEl.textContent = PT_SHARED_CSS + `
        .pt-confirm-modal-backdrop {
          position: fixed; inset: 0; display: flex; align-items: center; justify-content: center;
          padding: 16px; background: rgba(0, 0, 0, 0.56); backdrop-filter: blur(4px); z-index: 99999;
        }
        .pt-confirm-modal-box {
          width: min(420px, 100%); border-radius: 12px;
          background: var(--pt-card, #14161b); color: var(--pt-fg, #f3f4f6);
          border: 1px solid var(--pt-border, rgba(255, 255, 255, 0.14));
          box-shadow: var(--pt-shadow, 0 14px 36px rgba(0, 0, 0, 0.5));
          padding: 18px 20px; display: flex; flex-direction: column; gap: 10px;
          font-family: var(--pt-font-sans, "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif);
        }
        .pt-confirm-modal-title { font-size: 14px; font-weight: 600; line-height: 1.4; }
        .pt-confirm-modal-desc { font-size: 12px; color: var(--pt-muted, #9ca3af); line-height: 1.6; white-space: pre-line; }
        .pt-confirm-modal-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 6px; }
      `;
      const rootEl = document.createElement('div');
      rootEl.className = 'pt-root';
      const backdropEl = document.createElement('div');
      backdropEl.className = 'pt-confirm-modal-backdrop';
      const boxEl = document.createElement('div');
      boxEl.className = 'pt-confirm-modal-box';
      boxEl.setAttribute('role', 'dialog');
      boxEl.setAttribute('aria-modal', 'true');

      const titleEl = document.createElement('div');
      titleEl.className = 'pt-confirm-modal-title';
      titleEl.textContent = title;

      const descEl = document.createElement('div');
      descEl.className = 'pt-confirm-modal-desc';
      descEl.textContent = message;

      const actionsEl = document.createElement('div');
      actionsEl.className = 'pt-confirm-modal-actions';

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'pt-btn';
      cancelBtn.textContent = cancelText;
      cancelBtn.setAttribute('data-pt-confirm-cancel', '1');

      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.className = tone === 'danger' ? 'pt-btn pt-btn-danger' : 'pt-btn pt-btn-accent';
      okBtn.textContent = confirmText;
      okBtn.setAttribute('data-pt-confirm-ok', '1');

      actionsEl.appendChild(cancelBtn);
      actionsEl.appendChild(okBtn);
      boxEl.appendChild(titleEl);
      boxEl.appendChild(descEl);
      boxEl.appendChild(actionsEl);
      backdropEl.appendChild(boxEl);
      rootEl.appendChild(backdropEl);
      shadow.append(styleEl, rootEl);

      confirmModal = { host, resolve };

      for (const evtName of ['keydown', 'keyup', 'keypress']) {
        boxEl.addEventListener(evtName, evt => { evt.stopPropagation?.(); });
      }
      boxEl.addEventListener('keydown', evt => {
        if (evt.key === 'Escape') { evt.preventDefault?.(); closeConfirmModal(false); }
      });
      backdropEl.addEventListener('click', evt => {
        if (evt.target === backdropEl) closeConfirmModal(false);
      });
      cancelBtn.addEventListener('click', () => closeConfirmModal(false));
      okBtn.addEventListener('click', () => closeConfirmModal(true));

      document.body.appendChild(host);
      themeSync.register(host);
      try { (tone === 'danger' ? cancelBtn : okBtn).focus?.(); } catch {}
    });
  }

  function renderDashboardOverlay({ partialRequestsOnly = false, resetScroll = false } = {}) {
    if (!dashboardOpen) {
      closeBridgePairingModal('');
      closeConfirmModal(false);
      dashRequestSeq++;
      dashLoading = false;
      destroyMount(overlayMount);
      overlayMount = null;
      return;
    }
    if (!overlayMount || !overlayMount.host.isConnected) {
      destroyMount(overlayMount);
      overlayMount = createShadowMount('t3tools-dashboard-overlay', 'position:fixed;inset:0;z-index:99998;');
      overlayMount.contentEl.addEventListener('click', onDashboardClick);
      overlayMount.contentEl.addEventListener('change', onDashboardChange);
      overlayMount.contentEl.addEventListener('input', onDashboardInput);
      overlayMount.contentEl.addEventListener('keydown', e => {
        if (e.key === 'Enter' && e.target?.dataset?.t3TypoInput === 'fontFamilySans') {
          e.preventDefault();
          overlayMount?.contentEl?.querySelector('[data-pt-action="save-t3-typography-font"]')?.click();
        }
      });
      overlayMount.contentEl.addEventListener('toggle', e => {
        const key = e.target?.getAttribute?.('data-pt-details-key');
        if (!key) return;
        if (e.target.open) openSettingsDetails.add(key);
        else openSettingsDetails.delete(key);
      }, true);
      document.body.appendChild(overlayMount.host);
      partialRequestsOnly = false;
    }

    function wireLedger() {
      bindLedger(overlayMount.contentEl,lastDash,dashState,refreshDashboard,renderDashboardOverlay,async ()=>{
        const result=await callRpc('exportRequestsCsv',dashState);
        ledgerDownload(new Blob([result.csv],{type:'text/csv;charset=utf-8'}),result.filename);
      },showOverlayToast);
    }
    if (partialRequestsOnly && dashState.tab==='requests' && refreshLedgerResults(overlayMount.contentEl,lastDash,dashState)){
      const badge=overlayMount.contentEl.querySelector('[data-pt-tab-anom-count]');
      if(badge){
        const anomTotal=Number(lastDash?.anomalySummary?.total || 0);
        badge.textContent=anomTotal>0?String(anomTotal):'';
        badge.setAttribute('data-tone',anomTotal>0?'danger':'muted');
        badge.style.display=anomTotal>0?'':'none';
        badge.hidden=anomTotal<=0;
      }
      overlayMount.rendered = null;
      wireLedger();
      return;
    }

    const prevViewport = overlayMount.contentEl.querySelector('.app-viewport');
    const prevScrollTop = (!resetScroll && prevViewport) ? prevViewport.scrollTop : 0;

    const effectiveStatus = lastStatus
      ? { ...lastStatus, appUpdate: lastStatus.appUpdate ?? lastAppUpdate }
      : (lastAppUpdate ? { appUpdate: lastAppUpdate } : null);
    const bodyContent = renderDashboardHtml(lastDash, dashState, {
      standalone: false,
      version: VERSION,
      sideCollapsed: dashSideCollapsed,
      statusData: effectiveStatus,
      fallbackSettings: lastSettings || lastLive?.settings,
      remoteBridgeUi,
      openSettingsDetails,
      dismissedAppUpdateVer,
      loading: dashLoading,
      error: dashError,
      toastText: overlayToastText
    });

    if (!resetScroll && overlayMount.rendered === bodyContent && dashState.tab !== 'settings') return;
    overlayMount.rendered = bodyContent;
    overlayMount.contentEl._ledResize?.disconnect();
    overlayMount.contentEl._ovResize?.disconnect();
    overlayMount.contentEl.innerHTML = `
      <div class="pt-overlay-backdrop" data-pt-backdrop="1">
        ${bodyContent}
      </div>
    `;
    const nextViewport = overlayMount.contentEl.querySelector('.app-viewport');
    if (nextViewport && prevScrollTop > 0) nextViewport.scrollTop = prevScrollTop;
    positionSegsThumb(overlayMount.contentEl, { animate: false });
    if (lastDash && dashState.tab === 'overview') {
      bindOverview(overlayMount.contentEl, lastDash, dashState, {
        render: renderDashboardOverlay,
        applyAccount: nextAcc => {
          closePtPopMenu();
          dashState.account = nextAcc || 'all';
          dashState.page = 1;
          refreshDashboard();
        },
        openView: (view, { fetch: shouldFetch = false } = {}) => {
          closePtPopMenu();
          dashState.tab = view;
          if (view === 'settings') fetchOverlayStatus({ fresh: true });
          if (shouldFetch) refreshDashboard();
          else renderDashboardOverlay({ resetScroll: true });
        }
      });
    }
    if(lastDash && dashState.tab==='requests')wireLedger();
  }

  function openStatsPanel() {
    dashboardOpen = true;
    closeSessionStatsPopover();
    if (!reusableDashboard(lastDash, lastDashKey, dashState)) lastDash = null;
    dashError = '';
    renderDashboardOverlay({ resetScroll: true });
    refreshDashboard({ opening: true });
    fetchOverlayStatus({ fresh: true });
  }

  async function refreshDashboard({ force = false, partialRequestsOnly = false, opening = false } = {}) {
    const seq = ++dashRequestSeq;
    const key = dashboardViewKey(dashState);
    const current = () => seq === dashRequestSeq && dashboardOpen && !disposed;
    dashLoading = true;
    dashError = '';
    if (!lastDash && !opening) renderDashboardOverlay();
    const busy = value => overlayMount?.contentEl.querySelector('.pt-head-refresh')?.classList?.toggle?.('busy', value);
    busy(true);
    if (opening && !lastDash) {
      // Race the optional snapshot with the new calculation. A late snapshot
      // must never overwrite a fresh response or another filter selection.
      callRpc('getDashboardSnapshot', { ...dashState }).then(data => {
        if (!data?.requests || !current() || !dashLoading || lastDash || key !== dashboardViewKey(dashState)) return;
        lastDash = data;
        lastDashKey = key;
        if (dashState.tab !== 'settings') renderDashboardOverlay();
      }).catch(() => {});
    }
    try {
      const data = await callRpc('getDashboard', { ...dashState, force });
      if (!current()) return;
      lastDash = data;
      lastDashKey = key;
      resolveLedgerStep(lastDash,dashState);
      dashLoading = false;
      if (dashState.tab !== 'settings') renderDashboardOverlay({ partialRequestsOnly });
    } catch (err) {
      if (!current()) return;
      dashLoading = false;
      dashError = err?.message || '连接本地服务失败，请确认 T3Tools 正在运行';
      if (!lastDash) renderDashboardOverlay();
      else if (force || opening) showOverlayToast(dashError);
    } finally {
      if (current()) busy(false);
    }
  }

  function onWidgetClick(e) {
    const btn = e.target.closest?.('[data-pt-action]');
    if (!btn) return;
    const action = btn.getAttribute('data-pt-action');
    if (Object.prototype.hasOwnProperty.call(COMPOSER_POPOVER_ACTIONS, action)) {
      toggleSessionStatsPopover(COMPOSER_POPOVER_ACTIONS[action]);
      return;
    } else if (action === 'toggle-session-stats-more') {
      sessionStatsMoreExpanded = !sessionStatsMoreExpanded;
      sessionStatsHoveringSpark = false;
      lastSessionStatsHtml = '';
      renderLiveWidgets();
      return;
    } else if (action === 'toggle-context-children') {
      contextChildrenExpanded = !contextChildrenExpanded;
      sessionStatsHoveringSpark = false;
      lastSessionStatsHtml = '';
      renderLiveWidgets();
      return;
    } else if (action === 'toggle-overview') {
      const effectiveCollapsed = getEffectiveOverviewCollapsed();
      const nextCollapsed = !effectiveCollapsed;
      if (overviewPlacementMode !== 'docked' && narrowAutoCollapsed && !nextCollapsed) {
        narrowExpandOverride = true;
        narrowAutoCollapsed = false;
        overviewCollapsed = false;
      } else {
        narrowExpandOverride = false;
        overviewCollapsed = nextCollapsed;
      }
      renderLiveWidgets();
      callRpc('updateSettings', { overviewCollapsed }).catch(() => {});
    } else if (action === 'toggle-all-steps') {
      showAllSteps = !showAllSteps;
      renderLiveWidgets();
    } else if (action === 'open-dashboard') {
      openStatsPanel();
    } else if (action === 'open-app-update-settings') {
      dashboardOpen = true;
      closeSessionStatsPopover();
      dashState.tab = 'settings';
      dashState.settingsSection = 'system';
      try { localStorage.setItem('t3tools.settingsSection', 'system'); } catch {}
      renderDashboardOverlay({ resetScroll: true });
      fetchOverlayStatus({ fresh: true });
      if (!lastDash) refreshDashboard({ force: false });
    } else if (action === 'open-remote-bridge-settings') {
      dashboardOpen = true;
      closeSessionStatsPopover();
      dashState.tab = 'settings';
      dashState.settingsSection = 'sync';
      try { localStorage.setItem('t3tools.settingsSection', 'sync'); } catch {}
      renderDashboardOverlay({ resetScroll: true });
      fetchOverlayStatus({ fresh: true });
      if (!lastDash) refreshDashboard({ force: false });
      setTimeout(() => {
        overlayMount?.contentEl?.querySelector('#settings-remote-bridge-anchor')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
      }, 40);
    } else if (action === 'open-quotas') {
      dashState.tab = 'quotas';
      openStatsPanel();
    } else if (action === 'open-provider-settings') {
      navigateToProviderSettings();
    } else if (action === 'dismiss-runtime-update') {
      const sig = btn.getAttribute('data-pt-update-sig') || '';
      if (sig) {
        dismissedRuntimeUpdateSig = sig;
        try { localStorage.setItem('t3tools.dismissedRuntimeUpdateSig', sig); } catch {}
        renderSidebarWidget();
      }
    } else if (action === 'dismiss-app-update') {
      const ver = btn.getAttribute('data-pt-app-ver') || '';
      if (ver) {
        dismissedAppUpdateVer = ver;
        try { localStorage.setItem('t3tools.dismissedAppUpdateVer', ver); } catch {}
        renderSidebarWidget();
        if (dashboardOpen) renderDashboardOverlay();
      }
    } else if (action === 'install-app-update') {
      const upd = lastLive?.appUpdate ?? lastAppUpdate;
      if (upd && !upd.canAutoUpdate) {
        if (upd.releaseUrl) window.open(upd.releaseUrl, '_blank', 'noopener,noreferrer');
      } else {
        if (upd && !['downloading', 'verifying', 'ready'].includes(upd.status)) {
          applyAppUpdateState({ ...upd, status: 'downloading', progressPercent: 0, lastError: '' });
        }
        callRpc('installAppUpdate', {}).then(res => {
          if (res?.ok === false && res.error) {
            const base = res?.status || lastAppUpdate || upd;
            if (base) applyAppUpdateState({ ...base, status: 'error', lastError: res.error });
            showOverlayToast(res.error);
          } else if (res?.status) {
            applyAppUpdateState(res.status);
          }
        }).catch(err => {
          const msg = err?.message || '启动自动更新失败';
          if (lastAppUpdate) applyAppUpdateState({ ...lastAppUpdate, status: 'error', lastError: msg });
          showOverlayToast(msg);
        });
      }
    }
  }

  function applyAlertCounts(counts) {
    if (!counts || typeof counts.unreadCount !== 'number') return;
    const nextCounts = {
      unreadCount: counts.unreadCount,
      unreadRecoveredCount: counts.unreadRecoveredCount ?? 0,
      unreadIncidents: counts.unreadIncidents ?? (counts.unreadCount + (counts.unreadRecoveredCount ?? 0)),
      activeBrokenThreads: counts.activeBrokenThreads ?? 0
    };
    lastStatus = lastStatus
      ? { ...lastStatus, alerts: { ...(lastStatus.alerts || {}), ...nextCounts } }
      : { alerts: nextCounts };
    if (lastLive?.globalAlerts) {
      lastLive = { ...lastLive, globalAlerts: { ...lastLive.globalAlerts, ...nextCounts } };
    }
  }

  async function onDashboardClick(e) {
    // Capture the inner element before the first await retargets the Shadow DOM event.
    const target = e.target;
    const toast = showOverlayToast;
    try {
      if (await handleErrorClick(e,dashState,{toast,current:()=>dashState.tab,
        rpc:async (action,params)=>{
          const res = await callRpc(action,params);
          if (['ackErrors','resolveErrors'].includes(action)) {
            alertMutationSeq++;
            overlayStatusSeq++;
            applyAlertCounts(res);
            fetchOverlayStatus();
          }
          return res;
        },
        close:()=>{dashboardOpen=false;renderDashboardOverlay();},
        open:async (view, opts = {})=>{
          dashState.tab = view;
          await refreshDashboard();
          if (view === 'models' && opts.scroll !== false) overlayMount?.contentEl.querySelector('[data-error-center]')?.scrollIntoView();
        }})) return;
    } catch (err) { toast(err.message); return; }
    // Only close when clicking the backdrop itself, NEVER when clicking inside the dashboard (fixes P1 #1)
    if (target?.getAttribute?.('data-pt-backdrop') === '1') {
      closePtPopMenu();
      dashboardOpen = false;
      renderDashboardOverlay();
      return;
    }
    const applyDashPeriod = nextPreset => {
      if (!nextPreset) return;
      closePtPopMenu();
      dashState.preset = nextPreset;
      dashState.day = '';
      dashState.page = 1;
      if (isKeptPeriod(nextPreset)) {
        try { localStorage.setItem('t3tools.usagePeriod', nextPreset); } catch {}
      }
      const rootEl = overlayMount?.contentEl;
      if (rootEl) {
        const isCustom = !PT_PERIOD_PRESET_KEYS.has(nextPreset);
        for (const b of rootEl.querySelectorAll('[data-pt-period]')) {
          const on = b.getAttribute('data-pt-period') === nextPreset;
          b.classList.toggle('on', on);
          b.setAttribute('aria-selected', on ? 'true' : 'false');
        }
        const rb = rootEl.querySelector('[data-pt-range-trigger]');
        if (rb) {
          rb.classList.toggle('on', isCustom);
          rb.setAttribute('aria-selected', isCustom ? 'true' : 'false');
          const sp = rb.querySelector('span');
          if (sp) sp.textContent = isCustom ? formatPeriodRangeLabel(nextPreset) : '自定义';
        }
        positionSegsThumb(rootEl, { animate: true });
      }
      refreshDashboard();
    };
    const periodEl = target.closest?.('[data-pt-period]');
    if (periodEl) {
      applyDashPeriod(periodEl.getAttribute('data-pt-period'));
      return;
    }
    const rangeEl = target.closest?.('[data-pt-range-trigger]');
    if (rangeEl) {
      openPtRangeMenu(rangeEl, dashState.preset, applyDashPeriod);
      return;
    }
    const accEl = target.closest?.('[data-pt-account-trigger]');
    if (accEl) {
      openPtAccountMenu(accEl, lastDash?.facets?.accounts || [], dashState.account, nextAcc => {
        closePtPopMenu();
        dashState.account = nextAcc || 'all';
        dashState.page = 1;
        refreshDashboard();
      });
      return;
    }
    const machEl = target.closest?.('[data-pt-machine-trigger]');
    if (machEl) {
      openPtMachineMenu(machEl, lastDash?.facets?.machines || [], dashState.machine, nextMach => {
        closePtPopMenu();
        dashState.machine = nextMach || 'all';
        dashState.page = 1;
        refreshDashboard();
      });
      return;
    }
    const bridgeCandEl = target.closest?.('[data-pt-bridge-candidate]');
    if (bridgeCandEl) {
      const ip = bridgeCandEl.getAttribute('data-pt-bridge-candidate') || '';
      if (ip) {
        try {
          const updated = await callRpc('updateSettings', { remoteBridge: { server: { bindMode: 'custom', bindHost: ip } } });
          if (updated) {
            settingsRevision++;
            lastSettings = updated;
            if (lastLive) lastLive.settings = updated;
            if (lastStatus) lastStatus.settings = updated;
          }
          await fetchOverlayStatus({ fresh: false });
          renderDashboardOverlay();
          showOverlayToast('已选择监听地址 ' + ip);
        } catch (err) {
          showOverlayToast(formatRemoteBridgeErrorMessage(err?.message));
        }
      }
      return;
    }
    const bridgeRenamePeerEl = target.closest?.('[data-pt-bridge-rename-peer]');
    if (bridgeRenamePeerEl) {
      if (!e.isTrusted) return;
      const peerId = bridgeRenamePeerEl.getAttribute('data-pt-bridge-rename-peer') || '';
      if (peerId) {
        const currentLabel = bridgeRenamePeerEl.getAttribute('data-peer-label') || '';
        const autoLabel = bridgeRenamePeerEl.getAttribute('data-peer-auto-label') || '';
        const modalRes = await openBridgeRenameModal({ currentLabel, autoLabel });
        if (modalRes?.submitted) {
          try {
            await callRpc('renameRemoteBridgePeer', { peerId, label: modalRes.label });
            await fetchOverlayStatus({ fresh: false });
            renderDashboardOverlay();
            pollLive({ force: true });
            showOverlayToast(modalRes.label ? ('已重命名为 ' + modalRes.label) : '已恢复自动识别名称');
          } catch (err) {
            showOverlayToast(formatRemoteBridgeErrorMessage(err?.message));
          }
        }
      }
      return;
    }
    const bridgeTestPeerEl = target.closest?.('[data-pt-bridge-test-peer]');
    if (bridgeTestPeerEl) {
      const peerId = bridgeTestPeerEl.getAttribute('data-pt-bridge-test-peer') || '';
      if (peerId) {
        showOverlayToast('正在测试远端连接...');
        try {
          const res = await callRpc('testRemoteBridgePeer', { peerId });
          remoteBridgeUi.peerTestStatus[peerId] = res?.verified ? 'verified' : (res?.status || 'offline');
          await fetchOverlayStatus({ fresh: false });
          renderDashboardOverlay();
          pollLive({ force: true });
          showOverlayToast(res?.verified ? '连接正常，身份校验通过' : formatRemoteBridgeErrorMessage(res?.status || 'offline'));
        } catch (err) {
          showOverlayToast(formatRemoteBridgeErrorMessage(err?.message));
        }
      }
      return;
    }
    const bridgeRemovePeerEl = target.closest?.('[data-pt-bridge-remove-peer]');
    if (bridgeRemovePeerEl) {
      const peerId = bridgeRemovePeerEl.getAttribute('data-pt-bridge-remove-peer') || '';
      if (peerId && await openConfirmModal({
        title: '移除远端配对节点',
        message: '将移除该远端配对节点及其凭据，是否继续？',
        confirmText: '确认移除',
        tone: 'danger'
      })) {
        try {
          await callRpc('removeRemoteBridgePeer', { peerId });
          delete remoteBridgeUi.peerTestStatus[peerId];
          await fetchOverlayStatus({ fresh: false });
          renderDashboardOverlay();
          pollLive({ force: true });
          showOverlayToast('已移除远端节点');
        } catch (err) {
          showOverlayToast(formatRemoteBridgeErrorMessage(err?.message));
        }
      }
      return;
    }
    const suggestEl = target.closest?.('[data-pt-sync-suggest]');
    if (suggestEl) {
      const suggestedDir = suggestEl.getAttribute('data-pt-sync-suggest') || '';
      try {
        const updated = await callRpc('updateSettings', { multiMachineSync: { syncDir: suggestedDir } });
        if (updated) {
          settingsRevision++;
          lastSettings = updated;
          if (lastLive) lastLive.settings = updated;
          if (lastStatus) lastStatus.settings = updated;
        }
        await fetchOverlayStatus({ fresh: false });
        renderDashboardOverlay();
        showOverlayToast('已填入同步目录');
      } catch (err) {
        showOverlayToast(err?.message || '保存失败');
      }
      return;
    }
    const actionEl = target.closest?.('[data-pt-action]');
    if (actionEl) {
      const action = actionEl.getAttribute('data-pt-action');
      if (action === 'close-dashboard') {
        closePtPopMenu();
        dashboardOpen = false;
        renderDashboardOverlay();
        return;
      }
      if (action === 'toggle-sidebar') {
        dashSideCollapsed = !dashSideCollapsed;
        try { localStorage.setItem('t3tools.sideCollapsed', dashSideCollapsed ? '1' : '0'); } catch {}
        const shellEl = overlayMount?.contentEl?.querySelector('.app-shell');
        if (shellEl) {
          shellEl.setAttribute('data-side-collapsed', dashSideCollapsed ? 'true' : 'false');
          setTimeout(() => positionSegsThumb(overlayMount?.contentEl, { animate: false }), 200);
        } else {
          renderDashboardOverlay();
        }
        return;
      }
      if (action === 'save-bridge-server') {
        const card = overlayMount?.contentEl?.querySelector('[data-pt-remote-bridge-card]');
        const portInput = card?.querySelector('[data-bridge-server="port"]');
        const bindModeEl = card?.querySelector('[data-bridge-server="bindMode"]');
        const bindHostInput = card?.querySelector('[data-bridge-server="bindHost"]');
        const advInput = card?.querySelector('[data-bridge-server="advertiseUrl"]');
        const labelInput = card?.querySelector('[data-bridge-server="machineLabel"]');
        const patch = {};
        if (portInput) {
          const check = validateBridgePortInput(portInput.value);
          if (!check.ok) { showOverlayToast(check.error); return; }
          patch.port = check.value;
        }
        if (bindModeEl) patch.bindMode = bindModeEl.value;
        if (bindHostInput) patch.bindHost = bindHostInput.value.trim();
        if (advInput) patch.advertiseUrl = advInput.value.trim();
        if (labelInput) patch.machineLabel = labelInput.value.trim();
        try {
          const updated = await callRpc('updateSettings', { remoteBridge: { server: patch } });
          remoteBridgeUi.serverDirty = false;
          if (updated) {
            settingsRevision++;
            lastSettings = updated;
            if (lastLive) lastLive.settings = updated;
            if (lastStatus) lastStatus.settings = updated;
          }
          await fetchOverlayStatus({ fresh: false });
          renderDashboardOverlay();
          showOverlayToast('桥接监听配置已保存');
        } catch (err) {
          showOverlayToast(formatRemoteBridgeErrorMessage(err?.message));
        }
        return;
      }
      if (action === 'reset-bridge-server') {
        remoteBridgeUi.serverDirty = false;
        renderDashboardOverlay();
        showOverlayToast('已还原未保存的监听配置');
        return;
      }
      if (action === 'copy-bridge-pairing-code') {
        if (!e.isTrusted) return;
        try {
          const res = await callRpc('getRemoteBridgePairingCode', {});
          if (!res?.code) throw new Error('serverUnavailable');
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(res.code);
            showOverlayToast('已复制本机配对码到剪贴板（请仅粘贴给信任的另一台电脑）');
          } else {
            showOverlayToast('当前环境不支持剪贴板写入，请在独立窗口中复制');
          }
        } catch (err) {
          showOverlayToast(formatRemoteBridgeErrorMessage(err?.message));
        }
        return;
      }
      if (action === 'rotate-bridge-token') {
        if (!await openConfirmModal({
          title: '重置本机配对令牌',
          message: '重置后，所有使用旧配对码的远端电脑都将立即失效并需要重新配对，是否继续？',
          confirmText: '确认重置',
          tone: 'danger'
        })) return;
        try {
          await callRpc('rotateRemoteBridgeToken', {});
          await fetchOverlayStatus({ fresh: false });
          renderDashboardOverlay();
          showOverlayToast('本机只读令牌已重置');
        } catch (err) {
          showOverlayToast(formatRemoteBridgeErrorMessage(err?.message));
        }
        return;
      }
      if (action === 'open-standalone-bridge-settings') {
        if (!e.isTrusted) return;
        window.open(`${apiBase}/?view=settings&section=sync`, '_blank', 'noopener,noreferrer');
        return;
      }
      if (action === 'prompt-test-bridge-peer') {
        if (!e.isTrusted) return;
        const code = String(await openBridgePairingModal({ mode: 'test' }) || '').trim();
        if (!code) return;
        showOverlayToast('正在测试远端连接...');
        try {
          const res = await callRpc('testRemoteBridgePeer', { code, allowLoopbackTunnel: Boolean(remoteBridgeUi.allowLoopbackTunnel) });
          showOverlayToast(res?.verified ? '连接正常，可以点击“输入配对码添加节点”保存' : formatRemoteBridgeErrorMessage(res?.status || 'offline'));
        } catch (err) {
          showOverlayToast(formatRemoteBridgeErrorMessage(err?.message));
        }
        return;
      }
      if (action === 'prompt-add-bridge-peer') {
        if (!e.isTrusted) return;
        const code = String(await openBridgePairingModal({ mode: 'add' }) || '').trim();
        if (!code) return;
        showOverlayToast('正在校验并保存远端节点...');
        try {
          const saved = await callRpc('upsertRemoteBridgePeer', {
            code,
            allowLoopbackTunnel: Boolean(remoteBridgeUi.allowLoopbackTunnel),
            verify: true
          });
          if (saved?.id) remoteBridgeUi.peerTestStatus[saved.id] = saved.verifyStatus || (saved.verified ? 'verified' : 'offline');
          await fetchOverlayStatus({ fresh: false });
          renderDashboardOverlay();
          pollLive({ force: true });
          showOverlayToast(formatUpsertPeerToast(saved));
        } catch (err) {
          showOverlayToast(formatRemoteBridgeErrorMessage(err?.message));
        }
        return;
      }
      if (action === 'save-sync-paths') {
        const card = overlayMount?.contentEl?.querySelector('[data-pt-multi-sync-card]');
        const dirInput = card?.querySelector('[data-sync-setting="syncDir"]');
        const labelInput = card?.querySelector('[data-sync-setting="machineLabel"]');
        const patch = {};
        if (dirInput) patch.syncDir = dirInput.value.trim();
        if (labelInput) patch.machineLabel = labelInput.value.trim();
        try {
          const updated = await callRpc('updateSettings', { multiMachineSync: patch });
          if (updated) {
            settingsRevision++;
            lastSettings = updated;
            if (lastLive) lastLive.settings = updated;
            if (lastStatus) lastStatus.settings = updated;
          }
          await fetchOverlayStatus({ fresh: false });
          refreshDashboard();
          pollLive({ force: true });
          showOverlayToast('多机同步配置已保存');
        } catch (err) {
          showOverlayToast(err?.message || '保存失败');
        }
        return;
      }
      if (action === 'sync-multi-machine') {
        showOverlayToast('正在执行多机同步...');
        try {
          const st = await callRpc('triggerMultiMachineSync', {});
          await fetchOverlayStatus({ fresh: false });
          refreshDashboard();
          pollLive({ force: true });
          showOverlayToast(st?.lastError ? ('同步部分异常：' + st.lastError) : '多机同步完成');
        } catch (err) {
          showOverlayToast(err?.message || '同步失败');
        }
        return;
      }
      if (action === 'clear-remote-sync') {
        try {
          await callRpc('clearRemoteSyncData', {});
          if (dashState.machine !== 'all' && dashState.machine !== 'local') dashState.machine = 'all';
          await fetchOverlayStatus({ fresh: false });
          refreshDashboard();
          pollLive({ force: true });
          showOverlayToast('已清除远端同步缓存');
        } catch (err) {
          showOverlayToast(err?.message || '清除失败');
        }
        return;
      }
      if (action === 'test-alert') {
        try {
          await callRpc('testAlert', {});
          showOverlayToast('已发送测试告警');
        } catch (err) {
          showOverlayToast(err?.message || '发送测试告警失败');
        }
        return;
      }
      if (action === 'check-app-update') {
        if (manualAppUpdateCheckInFlight) return;
        manualAppUpdateCheckInFlight = true;
        const prevUpd = lastStatus?.appUpdate || lastAppUpdate || { currentVersion: VERSION };
        applyAppUpdateState({ ...prevUpd, status: 'checking', lastError: '' });
        showOverlayToast('正在检查新版本...');
        try {
          const upd = await callRpc('checkAppUpdate', {});
          if (upd) {
            dismissedAppUpdateVer = '';
            try { localStorage.removeItem('t3tools.dismissedAppUpdateVer'); } catch {}
            applyAppUpdateState(upd);
            if (upd.lastError) showOverlayToast(upd.lastError);
            else if (upd.hasUpdate) showOverlayToast('发现新版本 v' + upd.latestVersion);
            else showOverlayToast('当前已是最新版本');
          } else {
            showOverlayToast('检查更新失败');
          }
        } catch (err) {
          const msg = err?.message || '检查更新失败';
          applyAppUpdateState({ ...prevUpd, status: 'error', lastError: msg });
          showOverlayToast(msg);
        } finally {
          manualAppUpdateCheckInFlight = false;
        }
        return;
      }
      if (action === 'install-app-update') {
        const upd = lastStatus?.appUpdate ?? lastLive?.appUpdate ?? lastAppUpdate;
        if (upd && !upd.canAutoUpdate) {
          const url = upd.releaseUrl || 'https://github.com/LionKo/t3tools/releases';
          window.open(url, '_blank', 'noopener,noreferrer');
          return;
        }
        showOverlayToast('正在下载并校验更新...');
        try {
          const res = await callRpc('installAppUpdate', {});
          if (res?.status) applyAppUpdateState(res.status);
          if (res?.ok === false && res.error) showOverlayToast(res.error);
        } catch (err) {
          showOverlayToast(err?.message || '启动自动更新失败');
        }
        return;
      }
      if (action === 'skip-app-update') {
        const ver = (lastStatus?.appUpdate || lastAppUpdate)?.latestVersion || '';
        try {
          const upd = await callRpc('skipAppUpdate', { version: ver });
          if (upd) applyAppUpdateState(upd);
          showOverlayToast(ver ? '已跳过版本 v' + ver : '已跳过当前更新');
        } catch (err) {
          showOverlayToast(err?.message || '跳过版本失败');
        }
        return;
      }
      if (action === 'dismiss-app-update') {
        const ver = actionEl.getAttribute('data-pt-app-ver') || (lastStatus?.appUpdate || lastAppUpdate)?.latestVersion || '';
        if (ver) {
          dismissedAppUpdateVer = ver;
          try { localStorage.setItem('t3tools.dismissedAppUpdateVer', ver); } catch {}
          renderSidebarWidget();
          renderDashboardOverlay();
        }
        return;
      }
      if (action === 'open-release-url') {
        const url = (lastStatus?.appUpdate || lastAppUpdate)?.releaseUrl || 'https://github.com/LionKo/t3tools/releases';
        window.open(url, '_blank', 'noopener,noreferrer');
        return;
      }
      if (action === 'check-runtime-updates') {
        try {
          const updates = await callRpc('checkRuntimeUpdates', {});
          if (updates) {
            lastRuntimeUpdates = updates;
            if (lastStatus) lastStatus.runtimeUpdates = updates;
            if (lastLive) lastLive.runtimeUpdates = updates;
            renderSidebarWidget();
            renderDashboardOverlay();
          }
          showOverlayToast(updates?.hasUpdates ? `发现 ${updates.updateCount} 个运行环境可更新` : '当前运行环境已是最新版本');
        } catch (err) {
          showOverlayToast(err?.message || '检查运行环境更新失败');
        }
        return;
      }
      if (action === 'open-provider-settings') {
        navigateToProviderSettings();
        return;
      }
      if (action === 'open-connections-settings') {
        navigateToT3Settings('/settings/connections');
        return;
      }
      if (action === 'relaunch-t3-privacy' || action === 'relaunch-t3-typography') {
        const confirmed = await openConfirmModal({
          title: action === 'relaunch-t3-typography' ? '重启 T3 Code 使字体配置生效' : '重启 T3 Code 使隐私规则生效',
          message: action === 'relaunch-t3-typography'
            ? '将优雅关闭当前 T3 Code 窗口并立即以吸附模式重新启动，以应用新的字体与显示配置（不会丢失已保存会话），是否继续？'
            : '将优雅关闭当前 T3 Code 窗口并立即以吸附模式重新启动，以使隐私环境变量生效（不会丢失已保存会话），是否继续？',
          confirmText: '立即重启',
          cancelText: '取消',
          tone: 'accent'
        });
        if (!confirmed) return;
        showOverlayToast('正在重启 T3 Code...');
        try {
          const res = await callRpc('relaunchT3', {});
          if (res?.ok === false) showOverlayToast(res.error || '重启 T3 Code 失败');
        } catch (err) {
          showOverlayToast(err?.message || '重启 T3 Code 失败');
        }
        return;
      }
      if (action === 'apply-t3-typography-codex') {
        try {
          const st = await callRpc('applyT3Typography', { preset: 'codex' });
          if (st) {
            if (lastStatus) lastStatus.t3Typography = st;
            else lastStatus = { t3Typography: st };
            renderDashboardOverlay();
            showOverlayToast(st.restartRequired ? '已应用 Codex 风格，请重启 T3 Code 生效' : (st.liveSynced ? '已应用 Codex 风格并实时生效' : '已应用 Codex 风格'));
          }
        } catch (err) {
          showOverlayToast(err?.message || '应用 Codex 风格失败');
        }
        return;
      }
      if (action === 'reset-t3-typography') {
        try {
          const st = await callRpc('resetT3Typography', {});
          if (st) {
            if (lastStatus) lastStatus.t3Typography = st;
            else lastStatus = { t3Typography: st };
            renderDashboardOverlay();
            showOverlayToast(st.restartRequired ? '已恢复 T3 默认字体设置，请重启 T3 Code 生效' : (st.liveSynced ? '已恢复 T3 默认字体设置并实时生效' : '已恢复 T3 默认字体设置'));
          }
        } catch (err) {
          showOverlayToast(err?.message || '恢复默认字体设置失败');
        }
        return;
      }
      if (action === 'save-t3-typography-font') {
        const input = overlayMount?.contentEl?.querySelector('[data-t3-typo-input="fontFamilySans"]');
        const fontFamilySans = String(input?.value || '').trim();
        try {
          const st = await callRpc('applyT3Typography', { fontFamilySans });
          if (st) {
            if (lastStatus) lastStatus.t3Typography = st;
            else lastStatus = { t3Typography: st };
            renderDashboardOverlay();
            showOverlayToast(st.restartRequired ? '界面字体已保存，请重启 T3 Code 生效' : (st.liveSynced ? '界面字体已保存并实时生效' : '界面字体已保存'));
          }
        } catch (err) {
          showOverlayToast(err?.message || '保存界面字体失败');
        }
        return;
      }
      if (action === 'sync-antigravity-rules' || action === 'force-sync-antigravity-rules') {
        const force = action === 'force-sync-antigravity-rules';
        try {
          const st = await callRpc('applyAntigravityRules', { force });
          if (st) {
            if (lastStatus) lastStatus.antigravityRules = st;
            else lastStatus = { antigravityRules: st };
            renderDashboardOverlay();
            showOverlayToast(st.lastError ? ('同步异常：' + st.lastError) : `已同步 ${st.syncedCount}/${st.totalCount} 个规则目标`);
          }
        } catch (err) {
          showOverlayToast(err?.message || '同步 Antigravity 规则失败');
        }
        return;
      }
      if (action === 'save-antigravity-rules-content') {
        const input = overlayMount?.contentEl?.querySelector('[data-ag-rule-input="customContent"]');
        const customContent = String(input?.value || '');
        try {
          const st = await callRpc('applyAntigravityRules', { mode: 'custom', customContent });
          if (st) {
            if (lastStatus) lastStatus.antigravityRules = st;
            else lastStatus = { antigravityRules: st };
            await fetchOverlayStatus({ fresh: true });
            renderDashboardOverlay();
            showOverlayToast(st.lastError ? ('同步异常：' + st.lastError) : '自定义规则已保存并同步（新开对话生效）');
          }
        } catch (err) {
          showOverlayToast(err?.message || '保存自定义规则失败');
        }
        return;
      }
      if (action === 'reset-antigravity-rules') {
        try {
          const st = await callRpc('resetAntigravityRules', {});
          if (st) {
            if (lastStatus) lastStatus.antigravityRules = st;
            else lastStatus = { antigravityRules: st };
            await fetchOverlayStatus({ fresh: true });
            renderDashboardOverlay();
            showOverlayToast(st.lastError ? ('恢复异常：' + st.lastError) : '已恢复内置极简版规则');
          }
        } catch (err) {
          showOverlayToast(err?.message || '恢复内置规则失败');
        }
        return;
      }
      if (action === 'save-codex-prewarm-config') {
        const card = overlayMount?.contentEl?.querySelector('[data-pt-codex-prewarm-card]');
        if (!card) return;
        const workStart = String(card.querySelector('[data-codex-prewarm-input="workStart"]')?.value || '10:00').trim();
        const workEnd = String(card.querySelector('[data-codex-prewarm-input="workEnd"]')?.value || '20:00').trim();
        const burnDurationMinutes = Number(card.querySelector('[data-codex-prewarm-input="burnDurationMinutes"]')?.value || 120);
        const bufferMinutes = Number(card.querySelector('[data-codex-prewarm-input="bufferMinutes"]')?.value || 5);
        const accountId = String(card.querySelector('[data-codex-prewarm-input="accountId"]')?.value || 'codex').trim();
        const minWeeklyRemainingPercent = Number(card.querySelector('[data-codex-prewarm-input="minWeeklyRemainingPercent"]')?.value ?? 10);
        const weekdays = [...card.querySelectorAll('[data-codex-prewarm-weekday]:checked')].map(el => Number(el.getAttribute('data-codex-prewarm-weekday'))).filter(Number.isInteger);
        if (!weekdays.length) {
          showOverlayToast('请至少选择一个生效工作日');
          return;
        }
        try {
          const st = await callRpc('applyCodexPrewarm', {
            workStart,
            workEnd,
            burnDurationMinutes,
            bufferMinutes,
            accountId,
            minWeeklyRemainingPercent,
            weekdays
          });
          if (st) {
            if (lastStatus) lastStatus.codexPrewarm = st;
            else lastStatus = { codexPrewarm: st };
            await fetchOverlayStatus({ fresh: true });
            renderDashboardOverlay();
            showOverlayToast(`已保存预热参数 · 锚点 ${(st.anchors || []).join(' / ')}`);
          }
        } catch (err) {
          showOverlayToast(err?.message || '保存 Codex 预热参数失败');
        }
        return;
      }
      if (action === 'trigger-codex-prewarm') {
        actionEl.disabled = true;
        showOverlayToast('正在以极简 Token 触发 Codex 5h 预热...');
        try {
          const res = await callRpc('triggerCodexPrewarm', { force: true });
          if (res?.status) {
            if (lastStatus) lastStatus.codexPrewarm = res.status;
            else lastStatus = { codexPrewarm: res.status };
          }
          await fetchOverlayStatus({ fresh: true });
          renderDashboardOverlay();
          if (res?.ok && res?.triggered) {
            const tok = res.tokens?.totalTokens || 0;
            showOverlayToast(`预热成功（消耗 ${tok} tokens）`);
          } else if (res?.skipped) {
            showOverlayToast(res.reasonLabel || '已跳过本次预热');
          } else {
            showOverlayToast(res?.error || 'Codex 预热失败');
          }
        } catch (err) {
          showOverlayToast(err?.message || 'Codex 预热执行失败');
        } finally {
          renderDashboardOverlay();
        }
        return;
      }
      if (action === 'refresh') {
        actionEl.classList?.add('busy');
        fetchOverlayStatus();
        refreshDashboard({ force: true });
        return;
      }
      if (action === 'toggle-hide-email') {
        dashState.hideEmail = !dashState.hideEmail;
        renderDashboardOverlay();
        return;
      }
    }
    const driverEl = target.closest?.('[data-pt-quota-driver]');
    if (driverEl) {
      dashState.quotaDriver = driverEl.getAttribute('data-pt-quota-driver') || 'all';
      renderDashboardOverlay();
      return;
    }
    const qViewEl = target.closest?.('[data-pt-quota-view]');
    if (qViewEl) {
      dashState.quotaView = qViewEl.getAttribute('data-pt-quota-view') || 'cards';
      renderDashboardOverlay();
      return;
    }
    const inspectEl = target.closest?.('[data-pt-inspect-account]');
    if (inspectEl) {
      dashState.account = inspectEl.getAttribute('data-pt-inspect-account') || 'all';
      dashState.tab = 'overview';
      dashState.page = 1;
      refreshDashboard();
      return;
    }
    const modelSortEl = target.closest?.('[data-pt-model-sort]');
    if (modelSortEl) {
      const key = modelSortEl.getAttribute('data-pt-model-sort');
      const prev = dashState.modelSort || 'totalTokens';
      dashState.modelSortDir = prev === key ? -(dashState.modelSortDir || -1) : (key === 'modelId' ? 1 : -1);
      dashState.modelSort = key;
      renderDashboardOverlay();
      return;
    }
    const modelReqEl = target.closest?.('[data-pt-model-requests]');
    if (modelReqEl) {
      Object.assign(dashState, {
        model: modelReqEl.getAttribute('data-pt-model-requests') || 'all',
        driver: 'all',
        sourceGroup: 'all',
        errorCode: 'all',
        status: 'all',
        onlyAnomalies: false,
        onlyModelMismatch: false,
        day: '',
        session: '',
        detailId: '',
        requestId: '',
        page: 1,
        tab: 'requests'
      });
      refreshDashboard();
      return;
    }
    const settingsTabEl = target.closest?.('[data-pt-settings-tab]');
    if (settingsTabEl) {
      dashState.settingsSection = syncSettingsTabsDom(overlayMount?.contentEl, settingsTabEl.getAttribute('data-pt-settings-tab'));
      try { localStorage.setItem('t3tools.settingsSection', dashState.settingsSection); } catch {}
      return;
    }
    const tabEl = target.closest?.('[data-pt-tab]');
    if (tabEl) {
      closePtPopMenu();
      dashState.tab = tabEl.getAttribute('data-pt-tab');
      if (dashState.tab === 'settings') fetchOverlayStatus({ fresh: true });
      renderDashboardOverlay({ resetScroll: true });
      return;
    }
    const hmEl = target.closest?.('[data-pt-heatmap]');
    if (hmEl) {
      dashState.heatmapMetric = normalizeHeatmapMetric(hmEl.getAttribute('data-pt-heatmap'));
      try { localStorage.setItem('t3tools.heatmapMetric', dashState.heatmapMetric); } catch {}
      renderDashboardOverlay();
      return;
    }
    const pageEl = target.closest?.('[data-pt-page]');
    if (pageEl && !pageEl.disabled) {
      dashState.page = Number(pageEl.getAttribute('data-pt-page')) || 1;
      refreshDashboard({ partialRequestsOnly: true });
    }
  }

  async function onDashboardChange(e) {
    const target = e.target;
    if (target?.dataset?.bridgeServer) {
      const key = target.dataset.bridgeServer;
      if (key === 'enabled' || key === 'bindMode') {
        const value = key === 'enabled' ? Boolean(target.checked) : target.value;
        try {
          const updated = await callRpc('updateSettings', { remoteBridge: { server: { [key]: value } } });
          remoteBridgeUi.serverDirty = false;
          if (updated) {
            settingsRevision++;
            lastSettings = updated;
            if (lastLive) lastLive.settings = updated;
            if (lastStatus) lastStatus.settings = updated;
          }
          await fetchOverlayStatus({ fresh: false });
          renderDashboardOverlay();
          showOverlayToast(key === 'enabled' ? (value ? '已开启本机只读共享' : '已关闭本机只读共享') : '监听方式已更新');
        } catch (err) {
          showOverlayToast(formatRemoteBridgeErrorMessage(err?.message));
          renderDashboardOverlay();
        }
      }
      return;
    }
    if (target?.dataset?.bridgePeerToggle || target?.dataset?.bridgeDiscover) {
      const discover = target.dataset.bridgeDiscover;
      const peerId = discover || target.dataset.bridgePeerToggle;
      const enabled = Boolean(target.checked);
      try {
        await callRpc('toggleRemoteBridgePeer', discover ? { peerId, autoDiscover: enabled } : { peerId, enabled });
        await fetchOverlayStatus({ fresh: false });
        renderDashboardOverlay();
        pollLive({ force: true });
        showOverlayToast(discover ? (enabled ? '已开启自动发现' : '已切换为固定地址') : enabled ? '已启用远端节点' : '已停用远端节点');
      } catch (err) {
        showOverlayToast(formatRemoteBridgeErrorMessage(err?.message));
        renderDashboardOverlay();
      }
      return;
    }
    if (target?.dataset?.bridgeLoopback) {
      remoteBridgeUi.allowLoopbackTunnel = Boolean(target.checked);
      return;
    }
    if (target?.dataset?.t3TypoSetting) {
      const key = target.dataset.t3TypoSetting;
      const payload = key === 'disableFontSmoothing'
        ? { fontSmoothing: !Boolean(target.checked) }
        : { [key]: Number(target.value) };
      try {
        const st = await callRpc('applyT3Typography', payload);
        if (st) {
          if (lastStatus) lastStatus.t3Typography = st;
          else lastStatus = { t3Typography: st };
          renderDashboardOverlay();
          showOverlayToast(st.restartRequired ? '字体设置已保存，请重启 T3 Code 生效' : (st.liveSynced ? '字体设置已保存并实时生效' : '字体设置已保存'));
        }
      } catch (err) {
        showOverlayToast(err?.message || '保存字体设置失败');
        renderDashboardOverlay();
      }
      return;
    }
    if (target?.dataset?.agRuleSetting) {
      const key = target.dataset.agRuleSetting;
      const value = Boolean(target.checked);
      try {
        const st = await callRpc('applyAntigravityRules', { [key]: value });
        if (st) {
          if (lastStatus) lastStatus.antigravityRules = st;
          else lastStatus = { antigravityRules: st };
        }
        await fetchOverlayStatus({ fresh: true });
        renderDashboardOverlay();
        const ar = lastStatus?.antigravityRules || st;
        if (ar?.lastError) {
          showOverlayToast('应用失败：' + ar.lastError);
        } else if (key === 'enabled') {
          showOverlayToast(value ? `已启用并同步 ${ar?.syncedCount || 0}/${ar?.totalCount || 0} 个目标（新开对话生效）` : '已关闭并无损还原托管规则');
        } else {
          showOverlayToast(value ? '已开启原生 ~/.gemini 目录同步' : '已关闭并还原原生 ~/.gemini 规则');
        }
      } catch (err) {
        showOverlayToast(err?.message || '保存 Antigravity 规则设置失败');
        renderDashboardOverlay();
      }
      return;
    }
    if (target?.dataset?.codexPrewarmSetting) {
      const key = target.dataset.codexPrewarmSetting;
      const value = Boolean(target.checked);
      try {
        const st = await callRpc('applyCodexPrewarm', { [key]: value });
        if (st) {
          if (lastStatus) lastStatus.codexPrewarm = st;
          else lastStatus = { codexPrewarm: st };
        }
        await fetchOverlayStatus({ fresh: true });
        renderDashboardOverlay();
        if (key === 'enabled') {
          showOverlayToast(value ? `已开启 Codex 5h 自动预热（锚点 ${(st?.anchors || []).join(' / ')}）` : '已关闭 Codex 5h 自动预热');
        } else {
          showOverlayToast(value ? '已开启重置后空闲自动补开' : '已关闭重置后空闲自动补开');
        }
      } catch (err) {
        showOverlayToast(err?.message || '保存 Codex 预热设置失败');
        renderDashboardOverlay();
      }
      return;
    }
    if (target?.dataset?.privacySetting) {
      const key = target.dataset.privacySetting;
      const value = Boolean(target.checked);
      try {
        const updated = await callRpc('updateSettings', { privacyGuard: { [key]: value } });
        if (updated) {
          settingsRevision++;
          lastSettings = updated;
          if (lastLive) lastLive.settings = updated;
          if (lastStatus) lastStatus.settings = updated;
        }
        await fetchOverlayStatus({ fresh: true });
        renderDashboardOverlay();
        const pg = lastStatus?.privacyGuard;
        if (pg?.applying) {
          showOverlayToast('设置已保存，正在后台应用隐私规则...');
          setTimeout(() => { fetchOverlayStatus({ fresh: true }).then(() => renderDashboardOverlay()).catch(() => {}); }, 1500);
        } else if (pg?.lastError) {
          showOverlayToast('保存失败：' + pg.lastError);
        } else if (key === 'blockTelemetryAndTracing' && value && pg?.restartRequired) {
          showOverlayToast('隐私规则已写入，请重启 T3 Code 使后端继承新环境');
        } else {
          showOverlayToast('隐私防护设置已生效');
        }
      } catch (err) {
        showOverlayToast(err?.message || '保存失败');
      }
      return;
    }
    if (target?.dataset?.syncSetting) {
      const key = target.dataset.syncSetting;
      const value = target.type === 'checkbox' ? Boolean(target.checked) : target.value.trim();
      const patch = { [key]: value };
      if (key === 'enabled' && value) {
        const dirInput = overlayMount?.contentEl?.querySelector('[data-pt-multi-sync-card] [data-sync-setting="syncDir"]');
        if (dirInput && dirInput.value.trim()) patch.syncDir = dirInput.value.trim();
      }
      try {
        const updated = await callRpc('updateSettings', { multiMachineSync: patch });
        if (updated) {
          settingsRevision++;
          lastSettings = updated;
          if (lastLive) lastLive.settings = updated;
          if (lastStatus) lastStatus.settings = updated;
        }
        await fetchOverlayStatus({ fresh: false });
        renderDashboardOverlay();
        refreshDashboard();
        pollLive({ force: true });
        showOverlayToast('设置已保存');
      } catch (err) {
        showOverlayToast(err?.message || '保存失败');
      }
      return;
    }
    if (target?.dataset?.appUpdateSetting) {
      const key = target.dataset.appUpdateSetting;
      const value = key === 'checkIntervalMinutes' ? Number(target.value) : Boolean(target.checked);
      try {
        const updated = await callRpc('updateSettings', { appUpdates: { [key]: value } });
        if (updated) {
          settingsRevision++;
          lastSettings = updated;
          if (lastLive) lastLive.settings = updated;
          if (lastStatus) lastStatus.settings = updated;
          renderDashboardOverlay();
          fetchOverlayStatus({ fresh: false });
        }
        showOverlayToast('设置已保存');
      } catch (err) {
        showOverlayToast(err?.message || '保存失败');
      }
      return;
    }
    if (target?.dataset?.alertSetting) {
      const key = target.dataset.alertSetting;
      const value = target.type === 'number'
        ? target.valueAsNumber * (key.endsWith('Ms') ? 1000 : 1)
        : key === 'mode'
          ? target.value
          : Boolean(target.checked);
      try {
        const updated = await callRpc('updateSettings', { alertConfig: { [key]: value } });
        if (updated) {
          settingsRevision++;
          lastSettings = updated;
          if (lastLive) lastLive.settings = updated;
          if (lastStatus) lastStatus.settings = updated;
          if (key === 'enabled' || key === 'mode' || target.type === 'number') {
            renderDashboardOverlay();
          }
        }
        showOverlayToast('设置已保存');
      } catch (err) {
        showOverlayToast(err?.message || '保存失败');
      }
      return;
    }
    const settingEl = target.closest?.('[data-pt-setting]');
    if (settingEl) {
      const key = settingEl.getAttribute('data-pt-setting');
      const val = settingEl.type === 'checkbox' ? Boolean(settingEl.checked) : settingEl.value;
      try {
        const updated = await callRpc('updateSettings', { [key]: val });
        if (updated) {
          settingsRevision++;
          lastSettings = updated;
          if (typeof updated.closeT3ToTray === 'boolean') closeGuardEnabled = updated.closeT3ToTray;
          if (lastLive) lastLive.settings = updated;
          if (lastStatus) lastStatus.settings = updated;
          renderLiveWidgets();
          if (key === 'showOverviewCard' || key === 'highlightSidebarStatus') renderDashboardOverlay();
          if (key === 'sidebarUsageRange') pollLive({ force: true });
        }
        showOverlayToast('设置已保存');
      } catch (err) {
        showOverlayToast(err?.message || '保存失败');
      }
      return;
    }
    const sortEl = target.closest?.('[data-pt-quota-sort]');
    if (sortEl) {
      dashState.quotaSort = sortEl.value || 'remaining';
      renderDashboardOverlay();
      return;
    }
    const el = target.closest?.('[data-pt-filter]');
    if (!el) return;
    const key = el.getAttribute('data-pt-filter');
    if (key === 'session') return;
    if (key === 'onlyAnomalies' || key === 'onlyModelMismatch' || key === 'includeRetried' || key === 'errorOnlyToday') dashState[key] = Boolean(el.checked);
    else dashState[key] = el.value;
    dashState.page = 1;
    // Keep account selectors in header & filter bar synced; partial update only for table-local filters
    const partial = dashState.tab === 'requests' && (key === 'model' || key === 'status' || key === 'errorCode' || key === 'onlyAnomalies' || key === 'onlyModelMismatch');
    refreshDashboard({ partialRequestsOnly: partial });
  }

  let searchTimer = null;
  function updateEmbeddedBridgePreviewDom() {
    const slot = overlayMount?.contentEl?.querySelector('[data-pt-remote-bridge-card] [data-bridge-preview-slot]');
    if (!slot) return;
    if (remoteBridgeUi.parsedPreview) {
      const p = remoteBridgeUi.parsedPreview;
      slot.innerHTML = `<div style="margin-top:6px;padding:7px 9px;border-radius:8px;background:var(--pt-surface,rgba(255,255,255,.03));border:1px solid var(--pt-border,rgba(255,255,255,.08));font-size:11.5px;display:flex;flex-direction:column;gap:2px;"><div><strong>离线解析结果：</strong>${esc(p.label || '未命名电脑')}</div><div class="pt-muted pt-mono" style="font-size:11px;">环境 ${esc(p.environmentId)} · 地址 ${esc(p.url)}</div></div>`;
    } else if (remoteBridgeUi.previewError) {
      slot.innerHTML = `<div class="pt-text-danger" style="font-size:11px;margin-top:4px;">${esc(remoteBridgeUi.previewError)}</div>`;
    } else {
      slot.innerHTML = '';
    }
  }
  function onDashboardInput(e) {
    const bridgeSrvInput = e.target.closest?.('[data-bridge-server]');
    if (bridgeSrvInput && ['port', 'bindHost', 'advertiseUrl', 'machineLabel'].includes(bridgeSrvInput.dataset?.bridgeServer)) {
      remoteBridgeUi.serverDirty = true;
      const resetBtn = overlayMount?.contentEl?.querySelector('[data-bridge-reset-btn]');
      if (resetBtn) resetBtn.style.display = '';
      return;
    }
    const el = e.target.closest?.('[data-pt-filter="session"]');
    if (!el) return;
    dashState.session = el.value;
    dashState.page = 1;
    // Immediately invalidate any in-flight full refresh so it cannot replace the active search input during debounce (fixes P2 #20)
    dashRequestSeq++;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => refreshDashboard({ partialRequestsOnly: true }), 250);
  }

  let inFlightPolls = 0;
  let liveRequestSeq = 0;

  function syncActiveThread({ triggerPoll = true } = {}) {
    if (disposed) return false;
    const nextHref = String(location.href || '');
    const nextTarget = detectActiveTarget();
    const nextKey = targetKey(nextTarget);
    const prevKey = targetKey(activeTarget);
    const hrefChanged = nextHref !== lastRouteHref;
    const targetChanged = nextKey !== prevKey;
    if (!hrefChanged && !targetChanged) return false;
    lastRouteHref = nextHref;
    activeTarget = nextTarget;
    activeThreadId = nextTarget.threadId;
    if (targetChanged) {
      // Immediately drop stale snapshot so old TPS/TTFT/cache/context never leak across threads or machines
      if (lastLiveTargetKey !== nextKey) {
        lastLive = null;
        lastLiveThreadId = '';
        lastLiveTargetKey = '';
      }
      renderLiveWidgets();
      if (triggerPoll) {
        pollLive({ force: true });
      }
    }
    return targetChanged;
  }

  async function pollLive({ force = false } = {}) {
    if (disposed) return;
    if (!force && inFlightPolls > 0) return;
    const reqSeq = ++liveRequestSeq;
    const settingsAtStart = settingsRevision;
    const alertMutAtStart = alertMutationSeq;
    inFlightPolls++;
    try {
      ensureMounts();
      const target = detectActiveTarget();
      const reqKey = targetKey(target);
      activeTarget = target;
      activeThreadId = target.threadId;
      lastRouteHref = String(location.href || '');
      const live = await callRpc('getLive', { threadId: target.threadId, environmentId: target.environmentId });
      // Discard delayed responses if a newer request was issued
      if (disposed || reqSeq !== liveRequestSeq) return;
      // If user navigated to another thread/environment while this request was in flight, immediately refetch
      if (targetKey(detectActiveTarget()) !== reqKey) {
        syncActiveThread({ triggerPoll: true });
        return;
      }
      if (live?.settings && settingsAtStart === settingsRevision) {
        if (!lastSettings && typeof live.settings.overviewCollapsed === 'boolean') {
          overviewCollapsed = live.settings.overviewCollapsed;
        }
        lastSettings = live.settings;
        if (typeof live.settings.closeT3ToTray === 'boolean') {
          closeGuardEnabled = live.settings.closeT3ToTray;
        }
      }
      if (typeof live?.t3WindowControl?.trayReady === 'boolean') {
        closeGuardTrayReady = live.t3WindowControl.trayReady;
      }
      const prevAlerts = lastLive?.globalAlerts;
      const nextAlerts = alertMutAtStart === alertMutationSeq ? live?.globalAlerts : null;
      const alertsChanged = Boolean(
        nextAlerts && (
          prevAlerts?.unreadCount !== nextAlerts.unreadCount ||
          prevAlerts?.unreadRecoveredCount !== nextAlerts.unreadRecoveredCount ||
          prevAlerts?.unreadIncidents !== nextAlerts.unreadIncidents
        )
      );
      if (nextAlerts) applyAlertCounts(nextAlerts);
      else if (live && lastLive?.globalAlerts) live.globalAlerts = lastLive.globalAlerts;
      if (dashboardOpen && alertsChanged) {
        if (dashState.tab === 'models') refreshDashboard();
        else if (!isBridgeSettingsProtected()) renderDashboardOverlay();
      }
      if (live?.todayUsage) lastTodayUsage = live.todayUsage;
      if (live?.sidebarUsage) lastSidebarUsage = live.sidebarUsage;
      if (live?.runtimeUpdates) lastRuntimeUpdates = live.runtimeUpdates;
      if (live?.sidebarThreadStatuses) lastSidebarThreadStatuses = live.sidebarThreadStatuses;
      if (live?.appUpdate && !manualAppUpdateCheckInFlight) {
        const prevUpd = lastAppUpdate;
        const nextUpd = live.appUpdate;
        const updChanged = !prevUpd ||
          prevUpd.status !== nextUpd.status ||
          prevUpd.hasUpdate !== nextUpd.hasUpdate ||
          prevUpd.latestVersion !== nextUpd.latestVersion ||
          prevUpd.progressPercent !== nextUpd.progressPercent ||
          prevUpd.checkedAtMs !== nextUpd.checkedAtMs ||
          prevUpd.isSkipped !== nextUpd.isSkipped ||
          prevUpd.lastError !== nextUpd.lastError;
        lastAppUpdate = nextUpd;
        if (lastStatus) lastStatus = { ...lastStatus, appUpdate: nextUpd };
        syncAppUpdatePoll(nextUpd);
        if (dashboardOpen && updChanged && !isBridgeSettingsProtected()) renderDashboardOverlay();
      }
      lastLive = live;
      lastLiveTargetKey = reqKey;
      lastLiveThreadId = (!live?.thread?.unresolved && live?.thread?.threadId) ? String(live.thread.threadId) : '';
      renderLiveWidgets();
    } catch {
      if (disposed || reqSeq !== liveRequestSeq) return;
      renderSidebarWidget();
      const nowTarget = detectActiveTarget();
      const nowKey = targetKey(nowTarget);
      if (nowKey !== targetKey(activeTarget)) {
        syncActiveThread({ triggerPoll: true });
        return;
      }
      // Clear stale snapshot on daemon disconnect/timeout or when switching to a target that fails to load
      if (transportState === 'disconnected' || lastLiveTargetKey !== nowKey) {
        lastLive = null;
        lastLiveThreadId = '';
        lastLiveTargetKey = '';
        renderLiveWidgets();
      }
    } finally {
      inFlightPolls = Math.max(0, inFlightPolls - 1);
    }
  }

  const domObserver = new MutationObserver(mutations => {
    if (disposed) return;
    if (Array.isArray(mutations) && mutations.length > 0) {
      const hasForeignMutation = mutations.some(m => {
        const nodes = [...(m.addedNodes || []), ...(m.removedNodes || [])];
        if (!nodes.length) return true;
        return nodes.some(n => !n?.getAttribute || n.getAttribute('data-t3tools') !== '1');
      });
      if (!hasForeignMutation) return;
    }
    syncActiveThread({ triggerPoll: true });
    ensureMounts();
    syncSidebarThreadHighlights();
    scheduleOverviewLayout({ withDelayedRecheck: true });
  });
  domObserver.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['hidden', 'data-state', 'aria-expanded', 'aria-hidden', 'aria-current', 'open']
  });

  const onViewportResize = () => {
    if (!disposed) {
      scheduleOverviewLayout();
      if (composerPopoverKind) positionSessionStatsPopover({ force: true });
    }
  };
  const onTransitionEnd = () => {
    if (!disposed) scheduleOverviewLayout();
  };
  const onKeyDown = e => {
    if (e.key === 'Escape' && confirmModal) {
      e.preventDefault();
      closeConfirmModal(false);
      return;
    }
    if (e.key === 'Escape' && bridgeModal) {
      e.preventDefault();
      closeBridgePairingModal('');
      return;
    }
    if (e.key === 'Escape' && composerPopoverKind) {
      e.preventDefault();
      closeSessionStatsPopover({ restoreFocus: true });
      return;
    }
    if (e.key === 'Escape' && dashboardOpen) {
      if (closePtPopMenu()) { e.preventDefault(); return; }
      const back = overlayMount?.contentEl.querySelector('[data-pt-led-back]');
      if (back) { e.preventDefault(); back.click(); return; }
      dashboardOpen = false;
      renderDashboardOverlay();
    }
  };
  const onRouteChange = () => {
    if (disposed) return;
    if (!syncActiveThread({ triggerPoll: true })) {
      syncSidebarThreadHighlights();
      pollLive({ force: true });
    }
  };
  const onClickNavHint = () => {
    if (disposed) return;
    Promise.resolve().then(() => {
      if (!disposed) {
        syncActiveThread({ triggerPoll: true });
        scheduleOverviewLayout({ withDelayedRecheck: true });
      }
    });
  };
  let closeGuardEnabled = false;
  let closeGuardTrayReady = false;
  let closeGuardAllowUntilMs = 0;
  let lastCloseHideRpcMs = 0;

  const onCloseGuardKeyDown = e => {
    if (disposed || transport !== 'cdp') return;
    const key = String(e?.key || '').toLowerCase();
    const isReloadHotkey = key === 'f5' || ((e?.ctrlKey || e?.metaKey) && !e?.altKey && key === 'r');
    if (isReloadHotkey) {
      closeGuardAllowUntilMs = Math.max(closeGuardAllowUntilMs, Date.now() + 1800);
    }
  };
  const onBeforeUnload = e => {
    if (disposed || transport !== 'cdp') return;
    if (!closeGuardEnabled || !closeGuardTrayReady) return;
    if (Date.now() < closeGuardAllowUntilMs) return;
    if (transportState === 'disconnected') return;
    e.preventDefault();
    e.returnValue = '';
    const now = Date.now();
    if (now - lastCloseHideRpcMs >= 450) {
      lastCloseHideRpcMs = now;
      callRpc('hideT3Window', { reason: 'close-intercepted' }).catch(() => {});
    }
  };
  window.addEventListener('resize', onViewportResize);
  window.addEventListener('transitionend', onTransitionEnd, true);
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keydown', onCloseGuardKeyDown, true);
  window.addEventListener('beforeunload', onBeforeUnload);
  window.addEventListener('hashchange', onRouteChange);
  window.addEventListener('popstate', onRouteChange);
  window.addEventListener('focus', onRouteChange);
  window.addEventListener('click', onClickNavHint, true);

  ensureMounts();
  pollLive({ force: true });
  let pollTimer;
  function schedulePoll() {
    if (disposed) return;
    pollTimer = setTimeout(async () => {
      await pollLive();
      schedulePoll();
    }, (lastSettings || lastLive?.settings)?.pollIntervalMs || 2500);
  }
  schedulePoll();

  globalThis.__t3Tools = {
    version: VERSION,
    bootId: BOOT_ID,
    healthy: true,
    setCloseGuardState(next = {}) {
      if (typeof next?.enabled === 'boolean') closeGuardEnabled = next.enabled;
      if (typeof next?.trayReady === 'boolean') closeGuardTrayReady = next.trayReady;
      return { enabled: closeGuardEnabled, trayReady: closeGuardTrayReady };
    },
    allowCloseOnce(durationMs = 10000) {
      const ms = Math.max(500, Math.min(60000, Math.trunc(Number(durationMs) || 10000)));
      closeGuardAllowUntilMs = Math.max(closeGuardAllowUntilMs, Date.now() + ms);
      return closeGuardAllowUntilMs;
    },
    openDashboard() {
      openStatsPanel();
    },
    diagnoseAnchors() {
      const report = {};
      for (const key of Object.keys(selectors.anchors || {})) {
        report[key] = Boolean(findAnchor(key));
      }
      const t = detectActiveTarget();
      return {
        threadId: t.threadId,
        environmentId: t.environmentId,
        lastLiveThreadId,
        lastLiveTargetKey,
        anchors: report,
        overviewLayout: { ...lastLayoutDebug }
      };
    },
    dispose() {
      disposed = true;
      for (const controller of httpRequests) controller.abort();
      dashboardOpen = false;
      dashRequestSeq++;
      liveRequestSeq++;
      bridgeParseSeq++;
      lastLive = null;
      lastLiveThreadId = '';
      lastLiveTargetKey = '';
      closeBridgePairingModal('');
      closeConfirmModal(false);
      closeSessionStatsPopover({ skipRender: true });
      closePtPopMenu();
      clearTimeout(pollTimer);
      clearTimeout(appUpdatePollTimer);
      appUpdatePollTimer = null;
      clearTimeout(searchTimer);
      clearTimeout(bridgeParseTimer);
      bridgeParseTimer = null;
      clearTimeout(overlayToastTimer);
      clearTimeout(layoutRecheckTimer);
      layoutRecheckTimer = null;
      if (layoutRafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(layoutRafId);
      }
      layoutRafId = 0;
      try { layoutResizeObserver?.disconnect(); } catch {}
      layoutResizeObserver = null;
      observedLayoutEls.clear();
      for (const entry of pendingRpc.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error('实例已重载'));
      }
      pendingRpc.clear();
      domObserver.disconnect();
      window.removeEventListener('resize', onViewportResize);
      window.removeEventListener('transitionend', onTransitionEnd, true);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keydown', onCloseGuardKeyDown, true);
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('hashchange', onRouteChange);
      window.removeEventListener('popstate', onRouteChange);
      window.removeEventListener('focus', onRouteChange);
      window.removeEventListener('click', onClickNavHint, true);
      destroyMount(composerMount);
      destroyMount(overviewMount);
      destroyMount(sidebarMount);
      destroyMount(overlayMount);
      composerMount = overviewMount = sidebarMount = overlayMount = null;
      lastTodayUsage = null;
      lastSidebarUsage = null;
      lastRuntimeUpdates = null;
      lastAppUpdate = null;
      lastSidebarThreadStatuses = null;
      seenSidebarCompletedAt.clear();
      clearSidebarThreadHighlights();
      themeSync.dispose();
      if (globalThis.__t3Tools) globalThis.__t3Tools.healthy = false;
    }
  };
})(__T3TOOLS_CONFIG__);
