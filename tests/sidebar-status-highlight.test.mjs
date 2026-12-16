import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runInNewContext } from 'node:vm';
import { setTimeout as delay } from 'node:timers/promises';

import { createT3StateAdapter } from '../src/adapters/t3-state.mjs';
import { DEFAULT_SETTINGS, createSettingsStore, sanitizeSettingsPatch } from '../src/core/settings.mjs';
import { createRemoteBridge } from '../src/host/remote-bridge.mjs';
import {
  buildSanitizedRemoteSidebarStatusesPayload,
  validateRemoteSidebarStatusesPayload
} from '../src/host/remote-bridge-protocol.mjs';
import { buildClientBundle } from '../src/ui/bundle.mjs';

function createTempStateDb(dir, envId = '11111111-1111-4111-8111-111111111111') {
  const dbPath = join(dir, 'statev2.sqlite');
  const envPath = join(dir, 'environment-id');
  writeFileSync(envPath, `${envId}\n`, 'utf8');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT,
      title TEXT,
      default_provider TEXT,
      provider_instance_id TEXT,
      updated_at TEXT,
      archived_at TEXT,
      deleted_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT,
      ordinal INTEGER,
      provider TEXT,
      provider_instance_id TEXT,
      provider_thread_id TEXT,
      status TEXT,
      requested_at TEXT,
      completed_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_runtime_requests (
      runtime_request_id TEXT PRIMARY KEY,
      thread_id TEXT,
      kind TEXT,
      status TEXT,
      created_at TEXT,
      resolved_at TEXT,
      payload_json TEXT
    );
  `);
  return { db, dbPath, envPath, envId };
}

test('readSidebarThreadStatuses enforces priority, keeps needs-input even after visit/settle, and filters read/settled/archived rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 't3tools-sidebar-status-'));
  try {
    const { db, dbPath, envPath, envId } = createTempStateDb(dir);

    const insertThread = db.prepare(`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, title, updated_at, archived_at, deleted_at, payload_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const insertRun = db.prepare(`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, status, requested_at, completed_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const insertReq = db.prepare(`
      INSERT INTO orchestration_v2_projection_runtime_requests
        (runtime_request_id, thread_id, kind, status, created_at)
      VALUES (?, ?, ?, ?, ?)
    `);

    // 1. Thread with pending approval AND running run AND recent lastVisitedAt -> MUST stay needs-input
    insertThread.run(
      'thread-approval',
      'Approval task',
      '2026-12-15T10:05:00.000Z',
      null,
      null,
      JSON.stringify({ lastVisitedAt: '2026-12-15T10:10:00.000Z', settledOverride: 'settled', settledAt: '2026-12-15T10:10:00.000Z' })
    );
    insertRun.run('run-a1', 'thread-approval', 1, 'running', '2026-12-15T10:00:00.000Z', null);
    insertReq.run('req-a1', 'thread-approval', 'approval', 'pending', '2026-12-15T10:01:00.000Z');
    insertReq.run('req-a2', 'thread-approval', 'approval', 'pending', '2026-12-15T10:02:00.000Z');

    // 2. Thread with pending user_input request -> needs-input (kind: user_input)
    insertThread.run(
      'thread-question',
      'Question task',
      '2026-12-15T10:05:00.000Z',
      null,
      null,
      JSON.stringify({ lastVisitedAt: '2026-12-15T10:06:00.000Z' })
    );
    insertReq.run('req-q1', 'thread-question', 'user_input', 'pending', '2026-12-15T10:03:00.000Z');

    // 3. Running thread (plus a queued follow-up run) -> running (not queued)
    insertThread.run(
      'thread-running',
      'Running task',
      '2026-12-15T10:05:00.000Z',
      null,
      null,
      JSON.stringify({ lastVisitedAt: '2026-12-15T10:05:00.000Z' })
    );
    insertRun.run('run-r1', 'thread-running', 1, 'running', '2026-12-15T10:00:00.000Z', null);
    insertRun.run('run-r2', 'thread-running', 2, 'queued', '2026-12-15T10:01:00.000Z', null);

    // 4. Unread failed thread (completedAt > lastVisitedAt)
    insertThread.run(
      'thread-failed',
      'Failed task',
      '2026-12-15T10:04:00.000Z',
      null,
      null,
      JSON.stringify({ lastVisitedAt: '2026-12-15T10:01:00.000Z' })
    );
    insertRun.run('run-f1', 'thread-failed', 1, 'failed', '2026-12-15T10:02:00.000Z', '2026-12-15T10:04:00.000Z');

    // 5. Unread completed thread (never visited -> lastVisitedAt null)
    insertThread.run(
      'thread-done-unread',
      'Done unread',
      '2026-12-15T10:04:00.000Z',
      null,
      null,
      JSON.stringify({ lastVisitedAt: null })
    );
    insertRun.run('run-d1', 'thread-done-unread', 1, 'completed', '2026-12-15T10:00:00.000Z', '2026-12-15T10:04:00.000Z');

    // 6. Read completed thread (lastVisitedAt >= completedAt) -> excluded
    insertThread.run(
      'thread-done-read',
      'Done read',
      '2026-12-15T10:04:00.000Z',
      null,
      null,
      JSON.stringify({ lastVisitedAt: '2026-12-15T10:04:05.000Z' })
    );
    insertRun.run('run-dr1', 'thread-done-read', 1, 'completed', '2026-12-15T10:00:00.000Z', '2026-12-15T10:04:00.000Z');

    // 7. Settled completed thread (even with old lastVisitedAt) -> excluded
    insertThread.run(
      'thread-settled',
      'Settled task',
      '2026-12-15T10:04:00.000Z',
      null,
      null,
      JSON.stringify({ lastVisitedAt: '2026-12-15T09:50:00.000Z', settledOverride: 'settled', settledAt: '2026-12-15T10:04:01.000Z' })
    );
    insertRun.run('run-s1', 'thread-settled', 1, 'completed', '2026-12-15T10:00:00.000Z', '2026-12-15T10:04:00.000Z');

    // 8. Archived / deleted / subagent -> excluded
    insertThread.run('thread-archived', 'Archived', '2026-12-15T10:04:00.000Z', '2026-12-15T10:05:00.000Z', null, '{}');
    insertRun.run('run-ar1', 'thread-archived', 1, 'completed', '2026-12-15T10:00:00.000Z', '2026-12-15T10:04:00.000Z');
    insertThread.run('thread:subagent:1', 'Sub', '2026-12-15T10:04:00.000Z', null, null, '{}');
    insertRun.run('run-sub1', 'thread:subagent:1', 1, 'running', '2026-12-15T10:00:00.000Z', null);

    const adapter = createT3StateAdapter({ stateDbPath: dbPath, environmentIdPath: envPath });
    const nowWithinHour = Date.parse('2026-12-15T10:30:00.000Z');
    const first = adapter.readSidebarThreadStatuses(nowWithinHour);

    assert.equal(first.environmentId, envId);
    assert.deepEqual(first.counts, { needsInput: 2, running: 1, unreadFailed: 1, unreadDone: 1, recent: 1 });
    assert.equal(first.threads['thread-approval'].state, 'needs-input');
    assert.equal(first.threads['thread-approval'].pendingCount, 2);
    assert.equal(first.threads['thread-approval'].kind, 'approval');
    assert.equal(first.threads['thread-question'].state, 'needs-input');
    assert.equal(first.threads['thread-question'].kind, 'user_input');
    assert.equal(first.threads['thread-running'].state, 'running');
    assert.equal(first.threads['thread-running'].kind, 'running');
    assert.equal(first.threads['thread-failed'].state, 'unread-failed');
    assert.equal(first.threads['thread-done-unread'].state, 'unread-done');
    assert.equal(first.threads['thread-done-read'].state, 'recent', 'read thread completed within 1h should be marked recent');
    assert.equal(first.threads['thread-settled'], undefined);
    assert.equal(first.threads['thread-archived'], undefined);
    assert.equal(first.threads['thread:subagent:1'], undefined);

    // Once > 1 hour passes without DB writes, cache expires and thread-done-read reverts to plain
    const nowAfterHour = Date.parse('2026-12-15T11:05:00.000Z');
    const expired = adapter.readSidebarThreadStatuses(nowAfterHour);
    assert.equal(expired.threads['thread-done-read'], undefined, 'recent state must expire after 1 hour even without DB writes');
    assert.equal(expired.counts.recent, 0);

    // Resolve all pending requests on thread-approval -> transitions to running (its active run)
    db.prepare("UPDATE orchestration_v2_projection_runtime_requests SET status = 'resolved' WHERE thread_id = ?").run('thread-approval');
    const second = adapter.readSidebarThreadStatuses(nowWithinHour);
    assert.equal(second.threads['thread-approval'].state, 'running');
    assert.equal(second.counts.needsInput, 1);
    assert.equal(second.counts.running, 2);
    assert.equal(second.counts.recent, 1);

    adapter.close();
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readSidebarThreadStatuses classifies awaited pendingBackgroundTasks and active subagents as running (blue)', () => {
  const dir = mkdtempSync(join(tmpdir(), 't3tools-sidebar-waiting-'));
  try {
    const { db, dbPath, envPath } = createTempStateDb(dir);
    db.exec(`
      ALTER TABLE orchestration_v2_projection_threads ADD COLUMN active_provider_thread_id TEXT;
      CREATE TABLE orchestration_v2_projection_provider_threads (
        provider_thread_id TEXT PRIMARY KEY,
        thread_id TEXT,
        status TEXT,
        updated_at TEXT,
        payload_json TEXT
      );
      CREATE TABLE orchestration_v2_projection_subagents (
        subagent_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT,
        updated_at TEXT NOT NULL
      );
    `);

    const insertThread = db.prepare(`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, title, active_provider_thread_id, updated_at, archived_at, deleted_at, payload_json)
      VALUES (?, ?, ?, ?, NULL, NULL, ?)
    `);
    const insertRun = db.prepare(`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, status, requested_at, completed_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const insertPt = db.prepare(`
      INSERT INTO orchestration_v2_projection_provider_threads
        (provider_thread_id, thread_id, status, updated_at, payload_json)
      VALUES (?, ?, ?, ?, ?)
    `);
    const insertSub = db.prepare(`
      INSERT INTO orchestration_v2_projection_subagents
        (subagent_id, thread_id, status, started_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `);
    const insertReq = db.prepare(`
      INSERT INTO orchestration_v2_projection_runtime_requests
        (runtime_request_id, thread_id, kind, status, created_at)
      VALUES (?, ?, ?, ?, ?)
    `);

    // 1. Read/completed run + awaited background command -> running (kind: waiting), NOT recent (purple)
    insertThread.run(
      'thread-bg-wait',
      'Waiting bg command',
      'pt-bg-active',
      '2026-12-15T10:04:00.000Z',
      JSON.stringify({ lastVisitedAt: '2026-12-15T10:05:00.000Z' })
    );
    insertRun.run('run-bg1', 'thread-bg-wait', 4, 'completed', '2026-12-15T10:00:00.000Z', '2026-12-15T10:04:00.000Z');
    insertPt.run(
      'pt-bg-active',
      'thread-bg-wait',
      'idle',
      '2026-12-15T10:04:01.000Z',
      JSON.stringify({
        pendingBackgroundTasks: [
          { taskId: 'call_1', kind: 'command', description: 'release-local.ps1', awaited: true }
        ]
      })
    );

    // 2. Non-awaited daemon task (awaited: false) -> should NOT be running; falls back to recent
    insertThread.run(
      'thread-bg-daemon',
      'Daemon only',
      'pt-daemon-active',
      '2026-12-15T10:04:00.000Z',
      JSON.stringify({ lastVisitedAt: '2026-12-15T10:05:00.000Z' })
    );
    insertRun.run('run-dm1', 'thread-bg-daemon', 1, 'completed', '2026-12-15T10:00:00.000Z', '2026-12-15T10:04:00.000Z');
    insertPt.run(
      'pt-daemon-active',
      'thread-bg-daemon',
      'idle',
      '2026-12-15T10:04:01.000Z',
      JSON.stringify({
        pendingBackgroundTasks: [
          { taskId: 'call_daemon', kind: 'command', description: 'vite dev', awaited: false }
        ]
      })
    );

    // 3. Stale pendingBackgroundTasks on an inactive provider_thread after handoff -> ignored
    insertThread.run(
      'thread-bg-stale-pt',
      'Switched provider',
      'pt-new',
      '2026-12-15T10:04:00.000Z',
      JSON.stringify({ lastVisitedAt: '2026-12-15T10:05:00.000Z' })
    );
    insertRun.run('run-st1', 'thread-bg-stale-pt', 2, 'completed', '2026-12-15T10:00:00.000Z', '2026-12-15T10:04:00.000Z');
    insertPt.run(
      'pt-old',
      'thread-bg-stale-pt',
      'idle',
      '2026-12-15T10:01:00.000Z',
      JSON.stringify({ pendingBackgroundTasks: [{ taskId: 'call_old', awaited: true }] })
    );
    insertPt.run(
      'pt-new',
      'thread-bg-stale-pt',
      'idle',
      '2026-12-15T10:04:00.000Z',
      JSON.stringify({ pendingBackgroundTasks: [] })
    );

    // 4. Read/completed run + running child subagent -> running (kind: waiting)
    insertThread.run(
      'thread-sub-wait',
      'Waiting subagent',
      null,
      '2026-12-15T10:04:00.000Z',
      JSON.stringify({ lastVisitedAt: '2026-12-15T10:05:00.000Z' })
    );
    insertRun.run('run-sw1', 'thread-sub-wait', 1, 'completed', '2026-12-15T10:00:00.000Z', '2026-12-15T10:04:00.000Z');
    insertSub.run('sub-1', 'thread-sub-wait', 'running', '2026-12-15T10:03:00.000Z', '2026-12-15T10:04:00.000Z');

    // 5. Pending approval + awaited background task -> needs-input still wins
    insertThread.run(
      'thread-bg-approval',
      'Waiting + approval',
      'pt-app',
      '2026-12-15T10:04:00.000Z',
      JSON.stringify({ lastVisitedAt: '2026-12-15T10:05:00.000Z' })
    );
    insertRun.run('run-ba1', 'thread-bg-approval', 1, 'completed', '2026-12-15T10:00:00.000Z', '2026-12-15T10:04:00.000Z');
    insertPt.run(
      'pt-app',
      'thread-bg-approval',
      'idle',
      '2026-12-15T10:04:01.000Z',
      JSON.stringify({ pendingBackgroundTasks: [{ taskId: 'call_app', awaited: true }] })
    );
    insertReq.run('req-ba1', 'thread-bg-approval', 'approval', 'pending', '2026-12-15T10:04:02.000Z');

    const adapter = createT3StateAdapter({ stateDbPath: dbPath, environmentIdPath: envPath });
    const now = Date.parse('2026-12-15T10:20:00.000Z');
    const first = adapter.readSidebarThreadStatuses(now);

    assert.equal(first.threads['thread-bg-wait']?.state, 'running');
    assert.equal(first.threads['thread-bg-wait']?.kind, 'waiting');
    assert.equal(first.threads['thread-bg-daemon']?.state, 'recent');
    assert.equal(first.threads['thread-bg-stale-pt']?.state, 'recent');
    assert.equal(first.threads['thread-sub-wait']?.state, 'running');
    assert.equal(first.threads['thread-sub-wait']?.kind, 'waiting');
    assert.equal(first.threads['thread-bg-approval']?.state, 'needs-input');
    assert.deepEqual(first.counts, { needsInput: 1, running: 2, unreadFailed: 0, unreadDone: 0, recent: 2 });

    // Once background task & subagent finish, both fall back smoothly to recent
    db.prepare('UPDATE orchestration_v2_projection_provider_threads SET payload_json = ? WHERE provider_thread_id = ?')
      .run(JSON.stringify({ pendingBackgroundTasks: [] }), 'pt-bg-active');
    db.prepare("UPDATE orchestration_v2_projection_subagents SET status = 'completed' WHERE subagent_id = ?")
      .run('sub-1');

    const afterDone = adapter.readSidebarThreadStatuses(now);
    assert.equal(afterDone.threads['thread-bg-wait']?.state, 'recent');
    assert.equal(afterDone.threads['thread-sub-wait']?.state, 'recent');
    assert.deepEqual(afterDone.counts, { needsInput: 1, running: 0, unreadFailed: 0, unreadDone: 0, recent: 4 });

    adapter.close();
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('highlightSidebarStatus setting defaults true, validates boolean, and renders toggle in unified settings UI', () => {
  assert.equal(DEFAULT_SETTINGS.highlightSidebarStatus, true);
  assert.deepEqual(sanitizeSettingsPatch({ highlightSidebarStatus: false }), { highlightSidebarStatus: false });
  assert.throws(() => sanitizeSettingsPatch({ highlightSidebarStatus: 'yes' }), /布尔值/);

  const dir = mkdtempSync(join(tmpdir(), 't3tools-sidebar-setting-'));
  try {
    const store = createSettingsStore(join(dir, 'settings.json'));
    assert.equal(store.get().highlightSidebarStatus, true);
    store.update({ highlightSidebarStatus: false });
    assert.equal(store.get().highlightSidebarStatus, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const src = readFileSync(new URL('../src/ui/shared-views.js', import.meta.url), 'utf8');
  const sandbox = {};
  runInNewContext(`${src}\nthis.renderSettingsViewHtml = renderSettingsViewHtml;`, sandbox);
  const html = sandbox.renderSettingsViewHtml(
    { version: '0.1.25', settings: { highlightSidebarStatus: true } },
    null,
    { embedded: true, section: 'general' }
  );
  assert.match(html, /data-pt-setting="highlightSidebarStatus"[^>]*checked/);
  assert.match(html, /data-pt-sidebar-status-legend="1"/);
  assert.equal(/data-pt-sidebar-status-legend="1"[^>]*hidden/.test(html), false);
  for (const state of ['needs-input', 'running', 'unread-failed', 'unread-done', 'recent']) {
    assert.match(html, new RegExp(`pt-sb-legend-item" data-state="${state}"`));
  }

  const hiddenHtml = sandbox.renderSettingsViewHtml(
    { version: '0.1.25', settings: { highlightSidebarStatus: false } },
    null,
    { embedded: false, section: 'general' }
  );
  assert.match(hiddenHtml, /data-pt-sidebar-status-legend="1" hidden/);
});

function createMockEl(tagName = 'DIV', attrs = {}) {
  const children = [];
  const el = {
    tagName: String(tagName).toUpperCase(),
    id: attrs.id || '',
    attrs: { ...attrs },
    style: {
      setProperty(k, v) { this[k] = v; },
      removeProperty(k) { delete this[k]; }
    },
    textContent: '',
    innerHTML: '',
    parentElement: null,
    isConnected: false,
    get children() { return children; },
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
    removeAttribute(k) { delete this.attrs[k]; },
    getBoundingClientRect() { return { left: 0, top: 0, right: 240, bottom: 48, width: 240, height: 48 }; },
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    closest() { return null; },
    addEventListener() {},
    removeEventListener() {},
    attachShadow() {
      const shadow = { children: [], append(...els) { this.children.push(...els); } };
      this.shadowRoot = shadow;
      return shadow;
    },
    querySelectorAll(sel) {
      const results = [];
      const visit = node => {
        for (const c of node.children) {
          if (matchesSimpleSelector(c, sel)) results.push(c);
          visit(c);
        }
      };
      visit(this);
      return results;
    },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    appendChild(child) {
      if (child.parentElement) {
        const idx = child.parentElement.children.indexOf(child);
        if (idx >= 0) child.parentElement.children.splice(idx, 1);
      }
      children.push(child);
      child.parentElement = this;
      const prop = (n, connected) => {
        n.isConnected = connected;
        for (const k of n.children) prop(k, connected);
      };
      prop(child, this.isConnected);
      return child;
    },
    remove() {
      if (this.parentElement) {
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
        this.parentElement = null;
      }
      this.isConnected = false;
    }
  };
  return el;
}

function matchesSimpleSelector(el, sel) {
  if (!el || !sel) return false;
  if (sel === '[data-slot="sidebar"]') return el.getAttribute('data-slot') === 'sidebar';
  if (sel === '[data-slot="sidebar-inner"]') return el.getAttribute('data-slot') === 'sidebar-inner';
  if (sel === '[data-thread-item]') return el.getAttribute('data-thread-item') !== null;
  if (sel === '[data-thread-id]') return el.getAttribute('data-thread-id') !== null;
  if (sel === 'a[href]') return el.tagName === 'A' && el.getAttribute('href') !== null;
  if (sel === '[data-t3tools-row-state]') return el.getAttribute('data-t3tools-row-state') !== null;
  if (sel === '[data-t3tools-row-active]') return el.getAttribute('data-t3tools-row-active') !== null;
  if (sel.startsWith('#')) return el.id === sel.slice(1);
  return false;
}

test('injected client highlights 4 sidebar row states, keeps needs-input sticky while viewed, clears unread on focused visit, and isolates remote envs', async () => {
  const localEnv = '11111111-1111-4111-8111-111111111111';
  const remoteEnv = '22222222-2222-4222-8222-222222222222';

  const head = createMockEl('HEAD');
  head.isConnected = true;
  const body = createMockEl('BODY');
  body.isConnected = true;
  const sidebar = createMockEl('ASIDE', { 'data-slot': 'sidebar-inner' });
  body.appendChild(sidebar);

  const rowApproval = createMockEl('DIV', { 'data-thread-item': `${localEnv}:t-approval` });
  const rowRunning = createMockEl('DIV', { 'data-thread-item': '' });
  rowRunning.appendChild(createMockEl('A', { href: `#/${localEnv}/t-running` }));
  const rowFailed = createMockEl('DIV', { 'data-thread-item': `${localEnv}:t-failed` });
  const rowDone = createMockEl('DIV', { 'data-thread-item': `${localEnv}:t-done` });
  const rowRemoteSameId = createMockEl('DIV', { 'data-thread-item': `${remoteEnv}:t-done` });
  const rowRecent = createMockEl('DIV', { 'data-thread-item': `${localEnv}:t-recent` });
  const rowIdle = createMockEl('DIV', { 'data-thread-item': `${localEnv}:t-idle` });
  for (const r of [rowApproval, rowRunning, rowFailed, rowDone, rowRemoteSameId, rowRecent, rowIdle]) {
    sidebar.appendChild(r);
  }

  let windowFocused = true;
  const recentTs = Date.now() - 10 * 60 * 1000;
  let liveSettings = {
    enabled: true,
    showComposerBar: false,
    showOverviewCard: false,
    highlightSidebarStatus: true,
    pollIntervalMs: 60000
  };
  let sidebarStatuses = {
    environmentId: localEnv,
    threads: {
      't-approval': { state: 'needs-input', kind: 'approval', environmentId: localEnv, pendingCount: 1, sinceMs: 1000, completedAtMs: null },
      't-running': { state: 'running', kind: 'running', environmentId: localEnv, sinceMs: 1000, completedAtMs: null },
      't-failed': { state: 'unread-failed', kind: 'failed', environmentId: localEnv, sinceMs: null, completedAtMs: 2000 },
      't-done': { state: 'unread-done', kind: 'completed', environmentId: localEnv, sinceMs: null, completedAtMs: 3000 },
      't-recent': { state: 'recent', kind: 'completed', environmentId: localEnv, sinceMs: null, completedAtMs: recentTs }
    },
    counts: { needsInput: 1, running: 1, unreadFailed: 1, unreadDone: 1, recent: 1 }
  };

  const win = new EventTarget();
  win.innerWidth = 1440;
  win.innerHeight = 900;

  const locationObj = {
    hash: `#/${localEnv}/t-idle`,
    pathname: '/',
    search: '',
    href: `t3code://app/#/${localEnv}/t-idle`
  };

  const context = {
    document: {
      head,
      body,
      documentElement: { getAttribute: () => 'dark' },
      visibilityState: 'visible',
      hasFocus: () => windowFocused,
      createElement: tag => createMockEl(tag),
      getElementById: id => head.querySelector(`#${id}`) || body.querySelector(`#${id}`),
      querySelector: sel => head.querySelector(sel) || body.querySelector(sel),
      querySelectorAll: sel => [...head.querySelectorAll(sel), ...body.querySelectorAll(sel)]
    },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', getPropertyValue: () => '' }),
    location: locationObj,
    window: win,
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    localStorage: { getItem: () => null, setItem() {} },
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    Promise,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    RegExp,
    Error,
    JSON,
    console
  };
  context.globalThis = context;
  context.__t3ToolsBridge = raw => {
    const req = JSON.parse(raw);
    queueMicrotask(() => {
      if (req.action === 'getLive') {
        context.__t3ToolsReceive(req.id, {
          ok: true,
          data: {
            settings: { ...liveSettings },
            target: { environmentId: localEnv, threadId: req.params?.threadId || '' },
            thread: { unresolved: false, threadId: req.params?.threadId || 't-idle', steps: [] },
            sidebarThreadStatuses: structuredClone(sidebarStatuses)
          }
        });
      } else {
        context.__t3ToolsReceive(req.id, { ok: true, data: {} });
      }
    });
  };

  const bundle = buildClientBundle({
    version: '0.1.23',
    bootId: 'test-sidebar-highlight',
    transport: 'cdp'
  });
  runInNewContext(bundle, context);
  await delay(30);

  // 1. All 4 local statuses highlighted (without right-side badge), remote env & idle untouched, style injected with ::before & selected-row rules
  const injectedStyle = head.querySelector('#t3tools-sidebar-status-style');
  assert.ok(injectedStyle, 'should inject sidebar highlight stylesheet');
  assert.match(injectedStyle.textContent, /\[data-t3tools-row-state\]::before/);
  assert.match(injectedStyle.textContent, /\[data-t3tools-row-active="true"\]/);
  assert.match(injectedStyle.textContent, /background-image:\s*linear-gradient/);
  assert.match(injectedStyle.textContent, /\[aria-current="page"\]/);
  assert.equal(injectedStyle.textContent.includes('::after'), false, 'must not render occluding right-side badge');
  assert.equal(rowApproval.getAttribute('data-t3tools-row-state'), 'needs-input');
  assert.equal(rowApproval.getAttribute('data-t3tools-row-active'), null);
  assert.equal(rowApproval.getAttribute('data-t3tools-row-badge'), null);
  assert.equal(rowRunning.getAttribute('data-t3tools-row-state'), 'running', 'should fall back to child a[href] when data-thread-item is empty');
  assert.equal(rowRunning.getAttribute('data-t3tools-row-badge'), null);
  assert.equal(rowFailed.getAttribute('data-t3tools-row-state'), 'unread-failed');
  assert.equal(rowFailed.getAttribute('data-t3tools-row-badge'), null);
  assert.equal(rowDone.getAttribute('data-t3tools-row-state'), 'unread-done');
  assert.equal(rowDone.getAttribute('data-t3tools-row-badge'), null);
  assert.equal(rowRecent.getAttribute('data-t3tools-row-state'), 'recent');
  assert.equal(rowRemoteSameId.getAttribute('data-t3tools-row-state'), null, 'must not highlight remote env row');
  assert.equal(rowIdle.getAttribute('data-t3tools-row-state'), null);
  assert.equal(rowIdle.getAttribute('data-t3tools-row-active'), 'true', 'active idle row should receive active highlight attr');

  // 2. Visiting the needs-input thread MUST NOT clear its highlight while approval is still pending
  locationObj.hash = `#/${localEnv}/t-approval`;
  locationObj.href = `t3code://app/#/${localEnv}/t-approval`;
  win.dispatchEvent(new Event('hashchange'));
  await delay(30);
  assert.equal(rowApproval.getAttribute('data-t3tools-row-state'), 'needs-input', 'needs-input must stay highlighted even when active/viewed');
  assert.equal(rowApproval.getAttribute('data-t3tools-row-active'), 'true', 'active needs-input row should get extra bright active marker');
  assert.equal(rowIdle.getAttribute('data-t3tools-row-active'), null, 'previous active row must clear active marker on switch');

  // 3. Leaving without confirming still keeps needs-input; resolving pending clears it
  locationObj.hash = `#/${localEnv}/t-idle`;
  locationObj.href = `t3code://app/#/${localEnv}/t-idle`;
  win.dispatchEvent(new Event('hashchange'));
  await delay(30);
  assert.equal(rowApproval.getAttribute('data-t3tools-row-state'), 'needs-input');

  delete sidebarStatuses.threads['t-approval'];
  win.dispatchEvent(new Event('focus'));
  await delay(30);
  assert.equal(rowApproval.getAttribute('data-t3tools-row-state'), null, 'needs-input clears once pending request is resolved');

  // 4. Visiting running thread keeps running highlight
  locationObj.hash = `#/${localEnv}/t-running`;
  locationObj.href = `t3code://app/#/${localEnv}/t-running`;
  win.dispatchEvent(new Event('hashchange'));
  await delay(30);
  assert.equal(rowRunning.getAttribute('data-t3tools-row-state'), 'running');

  // 5. Visiting unread-done while window is UNFOCUSED does NOT swallow it; focusing clears it
  windowFocused = false;
  locationObj.hash = `#/${localEnv}/t-done`;
  locationObj.href = `t3code://app/#/${localEnv}/t-done`;
  win.dispatchEvent(new Event('hashchange'));
  await delay(30);
  assert.equal(rowDone.getAttribute('data-t3tools-row-state'), 'unread-done', 'unfocused window must not clear unread-done');

  windowFocused = true;
  win.dispatchEvent(new Event('focus'));
  await delay(30);
  assert.equal(rowDone.getAttribute('data-t3tools-row-state'), null, 'focused visit clears unread-done immediately');

  // Switching away before SQLite flushes keeps t-done cleared for completedAtMs=3000
  locationObj.hash = `#/${localEnv}/t-idle`;
  locationObj.href = `t3code://app/#/${localEnv}/t-idle`;
  win.dispatchEvent(new Event('hashchange'));
  await delay(30);
  assert.equal(rowDone.getAttribute('data-t3tools-row-state'), null);

  // A NEW run completing recently (< 1h) lights up t-done, and viewing it transitions smoothly to recent (not plain!)
  const freshDoneTs = Date.now() - 60 * 1000;
  sidebarStatuses.threads['t-done'].completedAtMs = freshDoneTs;
  win.dispatchEvent(new Event('focus'));
  await delay(30);
  assert.equal(rowDone.getAttribute('data-t3tools-row-state'), 'unread-done');

  locationObj.hash = `#/${localEnv}/t-done`;
  locationObj.href = `t3code://app/#/${localEnv}/t-done`;
  win.dispatchEvent(new Event('hashchange'));
  await delay(30);
  assert.equal(rowDone.getAttribute('data-t3tools-row-state'), 'recent', 'recently completed (<1h) unread-done should transition to recent after viewing');

  // Expired recent (> 1h) clears automatically on client side
  sidebarStatuses.threads['t-recent'].completedAtMs = Date.now() - 2 * 60 * 60 * 1000;
  win.dispatchEvent(new Event('focus'));
  await delay(30);
  assert.equal(rowRecent.getAttribute('data-t3tools-row-state'), null, 'recent older than 1h must expire to plain');

  // 6. Visiting old unread-failed clears it to plain
  locationObj.hash = `#/${localEnv}/t-failed`;
  locationObj.href = `t3code://app/#/${localEnv}/t-failed`;
  win.dispatchEvent(new Event('hashchange'));
  await delay(30);
  assert.equal(rowFailed.getAttribute('data-t3tools-row-state'), null);

  // 7. Disabling highlightSidebarStatus removes all attributes and stylesheet cleanly
  liveSettings.highlightSidebarStatus = false;
  win.dispatchEvent(new Event('focus'));
  await delay(30);
  assert.equal(rowRunning.getAttribute('data-t3tools-row-state'), null);
  assert.equal(rowDone.getAttribute('data-t3tools-row-state'), null);
  assert.equal(rowFailed.getAttribute('data-t3tools-row-active'), null);
  assert.equal(head.querySelector('#t3tools-sidebar-status-style'), null);

  // 8. Re-enabling works, and dispose() cleans up everything
  liveSettings.highlightSidebarStatus = true;
  win.dispatchEvent(new Event('focus'));
  await delay(30);
  assert.equal(rowRunning.getAttribute('data-t3tools-row-state'), 'running');
  assert.equal(rowFailed.getAttribute('data-t3tools-row-active'), 'true');

  context.__t3Tools.dispose();
  assert.equal(rowRunning.getAttribute('data-t3tools-row-state'), null);
  assert.equal(rowFailed.getAttribute('data-t3tools-row-active'), null);
  assert.equal(head.querySelector('#t3tools-sidebar-status-style'), null);
});

test('remote bridge exposes /api/remote/sidebar-statuses with ETag 304 and injected client highlights paired remote env rows', async () => {
  const localEnv = '11111111-1111-4111-8111-111111111111';
  const knightEnv = 'cf7a7c5a-356a-4e56-87b9-0267a901c2fb';

  // 1. Protocol sanitization & validation
  const sanitized = buildSanitizedRemoteSidebarStatusesPayload(
    {
      threads: {
        'k-run': { state: 'running', kind: 'running', sinceMs: 1000, title: 'SECRET_SHOULD_BE_STRIPPED' },
        'k-approve': { state: 'needs-input', kind: 'approval', pendingCount: 2, sinceMs: 1200 },
        'k-recent': { state: 'recent', kind: 'completed', completedAtMs: Date.now() - 120000 },
        'k-bad-state': { state: 'evil', kind: 'x' },
        '../bad-id': { state: 'running' }
      }
    },
    { environmentId: knightEnv }
  );
  assert.deepEqual(Object.keys(sanitized.threads).sort(), ['k-approve', 'k-recent', 'k-run']);
  assert.equal(sanitized.threads['k-run'].title, undefined, 'must strip non-whitelisted fields');
  assert.deepEqual(sanitized.counts, { needsInput: 1, running: 1, unreadFailed: 0, unreadDone: 0, recent: 1 });
  assert.throws(
    () => validateRemoteSidebarStatusesPayload(sanitized, { expectedEnvironmentId: localEnv }),
    /identityMismatch/
  );

  // 2. Real bridge server <-> client sync + ETag 304
  const dirA = mkdtempSync(join(tmpdir(), 't3tools-bridge-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 't3tools-bridge-b-'));
  let bridgeServer;
  let bridgeClient;
  try {
    const envPathB = join(dirB, 'environment-id');
    const envPathA = join(dirA, 'environment-id');
    writeFileSync(envPathB, `${knightEnv}\n`, 'utf8');
    writeFileSync(envPathA, `${localEnv}\n`, 'utf8');

    const settingsB = createSettingsStore(join(dirB, 'settings.json'));
    const settingsA = createSettingsStore(join(dirA, 'settings.json'));
    const portB = 24000 + Math.floor(Math.random() * 10000);
    settingsB.update({
      remoteBridge: {
        server: { enabled: true, port: portB, bindMode: 'custom', bindHost: '127.0.0.1', advertiseUrl: `http://127.0.0.1:${portB}`, machineLabel: 'Knight' }
      }
    });

    let knightStatuses = {
      environmentId: knightEnv,
      threads: {
        'k-run': { state: 'running', kind: 'running', environmentId: knightEnv, sinceMs: 1000, completedAtMs: null },
        'k-done': { state: 'unread-done', kind: 'completed', environmentId: knightEnv, sinceMs: null, completedAtMs: 5000 }
      },
      counts: { needsInput: 0, running: 1, unreadFailed: 0, unreadDone: 1 }
    };

    bridgeServer = createRemoteBridge({
      paths: {
        pluginDataDir: dirB,
        environmentIdPath: envPathB,
        remoteBridgeSecretsPath: join(dirB, 'remote-bridge-secrets.json')
      },
      settings: settingsB,
      engine: {
        getLocalSidebarThreadStatuses: () => knightStatuses,
        getLocalCommonShell: () => ({}),
        getExactLocalThreadSnapshot: () => ({ thread: { unresolved: true } })
      },
      getLocalPort: () => 17373,
      tailscaleProbe: null,
      version: '0.1.24'
    });
    await bridgeServer.configure();

    const pairing = await bridgeServer.manage('getRemoteBridgePairingCode');
    bridgeClient = createRemoteBridge({
      paths: {
        pluginDataDir: dirA,
        environmentIdPath: envPathA,
        remoteBridgeSecretsPath: join(dirA, 'remote-bridge-secrets.json')
      },
      settings: settingsA,
      engine: {
        getLocalSidebarThreadStatuses: () => ({ environmentId: localEnv, threads: {}, counts: { needsInput: 0, running: 0, unreadFailed: 0, unreadDone: 0 } }),
        getLocalCommonShell: () => ({})
      },
      getLocalPort: () => 17373,
      tailscaleProbe: null,
      version: '0.1.24'
    });
    await bridgeClient.configure();
    await bridgeClient.manage('upsertRemoteBridgePeer', {
      code: pairing.code,
      allowLoopbackTunnel: true
    });

    const synced1 = await bridgeClient.refreshRemoteSidebarThreadStatuses();
    assert.equal(synced1[knightEnv]?.threads?.['k-run']?.state, 'running');
    assert.equal(synced1[knightEnv]?.threads?.['k-done']?.state, 'unread-done');

    // Second refresh hits 304 Not Modified cleanly and keeps data
    const synced2 = await bridgeClient.refreshRemoteSidebarThreadStatuses();
    assert.equal(synced2[knightEnv]?.threads?.['k-run']?.state, 'running');

    // Update Knight state -> next refresh picks up new state
    knightStatuses = {
      environmentId: knightEnv,
      threads: {
        'k-run': { state: 'needs-input', kind: 'approval', environmentId: knightEnv, pendingCount: 1, sinceMs: 2000, completedAtMs: null }
      },
      counts: { needsInput: 1, running: 0, unreadFailed: 0, unreadDone: 0 }
    };
    const synced3 = await bridgeClient.refreshRemoteSidebarThreadStatuses();
    assert.equal(synced3[knightEnv]?.threads?.['k-run']?.state, 'needs-input');

    // 3. Injected client highlights BOTH local and Knight rows via byEnvironment
    const head = createMockEl('HEAD');
    head.isConnected = true;
    const body = createMockEl('BODY');
    body.isConnected = true;
    const sidebar = createMockEl('ASIDE', { 'data-slot': 'sidebar' });
    body.appendChild(sidebar);

    const rowLocal = createMockEl('DIV', { 'data-thread-item': `${localEnv}:shared-id` });
    const rowKnightRunning = createMockEl('DIV', { 'data-thread-item': `${knightEnv}:k-run` });
    const rowKnightDone = createMockEl('DIV', { 'data-thread-item': `${knightEnv}:shared-id` });
    sidebar.appendChild(rowLocal);
    sidebar.appendChild(rowKnightRunning);
    sidebar.appendChild(rowKnightDone);

    const win = new EventTarget();
    win.innerWidth = 1440;
    win.innerHeight = 900;
    const locationObj = {
      hash: `#/${localEnv}/other-thread`,
      pathname: '/',
      search: '',
      href: `t3code://app/#/${localEnv}/other-thread`
    };
    const context = {
      document: {
        head,
        body,
        documentElement: { getAttribute: () => 'dark' },
        visibilityState: 'visible',
        hasFocus: () => true,
        createElement: tag => createMockEl(tag),
        getElementById: id => head.querySelector(`#${id}`) || body.querySelector(`#${id}`),
        querySelector: sel => head.querySelector(sel) || body.querySelector(sel),
        querySelectorAll: sel => [...head.querySelectorAll(sel), ...body.querySelectorAll(sel)]
      },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', getPropertyValue: () => '' }),
      location: locationObj,
      window: win,
      MutationObserver: class { observe() {} disconnect() {} },
      ResizeObserver: class { observe() {} disconnect() {} },
      localStorage: { getItem: () => null, setItem() {} },
      URL, URLSearchParams, setTimeout, clearTimeout, Promise, Date, Math, Number, String, Boolean, Array, Object, Map, Set, RegExp, Error, JSON, console
    };
    context.globalThis = context;
    context.__t3ToolsBridge = raw => {
      const req = JSON.parse(raw);
      queueMicrotask(() => {
        if (req.action === 'getLive') {
          context.__t3ToolsReceive(req.id, {
            ok: true,
            data: {
              settings: { enabled: true, showComposerBar: false, showOverviewCard: false, highlightSidebarStatus: true, pollIntervalMs: 60000 },
              target: { environmentId: localEnv, threadId: req.params?.threadId || '' },
              thread: { unresolved: false, threadId: req.params?.threadId || 'other-thread', steps: [] },
              sidebarThreadStatuses: {
                environmentId: localEnv,
                threads: {
                  'shared-id': { state: 'unread-done', kind: 'completed', environmentId: localEnv, completedAtMs: 3000 }
                },
                byEnvironment: {
                  [localEnv]: {
                    environmentId: localEnv,
                    threads: {
                      'shared-id': { state: 'unread-done', kind: 'completed', environmentId: localEnv, completedAtMs: 3000 }
                    }
                  },
                  [knightEnv]: {
                    environmentId: knightEnv,
                    threads: {
                      'k-run': { state: 'needs-input', kind: 'approval', environmentId: knightEnv, pendingCount: 1, sinceMs: 2000, completedAtMs: null },
                      'shared-id': { state: 'unread-done', kind: 'completed', environmentId: knightEnv, completedAtMs: 5000 }
                    }
                  }
                }
              }
            }
          });
        } else {
          context.__t3ToolsReceive(req.id, { ok: true, data: {} });
        }
      });
    };

    const bundle = buildClientBundle({ version: '0.1.24', bootId: 'test-remote-sidebar', transport: 'cdp' });
    runInNewContext(bundle, context);
    await delay(30);

    assert.equal(rowLocal.getAttribute('data-t3tools-row-state'), 'unread-done');
    assert.equal(rowKnightRunning.getAttribute('data-t3tools-row-state'), 'needs-input');
    assert.equal(rowKnightDone.getAttribute('data-t3tools-row-state'), 'unread-done');

    // Viewing Knight's shared-id clears ONLY Knight's unread-done, NOT local's shared-id!
    locationObj.hash = `#/${knightEnv}/shared-id`;
    locationObj.href = `t3code://app/#/${knightEnv}/shared-id`;
    win.dispatchEvent(new Event('hashchange'));
    await delay(30);
    assert.equal(rowKnightDone.getAttribute('data-t3tools-row-state'), null, 'visiting Knight unread-done clears Knight row');
    assert.equal(rowKnightDone.getAttribute('data-t3tools-row-active'), 'true', 'visiting Knight row marks ONLY Knight row as active');
    assert.equal(rowLocal.getAttribute('data-t3tools-row-state'), 'unread-done', 'local row with same threadId must remain unread-done');
    assert.equal(rowLocal.getAttribute('data-t3tools-row-active'), null, 'local row with same threadId must NOT be marked active when viewing Knight');

    context.__t3Tools.dispose();
  } finally {
    await bridgeClient?.stop?.();
    await bridgeServer?.stop?.();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});
