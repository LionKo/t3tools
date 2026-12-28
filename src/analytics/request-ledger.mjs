import { formatLocalDay } from './heatmap-health.mjs';
import { isCanceledRequest } from './error-alerts.mjs';
import { normalizeModelIdentity } from '../core/pricing.mjs';

const labels = { antigravity: 'Antigravity 对话库', codex: 'Codex Rollout', t3scan: 'T3 扫描缓存', other: '其他来源' };
export function sourceGroup(key = '') {
  if (key?.startsWith('agy:')) return 'antigravity';
  if (key?.startsWith('codex-rollout:')) return 'codex';
  return key === 't3-usage-scan-cache' ? 't3scan' : 'other';
}

const dims = ['model','modelAt','account','driver','machine'];
const dimensions = () => Object.fromEntries(dims.map(k => [k, new Map()]));
const tokens = ['inputTokens','outputTokens','cacheReadTokens','cacheWriteTokens','thinkingTokens'];
const counters = ['calls','knownOutcomeCount','successCount','errors','retried','recordedOnly','anomalies','excludedCompactions','observedModels','modelMismatches',
  ...tokens,'totalTokens','savedUsd','pricedCount','unpricedCount','decodeOut','decodeMs','decodeN','floorOut','floorMs','floorN','ttftSumMs','ttftCount'];
