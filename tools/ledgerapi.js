/**
 * v2 read-only query layer.  Tools and the panel both go through this module.
 * No ledger/evidence writes happen here; the search index is derived data and
 * may be created/rebuilt lazily.
 */
import { readAll } from '../lib/ledger.js';
import { readIngestState } from '../lib/v2ingest.js';
import { buildEvidence, readEventsForRow, readEventsFile } from '../lib/evidence.js';
import { ensureIndex, searchIndex, openIndex, ensureSchema, indexTurnCount } from '../lib/searchindex.js';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

function shortRow(r) {
  return {
    code: String(r.code || ''), ts: String(r.ts || ''), sid: String(r.sid || ''),
    turn: Number.isInteger(r.turn) ? r.turn : null, seq: Number.isInteger(r.seq) ? r.seq : null,
    status: String(r.status || ''), trigger: String(r.trigger || ''), title: String(r.title || ''),
  };
}

function allRecords(root) {
  const all = readAll(root, { repairTornTail: false });
  if (!all || all.ok !== true) {
    return { ok: false, reason: 'ledger-unreadable', readErrors: all && all.readErrors ? all.readErrors.length : 0 };
  }
  return { ok: true, records: all.records, badLines: Number(all.badLines) || 0, readErrors: (all.readErrors || []).length };
}

function capText(s, max) {
  const t = String(s ?? '');
  if (t.length <= max) return { text: t, truncated: false, chars: t.length };
  return { text: t.slice(0, max), truncated: true, chars: t.length };
}

/**
 * Trim a full evidence bundle for tool output; full=false keeps it usable in
 * an agent's context while still exposing every section. full=true returns all.
 */
export function viewEvidence(ev, opts = {}) {
  const includeReasoning = opts.includeReasoning === true;
  const full = opts.full === true;
  const maxText = 6000; const maxArg = 1200; const maxResult = 1200; const maxTools = 15; const maxFiles = 120;
  const capArr = (arr, fn) => (Array.isArray(arr) ? arr.map(fn) : []);
  const out = {
    schema: ev.schema,
    meta: ev.meta,
    counts: ev.counts,
  };
  out.user = capArr(ev.user, (u) => {
    if (full) return { ...u };
    const t = capText(u.text, maxText);
    return { ...u, text: t.text, truncated: t.truncated, chars: t.chars };
  });
  out.injections = capArr(ev.injections, (g) => {
    if (full) return { ...g };
    const t = capText(g.text, maxText);
    return { ...g, text: t.text, truncated: t.truncated, chars: g.chars };
  });
  out.assistant = capArr(ev.assistant, (a) => {
    if (full) return { ...a };
    const t = capText(a.text, maxText);
    return { ...a, text: t.text, truncated: t.truncated, chars: t.chars };
  });
  if (includeReasoning) {
    out.reasoning = capArr(ev.reasoning, (r) => {
      if (full) return { ...r };
      const t = capText(r.text, maxText);
      return { ...r, text: t.text, truncated: t.truncated, chars: t.chars };
    });
  }
  const tools = Array.isArray(ev.tools) ? ev.tools : [];
  const picked = full ? tools : tools.slice(0, maxTools);
  out.tools = picked.map((t) => {
    const a = full ? { text: t.arguments, truncated: false, chars: String(t.arguments || '').length } : capText(t.arguments, maxArg);
    let result = null;
    if (t.result) {
      if (full) result = { ...t.result };
      else {
        const rt = capText(t.result.text, maxResult);
        result = { ...t.result, text: rt.text, truncated: rt.truncated, chars: rt.chars };
      }
    }
    return { ...t, arguments: a.text, argumentsTruncated: a.truncated, argumentsChars: a.chars, result };
  });
  if (!full && tools.length > maxTools) {
    out.toolsOmitted = tools.length - maxTools;
    out.toolsOmittedHint = '只显示前 ' + maxTools + ' 个工具调用；传 full:true 看全部。';
  }
  out.files = capArr(ev.files, (f) => ({ ...f })).slice(0, full ? undefined : maxFiles);
  if (!full && ev.files && ev.files.length > maxFiles) out.filesOmitted = ev.files.length - maxFiles;
  out.errors = capArr(ev.errors, (e) => ({ ...e }));
  out.delivered = capArr(ev.delivered, (d) => ({ ...d }));
  out.truncated = !full && (
    (ev.user || []).some((u) => String(u.text || '').length > maxText) ||
    (ev.injections || []).some((g) => String(g.text || '').length > maxText) ||
    (ev.assistant || []).some((a) => String(a.text || '').length > maxText) ||
    tools.some((t) => String(t.arguments || '').length > maxArg || (t.result && String(t.result.text || '').length > maxResult)) ||
    tools.length > maxTools || (ev.files || []).length > maxFiles
  );
  return out;
}

/** searchLedger over the derived FTS index. Accepts old `keyword` as an alias for `query`. */
export function searchLedger(root, q = {}) {
  const a = allRecords(root);
  if (!a.ok) return a;
  const ensured = ensureIndex(root, a.records);
  if (!ensured || ensured.ok === false) return { ok: false, reason: 'index-unavailable', detail: ensured && ensured.error };
  const res = searchIndex(root, {
    query: q.query ?? q.keyword, from: q.from, to: q.to, days: q.days, month: q.month,
    sid: q.sid, order: q.order, limit: q.limit, cursor: q.cursor,
    nowMs: q.nowMs, offsetMinutes: Number.isFinite(q.offsetMinutes) ? q.offsetMinutes : 480,
  });
  if (res && res.ok) {
    res.ledgerOk = true;
    res.badLines = a.badLines;
    res.readErrors = a.readErrors;
  }
  return res;
}

