import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildClientBundle } from '../src/ui/bundle.mjs';

// Use a real Shadow DOM and font metrics. The string-only DOM fixtures can't detect
// a lost keyboard focus, a restarted animation, or a displaced composer action.
test('live polls preserve controls, numeric column positions and step scroll', t => {
  const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles]
    .filter(Boolean).map(dir => join(dir, 'Microsoft/Edge/Application/msedge.exe')).find(existsSync);
  if (!edge) return t.skip('Requires Microsoft Edge for layout measurements');

  const dir = mkdtempSync(join(tmpdir(), 't3tools-live-widgets-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const page = join(dir, 'widgets.html');
  writeFileSync(join(dir, 'client.js'), buildClientBundle({ transport: 'cdp' }));
  writeFileSync(page, `<!doctype html><meta charset="utf-8">
    <aside data-slot="sidebar" style="width:256px"></aside>
    <div data-chat-composer-footer style="display:flex;height:32px">
      <button data-chat-composer-actions="right">+</button>
    </div>
    <output id="result">pending</output>
    <script>
      const live = {
        settings: { overviewMode: 'fixed' },
        thread: {
          threadId: 'thread-1', run: { status: 'running', durationMs: 1000 },
          steps: Array.from({length: 10}, (_, i) => ({title: 'step ' + i, durationMs: 200}))
        },
        context: { liveStreaming: true, liveTps: 9, ttftMs: 1200, usedPercent: 9, cacheHitPercent: 99, cacheRemainingMs: 65000 },
        todayUsage: { totalTokens: 932000, costUsd: 9.9, requests: 1 }
      };
      window.__t3ToolsBridge = raw => {
        window.__t3ToolsReceive(JSON.parse(raw).id, { ok: true, data: structuredClone(live) });
      };
    </script>
    <script src="client.js"></script>
    <script>
      const poll = async () => {
        window.dispatchEvent(new Event('focus'));
        await new Promise(resolve => setTimeout(resolve, 0));
      };
      const result = document.getElementById('result');
      (async () => {
        await poll();
        const bar = document.getElementById('t3tools-composer').shadowRoot;
        const sidebar = document.getElementById('t3tools-sidebar-btn').shadowRoot;
        const overview = document.getElementById('t3tools-overview').shadowRoot;
        const measure = () => [
          ...bar.querySelectorAll('[data-usage]'), document.querySelector('[data-chat-composer-actions]'),
          ...sidebar.querySelectorAll('.pt-sidebar-metric, .pt-sidebar-sep')
        ].map(el => [el.getBoundingClientRect().x, el.getBoundingClientRect().width]);
        const before = measure();
        const cache = bar.querySelector('[data-usage="cache"]');
        const tip = cache.querySelector('.pt-usage-tip');
        const icon = bar.querySelector('[data-usage="speed"] svg');
        cache.focus();
        live.context.cacheRemainingMs = 62000;
        await poll();
        const keptFocus = bar.activeElement === cache;
        const updatedTip = tip.isConnected && tip.textContent.includes('1m02s');

        const button = sidebar.querySelector('[data-pt-action="open-dashboard"]');
        button.focus();
        overview.querySelector('.pt-step-list').scrollTop = 40;
        live.thread.run.durationMs = 3000;
        Object.assign(live.context, {liveTps: 128, ttftMs: 10500, cacheHitPercent: 100, usedPercent: 100, cacheRemainingMs: 0});
        Object.assign(live.todayUsage, {totalTokens: 1500000, costUsd: 10.23, requests: 2});
        await poll();
        const checks = {
          before, after: measure(), keptFocus, updatedTip, keptIcon: icon.isConnected,
          expired: !tip.querySelector('.pt-usage-tip-tag'),
          speed: bar.querySelector('[data-usage="speed"] .pt-usage-value').textContent,
          keptButton: sidebar.activeElement === button, updatedCost: button.title.includes('$10.23'),
          scroll: overview.querySelector('.pt-step-list').scrollTop
        };
        const aside = sidebar.host.parentElement;
        checks.sidebarSizes = [[256, ''], [192, '8px'], [320, '10px']].map(([width, inset]) => {
          aside.style.width = width + 'px';
          aside.style.setProperty('--sidebar-content-inset', inset);
          const bounds = aside.getBoundingClientRect();
          const rect = button.getBoundingClientRect();
          const fits = [...sidebar.querySelectorAll('.pt-sidebar-metric')].every(el => el.scrollWidth <= el.clientWidth);
          return [rect.left - bounds.left, bounds.right - rect.right, fits];
        });
        return checks;
      })().then(data => result.textContent = JSON.stringify(data))
        .catch(error => result.textContent = error.stack)
        .finally(() => window.__t3Tools?.dispose());
    </script>`);
  const html = execFileSync(edge, [
    '--headless', '--no-first-run', '--disable-background-networking', '--disable-extensions', '--disable-sync',
    '--user-data-dir=' + join(dir, 'profile'), '--virtual-time-budget=1000', '--dump-dom',
    pathToFileURL(page).href + '#/env-1/thread-1'
  ], { windowsHide: true, encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] });
  const output = html.match(/<output id="result">([\s\S]*?)<\/output>/)?.[1];
  assert.ok(output?.startsWith('{'), output || 'Missing widget measurements');
  const { before, after, ...checks } = JSON.parse(output);
  assert.deepEqual(after, before);
  assert.deepEqual(checks, {
    keptFocus: true, updatedTip: true, keptIcon: true, expired: true, speed: '128tok/s',
    keptButton: true, updatedCost: true, scroll: 40,
    sidebarSizes: [[4, 4, true], [4, 4, true], [5, 5, true]]
  });
});
