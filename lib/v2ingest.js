/**
 * Slim v2 ingest: scan DSH session logs, keep closed turns, write compressed
 * evidence + one ledger row per turn, and update the derived search index.
 *
 * Deliberately reuses the proven v1 primitives for zstd-frame reading and the
 * 32-char code format, while dropping weekly/receipt/reconcile/catalog logic.
 * The scan is whole-file on first sight, cached by size+mtime afterwards.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { scanSessionSources } from './legacy.js';
import { readTurnsFrom, readAll, appendTurn } from './ledger.js';
import { streamFrames } from './frames.js';
import { normalizeSessionId, dateSegment, isoTime, makeCode, parseCode, nextGen } from './encoder.js';
import { buildEvidence, writeEvidence, titleOfEvidence } from './evidence.js';
import { openIndex, ensureSchema, upsertEvidence } from './searchindex.js';

export const STATE_SCHEMA = 2;
export const TICK_MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024;

export function statePath(root) { return path.join(root, 'ledger', '.state.json'); }

export function defaultSessionsBase() {
  return path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'sessions');
}

export function readIngestState(root) {
  try {
    const raw = fs.readFileSync(statePath(root), 'utf8');
    const st = JSON.parse(raw);
    if (!st || typeof st !== 'object') return null;
    return st;
  } catch { return null; }
}

export function writeIngestState(root, state) {
  const p = statePath(root);
  const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, p);
}

function compactStat(stat) {
  return {
    ok: stat.ok, newTurns: stat.newTurns, scannedSources: stat.scannedSources,
    sources: stat.sources, skippedSources: stat.skippedSources, errors: stat.errors.slice(0, 20),
    warnings: stat.warnings.slice(0, 20), startedAt: stat.startedAt, durationMs: stat.durationMs,
  };
}

function addParsedRecord(bySid, byS12, rec) {
  const p = parseCode(rec.code);
  if (!p) return;
  const item = { code: rec.code, sid: rec.sid, turn: rec.turn, seq: rec.seq, _p: p };
  if (!bySid.has(rec.sid)) bySid.set(rec.sid, []);
  bySid.get(rec.sid).push(item);
  if (!byS12.has(p.s12)) byS12.set(p.s12, []);
  byS12.get(p.s12).push(item);
}

/**
 * @param {{root:string, offsetMinutes?:number, sessionsBase?:string, nowMs?:number,
 *          lock?:object|null, log?:object}} opts
 */
export function runIngest(opts = {}) {
  const root = String(opts.root || '');
  if (!root) throw new Error('root required');
  const offsetMinutes = Number.isFinite(opts.offsetMinutes) ? opts.offsetMinutes : 480;
  const sessionsBase = opts.sessionsBase || defaultSessionsBase();
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const lock = opts.lock || null;
  const log = opts.log || {};
  const started = Date.now();
  const stat = {
    ok: true, startedAt: new Date(nowMs).toISOString(), newTurns: 0, sources: 0, scannedSources: 0,
    skippedSources: 0, errors: [], warnings: [], finishedAt: '', durationMs: 0,
  };

  fs.mkdirSync(path.join(root, 'ledger'), { recursive: true });
  const all = readAll(root, { repairTornTail: false });
  if (!all || all.ok !== true) {
    stat.ok = false;
    stat.errors.push('ledger-unreadable: ' + ((all && all.readErrors && all.readErrors[0] && (all.readErrors[0].code || all.readErrors[0].message)) || '?'));
    stat.durationMs = Date.now() - started;
    return stat;
  }

  const bySid = new Map();
  const byS12 = new Map();
  const codes = new Set();
  for (const r of all.records) {
    if (typeof r.code === 'string') codes.add(r.code);
    if (r && typeof r.code === 'string') addParsedRecord(bySid, byS12, r);
  }

  let state = readIngestState(root);
  if (!state || state.v !== STATE_SCHEMA || !state.sources || typeof state.sources !== 'object') {
    state = { v: STATE_SCHEMA, initialized: false, sources: {} };
  }
  state.v = STATE_SCHEMA;

  let scanner;
  try { scanner = scanSessionSources(sessionsBase); } catch (e) {
    stat.ok = false; stat.errors.push('scan-failed: ' + (e && e.message ? e.message : String(e)));
    stat.durationMs = Date.now() - started;
    return stat;
  }
  const sources = (scanner && scanner.supported) || [];
  stat.sources = sources.length;

  let db = null;
  try { db = openIndex(root); ensureSchema(db); } catch (e) {
    stat.warnings.push('index-open-failed: ' + (e && e.message ? e.message : String(e)));
    db = null;
  }

  try {
    for (const src of sources) {
      if (lock && lock.lost) { stat.ok = false; stat.errors.push('lock-lost: stop ingest'); break; }
      let fst;
      try { fst = fs.statSync(src.path); } catch (e) { stat.warnings.push('stat-failed: ' + src.path); continue; }
      const prev = state.sources[src.path];
      if (prev && prev.size === fst.size && prev.mtimeMs === fst.mtimeMs) { stat.skippedSources += 1; continue; }
      stat.scannedSources += 1;

      const scanRes = ingestSource({
        src, base: { root, offsetMinutes, nowMs, lock, db, codes, bySid, byS12, log, stat },
      });
      if (scanRes.ok) {
        state.sources[src.path] = { size: fst.size, mtimeMs: fst.mtimeMs, at: new Date(nowMs).toISOString() };
      } else {
        stat.ok = false;
        if (scanRes.errors) stat.errors.push(...scanRes.errors);
      }
      if (scanRes.warnings) stat.warnings.push(...scanRes.warnings);
    }
  } finally {
    if (db) { try { db.close(); } catch { /* ignore */ } }
  }

  state.initialized = true;
  state.lastRunAt = new Date(nowMs).toISOString();
  state.offsetMinutes = offsetMinutes;
  stat.durationMs = Date.now() - started;
  stat.finishedAt = new Date().toISOString();
  state.lastStat = compactStat(stat);
  try { writeIngestState(root, state); } catch (e) { stat.ok = false; stat.errors.push('state-write-failed: ' + (e && e.message ? e.message : String(e))); }
  if (log && typeof log.info === 'function' && stat.newTurns > 0) log.info(`[dsh-dialog-ledger] ingest: +${stat.newTurns} turns`);
  return stat;
}

