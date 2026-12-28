import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const uiDir = dirname(fileURLToPath(import.meta.url));
let cachedSettingsRendererSrc = '';
let cachedSettingsRendererFn = null;

function renderInitialStandaloneSettingsHtml(sharedViewsSrc, { version = '0.1.0', theme = 'dark' } = {}) {
  if (cachedSettingsRendererSrc !== sharedViewsSrc || typeof cachedSettingsRendererFn !== 'function') {
    const sandbox = {};
    runInNewContext(`${sharedViewsSrc}\nthis.__renderSettingsViewHtml = renderSettingsViewHtml;`, sandbox);
    cachedSettingsRendererSrc = sharedViewsSrc;
    cachedSettingsRendererFn = sandbox.__renderSettingsViewHtml;
  }
  return cachedSettingsRendererFn(null, { theme }, {
    embedded: false,
    version,
    section: 'general',
    theme
  });
}

function escapeHtml(val) {
  return String(val ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safeJsonForHtmlScript(obj) {
  return JSON.stringify(obj)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

function extractSharedCss(sharedViewsSrc) {
  const m = sharedViewsSrc.match(/const PT_SHARED_CSS = `([\s\S]*?)`;/);
  return m ? m[1] : '';
}

/**
 * Magpie-style Multi-View Desktop & Web UI:
 * - Left grouped sidebar (Insights / Footer Settings + live T3 Code attach pill)
 * - Clean top bar with contextual controls per view (never crams everything onto one screen)
 * - 5 dedicated views: 用量概览 (overview), 账号额度 (quotas), 模型分析 (models), 请求明细 (requests), 设置 (settings)
 * - Shares 100% of PT_SHARED_CSS, theme-sync tokens, and shared-views renderers.
 */
export function buildFallbackHtml({ version = '0.1.0', apiBase = '', authToken = '', theme = 'dark' } = {}) {
  const themeSyncSrc = readFileSync(join(uiDir, 'theme-sync.js'), 'utf8');
  const sharedViewsSrc = readFileSync(join(uiDir, 'shared-views.js'), 'utf8');
  const sharedCss = extractSharedCss(sharedViewsSrc);
  const safeVersion = escapeHtml(version);
  const initialTheme = theme === 'light' ? 'light' : 'dark';
  const initialSettingsHtml = renderInitialStandaloneSettingsHtml(sharedViewsSrc, { version, theme: initialTheme });
  const bootConfig = safeJsonForHtmlScript({ apiBase, authToken, version, theme: initialTheme });

  return `<!doctype html>
<html lang="zh-CN" class="${initialTheme}" data-theme="${initialTheme}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="${initialTheme === 'light' ? 'light dark' : 'dark light'}" />
  <title>T3Tools v${safeVersion}</title>
  <style>
    :root, html[data-theme="dark"] {
      color-scheme: dark;
      --pt-bg: #0b0c0f;
      --pt-card: #14161b;
      --pt-surface: #1b1e25;
      --pt-fg: #f3f4f6;
      --pt-muted: #9ca3af;
      --pt-border: rgba(255, 255, 255, 0.10);
      --pt-accent: #6366f1;
      --pt-accent-fg: #ffffff;
      --pt-success: #22c55e;
      --pt-warning: #f59e0b;
      --pt-danger: #ef4444;
      --pt-chart-1: #6366f1;
      --pt-chart-2: #22c55e;
      --pt-chart-3: #f59e0b;
      --pt-chart-4: #06b6d4;
      --pt-chart-5: #ec4899;
      --pt-chart-6: #a855f7;
      --pt-radius: 10px;
      --pt-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
    }
    html[data-theme="light"] {
      color-scheme: light;
      --pt-bg: #ffffff;
      --pt-card: #f8fafc;
      --pt-surface: #f1f5f9;
      --pt-fg: #111827;
      --pt-muted: #64748b;
      --pt-border: rgba(15, 23, 42, 0.12);
      --pt-accent: #4f46e5;
      --pt-accent-fg: #ffffff;
      --pt-success: #16a34a;
      --pt-warning: #d97706;
      --pt-danger: #dc2626;
      --pt-chart-1: #4f46e5;
      --pt-chart-2: #16a34a;
      --pt-chart-3: #d97706;
      --pt-chart-4: #0891b2;
      --pt-chart-5: #db2777;
      --pt-chart-6: #9333ea;
      --pt-radius: 10px;
      --pt-shadow: 0 10px 28px rgba(15, 23, 42, 0.14);
    }
    html, body {
      margin: 0;
      padding: 0;
      height: 100%;
      overflow: hidden;
      background: var(--pt-bg, #0b0c0f);
      color: var(--pt-fg, #f3f4f6);
      font-family: var(--pt-font-sans, "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif);
      -webkit-font-smoothing: antialiased;
    }

    .pt-desktop-only { display: none !important; }
    body[data-desktop="true"] .pt-desktop-only { display: inline-flex !important; }
    .pt-desktop-only-row { display: none !important; }
    body[data-desktop="true"] .pt-desktop-only-row { display: flex !important; }

    /* App self-update banner & settings progress */
    .side-ver-dot {
      display: none;
      width: 7px;
      height: 7px;
      border-radius: 999px;
      background: var(--pt-accent, #6366f1);
      box-shadow: 0 0 0 3px color-mix(in srgb, var(--pt-accent, #6366f1) 24%, transparent);
      margin-left: 2px;
      flex: none;
    }
    .side-ver-dot.visible { display: inline-block; }
    .pt-update-banner {
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 8px 18px;
      background: color-mix(in srgb, var(--pt-accent, #6366f1) 12%, var(--pt-card, #14161b));
      border-bottom: 1px solid color-mix(in srgb, var(--pt-accent, #6366f1) 30%, var(--pt-border, rgba(255,255,255,.1)));
      font-size: 12px;
      line-height: 1.4;
      flex: none;
    }
    .pt-update-banner.visible { display: flex; }
    .pt-update-banner-main {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
      flex: 1;
    }
    .pt-update-pill {
      display: inline-flex;
      align-items: center;
      padding: 2px 7px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      background: var(--pt-accent, #6366f1);
      color: var(--pt-accent-fg, #fff);
      flex: none;
    }
    .pt-update-summary {
      color: var(--pt-fg, #f3f4f6);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .pt-update-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex: none;
    }
    .pt-update-progress {
      width: 110px;
      height: 6px;
      border-radius: 999px;
      background: color-mix(in srgb, var(--pt-fg, #fff) 14%, transparent);
      overflow: hidden;
      flex: none;
    }
    .pt-update-progress-fill {
      height: 100%;
      width: 0%;
      border-radius: 999px;
      background: var(--pt-accent, #6366f1);
      transition: width 180ms ease;
    }
    .pt-update-notes {
      margin-top: 8px;
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--pt-surface, #1b1e25);
      border: 1px solid var(--pt-border, rgba(255,255,255,.1));
      color: var(--pt-muted, #9ca3af);
      font-size: 12px;
      line-height: 1.5;
      white-space: pre-wrap;
      max-height: 120px;
      overflow: auto;
    }
    .pt-mode-chip {
      display: inline-flex;
      align-items: center;
      margin-left: 6px;
      padding: 1px 6px;
      border-radius: 999px;
      font-size: 10.5px;
      font-weight: 500;
      background: color-mix(in srgb, var(--pt-fg, #fff) 8%, transparent);
      color: var(--pt-muted, #9ca3af);
    }

    /* Unified in-app confirmation modal */
    .pt-confirm-backdrop {
      position: fixed;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
      background: rgba(0, 0, 0, 0.56);
      backdrop-filter: blur(4px);
      z-index: 99999;
      animation: pt-confirm-fade 120ms ease-out;
    }
    @keyframes pt-confirm-fade {
      from { opacity: 0; }
      to { opacity: 1; }
    }
    .pt-confirm-box {
      width: min(420px, 100%);
      border-radius: 12px;
      background: var(--pt-card, #14161b);
      color: var(--pt-fg, #f3f4f6);
      border: 1px solid var(--pt-border, rgba(255, 255, 255, 0.14));
      box-shadow: var(--pt-shadow, 0 14px 36px rgba(0, 0, 0, 0.5));
      padding: 18px 20px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      animation: pt-confirm-pop 140ms cubic-bezier(0.2, 0.8, 0.2, 1);
    }
    @keyframes pt-confirm-pop {
      from { opacity: 0; transform: translateY(4px) scale(0.98); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    .pt-confirm-title {
      font-size: 14px;
      font-weight: 600;
      line-height: 1.4;
    }
    .pt-confirm-desc {
      font-size: 12px;
      color: var(--pt-muted, #9ca3af);
      line-height: 1.6;
      white-space: pre-line;
    }
    .pt-confirm-actions {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 6px;
    }

    /* Custom subtle scrollbars */
    ::-webkit-scrollbar { width: 7px; height: 7px; }
    ::-webkit-scrollbar-track { background: transparent; }
    ::-webkit-scrollbar-thumb {
      background: color-mix(in srgb, var(--pt-fg, #fff) 16%, transparent);
      border-radius: 999px;
    }
    ::-webkit-scrollbar-thumb:hover {
      background: color-mix(in srgb, var(--pt-fg, #fff) 28%, transparent);
    }

    ${sharedCss}
  </style>
</head>
<body class="pt-root">
  <div class="app-shell" id="app-shell" data-side-collapsed="false">
    <!-- Left Navigation Sidebar (Magpie style) -->
    <aside class="app-side" id="app-side">
      <div class="side-head">
        <span class="side-brand">
          <span class="side-logo">T3</span>
          <span>T3Tools</span>
          <span class="side-ver">v${safeVersion}</span>
          <span class="side-ver-dot" id="side-update-dot" data-pt-action="goto-update-settings" style="cursor:pointer;" title="发现新版本，点击前往设置更新"></span>
        </span>
      </div>

      <nav class="side-scroll" aria-label="主导航">
        <div class="nav-group-label">分析</div>
        <button type="button" class="nav-item active" data-view="overview">
          <svg class="nav-ic" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="6" height="6" rx="1.4"/><rect x="11" y="3" width="6" height="6" rx="1.4"/><rect x="3" y="11" width="6" height="6" rx="1.4"/><rect x="11" y="11" width="6" height="6" rx="1.4"/></svg>
          <span>用量概览</span>
        </button>
        <button type="button" class="nav-item" data-view="quotas">
          <svg class="nav-ic" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="10" r="6.5"/><path d="M10 10V5.5M10 10l3.2 2"/></svg>
          <span>账号额度</span>
          <span class="nav-badge" id="nav-badge-quotas">0</span>
        </button>
        <button type="button" class="nav-item" data-view="models">
          <svg class="nav-ic" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 16V9M8 16V5M12 16v-5M16 16V7"/></svg>
          <span>模型分析</span><span class="nav-badge" id="nav-badge-errors" data-tone="danger" hidden></span>
        </button>
        <button type="button" class="nav-item" data-view="requests">
          <svg class="nav-ic" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5.5h12M4 10h12M4 14.5h8"/></svg>
          <span>请求明细</span>
          <span class="nav-badge" id="nav-badge-anomalies" data-tone="danger" hidden style="display:none"></span>
        </button>
      </nav>

      <div class="side-foot">
        <button type="button" class="nav-item" data-view="settings">
          <svg class="nav-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
          <span>设置</span>
        </button>
        <button type="button" class="side-launch-btn" id="side-t3-launch-btn" data-pt-action="t3-primary" data-mode="launch" title="以吸附模式启动 T3 Code">
          <svg class="side-launch-ic" id="side-t3-launch-ic" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4.25 3.1a.75.75 0 0 1 1.13-.65l7.5 4.9a.75.75 0 0 1 0 1.3l-7.5 4.9A.75.75 0 0 1 4.25 12.9V3.1z"/></svg>
          <span id="side-t3-launch-text">启动 T3 Code</span>
        </button>
        <button type="button" class="side-attach" id="side-attach-pill" data-state="waiting" data-pt-action="goto-settings" title="T3 Code 连接状态">
          <span class="side-attach-dot"></span>
          <span class="side-attach-text" id="side-attach-text">检测 T3 Code...</span>
        </button>
      </div>
    </aside>

    <!-- Main Right Column -->
    <div class="app-main">
      <header class="app-top">
        <div class="top-left">
          <button type="button" class="icon-btn" data-pt-action="toggle-sidebar" title="折叠 / 展开侧边栏">
            <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"><rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2"/><path d="M6 2.75v10.5"/></svg>
          </button>
          <span class="top-title" id="top-view-title">用量概览</span>
          <div class="top-seg" id="top-seg">
            <button type="button" data-view="overview" class="active">概览</button>
            <button type="button" data-view="quotas">额度</button>
            <button type="button" data-view="models">模型</button>
            <button type="button" data-view="requests">明细</button>
            <button type="button" data-view="settings">设置</button>
          </div>
        </div>

        <div class="top-right">
          <span class="top-toast" id="pt-shell-toast"></span>
        </div>
      </header>

      <div class="pt-update-banner" id="pt-app-update-banner" role="status" aria-live="polite">
        <div class="pt-update-banner-main">
          <span class="pt-update-pill" id="pt-update-banner-pill">新版本</span>
          <span class="pt-update-summary" id="pt-update-banner-text">发现 T3Tools 新版本</span>
          <div class="pt-update-progress" id="pt-update-banner-progress" style="display:none;">
            <div class="pt-update-progress-fill" id="pt-update-banner-fill"></div>
          </div>
        </div>
        <div class="pt-update-actions">
          <button type="button" class="pt-btn pt-btn-accent" id="pt-update-banner-install" data-pt-action="install-app-update">立即更新</button>
          <button type="button" class="pt-btn" id="pt-update-banner-notes" data-pt-action="open-release-url">更新说明</button>
          <button type="button" class="pt-btn" id="pt-update-banner-skip" data-pt-action="skip-app-update">跳过</button>
          <button type="button" class="icon-btn" id="pt-update-banner-dismiss" data-pt-action="dismiss-app-update" title="本次暂不提醒" aria-label="本次暂不提醒">×</button>
        </div>
      </div>

      <div class="app-viewport" id="app-viewport">
        <!-- Magpie-style contextual page toolbar for data views (overview / models / requests) -->
        <div class="view-data-head" id="view-data-head"></div>

        <!-- View 1: Usage Overview (KPIs + Quick Quotas + 53-Week Heatmap) -->
        <section class="app-view active" id="view-overview"></section>

        <!-- View 2: All-Accounts Quotas -->
        <section class="app-view" id="view-quotas"></section>

        <!-- View 3: Model Comparison & Health -->
        <section class="app-view" id="view-models"></section>

        <!-- View 4: Requests & Cache Anomalies -->
        <section class="app-view" id="view-requests"></section>

        <!-- View 5: Settings (Unified 4-tab settings renderer shared with embedded overlay) -->
        <section class="app-view" id="view-settings">${initialSettingsHtml}</section>
      </div>
    </div>
  </div>

  <script id="pt-boot-config" type="application/json">${bootConfig}</script>
  <script>
    ${themeSyncSrc}
    ${sharedViewsSrc}

    (() => {
      const boot = JSON.parse(document.getElementById('pt-boot-config').textContent || '{}');
      const apiBase = boot.apiBase || '';
      const authToken = boot.authToken || '';
      const urlParams = new URLSearchParams(location.search);
      const hasWebViewBridge = Boolean(window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === 'function');
      const isDesktop = hasWebViewBridge || urlParams.get('desktop') === '1';
      if (isDesktop) document.body.setAttribute('data-desktop', 'true');

      function postHostMessage(payload) {
        if (hasWebViewBridge) {
          try { window.chrome.webview.postMessage(JSON.stringify(payload)); } catch {}
        }
      }

      const themeSync = createThemeSynchronizer({ darkClass: 'dark', cssVars: [] });
      themeSync.start();
      themeSync.register(document.body);

      let lastThemeMutationAt = 0;
      function syncSettingsThemeSegs({ animate = false } = {}) {
        const segsEl = document.getElementById('settings-theme-segs');
        if (!segsEl) return;
        const cur = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
        for (const btn of segsEl.querySelectorAll('button[data-pt-theme-opt]')) {
          const on = btn.getAttribute('data-pt-theme-opt') === cur;
          btn.classList.toggle('on', on);
          btn.setAttribute('aria-checked', on ? 'true' : 'false');
        }
        positionSegsThumb(segsEl, { animate });
      }
      function applyTheme(nextTheme, { notifyHost = false, animate = false } = {}) {
        const normalized = nextTheme === 'light' ? 'light' : 'dark';
        document.documentElement.setAttribute('data-theme', normalized);
        document.documentElement.classList.toggle('dark', normalized === 'dark');
        document.documentElement.classList.toggle('light', normalized === 'light');
        const metaScheme = document.querySelector('meta[name="color-scheme"]');
        if (metaScheme) {
          metaScheme.setAttribute('content', normalized === 'light' ? 'light dark' : 'dark light');
        }
        themeSync.syncAll();
        syncSettingsThemeSegs({ animate });
        try { localStorage.setItem('t3tools.theme', normalized); } catch {}
        if (notifyHost) postHostMessage({ action: 'setTheme', theme: normalized });
        return normalized;
      }

      let initialTheme = boot.theme === 'light' || boot.theme === 'dark' ? boot.theme : '';
      if (!initialTheme) {
        try {
          const storedTheme = localStorage.getItem('t3tools.theme');
          if (storedTheme === 'light' || storedTheme === 'dark') initialTheme = storedTheme;
        } catch {}
      }
      applyTheme(initialTheme || 'dark', { notifyHost: true });

      const VIEW_TITLES = {
        overview: '用量概览',
        quotas: '账号额度',
        models: '模型分析',
        requests: '请求明细',
        settings: '设置'
      };
      const VIEWS_WITH_FILTERS = new Set(['overview', 'models', 'requests']);

      let savedView = 'overview';
      try {
        const stored = localStorage.getItem('t3tools.lastView');
        if (stored && VIEW_TITLES[stored]) savedView = stored;
      } catch {}

      let savedSection = 'general';
      try {
        const storedSec = localStorage.getItem('t3tools.settingsSection');
        if (storedSec) savedSection = normalizeSettingsSection(storedSec);
      } catch {}
      let activeSettingsSection = urlParams.get('section')
        ? normalizeSettingsSection(urlParams.get('section'))
        : savedSection;
      const openSettingsDetails = new Set();

      let activeView = urlParams.get('view') && VIEW_TITLES[urlParams.get('view')] ? urlParams.get('view') : savedView;
      let sideCollapsed = false;
      try { sideCollapsed = localStorage.getItem('t3tools.sideCollapsed') === '1'; } catch {}

      let dashData = null;
      let dashKey = '';
      let focusErrorsOnRender = false;
      let statusData = null;
      const remoteBridgeUi = { parsedPreview: null, previewError: '', allowLoopbackTunnel: false, peerTestStatus: {}, serverDirty: false };
      let bridgeParseTimer = null;
      let bridgeParseSeq = 0;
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
          return '已保存节点，但校验未通过：' + formatRemoteBridgeErrorMessage(st) + '（已暂停自动轮询，修复后请点击“测试”）';
        }
        return '已保存远端电脑（当前离线，待对方上线后自动连通）';
      }
      function openStandaloneRenameModal({ currentLabel = '', autoLabel = '' } = {}) {
        return new Promise(resolve => {
          document.getElementById('pt-bridge-rename-modal')?.remove();
          const backdrop = document.createElement('div');
          backdrop.id = 'pt-bridge-rename-modal';
          backdrop.style.cssText = 'position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(0,0,0,.56);backdrop-filter:blur(4px);';
          const box = document.createElement('div');
          box.style.cssText = 'width:min(440px,100%);border-radius:12px;background:var(--pt-card,#14161b);color:var(--pt-fg,#f3f4f6);border:1px solid var(--pt-border,rgba(255,255,255,.14));box-shadow:var(--pt-shadow,0 14px 36px rgba(0,0,0,.5));padding:16px 18px;display:flex;flex-direction:column;gap:10px;';
          const title = document.createElement('div');
          title.style.cssText = 'font-size:14px;font-weight:600;';
          title.textContent = '修改远端电脑名称';
          const desc = document.createElement('div');
          desc.className = 'pt-muted';
          desc.style.cssText = 'font-size:11.5px;line-height:1.5;';
          desc.textContent = autoLabel
            ? ('当前自动识别名称：' + autoLabel + '。可自定义显示名称（最多 64 字），留空保存将恢复自动识别。')
            : '自定义此远端电脑的显示名称（最多 64 字），留空保存将自动使用 Tailscale / 远端主机名。';
          const input = document.createElement('input');
          input.type = 'text';
          input.className = 'pt-input';
          input.maxLength = 64;
          input.value = String(currentLabel || '');
          input.placeholder = autoLabel ? ('自动：' + autoLabel) : '如：办公室主机 / Knight';
          const actions = document.createElement('div');
          actions.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;margin-top:4px;';
          const cancelBtn = document.createElement('button');
          cancelBtn.type = 'button';
          cancelBtn.className = 'pt-btn';
          cancelBtn.textContent = '取消';
          const saveBtn = document.createElement('button');
          saveBtn.type = 'button';
          saveBtn.className = 'pt-btn pt-btn-accent';
          saveBtn.textContent = '保存名称';
          actions.append(cancelBtn, saveBtn);
          box.append(title, desc, input, actions);
          backdrop.append(box);
          const done = (val) => {
            backdrop.remove();
            resolve(val);
          };
          backdrop.addEventListener('click', ev => { if (ev.target === backdrop) done(null); });
          cancelBtn.addEventListener('click', () => done(null));
          saveBtn.addEventListener('click', () => done({ submitted: true, label: String(input.value || '').trim() }));
          input.addEventListener('keydown', ev => {
            if (ev.key === 'Enter') { ev.preventDefault(); done({ submitted: true, label: String(input.value || '').trim() }); }
            else if (ev.key === 'Escape') { ev.preventDefault(); done(null); }
          });
          document.body.append(backdrop);
          input.focus();
          input.select();
        });
      }

      function forceRenderRemoteBridgeSlot() {
        const slot = document.getElementById('settings-remote-bridge-slot');
        if (!slot) return;
        const cfg = statusData?.settings || {};
        slot.innerHTML = renderRemoteBridgeCardHtml(statusData, cfg, remoteBridgeUi, { embedded: false, openDetails: openSettingsDetails });
      }
      function updateStandaloneBridgePreviewDom() {
        const slot = document.querySelector('#settings-remote-bridge-slot [data-bridge-preview-slot]');
        if (!slot) return;
        let html = '';
        if (remoteBridgeUi.parsedPreview) {
          const p = remoteBridgeUi.parsedPreview;
          html += '<div style="margin-top:6px;padding:7px 9px;border-radius:8px;background:var(--pt-surface,rgba(255,255,255,.03));border:1px solid var(--pt-border,rgba(255,255,255,.08));font-size:11.5px;display:flex;flex-direction:column;gap:2px;"><div><strong>离线解析结果：</strong>' + esc(p.label || '未命名电脑') + '</div><div class="pt-muted pt-mono" style="font-size:11px;">环境 ' + esc(p.environmentId) + ' · 地址 ' + esc(p.url) + '</div></div>';
        }
        if (remoteBridgeUi.previewError) {
          html += '<div class="pt-text-danger" style="font-size:11px;margin-top:4px;">' + esc(remoteBridgeUi.previewError) + '</div>';
        }
        slot.innerHTML = html;
      }
      let settingsSeq = 0;
      let statusSeq = 0;
      let saveQueue = Promise.resolve();
      const pendingSettings = new Map();
      let hostState = { t3UiRunning: false, launchOnStartup: false };
      let dashReqSeq = 0;
      let isRefreshing = false;
      let toastTimer = null;

      let initialPreset = 'weeklyQuota';
      try {
        const storedPreset = localStorage.getItem('t3tools.usagePeriod');
        if (storedPreset && isKeptPeriod(storedPreset)) initialPreset = storedPreset;
      } catch {}
      let initialHeatmapMetric = 'tokens';
      try {
        const storedHm = localStorage.getItem('t3tools.heatmapMetric');
        if (storedHm) initialHeatmapMetric = normalizeHeatmapMetric(storedHm);
      } catch {}

      const state = {
        tab: activeView,
        preset: initialPreset,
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

      const shellEl = document.getElementById('app-shell');
      const viewportEl = document.getElementById('app-viewport');
      const topTitleEl = document.getElementById('top-view-title');
      const viewDataHeadEl = document.getElementById('view-data-head');
      const shellToastEl = document.getElementById('pt-shell-toast');

      const sideAttachPill = document.getElementById('side-attach-pill');
      const sideAttachText = document.getElementById('side-attach-text');
      const sideT3LaunchBtn = document.getElementById('side-t3-launch-btn');
      const sideT3LaunchIc = document.getElementById('side-t3-launch-ic');
      const sideT3LaunchText = document.getElementById('side-t3-launch-text');
      let t3LaunchBusy = false;
      const badgeQuotasEl = document.getElementById('nav-badge-quotas');
      const badgeAnomEl = document.getElementById('nav-badge-anomalies');
      const sideUpdateDotEl = document.getElementById('side-update-dot');
      const updateBannerEl = document.getElementById('pt-app-update-banner');
      const updateBannerPillEl = document.getElementById('pt-update-banner-pill');
      const updateBannerTextEl = document.getElementById('pt-update-banner-text');
      const updateBannerProgEl = document.getElementById('pt-update-banner-progress');
      const updateBannerFillEl = document.getElementById('pt-update-banner-fill');
      const updateBannerInstallEl = document.getElementById('pt-update-banner-install');
      const updateBannerSkipEl = document.getElementById('pt-update-banner-skip');
      const updateBannerDismissEl = document.getElementById('pt-update-banner-dismiss');
      let dismissedBannerVersion = '';
      let fastUpdatePollTimer = null;
      let shownJustUpdated = '';
      let manualUpdateCheckInFlight = false;

      const viewOverviewEl = document.getElementById('view-overview');
      const viewQuotasEl = document.getElementById('view-quotas');
      const viewModelsEl = document.getElementById('view-models');
      const viewRequestsEl = document.getElementById('view-requests');
      const viewSettingsEl = document.getElementById('view-settings');

      shellEl.setAttribute('data-side-collapsed', sideCollapsed ? 'true' : 'false');

      function showToast(msg) {
        if (!shellToastEl) return;
        shellToastEl.textContent = msg || '';
        clearTimeout(toastTimer);
        if (msg) toastTimer = setTimeout(() => { shellToastEl.textContent = ''; }, 3200);
      }

      let activeConfirmModal = null;
      function closeConfirmDialog(result = false) {
        if (!activeConfirmModal) return;
        const cur = activeConfirmModal;
        activeConfirmModal = null;
        try { cur.backdrop.remove(); } catch {}
        try { cur.resolve(Boolean(result)); } catch {}
      }

      function openConfirmDialog({
        title = '请确认操作',
        message = '',
        confirmText = '确认',
        cancelText = '取消',
        tone = 'accent'
      } = {}) {
        closeConfirmDialog(false);
        return new Promise(resolve => {
          const backdrop = document.createElement('div');
          backdrop.className = 'pt-confirm-backdrop';
          backdrop.setAttribute('data-pt-confirm-modal', '1');
          const box = document.createElement('div');
          box.className = 'pt-confirm-box';
          box.setAttribute('role', 'dialog');
          box.setAttribute('aria-modal', 'true');

          const titleEl = document.createElement('div');
          titleEl.className = 'pt-confirm-title';
          titleEl.textContent = title;

          const descEl = document.createElement('div');
          descEl.className = 'pt-confirm-desc';
          descEl.textContent = message;

          const actionsEl = document.createElement('div');
          actionsEl.className = 'pt-confirm-actions';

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
          box.appendChild(titleEl);
          box.appendChild(descEl);
          box.appendChild(actionsEl);
          backdrop.appendChild(box);

          activeConfirmModal = { backdrop, resolve };

          backdrop.addEventListener('click', ev => {
            if (ev.target === backdrop) closeConfirmDialog(false);
          });
          cancelBtn.addEventListener('click', () => closeConfirmDialog(false));
          okBtn.addEventListener('click', () => closeConfirmDialog(true));

          document.body.appendChild(backdrop);
          try { (tone === 'danger' ? cancelBtn : okBtn).focus(); } catch {}
        });
      }

      async function performRelaunchT3({
        title = '重启 T3 Code',
        message = '将优雅重启 T3 Code 并自动重新吸附（不会丢失已保存会话），是否继续？',
        confirmText = '立即重启',
        toastText = '正在重启 T3 Code 并等待自动吸附...'
      } = {}) {
        if (t3LaunchBusy) return false;
        const confirmed = await openConfirmDialog({ title, message, confirmText, cancelText: '取消', tone: 'accent' });
        if (!confirmed) return false;
        t3LaunchBusy = true;
        renderShellStatus();
        showToast(toastText);
        try {
          const res = await postApi('/api/t3/relaunch', {}).catch(() => null);
          if (!res?.ok) {
            showToast(res?.error || '重启 T3 Code 失败');
            return false;
          }
          setTimeout(() => { fetchStatus({ fresh: true }); }, 2500);
          return true;
        } finally {
          t3LaunchBusy = false;
          renderShellStatus();
        }
      }

      async function postApi(path, body = {}) {
        const r = await fetch(apiBase + path, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(authToken ? { 'X-T3Tools-Token': authToken } : {})
          },
          body: JSON.stringify(body)
        });
        let json = null;
        try {
          json = await r.json();
        } catch {}
        if (!r.ok) {
          return { ok: false, status: r.status, code: json?.code || '', error: json?.code || json?.error || ('HTTP ' + r.status) };
        }
        return json || { ok: false, error: '服务返回空响应' };
      }

      function setRefreshBusy(busy) {
        isRefreshing = Boolean(busy);
        for (const btn of document.querySelectorAll('.pt-head-refresh')) {
          btn.classList.toggle('busy', isRefreshing);
        }
      }

      function syncDataHead({ animate = false } = {}) {
        if (!viewDataHeadEl) return;
        const show = VIEWS_WITH_FILTERS.has(activeView);
        viewDataHeadEl.classList.toggle('active', show);
        if (!show) return;

        const machines = Array.isArray(dashData?.facets?.machines) ? dashData.facets.machines : [];
        const needMachineBtn = machines.length > 1 || String(state.machine || 'all') !== 'all';
        const hasMachineBtn = Boolean(viewDataHeadEl.querySelector('[data-pt-machine-trigger]'));
        if (!viewDataHeadEl.querySelector('[data-pt-period-segs]') || needMachineBtn !== hasMachineBtn) {
          viewDataHeadEl.innerHTML = renderViewToolbarHtml(dashData, state, { busy: isRefreshing });
          positionSegsThumb(viewDataHeadEl, { animate: false });
          return;
        }

        const preset = String(state.preset || 'weeklyQuota');
        const isCustom = !PT_PERIOD_PRESET_KEYS.has(preset);
        for (const btn of viewDataHeadEl.querySelectorAll('[data-pt-period]')) {
          const on = btn.getAttribute('data-pt-period') === preset;
          btn.classList.toggle('on', on);
          btn.setAttribute('aria-selected', on ? 'true' : 'false');
        }
        const rangeBtn = viewDataHeadEl.querySelector('[data-pt-range-trigger]');
        if (rangeBtn) {
          rangeBtn.classList.toggle('on', isCustom);
          rangeBtn.setAttribute('aria-selected', isCustom ? 'true' : 'false');
          const span = rangeBtn.querySelector('span');
          if (span) span.textContent = isCustom ? formatPeriodRangeLabel(preset) : '自定义';
        }
        const machineBtn = viewDataHeadEl.querySelector('[data-pt-machine-trigger]');
        if (machineBtn) {
          const mach = String(state.machine || 'all');
          const isSet = mach !== 'all';
          machineBtn.classList.toggle('set', isSet);
          let dot = machineBtn.querySelector('.pt-pick-dot');
          if (isSet && !dot) {
            dot = document.createElement('span');
            dot.className = 'pt-pick-dot';
            dot.setAttribute('aria-hidden', 'true');
            machineBtn.prepend(dot);
          } else if (!isSet && dot) {
            dot.remove();
          }
          const lbl = machineBtn.querySelector('.pt-pick-btn-label');
          const found = machines.find(m => m.id === mach);
          if (lbl) lbl.textContent = isSet ? (found ? (found.isLocal ? found.label + '（本机）' : found.label) : (mach === 'local' ? '仅本机' : mach)) : '全部电脑';
        }
        const accBtn = viewDataHeadEl.querySelector('[data-pt-account-trigger]');
        if (accBtn) {
          const acc = String(state.account || 'all');
          const isSet = acc !== 'all';
          accBtn.classList.toggle('set', isSet);
          let dot = accBtn.querySelector('.pt-pick-dot');
          if (isSet && !dot) {
            dot = document.createElement('span');
            dot.className = 'pt-pick-dot';
            dot.setAttribute('aria-hidden', 'true');
            accBtn.prepend(dot);
          } else if (!isSet && dot) {
            dot.remove();
          }
          const lbl = accBtn.querySelector('.pt-pick-btn-label');
          if (lbl) lbl.textContent = isSet ? acc : '全部账号';
        }
        const refBtn = viewDataHeadEl.querySelector('.pt-head-refresh');
        if (refBtn) refBtn.classList.toggle('busy', isRefreshing);
        positionSegsThumb(viewDataHeadEl, { animate });
      }

      function applyPeriodChoice(nextPreset) {
        if (!nextPreset) return;
        closePtPopMenu();
        state.preset = nextPreset;
        state.day = '';
        state.page = 1;
        if (isKeptPeriod(nextPreset)) {
          try { localStorage.setItem('t3tools.usagePeriod', nextPreset); } catch {}
        }
        syncDataHead({ animate: true });
        fetchDash();
      }

      function applyAccountChoice(nextAccount) {
        closePtPopMenu();
        state.account = nextAccount || 'all';
        state.page = 1;
        syncDataHead({ animate: false });
        fetchDash();
      }

      function applyMachineChoice(nextMachine) {
        closePtPopMenu();
        state.machine = nextMachine || 'all';
        state.page = 1;
        syncDataHead({ animate: false });
        fetchDash();
      }

      function switchSettingsSection(nextSection) {
        activeSettingsSection = syncSettingsTabsDom(viewSettingsEl, nextSection);
        try { localStorage.setItem('t3tools.settingsSection', activeSettingsSection); } catch {}
        if (activeSettingsSection === 'general') {
          syncSettingsThemeSegs({ animate: false });
        }
      }

      function isEditingSettingsForm() {
        if (!viewSettingsEl) return false;
        if (remoteBridgeUi.serverDirty) return true;
        if (viewSettingsEl.querySelector('[data-bridge-pairing-input]')?.value?.trim()) return true;
        const activeEl = document.activeElement;
        if (activeEl && viewSettingsEl.contains(activeEl)) {
          const tag = String(activeEl.tagName || '').toUpperCase();
          if (tag === 'SELECT' || tag === 'TEXTAREA') return true;
          if (tag === 'INPUT' && activeEl.type !== 'checkbox' && activeEl.type !== 'radio') return true;
        }
        return false;
      }

      function renderSettingsView({ force = false } = {}) {
        if (!viewSettingsEl) return;
        if (!force && isEditingSettingsForm()) return;
        const cfg = statusData?.settings || {};
        const curTheme = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
        viewSettingsEl.innerHTML = renderSettingsViewHtml(statusData, cfg, {
          embedded: false,
          version: boot.version,
          section: activeSettingsSection,
          remoteBridgeUi,
          hostState,
          theme: curTheme,
          openDetails: openSettingsDetails
        });
        syncSettingsThemeSegs({ animate: false });
      }

      function switchView(nextView, { resetScroll = true, settingsSection = '' } = {}) {
        if (!VIEW_TITLES[nextView]) return;
        closePtPopMenu();
        activeView = nextView;
        state.tab = nextView;
        if (nextView === 'settings' && settingsSection) {
          activeSettingsSection = normalizeSettingsSection(settingsSection);
          try { localStorage.setItem('t3tools.settingsSection', activeSettingsSection); } catch {}
        }
        try { localStorage.setItem('t3tools.lastView', nextView); } catch {}

        topTitleEl.textContent = VIEW_TITLES[nextView];
        syncDataHead({ animate: false });

        for (const el of document.querySelectorAll('.app-view')) {
          el.classList.toggle('active', el.id === 'view-' + nextView);
        }
        for (const btn of document.querySelectorAll('[data-view]')) {
          btn.classList.toggle('active', btn.getAttribute('data-view') === nextView);
        }
        if (resetScroll && viewportEl) viewportEl.scrollTop = 0;

        renderActiveView();
        if (nextView === 'settings') {
          syncSettingsTabsDom(viewSettingsEl, activeSettingsSection);
          syncSettingsThemeSegs({ animate: false });
          fetchStatus({ fresh: true });
          postHostMessage({ action: 'getHostState' });
        }
      }

      function renderShellStatus({ forceSettings = false } = {}) {
        const cdp = statusData?.cdp || {};
        const cfg = statusData?.settings || {};
        const unreadFailed = statusData?.alerts?.unreadCount || 0;
        const unreadRecovered = statusData?.alerts?.unreadRecoveredCount || 0;
        const unread = statusData?.alerts?.unreadIncidents ?? (unreadFailed + unreadRecovered);
        const badge = document.getElementById('nav-badge-errors');
        if (badge) {
          badge.textContent = String(unread);
          badge.setAttribute('data-tone', unreadFailed > 0 ? 'danger' : unreadRecovered > 0 ? 'warning' : 'muted');
          badge.title = unread ? ('今日未读：失败 ' + unreadFailed + ' · 重试恢复 ' + unreadRecovered) : '';
          badge.style.display = unread ? '' : 'none';
          badge.hidden = !unread;
        }
        const autoAttach = cfg.autoAttachT3 !== false && cdp.enabled !== false;

        if (!pendingSettings.has('theme') && (cfg.theme === 'light' || cfg.theme === 'dark') && Date.now() - lastThemeMutationAt > 2500) {
          const curTheme = document.documentElement.getAttribute('data-theme');
          if (curTheme !== cfg.theme) {
            applyTheme(cfg.theme, { notifyHost: true });
          }
        }

        let pillState = 'waiting';
        let sideLabel = '等待 T3 Code...';
        const isT3Running = Boolean(hostState.t3UiRunning || statusData?.t3App?.running);

        if (!autoAttach) {
          pillState = 'paused';
          sideLabel = '自动吸附已暂停';
        } else if (cdp.connected) {
          pillState = 'attached';
          sideLabel = '已吸附 T3 Code (:' + (cdp.devToolsPort || '-') + ')';
        } else if (isT3Running) {
          pillState = 'needs-restart';
          sideLabel = 'T3 Code 未开调试端口';
        }

        if (sideAttachPill) sideAttachPill.setAttribute('data-state', pillState);
        if (sideAttachText) sideAttachText.textContent = sideLabel;

        if (sideT3LaunchBtn && sideT3LaunchText) {
          let launchMode = 'launch';
          let launchText = '启动 T3 Code';
          let launchTitle = '以吸附模式启动 T3 Code';
          let launchIcon = '<path d="M4.25 3.1a.75.75 0 0 1 1.13-.65l7.5 4.9a.75.75 0 0 1 0 1.3l-7.5 4.9A.75.75 0 0 1 4.25 12.9V3.1z"/>';
          if (cdp.connected || (!autoAttach && isT3Running)) {
            launchMode = 'focus';
            launchText = '打开 T3 Code';
            launchTitle = '切换并置顶 T3 Code 窗口';
            launchIcon = '<path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="M6.5 3.5h6v6M12.5 3.5l-6.5 6.5M9.5 12.5h-5a1 1 0 0 1-1-1v-5"/>';
          } else if (isT3Running) {
            launchMode = 'relaunch';
            launchText = '重启并吸附';
            launchTitle = '优雅重启 T3 Code 并开启调试端口以自动吸附';
            launchIcon = '<path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="M13 8a5 5 0 1 1-1.46-3.54L13 6M13 3v3h-3"/>';
          }
          sideT3LaunchBtn.dataset.mode = launchMode;
          sideT3LaunchBtn.disabled = t3LaunchBusy;
          sideT3LaunchBtn.title = launchTitle;
          sideT3LaunchText.textContent = t3LaunchBusy ? '处理中...' : launchText;
          if (sideT3LaunchIc) sideT3LaunchIc.innerHTML = launchIcon;
        }

        renderAppUpdateUi(statusData?.appUpdate, cfg.appUpdates);
        renderSettingsView({ force: forceSettings });
      }

      function formatUpdateBytes(bytes) {
        const n = Number(bytes) || 0;
        if (n <= 0) return '';
        if (n < 1024 * 1024) return Math.max(1, Math.round(n / 1024)) + ' KB';
        return (n / (1024 * 1024)).toFixed(1) + ' MB';
      }

      function openReleaseUrl(url) {
        const target = String(url || statusData?.appUpdate?.releaseUrl || 'https://github.com/LionKo/t3tools/releases');
        if (hasWebViewBridge) {
          postHostMessage({ action: 'openUrl', url: target });
        } else {
          window.open(target, '_blank', 'noopener,noreferrer');
        }
      }

      function syncFastUpdatePoll(upd) {
        const busy = upd && (upd.status === 'downloading' || upd.status === 'verifying' || upd.status === 'ready' || upd.status === 'checking');
        if (busy && !fastUpdatePollTimer) {
          let inFlight = false;
          let consecutiveErrors = 0;
          const scheduleNext = () => {
            if (!fastUpdatePollTimer) return;
            const delay = consecutiveErrors > 0 ? Math.min(5000, 800 * (consecutiveErrors + 1)) : 650;
            fastUpdatePollTimer = setTimeout(async () => {
              if (!fastUpdatePollTimer) return;
              if (document.hidden || inFlight) { scheduleNext(); return; }
              inFlight = true;
              try {
                await fetchStatus();
                consecutiveErrors = 0;
              } catch {
                consecutiveErrors++;
              } finally {
                inFlight = false;
                scheduleNext();
              }
            }, delay);
          };
          fastUpdatePollTimer = setTimeout(() => {}, 0);
          clearTimeout(fastUpdatePollTimer);
          fastUpdatePollTimer = 1;
          scheduleNext();
        } else if (!busy && fastUpdatePollTimer) {
          clearTimeout(fastUpdatePollTimer);
          fastUpdatePollTimer = null;
        }
      }
      window.addEventListener('beforeunload', () => {
        if (fastUpdatePollTimer) { clearTimeout(fastUpdatePollTimer); fastUpdatePollTimer = null; }
      });

      function renderAppUpdateUi(upd) {
        syncFastUpdatePoll(upd);
        if (!upd) return;

        if (upd.justUpdated?.toVersion && shownJustUpdated !== upd.justUpdated.toVersion) {
          shownJustUpdated = upd.justUpdated.toVersion;
          showToast('已自动更新至 T3Tools v' + upd.justUpdated.toVersion);
        }

        const hasNew = Boolean(upd.hasUpdate && upd.latestVersion);
        const busy = upd.status === 'downloading' || upd.status === 'verifying' || upd.status === 'ready';
        const sizeHint = formatUpdateBytes(upd.downloadSize);
        const pct = Math.max(0, Math.min(100, Number(upd.progressPercent) || 0));

        if (sideUpdateDotEl) {
          sideUpdateDotEl.classList.toggle('visible', hasNew && !upd.isSkipped);
        }

        // Top Update Banner
        const showBanner = Boolean(
          busy || (hasNew && !upd.isSkipped && dismissedBannerVersion !== upd.latestVersion)
        );
        if (updateBannerEl) {
          updateBannerEl.classList.toggle('visible', showBanner);
          if (showBanner) {
            if (upd.status === 'downloading') {
              updateBannerPillEl.textContent = '下载中 ' + pct + '%';
              updateBannerTextEl.textContent = '正在下载 T3Tools v' + upd.latestVersion + (sizeHint ? '（' + sizeHint + '）' : '') + '...';
              updateBannerProgEl.style.display = 'block';
              updateBannerFillEl.style.width = pct + '%';
              updateBannerInstallEl.disabled = true;
              updateBannerInstallEl.textContent = '下载中...';
              updateBannerSkipEl.style.display = 'none';
              updateBannerDismissEl.style.display = 'none';
            } else if (upd.status === 'verifying') {
              updateBannerPillEl.textContent = '校验中';
              updateBannerTextEl.textContent = '正在校验 SHA-256 完整性...';
              updateBannerProgEl.style.display = 'block';
              updateBannerFillEl.style.width = '98%';
              updateBannerInstallEl.disabled = true;
              updateBannerInstallEl.textContent = '校验中...';
              updateBannerSkipEl.style.display = 'none';
              updateBannerDismissEl.style.display = 'none';
            } else if (upd.status === 'ready') {
              updateBannerPillEl.textContent = '即将重启';
              updateBannerTextEl.textContent = 'T3Tools v' + upd.latestVersion + ' 已校验就绪，正在自动替换并重启...';
              updateBannerProgEl.style.display = 'block';
              updateBannerFillEl.style.width = '100%';
              updateBannerInstallEl.disabled = true;
              updateBannerInstallEl.textContent = '正在重启...';
              updateBannerSkipEl.style.display = 'none';
              updateBannerDismissEl.style.display = 'none';
            } else {
              updateBannerPillEl.textContent = 'v' + upd.latestVersion;
              const firstNote = String(upd.releaseNotes || '').split(/\\r?\\n/).map(s => s.trim()).find(Boolean) || '';
              updateBannerTextEl.textContent =
                '发现新版本 v' + upd.latestVersion +
                (sizeHint ? '（' + sizeHint + '）' : '') +
                (firstNote ? ' · ' + firstNote : '');
              updateBannerProgEl.style.display = 'none';
              updateBannerInstallEl.disabled = false;
              updateBannerInstallEl.textContent = upd.canAutoUpdate ? '立即更新' : '前往下载';
              updateBannerSkipEl.style.display = '';
              updateBannerDismissEl.style.display = '';
            }
          }
        }
      }

      function syncNavBadges() {
        if (!dashData) return;
        const qSum = getQuotaGroupsSummary(dashData.quotas);
        if (badgeQuotasEl) {
          badgeQuotasEl.textContent = String(qSum.totalAccounts || 0);
          badgeQuotasEl.setAttribute(
            'data-tone',
            qSum.criticalAccounts > 0 ? 'danger' : qSum.warningAccounts > 0 ? 'warning' : qSum.readyAccounts > 0 ? 'success' : 'muted'
          );
        }
        const anomTotal = dashData.anomalySummary?.total || 0;
        if (badgeAnomEl) {
          badgeAnomEl.textContent = anomTotal > 0 ? String(anomTotal) : '';
          badgeAnomEl.setAttribute('data-tone', anomTotal > 0 ? 'danger' : 'muted');
          badgeAnomEl.style.display = anomTotal > 0 ? '' : 'none';
          badgeAnomEl.hidden = anomTotal <= 0;
        }
      }

      function renderActiveView({ partialRequestsOnly = false } = {}) {
        if (!dashData) return;
        syncDataHead({ animate: false });
        syncNavBadges();

        if (activeView === 'overview') {
          const html = renderOverviewCoreHtml(dashData, state);
          if (viewOverviewEl._lastHtml === html) return;
          viewOverviewEl._lastHtml = html;
          viewOverviewEl.innerHTML = html;
          bindOverview(viewOverviewEl, dashData, state, {
            render: renderActiveView,
            applyAccount: applyAccountChoice,
            openView: (view, { fetch: shouldFetch = false } = {}) => {
              switchView(view);
              if (shouldFetch) fetchDash();
            }
          });
        } else if (activeView === 'quotas') {
          viewQuotasEl.innerHTML = renderQuotasTabHtml(dashData, state);
        } else if (activeView === 'models') {
          viewModelsEl.innerHTML = renderModelsAnalysisHtml(dashData,state);
          if (focusErrorsOnRender) {
            focusErrorsOnRender = false;
            viewModelsEl.querySelector('[data-error-center]')?.scrollIntoView({behavior:'smooth'});
          }
        } else if (activeView === 'requests') {
          if (!(partialRequestsOnly && refreshLedgerResults(viewRequestsEl,dashData,state))) {
            viewRequestsEl.innerHTML = renderRequestsViewHtml(dashData,state);
          }
          bindLedger(viewRequestsEl,dashData,state,fetchDash,renderActiveView,async ()=>{
            const sp = new URLSearchParams();
            const skip = new Set(['tab', 'heatmapMetric', 'quotaDriver', 'quotaSort', 'quotaView', 'hideEmail', 'detailId', 'ledgerScroll', 'ledgerFocus', 'speedSort', 'speedDir', 'modelSort', 'modelSortDir', '_chartW']);
            for (const [k, v] of Object.entries(state)) {
              if (!skip.has(k) && v !== '' && v !== null && v !== undefined) sp.set(k, String(v));
            }
            const res=await fetch(apiBase+'/api/requests.csv?'+sp.toString());
            if(!res.ok)throw new Error('CSV HTTP '+res.status);
            ledgerDownload(await res.blob(),'t3tools-requests.csv');
          },showToast);
        }
      }

      function saveSetting(key, patch, { forceSettings = false } = {}) {
        const seq = ++settingsSeq;
        pendingSettings.set(key, seq);
        const write = saveQueue.then(async () => {
          try {
            const res = await postApi('/api/settings', patch);
            if (!res?.ok) throw new Error(res?.error || '保存失败');
            statusData = { ...statusData, settings: res.data };
            postHostMessage({ action: 'settingsChanged', settings: res.data });
            return true;
          } catch (error) {
            showToast(error.message || '保存失败');
            return false;
          } finally {
            if (pendingSettings.get(key) === seq) pendingSettings.delete(key);
            settingsSeq++;
            renderShellStatus({ forceSettings });
          }
        });
        saveQueue = write.catch(() => {});
        return write;
      }

      async function fetchStatus({ fresh = false } = {}) {
        const seq = ++statusSeq;
        const settingsAtStart = settingsSeq;
        try {
          const r = await fetch(apiBase + '/api/status' + (fresh ? '?fresh=1' : ''));
          const j = await r.json();
          if (j.ok && seq === statusSeq) {
            if (statusData?.settings && (settingsAtStart !== settingsSeq || pendingSettings.size)) {
              j.data.settings = statusData.settings;
            }
            if (manualUpdateCheckInFlight && statusData?.appUpdate) {
              j.data.appUpdate = statusData.appUpdate;
            }
            const changed = statusData && (
              statusData.alerts?.unreadCount !== j.data.alerts?.unreadCount ||
              statusData.alerts?.unreadIncidents !== j.data.alerts?.unreadIncidents
            );
            statusData = j.data;
            renderShellStatus();
            if (changed && activeView === 'models') fetchDash();
          }
        } catch {}
      }

      async function fetchDash({ force = false, partialRequestsOnly = false, opening = false } = {}) {
        const seq = ++dashReqSeq;
        const key = dashboardViewKey(state);
        const sp = new URLSearchParams();
        const skip = new Set(['tab', 'heatmapMetric', 'quotaDriver', 'quotaSort', 'quotaView', 'hideEmail', 'detailId', 'ledgerScroll', 'ledgerFocus', 'speedSort', 'speedDir', 'modelSort', 'modelSortDir', '_chartW']);
        for (const [k, v] of Object.entries(state)) {
          if (!skip.has(k) && v !== '' && v !== null && v !== undefined) sp.set(k, String(v));
        }
        const read = async path => {
          const r = await fetch(apiBase + '/api/' + path + '?' + sp.toString());
          const j = await r.json();
          if (!j.ok) throw new Error(j.error || '读取失败');
          return j.data;
        };
        let done = false;
        if (opening && !reusableDashboard(dashData, dashKey, state)) {
          read('dashboard-snapshot').then(data => {
            if (!data?.requests || done || seq !== dashReqSeq || key !== dashboardViewKey(state)) return;
            dashData = data;
            dashKey = key;
            renderActiveView();
          }).catch(() => {});
        }
        if (opening) setRefreshBusy(true);
        try {
          if (force) {
            const sync = await postApi('/api/sync', {});
            if (!sync?.ok) throw new Error(sync?.error || '同步失败');
          }
          const data = await read('dashboard');
          if (seq !== dashReqSeq) return false;
          dashData = data;
          dashKey = key;
          resolveLedgerStep(dashData,state);
          renderActiveView({ partialRequestsOnly });
          return true;
        } catch (err) {
          if (seq === dashReqSeq && (force || opening || !dashData)) showToast(err.message);
          return false;
        } finally {
          done = true;
          if (seq === dashReqSeq) setRefreshBusy(false);
        }
      }

      if (hasWebViewBridge && typeof window.chrome.webview.addEventListener === 'function') {
        window.chrome.webview.addEventListener('message', ev => {
          let msg = ev.data;
          if (typeof msg === 'string') {
            try { msg = JSON.parse(msg); } catch { return; }
          }
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'hostState') {
            hostState = { ...hostState, ...msg };
            renderShellStatus();
          } else if (msg.type === 'toast' && msg.message) {
            showToast(msg.message);
          } else if (msg.type === 'navigate' && msg.view && VIEW_TITLES[msg.view]) {
            switchView(msg.view);
            if (msg.focusErrors) {
              focusErrorsOnRender = true;
              Object.assign(state,{preset:'all',account:'all',machine:'all',day:'',errorCode:'all',errorModel:'',errorSession:''});
              fetchDash();
            }
          } else if (msg.type === 't3ExePicked' && typeof msg.path === 'string' && msg.path.trim()) {
            const picked = msg.path.trim();
            const input = viewSettingsEl?.querySelector('[data-t3-exe-input]');
            if (input) input.value = picked;
            saveSetting('t3ExecutablePath', { t3ExecutablePath: picked }, { forceSettings: true }).then(ok => {
              if (ok) {
                fetchStatus({ fresh: true });
                showToast('已保存 T3 Code 程序路径');
              }
            });
          } else if (msg.type === 'refresh') {
            fetchDash({ opening: true });
            fetchStatus();
          }
        });
        postHostMessage({ action: 'getHostState' });
      }

      document.body.addEventListener('click', async e => {
        const target = e.target;
        const open = async (view, opts = {}) => {
          switchView(view); await fetchDash();
          if (view === 'models' && opts.scroll !== false) viewModelsEl.querySelector('[data-error-center]')?.scrollIntoView({behavior:'smooth'});
        };
        try {
          if (await handleErrorClick(e,state,{open,current:()=>activeView,toast:showToast,close:()=>{},rpc:async (action,params)=>{
            const pathMap = {
              ackErrors: '/api/errors/ack',
              resolveErrors: '/api/errors/resolve',
              focusThread: '/api/t3/focus-thread'
            };
            const res = await postApi(pathMap[action] || '/api/t3/focus-thread',params);
            if (!res.ok) throw new Error(res.error);
            if (['ackErrors','resolveErrors'].includes(action)) {
              statusSeq++;
              if (res.data && typeof res.data.unreadCount === 'number') {
                statusData = {
                  ...(statusData || {}),
                  alerts: {
                    ...(statusData?.alerts || {}),
                    unreadCount: res.data.unreadCount,
                    unreadRecoveredCount: res.data.unreadRecoveredCount ?? 0,
                    unreadIncidents: res.data.unreadIncidents ?? (res.data.unreadCount + (res.data.unreadRecoveredCount ?? 0)),
                    activeBrokenThreads: res.data.activeBrokenThreads ?? 0
                  }
                };
                renderShellStatus();
              }
              await fetchStatus();
            }
            return res.data;
          }})) return;
        } catch (err) { showToast(err.message); return; }
        const settingsTabBtn = target.closest?.('[data-pt-settings-tab]');
        if (settingsTabBtn) {
          switchSettingsSection(settingsTabBtn.getAttribute('data-pt-settings-tab'));
          return;
        }
        const navBtn = target.closest?.('[data-view]');
        if (navBtn) {
          switchView(navBtn.getAttribute('data-view'));
          return;
        }

        const periodBtn = target.closest?.('[data-pt-period]');
        if (periodBtn) {
          applyPeriodChoice(periodBtn.getAttribute('data-pt-period'));
          return;
        }
        const rangeBtn = target.closest?.('[data-pt-range-trigger]');
        if (rangeBtn) {
          openPtRangeMenu(rangeBtn, state.preset, applyPeriodChoice);
          return;
        }
        const accBtn = target.closest?.('[data-pt-account-trigger]');
        if (accBtn) {
          openPtAccountMenu(accBtn, dashData?.facets?.accounts || [], state.account, applyAccountChoice);
          return;
        }
        const machBtn = target.closest?.('[data-pt-machine-trigger]');
        if (machBtn) {
          openPtMachineMenu(machBtn, dashData?.facets?.machines || [], state.machine, applyMachineChoice);
          return;
        }
        const bridgeCandBtn = target.closest?.('[data-pt-bridge-candidate]');
        if (bridgeCandBtn) {
          const ip = bridgeCandBtn.getAttribute('data-pt-bridge-candidate') || '';
          if (ip && await saveSetting('remoteBridge.server', { remoteBridge: { server: { bindMode: 'custom', bindHost: ip } } })) {
            await fetchStatus();
            forceRenderRemoteBridgeSlot();
            showToast('已选择监听地址 ' + ip);
          }
          return;
        }
        const bridgeRenamePeerBtn = target.closest?.('[data-pt-bridge-rename-peer]');
        if (bridgeRenamePeerBtn) {
          const peerId = bridgeRenamePeerBtn.getAttribute('data-pt-bridge-rename-peer') || '';
          if (peerId) {
            const currentLabel = bridgeRenamePeerBtn.getAttribute('data-peer-label') || '';
            const autoLabel = bridgeRenamePeerBtn.getAttribute('data-peer-auto-label') || '';
            const modalRes = await openStandaloneRenameModal({ currentLabel, autoLabel });
            if (modalRes?.submitted) {
              const res = await postApi('/api/remote-bridge/peers/rename', { peerId, label: modalRes.label }).catch(() => null);
              if (res?.ok) {
                await fetchStatus();
                forceRenderRemoteBridgeSlot();
                showToast(modalRes.label ? ('已重命名为 ' + modalRes.label) : '已恢复自动识别名称');
              } else {
                showToast(formatRemoteBridgeErrorMessage(res?.error || 'BRIDGE_ACTION_FAILED'));
              }
            }
          }
          return;
        }
        const bridgeTestPeerBtn = target.closest?.('[data-pt-bridge-test-peer]');
        if (bridgeTestPeerBtn) {
          const peerId = bridgeTestPeerBtn.getAttribute('data-pt-bridge-test-peer') || '';
          if (peerId) {
            showToast('正在测试远端连接...');
            const res = await postApi('/api/remote-bridge/test-peer', { peerId }).catch(() => null);
            if (res?.ok && res.data) {
              remoteBridgeUi.peerTestStatus[peerId] = res.data.verified ? 'verified' : (res.data.status || 'offline');
              await fetchStatus();
              forceRenderRemoteBridgeSlot();
              showToast(res.data.verified ? '连接正常，身份校验通过' : formatRemoteBridgeErrorMessage(res.data.status || 'offline'));
            } else {
              showToast(formatRemoteBridgeErrorMessage(res?.error || 'BRIDGE_ACTION_FAILED'));
            }
          }
          return;
        }
        const bridgeRemovePeerBtn = target.closest?.('[data-pt-bridge-remove-peer]');
        if (bridgeRemovePeerBtn) {
          const peerId = bridgeRemovePeerBtn.getAttribute('data-pt-bridge-remove-peer') || '';
          if (peerId && await openConfirmDialog({
            title: '移除远端配对节点',
            message: '将移除该远端配对节点及其凭据，是否继续？',
            confirmText: '确认移除',
            tone: 'danger'
          })) {
            const res = await postApi('/api/remote-bridge/peers/remove', { peerId }).catch(() => null);
            if (res?.ok) {
              delete remoteBridgeUi.peerTestStatus[peerId];
              await fetchStatus();
              forceRenderRemoteBridgeSlot();
              showToast('已移除远端节点');
            } else {
              showToast(formatRemoteBridgeErrorMessage(res?.error || 'BRIDGE_ACTION_FAILED'));
            }
          }
          return;
        }
        const suggestBtn = target.closest?.('[data-pt-sync-suggest]');
        if (suggestBtn) {
          const suggestedDir = suggestBtn.getAttribute('data-pt-sync-suggest') || '';
          const input = document.querySelector('#settings-multi-machine-sync-slot [data-sync-setting="syncDir"]');
          if (input) input.value = suggestedDir;
          if (await saveSetting('multiMachineSync.syncDir', { multiMachineSync: { syncDir: suggestedDir } })) {
            showToast('已填入同步目录，开启开关即可生效');
            await fetchStatus();
            await fetchDash();
          }
          return;
        }
        const themeBtn = target.closest?.('button[data-pt-theme-opt]');
        if (themeBtn) {
          const next = themeBtn.getAttribute('data-pt-theme-opt') === 'light' ? 'light' : 'dark';
          lastThemeMutationAt = Date.now();
          applyTheme(next, { notifyHost: true, animate: true });
          if (!await saveSetting('theme', { theme: next }) && !pendingSettings.has('theme')) {
            applyTheme(statusData?.settings?.theme || boot.theme, { notifyHost: true });
          }
          return;
        }

        const act = target.closest?.('[data-pt-action]')?.getAttribute('data-pt-action');
        if (act === 'toggle-sidebar') {
          sideCollapsed = !sideCollapsed;
          shellEl.setAttribute('data-side-collapsed', sideCollapsed ? 'true' : 'false');
          try { localStorage.setItem('t3tools.sideCollapsed', sideCollapsed ? '1' : '0'); } catch {}
          setTimeout(() => {
            positionSegsThumb(viewDataHeadEl, { animate: false });
            syncSettingsThemeSegs({ animate: false });
          }, 200);
          return;
        }
        if (act === 'save-bridge-server') {
          const slot = document.getElementById('settings-remote-bridge-slot');
          const portInput = slot?.querySelector('[data-bridge-server="port"]');
          const bindModeEl = slot?.querySelector('[data-bridge-server="bindMode"]');
          const bindHostInput = slot?.querySelector('[data-bridge-server="bindHost"]');
          const advInput = slot?.querySelector('[data-bridge-server="advertiseUrl"]');
          const labelInput = slot?.querySelector('[data-bridge-server="machineLabel"]');
          const patch = {};
          if (portInput) {
            const check = validateBridgePortInput(portInput.value);
            if (!check.ok) { showToast(check.error); return; }
            patch.port = check.value;
          }
          if (bindModeEl) patch.bindMode = bindModeEl.value;
          if (bindHostInput) patch.bindHost = bindHostInput.value.trim();
          if (advInput) patch.advertiseUrl = advInput.value.trim();
          if (labelInput) patch.machineLabel = labelInput.value.trim();
          if (await saveSetting('remoteBridge.server', { remoteBridge: { server: patch } })) {
            remoteBridgeUi.serverDirty = false;
            await fetchStatus();
            forceRenderRemoteBridgeSlot();
            showToast('桥接监听配置已保存');
          }
          return;
        }
        if (act === 'reset-bridge-server') {
          remoteBridgeUi.serverDirty = false;
          forceRenderRemoteBridgeSlot();
          showToast('已还原未保存的监听配置');
          return;
        }
        if (act === 'copy-bridge-pairing-code') {
          if (!e.isTrusted) return;
          const res = await postApi('/api/remote-bridge/pairing-code', {}).catch(() => null);
          if (res?.ok && res.data?.code) {
            try {
              await navigator.clipboard.writeText(res.data.code);
              showToast('已复制本机配对码到剪贴板（请仅粘贴给信任的另一台电脑）');
            } catch {
              showToast('剪贴板写入失败，请授予页面剪贴板权限');
            }
          } else {
            showToast(formatRemoteBridgeErrorMessage(res?.error || 'serverUnavailable'));
          }
          return;
        }
        if (act === 'rotate-bridge-token') {
          if (!await openConfirmDialog({
            title: '重置本机配对令牌',
            message: '重置后，所有使用旧配对码的远端电脑都将立即失效并需要重新配对，是否继续？',
            confirmText: '确认重置',
            tone: 'danger'
          })) return;
          const res = await postApi('/api/remote-bridge/rotate-token', {}).catch(() => null);
          if (res?.ok) {
            await fetchStatus();
            forceRenderRemoteBridgeSlot();
            showToast('本机只读令牌已重置');
          } else {
            showToast(formatRemoteBridgeErrorMessage(res?.error || 'BRIDGE_ACTION_FAILED'));
          }
          return;
        }
        if (act === 'test-bridge-input') {
          const slot = document.getElementById('settings-remote-bridge-slot');
          const code = slot?.querySelector('[data-bridge-pairing-input]')?.value?.trim() || '';
          const btnEl = target.closest?.('[data-pt-action]');
          if (!code) {
            remoteBridgeUi.previewError = '请先粘贴远端配对码';
            updateStandaloneBridgePreviewDom();
            showToast('请先粘贴远端配对码');
            return;
          }
          if (btnEl) btnEl.disabled = true;
          showToast('正在测试远端连接...');
          try {
            const res = await postApi('/api/remote-bridge/test-peer', {
              code,
              allowLoopbackTunnel: Boolean(remoteBridgeUi.allowLoopbackTunnel)
            }).catch(() => null);
            if (res?.ok && res.data) {
              const msg = res.data.verified ? '连接正常，可以点击“添加节点”保存' : formatRemoteBridgeErrorMessage(res.data.status || 'offline');
              remoteBridgeUi.previewError = res.data.verified ? '' : msg;
              updateStandaloneBridgePreviewDom();
              showToast(msg);
            } else {
              const msg = formatRemoteBridgeErrorMessage(res?.error || 'BRIDGE_ACTION_FAILED');
              remoteBridgeUi.previewError = msg;
              updateStandaloneBridgePreviewDom();
              showToast(msg);
            }
          } finally {
            if (btnEl) btnEl.disabled = false;
          }
          return;
        }
        if (act === 'add-bridge-peer') {
          const slot = document.getElementById('settings-remote-bridge-slot');
          const inputEl = slot?.querySelector('[data-bridge-pairing-input]');
          const btnEl = target.closest?.('[data-pt-action]');
          const code = inputEl?.value?.trim() || '';
          if (!code) {
            remoteBridgeUi.previewError = '请先粘贴远端配对码';
            updateStandaloneBridgePreviewDom();
            showToast('请先粘贴远端配对码');
            return;
          }
          if (btnEl) btnEl.disabled = true;
          showToast('正在校验并保存远端节点...');
          try {
            const res = await postApi('/api/remote-bridge/peers/upsert', {
              code,
              allowLoopbackTunnel: Boolean(remoteBridgeUi.allowLoopbackTunnel),
              verify: true
            }).catch(() => null);
            if (res?.ok && res.data) {
              if (inputEl) inputEl.value = '';
              remoteBridgeUi.parsedPreview = null;
              remoteBridgeUi.previewError = '';
              if (res.data.id) remoteBridgeUi.peerTestStatus[res.data.id] = res.data.verifyStatus || (res.data.verified ? 'verified' : 'offline');
              await fetchStatus();
              forceRenderRemoteBridgeSlot();
              showToast(formatUpsertPeerToast(res.data));
            } else {
              const msg = formatRemoteBridgeErrorMessage(res?.error || 'BRIDGE_ACTION_FAILED');
              remoteBridgeUi.previewError = msg;
              updateStandaloneBridgePreviewDom();
              showToast(msg);
            }
          } finally {
            if (btnEl) btnEl.disabled = false;
          }
          return;
        }
        if (act === 'save-sync-paths') {
          const slot = document.getElementById('settings-multi-machine-sync-slot');
          const dirInput = slot?.querySelector('[data-sync-setting="syncDir"]');
          const labelInput = slot?.querySelector('[data-sync-setting="machineLabel"]');
          const patch = {};
          if (dirInput) patch.syncDir = dirInput.value.trim();
          if (labelInput) patch.machineLabel = labelInput.value.trim();
          if (await saveSetting('multiMachineSync.paths', { multiMachineSync: patch })) {
            showToast('多机同步配置已保存');
            await fetchStatus();
            await fetchDash();
          }
          return;
        }
        if (act === 'sync-multi-machine') {
          showToast('正在执行多机同步...');
          const res = await postApi('/api/sync/multi-machine', {});
          await Promise.all([fetchStatus(), fetchDash()]);
          showToast(res?.ok ? (res.data?.lastError ? '同步部分异常：' + res.data.lastError : '多机同步完成') : (res?.error || '同步失败'));
          return;
        }
        if (act === 'clear-remote-sync') {
          if (!await openConfirmDialog({
            title: '清除远端同步缓存',
            message: '将清空本机已导入的远端电脑统计缓存（不影响本机数据与同步目录文件），是否继续？',
            confirmText: '确认清除',
            tone: 'danger'
          })) return;
          const res = await postApi('/api/sync/multi-machine/clear-remote', {});
          if (state.machine !== 'all' && state.machine !== 'local') state.machine = 'all';
          await Promise.all([fetchStatus(), fetchDash()]);
          showToast(res?.ok ? '已清除远端同步缓存' : (res?.error || '清除失败'));
          return;
        }
        if (act === 'test-alert') { const res = await postApi('/api/alerts/test',{}); showToast(res.ok ? '已发送测试告警' : res.error); return; }
        if (act === 'check-app-update') {
          if (manualUpdateCheckInFlight) return;
          manualUpdateCheckInFlight = true;
          const prevUpd = statusData?.appUpdate || { currentVersion: boot.version };
          statusData = { ...(statusData || {}), appUpdate: { ...prevUpd, status: 'checking', lastError: '' } };
          renderShellStatus();
          showToast('正在检查新版本...');
          try {
            const res = await postApi('/api/app-update/check', {});
            if (res?.ok && res.data) {
              statusData = { ...(statusData || {}), appUpdate: res.data };
              dismissedBannerVersion = '';
              renderShellStatus();
              if (res.data.lastError) showToast(res.data.lastError);
              else if (res.data.hasUpdate) showToast('发现新版本 v' + res.data.latestVersion);
              else showToast('当前已是最新版本');
            } else {
              const errMsg = res?.error || '检查更新失败';
              statusData = { ...(statusData || {}), appUpdate: { ...prevUpd, status: 'error', lastError: errMsg } };
              renderShellStatus();
              showToast(errMsg);
            }
          } catch (err) {
            const errMsg = err?.message || '检查更新失败';
            statusData = { ...(statusData || {}), appUpdate: { ...prevUpd, status: 'error', lastError: errMsg } };
            renderShellStatus();
            showToast(errMsg);
          } finally {
            manualUpdateCheckInFlight = false;
          }
          return;
        }
        if (act === 'install-app-update') {
          const upd = statusData?.appUpdate;
          if (upd && !upd.canAutoUpdate) {
            openReleaseUrl(upd.releaseUrl);
            return;
          }
          showToast('正在下载并校验更新...');
          const res = await postApi('/api/app-update/install', {}).catch(() => null);
          const payload = res?.data;
          if (payload?.status) {
            statusData = { ...(statusData || {}), appUpdate: payload.status };
            renderShellStatus();
          }
          if (!res?.ok || payload?.ok === false) {
            showToast(payload?.error || res?.error || '启动更新失败');
          }
          return;
        }
        if (act === 'skip-app-update') {
          const ver = statusData?.appUpdate?.latestVersion || '';
          const res = await postApi('/api/app-update/skip', { version: ver }).catch(() => null);
          if (res?.ok && res.data) {
            statusData = { ...(statusData || {}), appUpdate: res.data };
            renderShellStatus();
            showToast('已跳过版本 v' + ver);
          }
          return;
        }
        if (act === 'dismiss-app-update') {
          dismissedBannerVersion = statusData?.appUpdate?.latestVersion || '';
          renderShellStatus();
          return;
        }
        if (act === 'open-release-url') {
          openReleaseUrl(statusData?.appUpdate?.releaseUrl);
          return;
        }
        if (act === 'check-runtime-updates') {
          showToast('正在检查运行环境更新...');
          const res = await postApi('/api/runtime-updates/check', {}).catch(() => null);
          if (res?.ok && res.data) {
            statusData = { ...(statusData || {}), runtimeUpdates: res.data };
            renderShellStatus({ forceSettings: true });
            showToast(res.data.hasUpdates ? ('发现 ' + res.data.updateCount + ' 个运行环境可更新') : '当前运行环境已是最新版本');
          } else {
            showToast(res?.error || '检查运行环境更新失败');
          }
          return;
        }
        if (act === 'open-errors') {
          Object.assign(state,{errorSession:'',preset:'all',errorModel:'',errorCode:'all',day:'',account:'all'});
          await open('models'); return;
        }
        if (act === 'goto-settings' || act === 'goto-update-settings') { switchView('settings', { settingsSection: 'system' }); return; }
        if (act === 'hide-to-tray') { postHostMessage({ action: 'hideToTray' }); return; }
        if (act === 'open-external') { postHostMessage({ action: 'openExternal' }); return; }
        if (act === 'exit-app') { postHostMessage({ action: 'exitApp' }); return; }
        if (act === 'reattach-cdp') {
          showToast('正在重新探测并吸附...');
          await postApi('/api/cdp/reattach', {}).catch(() => {});
          await fetchStatus();
          showToast('已完成重新探测');
          return;
        }
        if (act === 'patch-debug') {
          const res = await postApi('/api/launcher/patch-debug', {}).catch(() => null);
          showToast(res?.ok ? '快捷方式调试参数已就绪' : (res?.error || '快捷方式配置失败'));
          return;
        }
        if (act === 'relaunch-t3-privacy' || act === 'relaunch-t3-typography') {
          await performRelaunchT3({
            title: act === 'relaunch-t3-typography' ? '重启 T3 Code 使字体配置生效' : '重启 T3 Code 使隐私规则生效',
            message: act === 'relaunch-t3-typography'
              ? '将优雅关闭当前 T3 Code 窗口并立即以吸附模式重新启动，以应用新的字体与显示配置（不会丢失已保存会话），是否继续？'
              : '将优雅关闭当前 T3 Code 窗口并立即以吸附模式重新启动，以使隐私环境变量生效（不会丢失已保存会话），是否继续？',
            confirmText: '立即重启',
            toastText: '正在重启 T3 Code 并等待自动吸附...'
          });
          return;
        }
        if (act === 'apply-t3-typography-codex') {
          const res = await postApi('/api/t3/typography/apply', { preset: 'codex' }).catch(() => null);
          if (res?.ok && res.data) {
            statusData = { ...(statusData || {}), t3Typography: res.data };
            renderShellStatus({ forceSettings: true });
            showToast(res.data.restartRequired ? '已应用 Codex 风格，请重启 T3 Code 生效' : (res.data.liveSynced ? '已应用 Codex 风格并实时生效' : '已应用 Codex 风格'));
          } else {
            showToast(res?.error || '应用 Codex 风格失败');
          }
          return;
        }
        if (act === 'reset-t3-typography') {
          const res = await postApi('/api/t3/typography/reset', {}).catch(() => null);
          if (res?.ok && res.data) {
            statusData = { ...(statusData || {}), t3Typography: res.data };
            renderShellStatus({ forceSettings: true });
            showToast(res.data.restartRequired ? '已恢复 T3 默认字体设置，请重启 T3 Code 生效' : (res.data.liveSynced ? '已恢复 T3 默认字体设置并实时生效' : '已恢复 T3 默认字体设置'));
          } else {
            showToast(res?.error || '恢复默认字体设置失败');
          }
          return;
        }
        if (act === 'save-t3-typography-font') {
          const input = viewSettingsEl?.querySelector('[data-t3-typo-input="fontFamilySans"]');
          const fontFamilySans = String(input?.value || '').trim();
          const res = await postApi('/api/t3/typography/apply', { fontFamilySans }).catch(() => null);
          if (res?.ok && res.data) {
            statusData = { ...(statusData || {}), t3Typography: res.data };
            renderShellStatus({ forceSettings: true });
            showToast(res.data.restartRequired ? '界面字体已保存，请重启 T3 Code 生效' : (res.data.liveSynced ? '界面字体已保存并实时生效' : '界面字体已保存'));
          } else {
            showToast(res?.error || '保存界面字体失败');
          }
          return;
        }
        if (act === 'sync-antigravity-rules' || act === 'force-sync-antigravity-rules') {
          const force = act === 'force-sync-antigravity-rules';
          const res = await postApi('/api/antigravity/rules/apply', { force }).catch(() => null);
          if (res?.ok && res.data) {
            statusData = { ...(statusData || {}), antigravityRules: res.data };
            renderShellStatus({ forceSettings: true });
            showToast(res.data.lastError ? ('同步异常：' + res.data.lastError) : ('已同步 ' + res.data.syncedCount + '/' + res.data.totalCount + ' 个规则目标'));
          } else {
            showToast(res?.error || '同步 Antigravity 规则失败');
          }
          return;
        }
        if (act === 'save-antigravity-rules-content') {
          const input = viewSettingsEl?.querySelector('[data-ag-rule-input="customContent"]');
          const customContent = String(input?.value || '');
          const res = await postApi('/api/antigravity/rules/apply', { mode: 'custom', customContent }).catch(() => null);
          if (res?.ok && res.data) {
            statusData = { ...(statusData || {}), antigravityRules: res.data };
            await fetchStatus();
            renderShellStatus({ forceSettings: true });
            showToast(res.data.lastError ? ('同步异常：' + res.data.lastError) : '自定义规则已保存并同步（新开对话生效）');
          } else {
            showToast(res?.error || '保存自定义规则失败');
          }
          return;
        }
        if (act === 'reset-antigravity-rules') {
          const res = await postApi('/api/antigravity/rules/reset', {}).catch(() => null);
          if (res?.ok && res.data) {
            statusData = { ...(statusData || {}), antigravityRules: res.data };
            await fetchStatus();
            renderShellStatus({ forceSettings: true });
            showToast(res.data.lastError ? ('恢复异常：' + res.data.lastError) : '已恢复内置极简版规则');
          } else {
            showToast(res?.error || '恢复内置规则失败');
          }
          return;
        }
        if (act === 'save-codex-prewarm-config') {
          const card = viewSettingsEl?.querySelector('[data-pt-codex-prewarm-card]');
          if (!card) return;
          const workStart = String(card.querySelector('[data-codex-prewarm-input="workStart"]')?.value || '10:00').trim();
          const workEnd = String(card.querySelector('[data-codex-prewarm-input="workEnd"]')?.value || '20:00').trim();
          const burnDurationMinutes = Number(card.querySelector('[data-codex-prewarm-input="burnDurationMinutes"]')?.value || 120);
          const bufferMinutes = Number(card.querySelector('[data-codex-prewarm-input="bufferMinutes"]')?.value || 5);
          const accountId = String(card.querySelector('[data-codex-prewarm-input="accountId"]')?.value || 'codex').trim();
          const minWeeklyRemainingPercent = Number(card.querySelector('[data-codex-prewarm-input="minWeeklyRemainingPercent"]')?.value ?? 10);
          const weekdays = [...card.querySelectorAll('[data-codex-prewarm-weekday]:checked')].map(el => Number(el.getAttribute('data-codex-prewarm-weekday'))).filter(Number.isInteger);
          if (!weekdays.length) {
            showToast('请至少选择一个生效工作日');
            return;
          }
          const res = await postApi('/api/codex/prewarm/apply', {
            workStart,
            workEnd,
            burnDurationMinutes,
            bufferMinutes,
            accountId,
            minWeeklyRemainingPercent,
            weekdays
          }).catch(() => null);
          if (res?.ok && res.data) {
            statusData = { ...(statusData || {}), codexPrewarm: res.data };
            await fetchStatus();
            renderShellStatus({ forceSettings: true });
            showToast('已保存预热参数 · 锚点 ' + (res.data.anchors || []).join(' / '));
          } else {
            showToast(res?.error || '保存 Codex 预热参数失败');
          }
          return;
        }
        if (act === 'trigger-codex-prewarm') {
          const btnEl = target.closest?.('[data-pt-action]');
          if (btnEl) btnEl.disabled = true;
          showToast('正在以极简 Token 触发 Codex 5h 预热...');
          const res = await postApi('/api/codex/prewarm/trigger', { force: true }).catch(() => null);
          if (res?.ok && res.data) {
            if (res.data.status) statusData = { ...(statusData || {}), codexPrewarm: res.data.status };
            await fetchStatus();
            renderShellStatus({ forceSettings: true });
            if (res.data.ok && res.data.triggered) {
              showToast('预热成功（消耗 ' + (res.data.tokens?.totalTokens || 0) + ' tokens）');
            } else if (res.data.skipped) {
              showToast(res.data.reasonLabel || '已跳过本次预热');
            } else {
              showToast(res.data.error || 'Codex 预热失败');
            }
          } else {
            renderShellStatus({ forceSettings: true });
            showToast(res?.error || 'Codex 预热执行失败');
          }
          return;
        }
        if (act === 'pick-t3-exe') {
          postHostMessage({ action: 'pickT3Executable' });
          return;
        }
        if (act === 'save-t3-exe') {
          const input = viewSettingsEl?.querySelector('[data-t3-exe-input]');
          const val = String(input?.value || '').trim();
          if (await saveSetting('t3ExecutablePath', { t3ExecutablePath: val }, { forceSettings: true })) {
            await fetchStatus({ fresh: true });
            showToast(val ? 'T3 Code 路径已保存' : '已恢复自动检测 T3 Code 路径');
          }
          return;
        }
        if (act === 'clear-t3-exe') {
          if (await saveSetting('t3ExecutablePath', { t3ExecutablePath: '' }, { forceSettings: true })) {
            await fetchStatus({ fresh: true });
            showToast('已恢复自动检测 T3 Code 路径');
          }
          return;
        }
        if (act === 't3-primary') {
          const primaryBtn = target.closest?.('[data-pt-action="t3-primary"]');
          const mode = primaryBtn?.dataset?.mode;
          if (mode === 'enable-attach') {
            await postApi('/api/cdp/toggle', { enabled: true }).catch(() => {});
            await fetchStatus();
            showToast('已开启自动吸附');
            return;
          }
          if (mode === 'focus') {
            if (hasWebViewBridge) {
              postHostMessage({ action: 'focusT3Window' });
              return;
            }
            if (t3LaunchBusy) return;
            t3LaunchBusy = true;
            renderShellStatus();
            try {
              const res = await postApi('/api/t3/launch', {}).catch(() => null);
              if (res?.ok) {
                showToast(res.data?.action === 'focused' ? '已切换到 T3 Code' : '已启动 T3 Code');
              } else {
                showToast(res?.error || '打开 T3 Code 失败');
              }
            } finally {
              t3LaunchBusy = false;
              renderShellStatus();
            }
            return;
          }
          if (mode === 'relaunch') {
            await performRelaunchT3({
              title: '重启 T3 Code 并吸附',
              message: '将优雅关闭当前 T3 Code 主窗口并立即以吸附模式重新启动（不会丢失已保存会话），是否继续？',
              confirmText: '重启并吸附',
              toastText: '正在重启 T3 Code 并吸附...'
            });
            return;
          }
          if (mode === 'launch') {
            if (t3LaunchBusy) return;
            t3LaunchBusy = true;
            renderShellStatus();
            showToast('正在以吸附模式启动 T3 Code...');
            let needsRestartPrompt = false;
            try {
              const res = await postApi('/api/t3/launch', {}).catch(() => null);
              if (res?.ok) {
                showToast(res.data?.action === 'focused' ? '已切换到 T3 Code' : '已启动 T3 Code，正在等待自动吸附...');
                setTimeout(() => { fetchStatus({ fresh: true }); }, 1200);
                setTimeout(() => { fetchStatus({ fresh: true }); }, 2800);
              } else if (res?.code === 'needs_restart') {
                needsRestartPrompt = true;
              } else {
                showToast(res?.error || '启动 T3 Code 失败');
              }
            } finally {
              t3LaunchBusy = false;
              renderShellStatus();
            }
            if (needsRestartPrompt) {
              await performRelaunchT3({
                title: '重启 T3 Code 并吸附',
                message: '检测到 T3 Code 正在运行但未开启调试端口。\\n\\n将优雅关闭当前 T3 Code 主窗口并立即以吸附模式重新启动（不会丢失已保存会话），是否继续？',
                confirmText: '重启并吸附',
                toastText: '正在重启 T3 Code 并吸附...'
              });
            }
          }
          return;
        }
        if (act === 'open-quotas') { switchView('quotas'); return; }
        if (act === 'open-dashboard') { switchView('overview'); return; }
        if (act === 'toggle-hide-email') { state.hideEmail = !state.hideEmail; renderActiveView(); return; }
        if (act === 'refresh') {
          setRefreshBusy(true);
          showToast('正在刷新数据...');
          try {
            const [, updated] = await Promise.all([fetchStatus(), fetchDash({ force: true })]);
            if (updated) showToast('数据已更新');
          } finally {
            setRefreshBusy(false);
          }
          return;
        }
        if (act === 'toggle-theme') {
          const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
          const next = isDark ? 'light' : 'dark';
          lastThemeMutationAt = Date.now();
          applyTheme(next, { notifyHost: true, animate: true });
          if (!await saveSetting('theme', { theme: next }) && !pendingSettings.has('theme')) {
            applyTheme(statusData?.settings?.theme || boot.theme, { notifyHost: true });
          }
          return;
        }

        const qDriver = target.closest?.('[data-pt-quota-driver]')?.getAttribute('data-pt-quota-driver');
        if (qDriver) { state.quotaDriver = qDriver; renderActiveView(); return; }
        const qView = target.closest?.('[data-pt-quota-view]')?.getAttribute('data-pt-quota-view');
        if (qView) { state.quotaView = qView; renderActiveView(); return; }
        const inspectAcc = target.closest?.('[data-pt-inspect-account]')?.getAttribute('data-pt-inspect-account');
        if (inspectAcc) {
          state.account = inspectAcc;
          state.page = 1;
          switchView('overview');
          fetchDash();
          return;
        }
        const modelSort = target.closest?.('[data-pt-model-sort]')?.getAttribute('data-pt-model-sort');
        if (modelSort) {
          const prev = state.modelSort || 'totalTokens';
          state.modelSortDir = prev === modelSort ? -(state.modelSortDir || -1) : (modelSort === 'modelId' ? 1 : -1);
          state.modelSort = modelSort;
          renderActiveView();
          return;
        }
        const modelReq = target.closest?.('[data-pt-model-requests]')?.getAttribute('data-pt-model-requests');
        if (modelReq) {
          Object.assign(state, {
            model: modelReq,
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
            page: 1
          });
          switchView('requests');
          fetchDash();
          return;
        }
        const tab = target.closest?.('[data-pt-tab]')?.getAttribute('data-pt-tab');
        if (tab) { switchView(tab); return; }
        const hm = target.closest?.('[data-pt-heatmap]')?.getAttribute('data-pt-heatmap');
        if (hm) {
          state.heatmapMetric = normalizeHeatmapMetric(hm);
          try { localStorage.setItem('t3tools.heatmapMetric', state.heatmapMetric); } catch {}
          renderActiveView();
          return;
        }
        const pgEl = target.closest?.('[data-pt-page]');
        if (pgEl && !pgEl.disabled) {
          state.page = Number(pgEl.getAttribute('data-pt-page')) || 1;
          fetchDash({ partialRequestsOnly: true });
        }
      });

      document.body.addEventListener('change', async e => {
        if (e.target.dataset.alertSetting) {
          const key = e.target.dataset.alertSetting;
          const value = e.target.type === 'number' ? e.target.valueAsNumber * (key.endsWith('Ms') ? 1000 : 1)
            : key === 'mode' ? e.target.value : e.target.checked;
          const saved = await saveSetting('alert.' + key, { alertConfig: { [key]: value } }, { forceSettings: key === 'enabled' || key === 'mode' });
          if (saved) showToast('设置已保存');
          else if (e.target.type === 'number' && statusData?.settings?.alertConfig) {
            e.target.value = statusData.settings.alertConfig[key] / (key.endsWith('Ms') ? 1000 : 1);
          }
          return;
        }
        if (e.target.dataset.bridgeServer) {
          const key = e.target.dataset.bridgeServer;
          if (key === 'enabled' || key === 'bindMode') {
            const value = key === 'enabled' ? Boolean(e.target.checked) : e.target.value;
            if (await saveSetting('remoteBridge.server.' + key, { remoteBridge: { server: { [key]: value } } })) {
              remoteBridgeUi.serverDirty = false;
              await fetchStatus();
              forceRenderRemoteBridgeSlot();
              showToast(key === 'enabled' ? (value ? '已开启本机只读共享' : '已关闭本机只读共享') : '监听方式已更新');
            } else {
              forceRenderRemoteBridgeSlot();
            }
          }
          return;
        }
        if (e.target.dataset.bridgePeerToggle || e.target.dataset.bridgeDiscover) {
          const discover = e.target.dataset.bridgeDiscover;
          const peerId = discover || e.target.dataset.bridgePeerToggle;
          const enabled = Boolean(e.target.checked);
          const res = await postApi('/api/remote-bridge/peers/toggle', discover ? { peerId, autoDiscover: enabled } : { peerId, enabled }).catch(() => null);
          if (res?.ok) {
            await fetchStatus();
            forceRenderRemoteBridgeSlot();
            showToast(discover ? (enabled ? '已开启自动发现' : '已切换为固定地址') : enabled ? '已启用远端节点' : '已停用远端节点');
          } else {
            showToast(formatRemoteBridgeErrorMessage(res?.error || 'BRIDGE_ACTION_FAILED'));
            forceRenderRemoteBridgeSlot();
          }
          return;
        }
        if (e.target.dataset.bridgeLoopback) {
          remoteBridgeUi.allowLoopbackTunnel = Boolean(e.target.checked);
          return;
        }
        if (e.target.dataset.t3TypoSetting) {
          const key = e.target.dataset.t3TypoSetting;
          const payload = key === 'disableFontSmoothing'
            ? { fontSmoothing: !Boolean(e.target.checked) }
            : { [key]: Number(e.target.value) };
          const res = await postApi('/api/t3/typography/apply', payload).catch(() => null);
          if (res?.ok && res.data) {
            statusData = { ...(statusData || {}), t3Typography: res.data };
            renderShellStatus({ forceSettings: true });
            showToast(res.data.restartRequired ? '字体设置已保存，请重启 T3 Code 生效' : (res.data.liveSynced ? '字体设置已保存并实时生效' : '字体设置已保存'));
          } else {
            showToast(res?.error || '保存字体设置失败');
            renderShellStatus({ forceSettings: true });
          }
          return;
        }
        if (e.target.dataset.agRuleSetting) {
          const key = e.target.dataset.agRuleSetting;
          const value = Boolean(e.target.checked);
          const res = await postApi('/api/antigravity/rules/apply', { [key]: value }).catch(() => null);
          if (res?.ok && res.data) {
            statusData = { ...(statusData || {}), antigravityRules: res.data };
            await fetchStatus();
            renderShellStatus({ forceSettings: true });
            if (res.data.lastError) {
              showToast('应用失败：' + res.data.lastError);
            } else if (key === 'enabled') {
              showToast(value ? ('已启用并同步 ' + (res.data.syncedCount || 0) + '/' + (res.data.totalCount || 0) + ' 个目标（新开对话生效）') : '已关闭并无损还原托管规则');
            } else {
              showToast(value ? '已开启原生 ~/.gemini 目录同步' : '已关闭并还原原生 ~/.gemini 规则');
            }
          } else {
            showToast(res?.error || '保存 Antigravity 规则设置失败');
            renderShellStatus({ forceSettings: true });
          }
          return;
        }
        if (e.target.dataset.codexPrewarmSetting) {
          const key = e.target.dataset.codexPrewarmSetting;
          const value = Boolean(e.target.checked);
          const res = await postApi('/api/codex/prewarm/apply', { [key]: value }).catch(() => null);
          if (res?.ok && res.data) {
            statusData = { ...(statusData || {}), codexPrewarm: res.data };
            await fetchStatus();
            renderShellStatus({ forceSettings: true });
            if (key === 'enabled') {
              showToast(value ? ('已开启 Codex 5h 自动预热（锚点 ' + (res.data.anchors || []).join(' / ') + '）') : '已关闭 Codex 5h 自动预热');
            } else {
              showToast(value ? '已开启重置后空闲自动补开' : '已关闭重置后空闲自动补开');
            }
          } else {
            showToast(res?.error || '保存 Codex 预热设置失败');
            renderShellStatus({ forceSettings: true });
          }
          return;
        }
        if (e.target.dataset.privacySetting) {
          const key = e.target.dataset.privacySetting;
          const value = Boolean(e.target.checked);
          if (await saveSetting('privacyGuard.' + key, { privacyGuard: { [key]: value } })) {
            await fetchStatus();
            const pg = statusData?.privacyGuard;
            if (pg?.applying) {
              showToast('设置已保存，正在后台应用隐私规则...');
              setTimeout(() => { fetchStatus(); }, 1500);
            } else if (pg?.lastError) {
              showToast('保存失败：' + pg.lastError);
            } else if (key === 'blockTelemetryAndTracing' && value && pg?.restartRequired) {
              showToast('隐私规则已写入，请重启 T3 Code 使后端继承新环境');
            } else {
              showToast('隐私防护设置已生效');
            }
          }
          return;
        }
        if (e.target.dataset.syncSetting) {
          const key = e.target.dataset.syncSetting;
          const value = e.target.type === 'checkbox' ? Boolean(e.target.checked) : e.target.value.trim();
          const patch = { [key]: value };
          if (key === 'enabled' && value) {
            const dirInput = document.querySelector('#settings-multi-machine-sync-slot [data-sync-setting="syncDir"]');
            if (dirInput && dirInput.value.trim()) patch.syncDir = dirInput.value.trim();
          }
          if (await saveSetting('multiMachineSync.' + key, { multiMachineSync: patch })) {
            showToast('设置已保存');
            await fetchStatus();
            await fetchDash();
          }
          return;
        }
        if (e.target.dataset.appUpdateSetting) {
          const key = e.target.dataset.appUpdateSetting;
          const value = key === 'checkIntervalMinutes' ? Number(e.target.value) : Boolean(e.target.checked);
          if (await saveSetting('appUpdates.' + key, { appUpdates: { [key]: value } }, { forceSettings: key === 'autoCheck' })) {
            showToast('设置已保存');
            fetchStatus();
          }
          return;
        }
        const settingEl = e.target.closest?.('[data-pt-setting]');
        if (settingEl) {
          const key = settingEl.getAttribute('data-pt-setting');
          const val = settingEl.type === 'checkbox' ? Boolean(settingEl.checked) : settingEl.value;
          if (await saveSetting(key, { [key]: val }, { forceSettings: key === 'showOverviewCard' || key === 'highlightSidebarStatus' || key === 'autoAttachT3' })) showToast('设置已保存');
          return;
        }
        const hostSettingEl = e.target.closest?.('[data-pt-host-setting="launchOnStartup"]');
        if (hostSettingEl) {
          const val = Boolean(hostSettingEl.checked);
          if (!await saveSetting('launchOnStartup', { launchOnStartup: val })) return;
          hostSettingEl.checked = val;
          postHostMessage({ action: 'setAutoStart', enabled: val });
          showToast(val ? '已开启开机自动启动' : '已关闭开机自动启动');
          return;
        }
        const sortEl = e.target.closest?.('[data-pt-quota-sort]');
        if (sortEl) {
          state.quotaSort = sortEl.value || 'remaining';
          renderActiveView();
          return;
        }
        const el = e.target.closest?.('[data-pt-filter]');
        if (!el) return;
        const k = el.getAttribute('data-pt-filter');
    if (k === 'session') return;
        state[k] = (k === 'onlyAnomalies' || k === 'onlyModelMismatch' || k === 'includeRetried' || k === 'errorOnlyToday') ? Boolean(el.checked) : el.value;
        state.page = 1;
        const partial = activeView === 'requests' && (k === 'model' || k === 'status' || k === 'errorCode' || k === 'onlyAnomalies' || k === 'onlyModelMismatch');
        fetchDash({ partialRequestsOnly: partial });
      });

      let searchTimer = null;
      document.body.addEventListener('input', e => {
        const bridgeSrvInput = e.target.closest?.('[data-bridge-server]');
        if (bridgeSrvInput && ['port', 'bindHost', 'advertiseUrl', 'machineLabel'].includes(bridgeSrvInput.dataset?.bridgeServer)) {
          remoteBridgeUi.serverDirty = true;
          const resetBtn = document.querySelector('#settings-remote-bridge-slot [data-bridge-reset-btn]');
          if (resetBtn) resetBtn.style.display = '';
          return;
        }
        const bridgeInput = e.target.closest?.('[data-bridge-pairing-input]');
        if (bridgeInput) {
          const raw = String(bridgeInput.value || '').trim();
          clearTimeout(bridgeParseTimer);
          const seq = ++bridgeParseSeq;
          if (!raw) {
            remoteBridgeUi.parsedPreview = null;
            remoteBridgeUi.previewError = '';
            updateStandaloneBridgePreviewDom();
            return;
          }
          bridgeParseTimer = setTimeout(async () => {
            const res = await postApi('/api/remote-bridge/parse-code', { code: raw }).catch(() => null);
            if (seq !== bridgeParseSeq) return;
            if (res?.ok && res.data) {
              remoteBridgeUi.parsedPreview = res.data;
              remoteBridgeUi.previewError = '';
            } else {
              remoteBridgeUi.parsedPreview = null;
              remoteBridgeUi.previewError = formatRemoteBridgeErrorMessage(res?.error || 'Invalid pairing code');
            }
            updateStandaloneBridgePreviewDom();
          }, 180);
          return;
        }
        const el = e.target.closest?.('[data-pt-filter="session"]');
        if (!el) return;
        state.session = el.value;
        state.page = 1;
        dashReqSeq++;
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => fetchDash({ partialRequestsOnly: true }), 250);
      });

      document.addEventListener('keydown', e => {
        if (e.key === 'Escape' && activeConfirmModal) {
          e.preventDefault();
          closeConfirmDialog(false);
          return;
        }
        if (e.key === 'Enter' && e.target?.dataset?.t3TypoInput === 'fontFamilySans') {
          e.preventDefault();
          viewSettingsEl?.querySelector('[data-pt-action="save-t3-typography-font"]')?.click();
          return;
        }
        if (e.key === 'Escape' && !e.defaultPrevented) {
          if (closePtPopMenu()) { e.preventDefault(); return; }
          if (activeView === 'requests' && state.detailId) {
            const back = viewRequestsEl.querySelector('[data-pt-led-back]');
            if (back) { e.preventDefault(); back.click(); }
          }
        }
      });

      document.body.addEventListener('toggle', e => {
        const key = e.target?.getAttribute?.('data-pt-details-key');
        if (!key) return;
        if (e.target.open) openSettingsDetails.add(key);
        else openSettingsDetails.delete(key);
      }, true);

      window.addEventListener('resize', () => {
        positionSegsThumb(viewDataHeadEl, { animate: false });
        syncSettingsThemeSegs({ animate: false });
      });

      // Boot
      const initialView = document.getElementById('view-' + activeView);
      if (initialView && activeView !== 'settings') initialView.innerHTML = '<div class="pt-card" style="text-align:center;padding:36px;">正在加载数据...</div>';
      switchView(activeView, { resetScroll: false });
      fetchDash({ opening: true });
      fetchStatus({ fresh: true });
      setInterval(() => {
        if (!document.hidden) {
          fetchStatus();
        }
      }, 3000);
    })();
  </script>
</body>
</html>`;
}