function neighborSummary(r) {
  return {
    code: r.code, ts: r.ts, turn: r.turn, status: r.status, trigger: r.trigger,
    title: String(r.title || '').slice(0, 80),
  };
}

/**
 * Whole-turn evidence view.
 * opts: {includeReasoning?:boolean, full?:boolean, neighbors?:number, nowMs?:number}
 */
export function getTurn(root, code, opts = {}) {
  const c = String(code || '').trim();
  if (!c) return { ok: false, reason: 'code-required' };
  const a = allRecords(root);
  if (!a.ok) return a;
  const row = a.records.find((r) => String(r.code) === c);
  if (!row) return { ok: false, reason: 'not-found', code: c };
  let events;
  try {
    const read = readEventsForRow(root, row);
    if (!read.ok) return { ok: false, reason: 'evidence-missing', code: c, row: shortRow(row), tried: read.tried };
    events = read.events;
  } catch (e) {
    return { ok: false, reason: 'evidence-unreadable', code: c, detail: e && e.message ? e.message : String(e) };
  }
  const ev = buildEvidence(events, { turn: row.turn });
  const wantN = Number.isInteger(opts.neighbors) ? Math.max(0, Math.min(3, opts.neighbors)) : 0;
  const result = {
    ok: true,
    row: shortRow(row),
    citation: { code: row.code, ts: row.ts, sid: row.sid, turn: row.turn, uri: 'ledger://' + row.code },
    evidence: viewEvidence(ev, { includeReasoning: opts.includeReasoning === true, full: opts.full === true }),
  };
  if (row.evidence) result.evidencePath = row.evidence;
  if (wantN > 0) {
    const mine = a.records.filter((r) => r.sid === row.sid).sort((x, y) => (x.turn || 0) - (y.turn || 0));
    const i = mine.findIndex((r) => r.code === row.code);
    const before = i > 0 ? mine.slice(Math.max(0, i - wantN), i).map(neighborSummary) : [];
    const after = i >= 0 && i + 1 < mine.length ? mine.slice(i + 1, i + 1 + wantN).map(neighborSummary) : [];
    result.neighbors = { before, after };
  }
  return result;
}

/** Health / counts. `env.sessionId` is filled by the calling tool. */
export function summarize(root, env = {}) {
  const all = readAll(root, { repairTornTail: false });
  if (!all) return { ledgerOk: false, reason: 'ledger-unreadable', sessionId: env.sessionId || '' };
  const rows = all.records || [];
  const sids = new Set(rows.map((r) => r.sid).filter(Boolean));
  const days = new Set(rows.map((r) => String(r.ts || '').slice(0, 10)).filter(Boolean));
  let evidenceMissing = 0;
  for (const r of rows) if (!r.evidence) evidenceMissing += 1;
  let indexTurns = null; let indexError = null;
  try {
    const db = openIndex(root);
    try { ensureSchema(db); indexTurns = indexTurnCount(db); } finally { db.close(); }
  } catch (e) { indexError = e && e.message ? e.message : String(e); }
  const st = readIngestState(root);
  return {
    ledgerOk: all.ok === true,
    rows: rows.length,
    sessions: sids.size,
    days: days.size,
    evidenceMissing,
    badLines: Number(all.badLines) || 0,
    readErrors: (all.readErrors || []).length,
    indexTurns,
    indexStale: indexTurns !== null && indexTurns !== rows.length,
    indexError,
    lastRunAt: st && st.lastRunAt ? st.lastRunAt : null,
    lastIngest: st && st.lastStat ? { newTurns: st.lastStat.newTurns, durationMs: st.lastStat.durationMs, errors: st.lastStat.errors || [] } : null,
    sessionId: env.sessionId || '',
    root: root || '',
  };
}

/**
 * Lightweight session directory for the panel's conversation scope selector.
 * Derived read-only from ledger rows; newest activity first.
 * `title` is the title of the earliest turn of the session (fallback: first
 * non-empty title seen).
 */
export function listSessions(root) {
  const a = allRecords(root);
  if (!a.ok) return a;
  const bySid = new Map();
  for (const r of a.records) {
    const sid = String(r.sid || '');
    if (!sid) continue;
    const ts = String(r.ts || '');
    let s = bySid.get(sid);
    if (!s) {
      s = { sid, title: String(r.title || ''), turns: 0, firstTs: ts, lastTs: ts };
      bySid.set(sid, s);
    }
    s.turns += 1;
    if (ts && (!s.firstTs || ts < s.firstTs)) {
      s.firstTs = ts;
      if (r.title) s.title = String(r.title);
    }
    if (ts && (!s.lastTs || ts > s.lastTs)) s.lastTs = ts;
    if (!s.title && r.title) s.title = String(r.title);
  }
  const sessions = [...bySid.values()].sort((x, y) =>
    String(y.lastTs).localeCompare(String(x.lastTs)) || String(x.sid).localeCompare(String(y.sid)));
  return { ok: true, total: sessions.length, sessions };
}

/** Read the raw events for a code (for the panel original/export route). */
export function getEvidenceEvents(root, code) {
  const a = allRecords(root);
  if (!a.ok) return a;
  const row = a.records.find((r) => String(r.code) === String(code));
  if (!row) return { ok: false, reason: 'not-found', code };
  return { ok: true, row, read: readEventsForRow(root, row) };
}

export const __test__ = { viewEvidence, allRecords };
