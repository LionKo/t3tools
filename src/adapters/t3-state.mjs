import { existsSync, readFileSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { mergeDurationIntervals } from '../analytics/usage-metrics.mjs';

function fileStamp(filePath) {
  return [filePath, `${filePath}-wal`].map(p => {
    try {
      const s = statSync(p, { bigint: true });
      return `${s.dev}:${s.ino}:${s.birthtimeNs}:${s.mtimeNs}:${s.size}`;
    } catch {
      return '';
    }
  }).join('|');
}

function parseJsonSafe(raw, fallback = null) {
  if (!raw || typeof raw !== 'string') return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

function isoToMs(iso) {
  if (!iso) return null;
  const n = Date.parse(iso);
  return Number.isFinite(n) ? n : null;
}

/**
 * Extract resolved native session/conversation ID from a T3 Code provider_thread row.
 * Prefers structured payload_json.nativeThreadRef.nativeId (which resolves even when
 * provider_thread_id still has a "pending:" key!), falling back to provider_thread_id parsing.
 */
export function extractNativeIdFromProviderThread(providerThreadId = '', payloadJson = null) {
  const payload = typeof payloadJson === 'string' ? parseJsonSafe(payloadJson, null) : payloadJson;
  const refId = String(payload?.nativeThreadRef?.nativeId || '').trim();
  if (refId && !/^pending[:%]/i.test(refId)) {
    return refId;
  }

  const raw = String(providerThreadId || '');
  if (!raw || raw.includes(':pending%') || raw.includes(':pending:')) return '';
  const m = raw.match(/native-thread:([^:]+)$/);
  if (m && m[1]) {
    try {
      const decoded = decodeURIComponent(m[1]);
      return /^pending[:%]/i.test(decoded) ? '' : decoded;
    } catch {
      return m[1];
    }
  }
  return '';
}

function friendlyStepMeta(item) {
  const payload = parseJsonSafe(item.payload_json, {}) || {};
  const type = String(item.type || payload.type || 'step');
  const toolName = String(payload.toolName || payload.name || '').trim();
  const title = String(payload.title || payload.summary || toolName || type).trim();

  // Only compute started/completed timestamps from real lifecycle fields; never fabricate 0ms from identical updated_at
  const startedAtMs = isoToMs(payload.startedAt || payload.createdAt);
  const completedAtMs = (item.status === 'completed' || item.status === 'failed' || item.status === 'cancelled')
    ? isoToMs(payload.completedAt)
    : null;

  let phase = 'working';
  let phaseLabel = '执行中';
  if (type === 'reasoning') { phase = 'thinking'; phaseLabel = '思考'; }
  else if (type === 'command_execution') { phase = 'command'; phaseLabel = '命令'; }
  else if (type === 'file_change') { phase = 'edit'; phaseLabel = '编辑'; }
  else if (type === 'file_search' || /search|find|grep/i.test(toolName)) { phase = 'search'; phaseLabel = '检索'; }
  else if (type === 'dynamic_tool') { phase = 'tool'; phaseLabel = toolName ? `工具: ${toolName}` : '工具'; }
  else if (type === 'assistant_message') { phase = 'responding'; phaseLabel = '回复'; }
  else if (type === 'user_message') { phase = 'user'; phaseLabel = '输入'; }
  else if (type === 'subagent' || /subagent|delegate/i.test(type)) { phase = 'subagent'; phaseLabel = '子任务'; }

  return {
    id: item.turn_item_id,
    ordinal: item.ordinal,
    type,
    status: item.status,
    phase,
    phaseLabel,
    toolName,
    title: title.slice(0, 120),
    startedAtMs,
    completedAtMs,
    updatedAtMs: isoToMs(item.updated_at)
  };
}

export function readProviderInstances(settingsPath) {
  const instances = new Map();
  if (!settingsPath || !existsSync(settingsPath)) return instances;
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
    const raw = parsed?.providerInstances;
    if (raw && typeof raw === 'object') {
      for (const [instanceId, cfg] of Object.entries(raw)) {
        if (!cfg || typeof cfg !== 'object') continue;
        instances.set(instanceId, {
          instanceId,
          driver: cfg.driver || instanceId,
          displayName: cfg.displayName || instanceId,
          accentColor: cfg.accentColor || '',
          enabled: cfg.enabled !== false,
          homePath: typeof cfg.config?.homePath === 'string' ? cfg.config.homePath.trim() : ''
        });
      }
    }
  } catch {
    // ignore invalid settings.json
  }
  return instances;
}

export function createT3StateAdapter(paths) {
  let cachedIndexStamp = '';
  let cachedIndex = null;
  let cachedSidebarStamp = '';
  let cachedSidebarStatuses = null;
  let cachedSidebarNextExpiryMs = Infinity;
  let cachedEnvIdStamp = '';
  let cachedEnvId = '';

  let previousUndatedFailures = null;
  let sharedConn = null; // { db, fileKey, schemaVersionStmt, schemaVersion, tables, stmts, openedAtMs }
  let idleCloseTimer = null;
  let maxLifeCloseTimer = null;
  // Short bounded window: coalesces back-to-back calls within one poll burst while guaranteeing
  // Windows file handles close promptly so T3 Code can replace/delete statev2.sqlite between polls.
  const IDLE_CLOSE_MS = 180;
  const MAX_CONN_LIFETIME_MS = 400;

  function closeSharedDb() {
    if (idleCloseTimer) {
      clearTimeout(idleCloseTimer);
      idleCloseTimer = null;
    }
    if (maxLifeCloseTimer) {
      clearTimeout(maxLifeCloseTimer);
      maxLifeCloseTimer = null;
    }
    if (sharedConn) {
      const db = sharedConn.db;
      sharedConn = null;
      try { db.close(); } catch {}
    }
  }

  function scheduleIdleClose() {
    if (idleCloseTimer) clearTimeout(idleCloseTimer);
    idleCloseTimer = setTimeout(() => {
      idleCloseTimer = null;
      closeSharedDb();
    }, IDLE_CLOSE_MS);
    idleCloseTimer.unref?.();
  }

  function getDbIdentity(dbPath) {
    try {
      const s = statSync(dbPath, { bigint: true });
      return `${s.dev}:${s.ino}:${s.birthtimeNs}`;
    } catch {
      return '';
    }
  }

  function getSharedConn() {
    if (!paths.stateDbPath) {
      closeSharedDb();
      return null;
    }
    const fileKey = getDbIdentity(paths.stateDbPath);
    if (!fileKey) {
      closeSharedDb();
      return null;
    }
    const nowMs = Date.now();
    if (sharedConn && sharedConn.fileKey === fileKey && (nowMs - sharedConn.openedAtMs) < MAX_CONN_LIFETIME_MS) {
      try {
        const curSchema = sharedConn.schemaVersionStmt.get()?.schema_version;
        if (curSchema === sharedConn.schemaVersion) {
          scheduleIdleClose();
          return sharedConn;
        }
      } catch (err) {
        if (isSqliteBusyError(err)) {
          closeSharedDb();
          throw err;
        }
      }
    }
    closeSharedDb();
    const db = new DatabaseSync(paths.stateDbPath, { readOnly: true });
    try {
      // Short busy_timeout (8ms -> ~4 retries over ~150-170ms wall-clock on Windows) absorbs brief WAL checkpoint/writer contention while failing fast (<300ms) under an exclusive lock
      db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 8;');
      const schemaVersionStmt = db.prepare('PRAGMA schema_version');
      const schemaVersion = schemaVersionStmt.get()?.schema_version;
      const tables = getExistingTables(db);
      const stmts = Object.create(null);
      sharedConn = { db, fileKey, schemaVersionStmt, schemaVersion, tables, stmts, openedAtMs: nowMs };
      maxLifeCloseTimer = setTimeout(() => {
        maxLifeCloseTimer = null;
        closeSharedDb();
      }, MAX_CONN_LIFETIME_MS);
      maxLifeCloseTimer.unref?.();
      scheduleIdleClose();
      return sharedConn;
    } catch (err) {
      try { db.close(); } catch {}
      throw err;
    }
  }

  // Lazy per-feature statement preparation so an incompatible column on one table never breaks unrelated queries
  function prepareCached(conn, key, requiredTable, sql) {
    if (!conn.tables.has(requiredTable)) return null;
    if (!Object.prototype.hasOwnProperty.call(conn.stmts, key)) {
      conn.stmts[key] = conn.db.prepare(sql);
    }
    return conn.stmts[key];
  }

  function isSqliteBusyError(err) {
    return err?.errcode === 5 || err?.errcode === 6 || /database is locked|database table is locked|SQLITE_BUSY/i.test(String(err?.message || ''));
  }

  function withReadOnlyConn(fn) {
    let conn = getSharedConn();
    if (!conn) return null;
    try {
      return fn(conn);
    } catch (firstErr) {
      if (isSqliteBusyError(firstErr)) {
        closeSharedDb();
        throw firstErr;
      }
      // Self-heal once if T3 Code replaced/migrated statev2.sqlite while handle was cached
      closeSharedDb();
      conn = getSharedConn();
      if (!conn) throw firstErr;
      try {
        return fn(conn);
      } catch (secondErr) {
        closeSharedDb();
        throw secondErr;
      }
    }
  }

  function getExistingTables(db) {
    return new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name)
    );
  }

  function getTableColumns(db, tableName) {
    return new Set(db.prepare(`PRAGMA table_info(${tableName})`).all().map(c => c.name));
  }

  /**
   * Build cached mapping index:
   * - threadsById: threadId -> metadata
   * - nativeToThread: nativeSessionId -> { threadId, title, accountId, driver }
   * - threadToNatives: threadId -> Array<{ providerThreadId, nativeSessionId, accountId, driver, status }>
   * - providerThreadToNative: providerThreadId -> { nativeSessionId, accountId, driver }
   */
  function readThreadIndex() {
    const stamp = fileStamp(paths.stateDbPath);
    if (cachedIndex && cachedIndexStamp === stamp) return cachedIndex;

    const emptyIndex = () => ({
      dbUnavailable: true,
      threadsById: new Map(),
      nativeToThread: new Map(),
      threadToNatives: new Map(),
      providerThreadToNative: new Map(),
      subagentToParent: new Map(),
      latestThreadId: null,
      recentThreads: []
    });

    try {
      const result = withReadOnlyConn(({ db, tables }) => {
        // Allocate fresh maps per attempt so a retry after error never retains partial rows
        const threadsById = new Map();
        const deletedTitles = new Map();
        const nativeToThread = new Map();
        const threadToNatives = new Map();
        const providerThreadToNative = new Map();
        const subagentToParent = new Map();

        if (tables.has('orchestration_v2_projection_threads')) {
          const cols = getTableColumns(db, 'orchestration_v2_projection_threads');
          const env = cols.has('environment_id') ? 'environment_id' : 'NULL';
          const project = cols.has('project_id') ? 'project_id' : 'NULL';
          const rows = db.prepare(`
            SELECT ${env} AS environment_id, ${project} AS project_id, thread_id, title, default_provider, provider_instance_id, updated_at, archived_at, deleted_at
            FROM orchestration_v2_projection_threads
            ORDER BY updated_at DESC
          `).all();
          for (const r of rows) {
            if (r.deleted_at) {
              if (r.title) deletedTitles.set(r.thread_id, r.title);
              continue;
            }
            threadsById.set(r.thread_id, {
              threadId: r.thread_id,
              title: r.title || '未命名会话',
              environmentId: r.environment_id, projectId: r.project_id,
              hasEnvironmentIdColumn: cols.has('environment_id'),
              defaultProvider: r.default_provider || '',
              providerInstanceId: r.provider_instance_id || r.default_provider || '',
              updatedAtMs: isoToMs(r.updated_at) || 0,
              archived: Boolean(r.archived_at)
            });
          }
        }

        if (tables.has('orchestration_v2_projection_subagents')) {
          const cols = getTableColumns(db, 'orchestration_v2_projection_subagents');
          if (cols.has('child_thread_id') && cols.has('thread_id')) {
            const subRows = db.prepare(`
              SELECT child_thread_id, thread_id
              FROM orchestration_v2_projection_subagents
              WHERE child_thread_id IS NOT NULL AND child_thread_id != '' AND thread_id IS NOT NULL AND thread_id != ''
            `).all();
            for (const r of subRows) {
              if (r.child_thread_id !== r.thread_id && !subagentToParent.has(r.child_thread_id)) {
                subagentToParent.set(r.child_thread_id, r.thread_id);
              }
            }
          }
        }

        const resolveRootParentThreadId = (tid) => {
          let cur = tid;
          const seen = new Set();
          while (cur && subagentToParent.has(cur) && !seen.has(cur) && seen.size < 10) {
            seen.add(cur);
            cur = subagentToParent.get(cur);
          }
          return cur && cur !== tid ? cur : null;
        };

        const resolveThreadDisplayTitle = (tid) => {
          const rawTitle = threadsById.get(tid)?.title || deletedTitles.get(tid) || '';
          const parentId = resolveRootParentThreadId(tid);
          if (!parentId) return rawTitle;
          const parentTitle = threadsById.get(parentId)?.title || deletedTitles.get(parentId) || '';
          if (!rawTitle || rawTitle === '未命名会话') return parentTitle || rawTitle;
          if (parentTitle && !rawTitle.includes(parentTitle)) {
            return `${parentTitle} · ${rawTitle}`;
          }
          return rawTitle;
        };

        for (const [tid, meta] of threadsById.entries()) {
          const parentId = resolveRootParentThreadId(tid);
          if (parentId) {
            meta.parentThreadId = parentId;
            const enrichedTitle = resolveThreadDisplayTitle(tid);
            if (enrichedTitle) meta.title = enrichedTitle;
          }
        }

        if (tables.has('orchestration_v2_projection_provider_threads')) {
          const cols = getTableColumns(db, 'orchestration_v2_projection_provider_threads');
          const hasPayload = cols.has('payload_json');
          const sql = hasPayload
            ? `SELECT provider_thread_id, thread_id, provider, driver, provider_instance_id, provider_session_id, status, updated_at, payload_json
               FROM orchestration_v2_projection_provider_threads ORDER BY updated_at DESC`
            : `SELECT provider_thread_id, thread_id, provider, driver, provider_instance_id, provider_session_id, status, updated_at
               FROM orchestration_v2_projection_provider_threads ORDER BY updated_at DESC`;

          for (const r of db.prepare(sql).all()) {
            const nativeId = extractNativeIdFromProviderThread(r.provider_thread_id, r.payload_json);
            if (!nativeId) continue;
            const accountId = r.provider_instance_id || r.provider || r.driver || 'unknown';
            const driver = r.driver || r.provider || 'unknown';
            const parentThreadId = r.thread_id ? resolveRootParentThreadId(r.thread_id) : null;
            const entry = {
              providerThreadId: r.provider_thread_id,
              nativeSessionId: nativeId,
              threadId: r.thread_id || null,
              parentThreadId,
              title: r.thread_id ? resolveThreadDisplayTitle(r.thread_id) : '',
              accountId,
              driver,
              status: r.status || ''
            };
            providerThreadToNative.set(r.provider_thread_id, entry);
            if (!nativeToThread.has(nativeId)) {
              nativeToThread.set(nativeId, entry);
            }
            if (r.thread_id) {
              let list = threadToNatives.get(r.thread_id);
              if (!list) {
                list = [];
                threadToNatives.set(r.thread_id, list);
              }
              if (!list.some(x => x.nativeSessionId === nativeId && x.providerThreadId === r.provider_thread_id)) {
                list.push(entry);
              }
            }
          }
        }

        if (tables.has('provider_session_runtime')) {
          const rows = db.prepare(`
            SELECT thread_id, provider_name, provider_instance_id, runtime_payload_json
            FROM provider_session_runtime
            WHERE runtime_payload_json IS NOT NULL
          `).all();
          for (const r of rows) {
            const payload = parseJsonSafe(r.runtime_payload_json, null);
            const imported = Array.isArray(payload?.importedTranscripts) ? payload.importedTranscripts : [];
            for (const item of imported) {
              const nativeId = String(item?.providerSessionId || '').trim();
              if (!nativeId) continue;
              const accountId = item.providerInstanceId || r.provider_instance_id || r.provider_name || 'codex';
              const driver = item.provider || r.provider_name || 'codex';
              const entry = {
                providerThreadId: '',
                nativeSessionId: nativeId,
                threadId: r.thread_id,
                parentThreadId: r.thread_id ? resolveRootParentThreadId(r.thread_id) : null,
                title: r.thread_id ? resolveThreadDisplayTitle(r.thread_id) : '',
                accountId,
                driver,
                filePath: item.filePath || ''
              };
              if (!nativeToThread.has(nativeId)) nativeToThread.set(nativeId, entry);
              let list = threadToNatives.get(r.thread_id);
              if (!list) { list = []; threadToNatives.set(r.thread_id, list); }
              if (!list.some(x => x.nativeSessionId === nativeId)) list.push(entry);
            }
          }
        }

        const recentThreads = [];
        let latestThreadId = null;
        for (const t of threadsById.values()) {
          if (!t.threadId.startsWith('thread:subagent:') && !t.archived) {
            if (!latestThreadId) latestThreadId = t.threadId;
            if (recentThreads.length < 30) {
              recentThreads.push({
                threadId: t.threadId,
                title: t.title,
                accountId: t.providerInstanceId,
                updatedAtMs: t.updatedAtMs
              });
            }
          }
        }
        if (!latestThreadId) latestThreadId = threadsById.keys().next().value || null;

        return { dbUnavailable: !tables.has('orchestration_v2_projection_threads'), threadsById, nativeToThread, threadToNatives, providerThreadToNative, subagentToParent, latestThreadId, recentThreads };
      });

      if (!result) {
        return emptyIndex();
      }
      cachedIndex = result;
      cachedIndexStamp = stamp;
      return cachedIndex;
    } catch (err) {
      if (cachedIndex && isSqliteBusyError(err) && getDbIdentity(paths.stateDbPath)) {
        return cachedIndex;
      }
      return { ...(cachedIndex || emptyIndex()), dbUnavailable: true };
    }
  }

  /**
   * Read real-time run phase, step durations, queued follow-ups, pending approvals,
   * and actively streaming text for a specific T3 Code thread.
   * When allowFallback=false (desktop injected client) and threadId cannot be matched,
   * returns an explicit unresolved state instead of leaking another thread's usage.
   */
  function readThreadExecution(requestedThreadId = '', now = Date.now(), { allowFallback = true } = {}) {
    const index = readThreadIndex();
    const trimmedReq = String(requestedThreadId || '').trim();
    let threadId = '';
    if (!allowFallback && index.dbUnavailable) return {unresolved:true, dbUnavailable:true, reason:'打开会话后显示', requestedThreadId:trimmedReq, recentThreads:index.recentThreads};

    if (trimmedReq) {
      if (index.threadsById.has(trimmedReq)) {
        threadId = trimmedReq;
      } else if (!allowFallback) {
        return {
          unresolved: true,
          reason: '打开会话后显示',
          requestedThreadId: trimmedReq,
          recentThreads: index.recentThreads
        };
      } else {
        threadId = index.latestThreadId || '';
      }
    } else if (allowFallback) {
      threadId = index.latestThreadId || '';
    } else {
      return {
        unresolved: true,
        reason: '打开会话后显示',
        requestedThreadId: '',
        recentThreads: index.recentThreads
      };
    }

    if (!threadId) return null;

    try {
      return withReadOnlyConn(conn => {
        const threadMeta = index.threadsById.get(threadId) || {
          threadId,
          title: '当前会话',
          providerInstanceId: '',
          defaultProvider: ''
        };
        const allNatives = index.threadToNatives.get(threadId) || [];

        // Prefer active run across the ENTIRE thread, count ALL queued runs, and fall back to latest run (fixes P2 #13)
        let selectedRun = null;
        let queuedRuns = 0;
        const queuedRunsStmt = prepareCached(conn, 'queuedRuns', 'orchestration_v2_projection_runs', `
          SELECT COUNT(*) AS c FROM orchestration_v2_projection_runs
          WHERE thread_id = ? AND status = 'queued'
        `);
        if (queuedRunsStmt) {
          const activeRunStmt = prepareCached(conn, 'activeRun', 'orchestration_v2_projection_runs', `
            SELECT run_id, ordinal, provider, provider_instance_id, provider_thread_id, status, requested_at, completed_at, payload_json
            FROM orchestration_v2_projection_runs
            WHERE thread_id = ? AND status IN ('running', 'starting', 'waiting')
            ORDER BY ordinal DESC
            LIMIT 1
          `);
          const latestRunStmt = prepareCached(conn, 'latestRun', 'orchestration_v2_projection_runs', `
            SELECT run_id, ordinal, provider, provider_instance_id, provider_thread_id, status, requested_at, completed_at, payload_json
            FROM orchestration_v2_projection_runs
            WHERE thread_id = ?
            ORDER BY ordinal DESC
            LIMIT 1
          `);
          const queuedRow = queuedRunsStmt.get(threadId);
          queuedRuns = Number(queuedRow?.c || 0);
          selectedRun = activeRunStmt.get(threadId) || latestRunStmt.get(threadId) || null;
        }

        const runPayload = parseJsonSafe(selectedRun?.payload_json, {}) || {};
        const modelSelection = runPayload.modelSelection || {};
        const accountId = selectedRun?.provider_instance_id || modelSelection.instanceId || selectedRun?.provider || threadMeta.providerInstanceId || '';
        const selectedModel = modelSelection.model || '';
        const runStatus = selectedRun?.status || 'idle';
        const runStartedAtMs = isoToMs(selectedRun?.requested_at);
        const runCompletedAtMs = isoToMs(selectedRun?.completed_at);

        // Order natives so the provider thread attached to selectedRun comes FIRST (fixes P1 #3)
        const orderedNatives = [];
        const runProviderThreadId = selectedRun?.provider_thread_id || runPayload.providerThreadId || '';
        if (runProviderThreadId && index.providerThreadToNative.has(runProviderThreadId)) {
          orderedNatives.push(index.providerThreadToNative.get(runProviderThreadId));
        }
        for (const n of allNatives) {
          if (!orderedNatives.some(x => x.nativeSessionId === n.nativeSessionId && x.driver === n.driver)) {
            orderedNatives.push(n);
          }
        }

        // Pending approvals / user input requests
        let pendingApproval = null;
        const pendingApprovalStmt = prepareCached(conn, 'pendingApproval', 'orchestration_v2_projection_runtime_requests', `
          SELECT runtime_request_id, kind, status, created_at
          FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id = ? AND status = 'pending'
          ORDER BY created_at DESC
          LIMIT 1
        `);
        if (pendingApprovalStmt) {
          const req = pendingApprovalStmt.get(threadId);
          if (req) {
            pendingApproval = {
              id: req.runtime_request_id,
              kind: req.kind,
              createdAtMs: isoToMs(req.created_at)
            };
          }
        }

        // Full per-step turn items for selected run
        const steps = [];
        const turnItemsStmt = selectedRun ? prepareCached(conn, 'turnItems', 'orchestration_v2_projection_turn_items', `
          SELECT turn_item_id, ordinal, type, status, updated_at, payload_json
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ? AND run_id = ?
          ORDER BY ordinal ASC
        `) : null;
        if (selectedRun && turnItemsStmt) {
          const rows = turnItemsStmt.all(threadId, selectedRun.run_id);

          for (const row of rows) {
            const step = friendlyStepMeta(row);
            if (step.type === 'user_message') continue;
            let durationMs = null;
            if (step.startedAtMs != null) {
              if (step.completedAtMs != null && step.completedAtMs >= step.startedAtMs) {
                durationMs = step.completedAtMs - step.startedAtMs;
              } else if (step.status === 'running') {
                durationMs = Math.max(0, now - step.startedAtMs);
              } else if (step.updatedAtMs != null && step.updatedAtMs > step.startedAtMs) {
                durationMs = step.updatedAtMs - step.startedAtMs;
              }
            }
            step.durationMs = durationMs;
            steps.push(step);
          }
        }

        // Thread-wide turn / step / tool summary for session stats popover
        let threadTurnCount = null;
        const threadRunCountStmt = prepareCached(conn, 'threadRunCount', 'orchestration_v2_projection_runs', `
          SELECT COUNT(*) AS c FROM orchestration_v2_projection_runs
          WHERE thread_id = ? AND status != 'queued'
        `);
        if (threadRunCountStmt) {
          const c = Number(threadRunCountStmt.get(threadId)?.c);
          if (Number.isFinite(c)) {
            threadTurnCount = c > 0 ? Math.trunc(c) : (selectedRun && runStatus !== 'queued' ? 1 : 0);
          }
        }
        let threadStepCount = null;
        let threadToolCount = null;
        let threadToolTimeMs = null;
        const allThreadItemsStmt = prepareCached(conn, 'allThreadItems', 'orchestration_v2_projection_turn_items', `
          SELECT type, status, updated_at, payload_json
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ?
        `);
        if (allThreadItemsStmt) {
          const allItemRows = allThreadItemsStmt.all(threadId);
          let nonUserSteps = 0;
          let tools = 0;
          const toolIntervals = [];
          for (const row of allItemRows) {
            const itemType = String(row.type || '').trim();
            if (itemType === 'user_message') continue;
            nonUserSteps += 1;
            if (itemType === 'assistant_message' || itemType === 'reasoning') continue;
            tools += 1;
            const payload = parseJsonSafe(row.payload_json, null);
            const startMs = isoToMs(payload?.startedAt || payload?.createdAt);
            if (startMs != null) {
              const completedMs = (row.status === 'completed' || row.status === 'failed' || row.status === 'cancelled')
                ? isoToMs(payload?.completedAt)
                : null;
              const endMs = completedMs != null && completedMs >= startMs
                ? completedMs
                : (row.status === 'running' ? now : isoToMs(row.updated_at));
              if (endMs != null && endMs > startMs) {
                toolIntervals.push([startMs, endMs]);
              }
            }
          }
          threadStepCount = nonUserSteps;
          threadToolCount = tools;
          threadToolTimeMs = mergeDurationIntervals(toolIntervals);
        }

        // Check ACTIVELY streaming assistant message only (streaming = 1) (fixes P2 #12)
        let streamingInfo = { active: false, messageId: '', chars: 0, updatedAtMs: null };
        const streamingMsgStmt = (selectedRun && runStatus === 'running') ? prepareCached(conn, 'streamingMsg', 'orchestration_v2_projection_messages', `
          SELECT message_id, streaming, created_at, updated_at, payload_json
          FROM orchestration_v2_projection_messages
          WHERE thread_id = ? AND run_id = ? AND role = 'assistant' AND streaming = 1
          ORDER BY updated_at DESC
          LIMIT 1
        `) : null;
        if (streamingMsgStmt) {
          const msg = streamingMsgStmt.get(threadId, selectedRun.run_id);
          if (msg) {
            const mp = parseJsonSafe(msg.payload_json, {}) || {};
            const text = String(mp.text || mp.content || '');
            if (text.length > 0) {
              streamingInfo = {
                active: true,
                messageId: msg.message_id,
                chars: text.length,
                updatedAtMs: isoToMs(msg.updated_at) || now
              };
            }
          }
        }

        // Determine current phase
        const runningStep = [...steps].reverse().find(s => s.status === 'running');
        let phase = 'idle';
        let phaseLabel = '空闲';
        if (pendingApproval) {
          phase = 'waiting_approval';
          phaseLabel = pendingApproval.kind === 'user_input' ? '等待输入' : '等待确认';
        } else if (runStatus === 'running' || runStatus === 'starting') {
          if (runningStep) {
            phase = runningStep.phase;
            phaseLabel = runningStep.phaseLabel;
          } else if (streamingInfo.active) {
            phase = 'responding';
            phaseLabel = '生成中';
          } else {
            phase = 'thinking';
            phaseLabel = '思考中';
          }
        } else if (runStatus === 'queued') {
          phase = 'queued';
          phaseLabel = '排队中';
        } else if (runStatus === 'failed') {
          phase = 'error';
          phaseLabel = '已结束';
        } else if (runStatus === 'cancelled' || runStatus === 'interrupted') {
          phase = 'stopped';
          phaseLabel = '已中断';
        } else if (runStatus === 'completed') {
          phase = 'completed';
          phaseLabel = '已完成';
        }

        const runDurationMs = runStartedAtMs != null
          ? Math.max(0, (runCompletedAtMs ?? (runStatus === 'running' ? now : runStartedAtMs)) - runStartedAtMs)
          : null;

        return {
          unresolved: false,
          threadId,
          title: threadMeta.title,
          accountId,
          selectedModel,
          natives: orderedNatives,
          queuedRuns,
          recentThreads: index.recentThreads,
          run: selectedRun ? {
            runId: selectedRun.run_id,
            ordinal: selectedRun.ordinal,
            status: runStatus,
            startedAtMs: runStartedAtMs,
            completedAtMs: runCompletedAtMs,
            durationMs: runDurationMs
          } : null,
          phase,
          phaseLabel,
          pendingApproval,
          steps,
          totalSteps: steps.length,
          threadStats: {
            turnCount: threadTurnCount,
            stepCount: threadStepCount,
            toolCount: threadToolCount,
            toolTimeMs: threadToolTimeMs
          },
          streaming: streamingInfo
        };
      });
    } catch {
      return null;
    }
  }

  function readLocalEnvironmentId() {
    const envPath = paths?.environmentIdPath;
    if (!envPath) return '';
    let stamp = '';
    try {
      const s = statSync(envPath, { bigint: true });
      stamp = `${s.dev}:${s.ino}:${s.mtimeNs}:${s.size}`;
    } catch {
      cachedEnvIdStamp = '';
      cachedEnvId = '';
      return '';
    }
    if (stamp && stamp === cachedEnvIdStamp) return cachedEnvId;
    try {
      cachedEnvId = readFileSync(envPath, 'utf8').trim();
      cachedEnvIdStamp = stamp;
      return cachedEnvId;
    } catch {
      cachedEnvIdStamp = '';
      cachedEnvId = '';
      return '';
    }
  }

  const RECENT_THREAD_WINDOW_MS = 60 * 60 * 1000;

  /**
   * Summarize sidebar-relevant statuses across all active (non-deleted, non-archived) threads:
   * Priority:
   *  1. needs-input   — pending approval / user_input runtime request (NEVER cleared by visiting)
   *  2. running       — active/queued/preparing run, or waiting on awaited background tasks / active subagents (NEVER cleared by visiting)
   *  3. unread-failed — latest run failed and completed after lastVisitedAt (not settled)
   *  4. unread-done   — latest run completed after lastVisitedAt (not settled)
   *  5. recent        — latest task activity within the last 1 hour (not settled)
   */
  function readSidebarThreadStatuses(now = Date.now()) {
    const environmentId = readLocalEnvironmentId();
    const emptyResult = () => ({
      environmentId,
      threads: {},
      counts: { needsInput: 0, running: 0, unreadFailed: 0, unreadDone: 0, recent: 0 }
    });

    const stamp = `${fileStamp(paths.stateDbPath)}|${environmentId}`;
    if (cachedSidebarStatuses && cachedSidebarStamp === stamp && now < cachedSidebarNextExpiryMs) {
      return cachedSidebarStatuses;
    }

    try {
      let nextExpiryMs = Infinity;
      const result = withReadOnlyConn(conn => {
        const { db, tables } = conn;
        if (!tables.has('orchestration_v2_projection_threads')) {
          return emptyResult();
        }

        const pendingByThread = new Map();
        const pendingStmt = prepareCached(conn, 'sidebarPendingReqs', 'orchestration_v2_projection_runtime_requests', `
          SELECT thread_id, kind, created_at
          FROM orchestration_v2_projection_runtime_requests
          WHERE status = 'pending'
          ORDER BY created_at DESC
        `);
        if (pendingStmt) {
          for (const row of pendingStmt.all()) {
            const tid = String(row.thread_id || '').trim();
            if (!tid) continue;
            const prev = pendingByThread.get(tid);
            const createdAtMs = isoToMs(row.created_at);
            if (!prev) {
              pendingByThread.set(tid, {
                count: 1,
                kind: String(row.kind || 'approval'),
                createdAtMs
              });
            } else {
              prev.count += 1;
              if (createdAtMs != null && (prev.createdAtMs == null || createdAtMs < prev.createdAtMs)) {
                prev.createdAtMs = createdAtMs;
              }
            }
          }
        }

        const activeRunByThread = new Map();
        const latestRunByThread = new Map();
        if (tables.has('orchestration_v2_projection_runs')) {
          const activeRunsStmt = prepareCached(conn, 'sidebarActiveRuns', 'orchestration_v2_projection_runs', `
            SELECT thread_id, status, requested_at
            FROM orchestration_v2_projection_runs
            WHERE status IN ('running', 'starting', 'waiting', 'queued', 'preparing')
            ORDER BY ordinal DESC
          `);
          for (const row of activeRunsStmt.all()) {
            const tid = String(row.thread_id || '').trim();
            if (!tid) continue;
            const status = String(row.status || 'running');
            const prev = activeRunByThread.get(tid);
            // Prefer actively running over queued if a thread has both
            if (!prev || (prev.status === 'queued' && status !== 'queued')) {
              activeRunByThread.set(tid, {
                status,
                startedAtMs: isoToMs(row.requested_at)
              });
            }
          }

          const latestRunsStmt = prepareCached(conn, 'sidebarLatestRuns', 'orchestration_v2_projection_runs', `
            SELECT r.thread_id, r.status, r.requested_at, r.completed_at
            FROM orchestration_v2_projection_runs r
            JOIN (
              SELECT thread_id, MAX(ordinal) AS max_ordinal
              FROM orchestration_v2_projection_runs
              GROUP BY thread_id
            ) latest
              ON latest.thread_id = r.thread_id AND latest.max_ordinal = r.ordinal
          `);
          for (const row of latestRunsStmt.all()) {
            const tid = String(row.thread_id || '').trim();
            if (!tid) continue;
            latestRunByThread.set(tid, {
              status: String(row.status || ''),
              requestedAtMs: isoToMs(row.requested_at),
              completedAtMs: isoToMs(row.completed_at)
            });
          }
        }

        // Background tasks awaited by a thread (T3 Code shows "等待中" even after the LLM run completed).
        // Predicate matches T3 Code's partial index orchestration_v2_projection_provider_threads_pending_tasks_idx.
        const waitingBgByThread = new Map();
        if (tables.has('orchestration_v2_projection_provider_threads')) {
          const ptCols = getTableColumns(db, 'orchestration_v2_projection_provider_threads');
          if (ptCols.has('thread_id') && ptCols.has('payload_json')) {
            const ptIdCol = ptCols.has('provider_thread_id') ? 'provider_thread_id' : 'NULL';
            const ptUpdatedCol = ptCols.has('updated_at') ? 'updated_at' : 'NULL';
            const pendingBgStmt = prepareCached(conn, 'sidebarPendingBgTasks', 'orchestration_v2_projection_provider_threads', `
              SELECT ${ptIdCol} AS provider_thread_id, thread_id, ${ptUpdatedCol} AS updated_at, payload_json
              FROM orchestration_v2_projection_provider_threads
              WHERE CASE WHEN json_valid(payload_json)
                THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
                ELSE 0 END
            `);
            if (pendingBgStmt) {
              for (const row of pendingBgStmt.all()) {
                const tid = String(row.thread_id || '').trim();
                if (!tid) continue;
                const ptPayload = parseJsonSafe(row.payload_json, null);
                const tasks = Array.isArray(ptPayload?.pendingBackgroundTasks) ? ptPayload.pendingBackgroundTasks : [];
                const hasAwaitedTask = tasks.some(task => task && typeof task === 'object' && task.awaited !== false);
                if (!hasAwaitedTask) continue;
                const providerThreadId = String(row.provider_thread_id || '').trim();
                const sinceMs = isoToMs(row.updated_at);
                let list = waitingBgByThread.get(tid);
                if (!list) {
                  list = [];
                  waitingBgByThread.set(tid, list);
                }
                list.push({ providerThreadId, sinceMs });
              }
            }
          }
        }

        // Active child subagents that keep a parent thread in "waiting" state after its turn ends.
        const waitingSubagentByThread = new Map();
        if (tables.has('orchestration_v2_projection_subagents')) {
          const subCols = getTableColumns(db, 'orchestration_v2_projection_subagents');
          if (subCols.has('thread_id') && subCols.has('status')) {
            const subStartedCol = subCols.has('started_at') ? 'started_at' : 'NULL';
            const subUpdatedCol = subCols.has('updated_at') ? 'updated_at' : 'NULL';
            const activeSubStmt = prepareCached(conn, 'sidebarActiveSubagents', 'orchestration_v2_projection_subagents', `
              SELECT thread_id, status, ${subStartedCol} AS started_at, ${subUpdatedCol} AS updated_at
              FROM orchestration_v2_projection_subagents
              WHERE status IN ('running', 'starting', 'waiting', 'queued', 'preparing')
            `);
            if (activeSubStmt) {
              for (const row of activeSubStmt.all()) {
                const tid = String(row.thread_id || '').trim();
                if (!tid) continue;
                const sinceMs = isoToMs(row.started_at) || isoToMs(row.updated_at);
                const prev = waitingSubagentByThread.get(tid);
                if (!prev || (sinceMs != null && (prev.sinceMs == null || sinceMs < prev.sinceMs))) {
                  waitingSubagentByThread.set(tid, { status: String(row.status || 'waiting'), sinceMs });
                }
              }
            }
          }
        }

        const threadCols = getTableColumns(db, 'orchestration_v2_projection_threads');
        const envCol = threadCols.has('environment_id') ? 'environment_id' : 'NULL';
        const activePtCol = threadCols.has('active_provider_thread_id') ? 'active_provider_thread_id' : 'NULL';
        const payloadCol = threadCols.has('payload_json') ? 'payload_json' : 'NULL';
        const updatedCol = threadCols.has('updated_at') ? 'updated_at' : 'NULL';
        const archivedFilter = threadCols.has('archived_at') ? ' AND archived_at IS NULL' : '';
        const deletedFilter = threadCols.has('deleted_at') ? ' AND deleted_at IS NULL' : '';

        const threadRows = db.prepare(`
          SELECT ${envCol} AS environment_id, thread_id, ${activePtCol} AS active_provider_thread_id, ${updatedCol} AS updated_at, ${payloadCol} AS payload_json
          FROM orchestration_v2_projection_threads
          WHERE 1 = 1${deletedFilter}${archivedFilter}
        `).all();

        const threads = Object.create(null);
        const counts = { needsInput: 0, running: 0, unreadFailed: 0, unreadDone: 0, recent: 0 };

        for (const row of threadRows) {
          const tid = String(row.thread_id || '').trim();
          if (!tid || tid.startsWith('thread:subagent:')) continue;
          const rowEnv = String(row.environment_id || environmentId || '').trim();

          const pending = pendingByThread.get(tid);
          const activeRun = activeRunByThread.get(tid);
          const activePtId = String(row.active_provider_thread_id || '').trim();
          const waitingBgList = waitingBgByThread.get(tid);
          const waitingBg = waitingBgList
            ? (waitingBgList.find(item => !activePtId || !item.providerThreadId || item.providerThreadId === activePtId) || null)
            : null;
          const waitingSubagent = waitingSubagentByThread.get(tid) || null;
          const waitingSinceMs = waitingBg?.sinceMs || waitingSubagent?.sinceMs || null;
          if (pending) {
            threads[tid] = {
              state: 'needs-input',
              kind: pending.kind || 'approval',
              environmentId: rowEnv,
              pendingCount: pending.count,
              sinceMs: pending.createdAtMs || activeRun?.startedAtMs || waitingSinceMs || null,
              completedAtMs: null
            };
            counts.needsInput += 1;
            continue;
          }

          if (activeRun || waitingBg || waitingSubagent) {
            threads[tid] = {
              state: 'running',
              kind: activeRun ? (activeRun.status || 'running') : 'waiting',
              environmentId: rowEnv,
              sinceMs: activeRun ? (activeRun.startedAtMs || null) : waitingSinceMs,
              completedAtMs: null
            };
            counts.running += 1;
            continue;
          }

          const latestRun = latestRunByThread.get(tid);
          if (!latestRun) continue;

          const payload = parseJsonSafe(row.payload_json, {}) || {};
          const settledAtMs = isoToMs(payload.settledAt);
          const isCompletedOrFailed = latestRun.status === 'completed' || latestRun.status === 'failed';
          const completedAtMs = latestRun.completedAtMs || (isCompletedOrFailed ? isoToMs(row.updated_at) : null) || latestRun.requestedAtMs;
          if (completedAtMs == null) continue;

          const isSettled = payload.settledOverride === 'settled' && (settledAtMs == null || settledAtMs >= completedAtMs);
          if (isSettled) continue;

          const lastVisitedAtMs = isoToMs(payload.lastVisitedAt);
          if (isCompletedOrFailed) {
            const isUnread = lastVisitedAtMs == null || completedAtMs > lastVisitedAtMs;
            if (isUnread) {
              const state = latestRun.status === 'failed' ? 'unread-failed' : 'unread-done';
              threads[tid] = {
                state,
                kind: latestRun.status,
                environmentId: rowEnv,
                sinceMs: null,
                completedAtMs
              };
              if (state === 'unread-failed') counts.unreadFailed += 1;
              else counts.unreadDone += 1;
              continue;
            }
          }

          // Recent task within the last 1 hour (based on actual run activity time, not settle/metadata edits)
          const recentActivityMs = latestRun.completedAtMs || latestRun.requestedAtMs;
          if (recentActivityMs != null) {
            const expiresAtMs = recentActivityMs + RECENT_THREAD_WINDOW_MS;
            if (expiresAtMs > now) {
              if (expiresAtMs < nextExpiryMs) nextExpiryMs = expiresAtMs;
              threads[tid] = {
                state: 'recent',
                kind: latestRun.status || 'completed',
                environmentId: rowEnv,
                sinceMs: null,
                completedAtMs: recentActivityMs
              };
              counts.recent += 1;
            }
          }
        }

        return { environmentId, threads, counts };
      });

      const resolved = result || emptyResult();
      cachedSidebarStatuses = resolved;
      cachedSidebarStamp = stamp;
      cachedSidebarNextExpiryMs = nextExpiryMs;
      return resolved;
    } catch (err) {
      if (cachedSidebarStatuses && isSqliteBusyError(err) && getDbIdentity(paths.stateDbPath)) {
        return cachedSidebarStatuses;
      }
      return cachedSidebarStatuses || emptyResult();
    }
  }

  return {
    readFailedRuns(sinceMs) {
      return withReadOnlyConn(conn => {
        const failedRunsStmt = prepareCached(conn, 'failedRuns', 'orchestration_v2_projection_runs', `
          SELECT run_id, thread_id, provider_instance_id, completed_at, payload_json
          FROM orchestration_v2_projection_runs
          WHERE status = 'failed' AND (completed_at >= ? OR completed_at IS NULL)
        `);
        if (!failedRunsStmt) return [];
        const rows = failedRunsStmt.all(new Date(sinceMs).toISOString());
        const undated = new Set(rows.filter(r => !r.completed_at).map(r => r.run_id));
        const fresh = rows.filter(r => r.completed_at || (previousUndatedFailures && !previousUndatedFailures.has(r.run_id)));
        previousUndatedFailures = undated;
        if (!fresh.length) return [];
        const index = readThreadIndex();
        return fresh.map(r => ({
          id: 'run:' + r.run_id,
          timestampMs: isoToMs(r.completed_at) || Date.now(),
          modelId: parseJsonSafe(r.payload_json, {})?.modelSelection?.model,
          errorCode: 'failed',
          t3ThreadId: r.thread_id,
          t3ThreadTitle: index.threadsById.get(r.thread_id)?.title,
          accountId: r.provider_instance_id
        }));
      }) || [];
    },
    readThreadIndex,
    readThreadExecution,
    readSidebarThreadStatuses,
    readProviderInstances: () => readProviderInstances(paths.settingsPath),
    close: closeSharedDb
  };
}