function ingestSource({ src, base }) {
  const { root, offsetMinutes, lock, db, codes, bySid, byS12, stat } = base;
  const res = { ok: true, errors: [], warnings: [] };
  let turnScan;
  try {
    turnScan = readTurnsFrom(src.path, {
      maxBytes: 0, windowBytes: 1024 * 1024, maxFrameBytes: 64 * 1024 * 1024,
      maxDecompressedBytes: TICK_MAX_DECOMPRESSED_BYTES,
    });
  } catch (e) {
    res.ok = false; res.errors.push('read-turns-failed: ' + (e && e.message ? e.message : String(e)));
    return res;
  }
  const head = turnScan && turnScan.head ? turnScan.head : null;
  const sid = String((head && head.id) || src.sid || '');
  if (!sid) { res.ok = false; res.errors.push('missing session id: ' + src.path); return res; }
  const s12 = normalizeSessionId(sid);
  if (!s12) { res.ok = false; res.errors.push('bad session id: ' + sid); return res; }

  const existing = bySid.get(sid) || [];
  const existingTurns = new Set(existing.map((r) => r.turn));
  const allClosed = Array.isArray(turnScan.closed) ? turnScan.closed : [];
  const newTurns = allClosed.filter((t) => !existingTurns.has(t.turn));
  stat.existingSkipped = (stat.existingSkipped || 0) + (allClosed.length - newTurns.length);
  if (!newTurns.length) {
    if (turnScan.abandoned) stat.warnings.push('abandoned turns skipped: ' + turnScan.abandoned + ' :: ' + sid);
    return res;
  }

  let dateSeg; let gen; let seqNext;
  if (existing.length) {
    const p = parseCode(existing[0].code);
    if (!p) { res.ok = false; res.errors.push('existing code unparsable: ' + existing[0].code); return res; }
    dateSeg = p.date; gen = p.gen;
    let maxSeq = 0;
    for (const r of existing) if (Number.isInteger(r.seq) && r.seq > maxSeq) maxSeq = r.seq;
    seqNext = maxSeq + 1;
  } else {
    const same = byS12.get(s12) || [];
    gen = nextGen(same.map((x) => ({ s12: x._p.s12, gen: x._p.gen, sid: x.sid })), s12, sid);
    if (!gen) { res.ok = false; res.errors.push('gen exhausted for s12=' + s12); return res; }
    let createdAt = Number(head && head.createdAt) > 0 ? Number(head.createdAt) : 0;
    for (const t of allClosed) {
      if (Number(t.startMs) > 0 && (createdAt <= 0 || t.startMs < createdAt)) createdAt = Number(t.startMs);
    }
    if (!(createdAt > 0)) { res.ok = false; res.errors.push('no createdAt: ' + sid); return res; }
    dateSeg = dateSegment(createdAt, offsetMinutes);
    if (!dateSeg) { res.ok = false; res.errors.push('bad createdAt: ' + createdAt); return res; }
    seqNext = 1;
  }

  const newByTurn = new Map();
  for (const t of newTurns) if (Number.isInteger(t.turn)) newByTurn.set(t.turn, t);
  let open = null;
  let processed = 0;
  let failed = null;
  const processedTurns = new Set();

  const persistTurn = (t, events) => {
    if (lock && lock.lost) throw new Error('lock-lost');
    if (processedTurns.has(t.turn)) return;
    const evidence = buildEvidence(events, { turn: t.turn });
    const code = makeCode({ date: dateSeg, s12, gen, seq: seqNext });
    if (!code) throw new Error('makeCode failed: s12=' + s12 + ' gen=' + gen + ' seq=' + seqNext);
    const w = writeEvidence(root, { code, dateSeg, events });
    const record = {
      v: 4,
      code,
      ts: isoTime(t.startMs, offsetMinutes),
      sid,
      turn: t.turn,
      seq: seqNext,
      status: (t.reason === 'partial' || t.reason === 'abandoned') ? 'partial' : 'ok',
      turnState: 'closed',
      src: `session.v${src.version || 4}.jsonl.zstd`,
      trigger: evidence.meta.trigger,
      endReason: evidence.meta.endReason || t.reason || '',
      endedAt: isoTime(t.endMs || t.startMs, offsetMinutes),
      evidence: w.rel,
      evidenceSha256: w.sha256,
      evidenceBytes: w.bytes,
      counts: evidence.counts,
      sourceKinds: evidence.meta.sourceKinds,
      title: titleOfEvidence(evidence),
    };
    const out = appendTurn(root, record, codes);
    if (!out || out.ok !== true) throw new Error('appendTurn failed: ' + ((out && out.reason) || '?'));
    if (out.skipped) throw new Error('appendTurn skipped unexpectedly: ' + code);
    codes.add(code);
    seqNext += 1;
    processedTurns.add(t.turn);
    processed += 1;
    addParsedRecord(bySid, byS12, record);
    stat.newTurns += 1;
    if (db) {
      try { upsertEvidence(db, record, evidence); } catch (e) {
        res.warnings.push('index-upsert-failed: ' + code + ' :: ' + (e && e.message ? e.message : String(e)));
      }
    }
  };

  try {
    const opts = {
      windowBytes: 1024 * 1024, maxDecompressedBytes: TICK_MAX_DECOMPRESSED_BYTES,
      maxFrameBytes: 64 * 1024 * 1024, assertLineBoundary: true,
    };
    const stats = streamFrames(src.path, 0, (text) => {
      if (failed) return;
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (!ev || typeof ev.type !== 'string') continue;
        const t = ev.type;
        if (t === 'turn/start') {
          const num = ev.data && ev.data.turn;
          open = newByTurn.has(num) ? { turn: num, events: [ev] } : null;
          continue;
        }
        if (!open) continue;
        open.events.push(ev);
        if (t === 'turn/end' && ev.data && ev.data.turn === open.turn) {
          const turnMeta = newByTurn.get(open.turn);
          const events = open.events;
          open = null;
          try { persistTurn(turnMeta, events); } catch (e) {
            failed = e;
            return;
          }
        }
      }
    }, opts);
    if (failed) throw failed;
    const realNew = newByTurn.size;
    const missing = realNew - processed;
    if (missing > 0) {
      res.ok = false; res.errors.push('incomplete event capture: ' + processed + '/' + realNew + ' :: ' + sid);
    }
    if (stats && (stats.halted || stats.stopped || stats.badMagic)) {
      res.ok = false; res.errors.push('frame-read-incomplete: ' + (stats.stopReason || 'stopped') + ' :: ' + sid);
    }
  } catch (e) {
    res.ok = false; res.errors.push('ingest-failed: ' + (e && e.message ? e.message : String(e)) + ' :: ' + sid);
  }
  if (turnScan.abandoned) res.warnings.push('abandoned turns skipped: ' + turnScan.abandoned + ' :: ' + sid);
  return res;
}

/** Return the next unused code for a session (used by migration/tests). */
export function makeNextCode({ dateSeg, s12, gen, seq }) {
  return makeCode({ date: dateSeg, s12, gen, seq });
}