const zero = Object.fromEntries([...counters, 'costUsd'].map(k => [k, 0]));
function empty() { return { ...zero }; }
function canonicalModelForCompare(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return '';
  let id = normalizeModelIdentity(s).id;
  if (!id || id === 'unknown') return s.toLowerCase();
  // Strip backend tier/snapshot suffixes and align short Gemini 4 aliases
  id = id.replace(/-20\d{2}-\d{2}-\d{2}$/, '');
  id = id.replace(/-tiered$/, '');
  id = id.replace(/^gemini-(neon|carbon|helium|argon|hydrogen)$/, 'gemini-4-$1');
  return id;
}
export function isModelMismatch(r) {
  const reqRaw = String(r?.requestedModel || r?.modelRaw || '').trim();
  const actRaw = String(r?.actualModel || '').trim();
  if (!reqRaw || !actRaw) return false;
  if (reqRaw.toLowerCase() === actRaw.toLowerCase()) return false;
  return canonicalModelForCompare(reqRaw) !== canonicalModelForCompare(actRaw);
}
function sample(r) {
  const s = empty();
  const canceled = isCanceledRequest(r);
  s.calls = 1;
  s.successCount = +(!canceled && r.outcomeKnown !== false && r.status === 'success');
  s.errors = +(!canceled && r.outcomeKnown !== false && r.status === 'error');
  s.knownOutcomeCount = s.successCount + s.errors;
  s.recordedOnly = 1 - s.knownOutcomeCount;
  s.retried = +(!canceled && r.retries > 0);
  s.anomalies = +Boolean(r.cacheAnomaly);
  s.excludedCompactions = +r.excludedCompaction;
  s.observedModels = +Boolean(r.actualModel);
  s.modelMismatches = +Boolean(r.modelMismatched);
  for (const k of tokens) s[k] = r[k] || 0;
  s.totalTokens = s.inputTokens + s.outputTokens + s.cacheReadTokens + s.cacheWriteTokens;
  s.pricedCount = +(r.costUsd != null);
  s.unpricedCount = 1 - s.pricedCount;
  s.costUsd = r.costUsd || 0;
  s.savedUsd = r.savedUsd || 0;
  if (!s.successCount) return s;
  if (r.ttftMs != null && r.ttftMs >= 0) { s.ttftSumMs = r.ttftMs; s.ttftCount = 1; }
  if (r.tpsKind === 'generation' && r.streamingMs >= 50 && r.outputTokens > 0 && r.outputTokens <= 5*r.streamingMs) {
    s.decodeN = 1; s.decodeMs = r.streamingMs; s.decodeOut = r.outputTokens;
  } else if (r.durationMs >= 500 && r.durationMs <= 300000 && r.outputTokens >= 50 && r.outputTokens <= 5*r.durationMs) {
    s.floorN = 1; s.floorMs = r.durationMs; s.floorOut = r.outputTokens;
  }
  return s;
}
function add(a,b) {
  // Hot loop: up to 17 accumulations per row. Named fields avoid a
  // dynamic property lookup for every metric on every dimension.
  a.calls += b.calls; a.knownOutcomeCount += b.knownOutcomeCount;
  a.successCount += b.successCount; a.errors += b.errors; a.retried += b.retried;
  a.recordedOnly += b.recordedOnly; a.anomalies += b.anomalies;
  a.excludedCompactions += b.excludedCompactions;
  a.observedModels += b.observedModels; a.modelMismatches += b.modelMismatches;
  a.inputTokens += b.inputTokens; a.outputTokens += b.outputTokens;
  a.cacheReadTokens += b.cacheReadTokens; a.cacheWriteTokens += b.cacheWriteTokens;
  a.thinkingTokens += b.thinkingTokens; a.totalTokens += b.totalTokens;
  a.savedUsd += b.savedUsd; a.pricedCount += b.pricedCount; a.unpricedCount += b.unpricedCount;
  a.decodeOut += b.decodeOut; a.decodeMs += b.decodeMs; a.decodeN += b.decodeN;
  a.floorOut += b.floorOut; a.floorMs += b.floorMs; a.floorN += b.floorN;
  a.ttftSumMs += b.ttftSumMs; a.ttftCount += b.ttftCount;
  a.costUsd += b.costUsd;
}
function finish(a) {
  const prompt = a.totalTokens - a.outputTokens;
  return { ...a, tokens: a.totalTokens, costUsd: a.unpricedCount && !a.pricedCount ? null : a.costUsd,
    avgTtftMs: a.ttftCount ? a.ttftSumMs/a.ttftCount : null, cacheHitPercent: prompt ? 100*a.cacheReadTokens/prompt : null };
}
function shares(map) { return [...map.values()].map(finish).sort((a,b) => b.tokens-a.tokens || a.name.localeCompare(b.name)); }
function median(arr) {
  arr.sort((a,b) => a-b);
  return arr.length ? (arr[(arr.length-1)>>1] + arr[arr.length>>1])/2 : null;
}
function period(ts,bucket) {
  const d = new Date(ts);
  if (bucket === 'hour') return ts - d.getMinutes()*60000 - d.getSeconds()*1000 - d.getMilliseconds();
  d.setHours(0,0,0,0);
  if (bucket === 'week') d.setDate(d.getDate()-(d.getDay()+6)%7);
  return +d;
}
export function buildRequestLedger(rows, range, q, diagnosis, csvOnly = false, siblingRange = range) {
  const by = dimensions(), chartBy = dimensions(), points = new Map(), sources = new Map(), speeds = new Map();
  const totals = empty(), filtered = [];
  const anomalies = { cleared:0, dropped:0, missed:0, excludedCompactions:0 };
  const search = String(q.session || q.q || '').trim().toLowerCase();
  const matches = (key,v) => !q[key] || q[key] === 'all' || q[key] === v;
  const onlyAnomalies = [true,'true','1'].includes(q.onlyAnomalies);
  const onlyModelMismatch = [true,'true','1'].includes(q.onlyModelMismatch);
  const span = range.end-range.start;
  const bucket = range.preset === 'all' || span > 120*86400000 ? 'week' : span <= 2*86400000 ? 'hour' : 'day';
  for (const row of rows) {
    const canceled = isCanceledRequest(row);
    const incident = !canceled && (row.status === 'error' || (row.status === 'success' && row.retries > 0));
    if ((q.requestId && row.id !== q.requestId) || (!matches('errorCode',incident ? row.errorCode || 'other' : (canceled ? 'canceled' : ''))) ||
      (q.status === 'retried' ? (canceled || !row.retries) : q.status === 'error_or_retried' ? !incident : q.status === 'error' ? (canceled || row.status !== 'error') : !matches('status',row.status))) continue;
    if (search && !['t3ThreadTitle','t3ThreadId','nativeSessionId','modelId','modelRaw','requestedModel','actualModel','accountId','providerDriver','machineLabel','machineId','id','errorText'].some(k=>String(row[k] || '').toLowerCase().includes(search))) continue;
    const account = matches('account',row.accountId), model = matches('model',row.modelId), driver = matches('driver',row.providerDriver);
    const machineFilter = q.machine || 'all';
    const machine = machineFilter === 'all' ? true : machineFilter === 'local' ? !row.isRemote : (row.machineId || 'local') === machineFilter;
    const group = sourceGroup(row.sourceKey), source = matches('sourceGroup',group);
    const day = !q.day || q.day === formatLocalDay(row.timestampMs);
    const inRange = range.match(row), inSiblingRange = siblingRange === range ? inRange : siblingRange.match(row);
    if (!inRange && !inSiblingRange) continue;
    const r = { ...row, sourceGroup: group, modelMismatched: isModelMismatch(row), cacheAnomaly: diagnosis.anomalies.get(row.id) || null, excludedCompaction: diagnosis.excludedCompactions.has(row.id) };
    const selected = inRange && account && model && driver && machine;
    if (selected && day && source) {
      if (r.cacheAnomaly) anomalies[r.cacheAnomaly.kind]++;
      if (r.excludedCompaction) anomalies.excludedCompactions++;
    }
    if (onlyAnomalies && !r.cacheAnomaly) continue;
    if (onlyModelMismatch && !r.modelMismatched) continue;
    if (selected && day && source) filtered.push(r);
    if (csvOnly) continue;
    const s = sample(r);
    if (selected && day) {
      if (!sources.has(group)) sources.set(group,{id:group,label:labels[group],calls:0,tokens:0,errors:0});
      const item = sources.get(group);
      item.calls++; item.tokens += s.totalTokens; item.errors += s.errors;
    }
    if (!source) continue;
    let point;
    if (selected) {
      const timeMs = period(r.timestampMs,bucket);
      if (!points.has(timeMs)) points.set(timeMs,{ ...empty(),timeMs,dayKey:formatLocalDay(timeMs),key:String(timeMs),by:dimensions() });
      point = points.get(timeMs);
      add(point,s);
      if (day) {
        add(totals,s);
        if (!canceled && r.status !== 'error') {
          const name = r.modelId || r.modelRaw || '未知模型';
          if (!speeds.has(name)) speeds.set(name,{name,modelId:name,requests:0,decode:[],floor:[],ttft:[]});
          const speed = speeds.get(name); speed.requests++;
          if (s.decodeN && s.decodeOut >= 50) speed.decode.push(1000*s.decodeOut/s.decodeMs);
          if (s.floorN) speed.floor.push(1000*s.floorOut/s.floorMs);
          if (s.ttftCount) speed.ttft.push(s.ttftSumMs);
        }
      }
    }
    for (const dim of dims) {
      const clearAccount = dim === 'account' || dim === 'modelAt';
      const clearModel = dim === 'model' || dim === 'modelAt';
      if (!(clearAccount ? inSiblingRange : inRange) || (!account && !clearAccount) || (!model && !clearModel) || (!driver && dim !== 'driver') || (!machine && dim !== 'machine')) continue;
      const name = (dim === 'account' ? r.accountId : dim === 'driver' ? r.providerDriver : dim === 'machine' ? (r.machineLabel || (r.isRemote ? r.machineId : '本机')) : r.modelId) || '未知';
      const sub = dim === 'modelAt' ? r.accountId : '';
      const id = dim === 'modelAt' ? JSON.stringify([name,sub]) : dim === 'machine' ? (r.machineId || 'local') : name;
      for (const map of [chartBy[dim],q.day && day && by[dim],point?.by[dim]]) {
        if (!map) continue;
        if (!map.has(id)) map.set(id,{...empty(),id,name,sub,driver:r.providerDriver});
        add(map.get(id),s);
      }
    }
  }
  if (csvOnly) return exportCsv(filtered);
  // Keep empty intervals between observations on the same time scale, including local DST transitions.
  const times = Array.from(points.keys()).sort((a, b) => a - b);
  for (let cursor = times[0]; cursor < times.at(-1);) {
    const next = new Date(cursor);
    if (bucket === 'hour') next.setTime(cursor + 3600000);
    else next.setDate(next.getDate() + (bucket === 'week' ? 7 : 1));
    cursor = +next;
    if (!points.has(cursor)) points.set(cursor, { ...empty(), timeMs: cursor, dayKey: formatLocalDay(cursor), key: String(cursor), by: dimensions() });
  }
  const lists = groups => Object.fromEntries(dims.map(d=>[d,shares(groups[d])]));
  const all = {calls:0,tokens:0,errors:0};
  for (const item of sources.values()) for (const k of Object.keys(all)) all[k]+=item[k];
  const items = [...speeds.values()].map(({modelId,name,decode,floor,ttft,requests})=>{
    const samples = decode.length ? decode : floor;
    return {modelId,name,requests,medianTps:median(samples),isFloor:!decode.length && !!floor.length,medianTtftMs:median(ttft),speedSamples:samples.length,ttftSamples:ttft.length};
  }).sort((a,b)=>(b.medianTps ?? -1)-(a.medianTps ?? -1));
  const chartShares = lists(chartBy);
  const modelsByTokens = chartShares.model.map(({id, name, tokens}) => ({id, name, tokens}));
  return {filtered, anomalies, ledger:{totals:finish(totals),sources:{all,items:[...sources.values()]},bucket,day:q.day || '',modelsByTokens,
    series:[...points.values()].sort((a,b)=>a.timeMs-b.timeMs).map(p=>({...finish(p),by:lists(p.by)})),
    by:q.day ? lists(by) : chartShares,chartBy:chartShares,speeds:{speedMinTokens:50,items}}};
}
function exportCsv(rows) {
  const keys = 'id dedupeKey timestampMs billingTsMs providerDriver accountId sourceGroup sourceKey modelId modelRaw requestedModel actualModel modelSource effort role t3ThreadId t3ThreadTitle nativeSessionId status outcomeKnown retries retryDelayMs errorCode errorText inputTokens outputTokens cacheReadTokens cacheWriteTokens thinkingTokens cacheHitPercent contextUsedTokens contextMaxTokens costUsd savedUsd durationMs ttftMs streamingMs tps tpsKind tpsEstimated compactionBefore excludedCompaction cacheAnomaly machineId machineLabel isRemote'.split(' ');
  const quote = value => {
    const text = typeof value === 'string' && /^(?:\s*[=+@-]|[\t\r\n])/.test(value) ? "'" + value : String(value ?? '');
    return '"' + text.replaceAll('"','""') + '"';
  };
  const lines = [keys.map(quote).join(',')];
  for (const row of rows) {
    lines.push(keys.map(key => quote(key === 'cacheAnomaly' ? row.cacheAnomaly?.reason : row[key])).join(','));
  }
  return { filename: 't3tools-requests.csv', rowsCount: rows.length, csv: '\uFEFF' + lines.join('\r\n') + '\r\n' };
}
