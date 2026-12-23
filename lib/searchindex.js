/**
 * Derived full-text index for evidence bundles.
 *
 * Uses Node's built-in SQLite (node:sqlite) + FTS5 trigram; no third-party
 * dependencies. The FTS table is the only place the search text is stored
 * (metadata lives in `turns`); snippets for a page of results are computed
 * from the evidence files on demand.
 *
 * The index is always rebuildable from ledger rows + evidence files and is
 * never part of the evidence source of truth.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  buildEvidence, buildSearchTexts, titleOfEvidence, readEventsForRow,
} from './evidence.js';

export const INDEX_SCHEMA = 3;
export const INDEX_FILENAME = 'search.sqlite';
export const INDEX_DIR = '.index';

export function indexDir(root) { return path.join(root, 'ledger', INDEX_DIR); }
export function indexPath(root) { return path.join(indexDir(root), INDEX_FILENAME); }

function ensureDir(p) { try { fs.mkdirSync(p, { recursive: true }); } catch { /* DB error surfaces on open */ } }

export function openIndex(root) {
  ensureDir(indexDir(root));
  const db = new DatabaseSync(indexPath(root));
  try { db.exec('PRAGMA busy_timeout = 3000'); } catch { /* ignore */ }
  return db;
}

export function ensureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS turns (
      code TEXT PRIMARY KEY,
      ts TEXT,
      ts_ms INTEGER,
      month TEXT,
      sid TEXT,
      turn INTEGER,
      status TEXT,
      trigger TEXT,
      title TEXT,
      tools_json TEXT,
      counts_json TEXT,
      evidence TEXT,
      indexed_at TEXT
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
      code UNINDEXED,
      body,
      tokenize='trigram'
    );
  `);
}

export function getIndexSchemaVersion(db) {
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get();
    return row ? Number(row.value) : 0;
  } catch { return 0; }
}

/** Create schema; if an older/incompatible index exists, drop it and start clean. */
export function prepareIndex(db) {
  const v = getIndexSchemaVersion(db);
  if (v !== INDEX_SCHEMA) {
    try {
      db.exec('DROP TABLE IF EXISTS turns_fts; DROP TABLE IF EXISTS turns; DROP TABLE IF EXISTS meta;');
    } catch { /* ignore */ }
  }
  ensureSchema(db);
  if (v !== INDEX_SCHEMA) {
    db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('schema_version', ?)").run(String(INDEX_SCHEMA));
  }
}

export function resetIndex(db) {
  ensureSchema(db);
  db.exec('DELETE FROM turns; DELETE FROM turns_fts;');
  db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('schema_version', ?)").run(String(INDEX_SCHEMA));
}

export function indexTurnCount(db) {
  try { return Number(db.prepare('SELECT COUNT(*) AS n FROM turns').get().n) || 0; } catch { return 0; }
}

function toolsUsedOf(evidence) {
  const counts = {};
  for (const t of (evidence && evidence.tools) || []) {
    const name = t.name || 'unknown';
    counts[name] = (counts[name] || 0) + 1;
  }
  return Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count }));
}

function clip(s, max) {
  const t = String(s ?? '');
  return t.length > max ? t.slice(0, max) : t;
}

/**
 * Search body stored in FTS. We intentionally index a bounded representation:
 * user full, injections/groups clipped, assistant replies clipped, tool args /
 * result previews clipped, file paths full. This keeps the trigram index about
 * an order of magnitude smaller on the 201 MB pressure corpus while keeping
 * normal conversation searches useful. Full evidence is always available via
 * ledger_turn; evidence files are not touched by this choice.
 */
export function buildIndexBody(evidence, title, code) {
  const t = buildSearchTexts(evidence || {});
  const parts = [String(t.user || '')];
  // injections: per group 1000 chars, total <= 10000
  let inj = ''; const injParts = [];
  for (const g of (evidence && evidence.injections) || []) {
    if (inj.length >= 10000) break;
    const x = clip(g.text, 1000);
    injParts.push(x); inj += x;
  }
  parts.push(inj);
  parts.push(clip(t.assistant, 12000));
  // tools: name + args + result previews; total <= 12000 chars
  let tb = 12000; const toolParts = [];
  for (const tool of (evidence && evidence.tools) || []) {
    if (tb <= 0) break;
    let s = `${tool.name || ''}\n${clip(tool.arguments, 400)}\n${tool.result ? clip(tool.result.text, 400) : ''}`;
    if (s.length > tb) s = s.slice(0, tb);
    toolParts.push(s); tb -= s.length;
  }
  parts.push(toolParts.join('\n'));
  parts.push(String(t.files || ''));
  parts.push(String(title || ''), String(code || ''));
  return parts.filter(Boolean).join('\n');
}

/** Insert/replace one turn in the index. `evidence` is the normalized bundle. */
export function upsertEvidence(db, record, evidence) {
  const ev = evidence || {};
  const tsMs = Date.parse(record.ts) || Number(ev.meta && ev.meta.startMs) || 0;
  const month = typeof record.ts === 'string' && /^\d{4}-\d{2}/.test(record.ts)
    ? record.ts.slice(0, 7)
    : (Number.isFinite(tsMs) ? new Date(tsMs + 480 * 60000).toISOString().slice(0, 7) : '');
  const title = record.title || titleOfEvidence(ev);
  const counts = record.counts || ev.counts || {};
  const toolsUsed = toolsUsedOf(ev);
  const body = buildIndexBody(ev, title, record.code || '');
  db.prepare(`INSERT INTO turns
    (code, ts, ts_ms, month, sid, turn, status, trigger, title, tools_json, counts_json, evidence, indexed_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(code) DO UPDATE SET
      ts=excluded.ts, ts_ms=excluded.ts_ms, month=excluded.month, sid=excluded.sid, turn=excluded.turn,
      status=excluded.status, trigger=excluded.trigger, title=excluded.title, tools_json=excluded.tools_json,
      counts_json=excluded.counts_json, evidence=excluded.evidence, indexed_at=excluded.indexed_at`).run(
    record.code || '', String(record.ts || ''), tsMs, month, String(record.sid || ''), Number.isInteger(record.turn) ? record.turn : null,
    String(record.status || ''), String(record.trigger || (ev.meta && ev.meta.trigger) || ''),
    title, JSON.stringify(toolsUsed), JSON.stringify(counts), String(record.evidence || ''), new Date().toISOString(),
  );
  db.prepare('DELETE FROM turns_fts WHERE code = ?').run(record.code || '');
  db.prepare('INSERT INTO turns_fts(code, body) VALUES (?, ?)').run(record.code || '', body);
}

/** Rebuild the entire index from records. Missing evidence rows are skipped. */
export function rebuildIndex(root, records) {
  const db = openIndex(root);
  let indexed = 0; let skipped = 0; const errors = [];
  try {
    prepareIndex(db);
    resetIndex(db);
    db.exec('BEGIN');
    for (const r of records || []) {
      try {
        const read = readEventsForRow(root, r);
        if (!read.ok) { skipped += 1; continue; }
        const ev = buildEvidence(read.events, { turn: r.turn });
        upsertEvidence(db, r, ev);
        indexed += 1;
      } catch (e) { skipped += 1; errors.push({ code: r.code, message: e && e.message ? e.message : String(e) }); }
    }
    db.exec('COMMIT');
    try { db.exec('VACUUM'); } catch { /* optional; the index still works without shrinking */ }
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  } finally { db.close(); }
  return { ok: true, indexed, skipped, errors: errors.slice(0, 20) };
}

/** Make sure the index matches the ledger rows count; rebuild when out of sync. */
export function ensureIndex(root, records) {
  let db;
  try { db = openIndex(root); prepareIndex(db); } catch (e) {
    try { if (db) db.close(); } catch { /* ignore */ }
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
  try {
    const n = indexTurnCount(db);
    if (n !== (records || []).length) {
      db.close();
      return rebuildIndex(root, records);
    }
    return { ok: true, indexed: n, rebuilt: false };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

function escapeLike(s) { return String(s).replace(/[\\%_]/g, (m) => '\\' + m); }
function codePointLength(s) { return [...String(s)].length; }
function quoteFtsTerm(t) { return '"' + String(t).replace(/"/g, '""') + '"'; }

function parseBound(value, endOfDay, offsetMinutes) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const s = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const [y, m, d] = s.split('-').map(Number);
    const base = Date.UTC(y, m - 1, d) - offsetMinutes * 60000;
    return base + (endOfDay ? 86400000 - 1 : 0);
  }
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

function fieldSnippet(text, terms, width = 140) {
  const s = String(text || '');
  if (!s) return '';
  const lower = s.toLowerCase();
  let idx = -1;
  for (const t of terms) {
    const i = lower.indexOf(String(t).toLowerCase());
    if (i >= 0 && (idx < 0 || i < idx)) idx = i;
  }
  if (idx < 0) return s.replace(/\s+/g, ' ').trim().slice(0, width);
  const start = Math.max(0, idx - Math.floor(width / 2));
  const piece = s.slice(start, start + width).replace(/\s+/g, ' ').trim();
  return (start > 0 ? '…' : '') + piece + (start + width < s.length ? '…' : '');
}

function parseJson(s, fallback) { try { return JSON.parse(s); } catch { return fallback; } }

function snippetsFor(root, r, terms) {
  const out = [];
  if (!terms.length) return out;
  try {
    const read = readEventsForRow(root, { evidence: r.evidence });
    if (read.ok) {
      const ev = buildEvidence(read.events, { turn: r.turn });
      const tx = buildSearchTexts(ev);
      for (const f of ['user', 'injections', 'assistant', 'tools', 'files']) {
        const txt = tx[f] || '';
        if (!txt) continue;
        if (terms.some((t) => txt.toLowerCase().includes(String(t).toLowerCase()))) out.push({ field: f, text: fieldSnippet(txt, terms) });
      }
    }
  } catch { /* snippet is display only; never fail a search for it */ }
  if (!out.length) out.push({ field: 'title', text: fieldSnippet(r.title || '', terms) });
  return out;
}

/**
 * Search the derived index.
 * @param {string} root
 * @param {{query?:string, keyword?:string, from?:string, to?:string, days?:number, month?:string,
 *          sid?:string, order?:string, limit?:number, cursor?:string|number, nowMs?:number,
 *          offsetMinutes?:number}} q
 */
export function searchIndex(root, q = {}) {
  const offsetMinutes = Number.isFinite(q.offsetMinutes) ? q.offsetMinutes : 480;
  const query = String(q.query ?? q.keyword ?? '').trim();
  const terms = query ? query.split(/\s+/).filter(Boolean) : [];
  const limit = Math.min(100, Math.max(1, Number.isInteger(q.limit) ? q.limit : 20));
  let offset = 0;
  if (q.cursor !== undefined && q.cursor !== null && q.cursor !== '') {
    const n = Number(q.cursor);
    if (!Number.isInteger(n) || n < 0) return { ok: false, reason: 'bad-cursor' };
    offset = n;
  }
  const nowMs = Number.isFinite(q.nowMs) ? q.nowMs : Date.now();
  const conds = []; const params = [];
  let ftsQuery = null;
  let likeTerms = null;
  if (terms.length) {
    const ftsUsable = terms.every((t) => codePointLength(t) >= 3);
    if (ftsUsable) { ftsQuery = terms.map(quoteFtsTerm).join(' AND '); conds.push('turns_fts MATCH ?'); params.push(ftsQuery); }
    else { likeTerms = terms.map((term) => '%' + escapeLike(term) + '%'); for (let i = 0; i < likeTerms.length; i++) { conds.push("turns_fts.body LIKE ? ESCAPE '\\'"); params.push(likeTerms[i]); } }
  }
  if (q.sid) { conds.push('t.sid = ?'); params.push(String(q.sid)); }
  if (q.month) {
    if (!/^\d{4}-\d{2}$/.test(String(q.month))) return { ok: false, reason: 'bad-month' };
    conds.push('t.month = ?'); params.push(String(q.month));
  }
  let fromMs = null; let toMs = null;
  if (q.from) { fromMs = parseBound(String(q.from), false, offsetMinutes); if (fromMs == null) return { ok: false, reason: 'bad-from' }; }
  if (q.to) { toMs = parseBound(String(q.to), true, offsetMinutes); if (toMs == null) return { ok: false, reason: 'bad-to' }; }
  if (Number.isFinite(Number(q.days)) && Number(q.days) > 0) {
    const d = nowMs - Number(q.days) * 86400000;
    fromMs = fromMs == null ? d : Math.max(fromMs, d);
  }
  if (fromMs != null) { conds.push('t.ts_ms >= ?'); params.push(fromMs); }
  if (toMs != null) { conds.push('t.ts_ms <= ?'); params.push(toMs); }

  const db = openIndex(root);
  try {
    prepareIndex(db);
    const join = (ftsQuery || likeTerms) ? 'JOIN turns_fts ON turns_fts.code = t.code' : '';
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    let order = 't.ts_ms DESC, t.turn DESC, t.code ASC';
    if (ftsQuery && q.order === 'relevance') order = 'bm25(turns_fts) ASC, t.ts_ms DESC';
    let total = 0; let rows = [];
    total = Number(db.prepare(`SELECT COUNT(*) AS n FROM turns t ${join} ${where}`).get(...params).n) || 0;
    rows = db.prepare(`SELECT t.code, t.ts, t.ts_ms, t.month, t.sid, t.turn, t.status, t.trigger, t.title, t.tools_json, t.counts_json, t.evidence FROM turns t ${join} ${where} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...params, limit, offset);
    const out = rows.map((r) => ({
      code: r.code, ts: r.ts, sid: r.sid, turn: r.turn, status: r.status, trigger: r.trigger,
      title: r.title || '', month: r.month,
      snippets: snippetsFor(root, r, terms),
      toolsUsed: parseJson(r.tools_json, []),
      counts: parseJson(r.counts_json, {}),
    }));
    return {
      ok: true, total, rows: out, scanned: total, truncated: offset + out.length < total,
      nextCursor: offset + out.length < total ? String(offset + out.length) : null,
      query, order: q.order === 'relevance' && ftsQuery ? 'relevance' : 'recent', limit, offset,
    };
  } finally { db.close(); }
}

export const __test__ = { fieldSnippet, parseBound, escapeLike, buildIndexBody };
