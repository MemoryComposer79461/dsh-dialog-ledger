/**
 * v2 evidence layer.
 *
 * A turn's raw DSH events remain the fact source.  This module turns those
 * events into a structured "evidence bundle" (what the user said, what the
 * agent answered, which prompt injections appeared, which tools were used,
 * which files were touched) and reads/writes the compressed evidence files.
 *
 * It is deliberately independent from the old weekly/receipt/reconcile layer.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

export const EVIDENCE_SCHEMA = 2;
export const EVIDENCE_SUBDIR = 'evidence';
export const EVIDENCE_CODEC = 'zstd-jsonl';

export function sha256Hex(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha1Short(s) {
  return crypto.createHash('sha1').update(String(s), 'utf8').digest('hex').slice(0, 16);
}

/** 20261222 -> 2026-12; invalid input -> ''. */
export function evidenceMonthOfDateSegment(dateSeg) {
  const s = String(dateSeg || '');
  if (!/^\d{8}$/.test(s)) return '';
  return `${s.slice(0, 4)}-${s.slice(4, 6)}`;
}

/** Relative evidence path. forward slashes; safe for both Windows and POSIX. */
export function evidenceRelPath(code, dateSeg) {
  const ym = evidenceMonthOfDateSegment(dateSeg);
  if (!/^[0-9a-z-]{20,40}$/i.test(String(code || ''))) throw new Error('invalid code for evidence path');
  return [EVIDENCE_SUBDIR, ym, `${code}.jsonl.zst`].filter(Boolean).join('/');
}

/** Resolve a relative path inside root.  Returns '' when it escapes root. */
export function resolveInsideRoot(root, rel) {
  if (typeof rel !== 'string' || rel.trim() === '') return '';
  let p;
  try {
    p = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(root, rel);
  } catch { return ''; }
  const base = path.resolve(root);
  const r = path.relative(base, p);
  if (r === '' || r.startsWith('..') || path.isAbsolute(r)) return '';
  return p;
}

/**
 * Remove the duplicated assistant stream-chunk replay from stored events.
 * The canonical message content already contains every block; the stream is a
 * replay log (about 54% of raw JSON bytes in the sample turn we measured).
 */
export function trimEventsForStorage(events) {
  if (!Array.isArray(events)) return [];
  return events.map((ev) => {
    if (ev && ev.type === 'assistant/message' && ev.data && Object.prototype.hasOwnProperty.call(ev.data, 'stream')) {
      const { stream: _stream, ...rest } = ev.data;
      return { ...ev, data: rest };
    }
    return ev;
  });
}

export function eventsToJsonl(events) {
  return events.map((ev) => JSON.stringify(ev)).join('\n') + (events.length ? '\n' : '');
}

export function jsonlToEvents(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* tolerate a torn tail; evidence readers report counts */ }
  }
  return out;
}

function compressZstd(buf) {
  try {
    return zlib.zstdCompressSync(buf, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } });
  } catch {
    return zlib.zstdCompressSync(buf);
  }
}

function decompressZstd(buf) {
  return zlib.zstdDecompressSync(buf);
}

/** Encode events for storage. Returns {trimmed,text,buffer,sha256,bytes,eventsCount}. */
export function encodeEvidence(events) {
  const trimmed = trimEventsForStorage(Array.isArray(events) ? events : []);
  const text = eventsToJsonl(trimmed);
  const buffer = compressZstd(Buffer.from(text, 'utf8'));
  return { trimmed, text, buffer, sha256: sha256Hex(text), bytes: buffer.length, eventsCount: trimmed.length };
}

/**
 * Write a turn's evidence. Idempotent: same file + same content returns
 * `{existed:true}`; different content throws EVIDENCE_CONFLICT.
 */
export function writeEvidence(root, { code, dateSeg, events }) {
  const rel = evidenceRelPath(code, dateSeg);
  const abs = resolveInsideRoot(root, rel);
  if (!abs) throw new Error('evidence path escapes root');
  const dir = path.dirname(abs);
  fs.mkdirSync(dir, { recursive: true });
  const enc = encodeEvidence(events);
  if (fs.existsSync(abs)) {
    let oldText = '';
    try { oldText = decompressZstd(fs.readFileSync(abs)).toString('utf8'); } catch (e) {
      const err = new Error('evidence exists but cannot be decoded: ' + e.message);
      err.code = 'EVIDENCE_CONFLICT';
      throw err;
    }
    if (sha256Hex(oldText) !== enc.sha256) {
      const err = new Error('evidence exists with different content: ' + rel);
      err.code = 'EVIDENCE_CONFLICT';
      throw err;
    }
    return { ok: true, existed: true, rel, sha256: enc.sha256, bytes: enc.bytes, eventsCount: enc.eventsCount };
  }
  const tmp = `${abs}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, enc.buffer, { flag: 'wx' });
    fs.renameSync(tmp, abs);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw e;
  }
  return { ok: true, existed: false, rel, sha256: enc.sha256, bytes: enc.bytes, eventsCount: enc.eventsCount };
}

/** Read events from a v2 .jsonl.zst or a v1 raw .json (JSONL). */
export function readEventsFile(absPath) {
  const buf = fs.readFileSync(absPath);
  if (String(absPath).toLowerCase().endsWith('.zst')) {
    return jsonlToEvents(decompressZstd(buf).toString('utf8'));
  }
  return jsonlToEvents(buf.toString('utf8'));
}

/** Candidate relative paths for a ledger row: v2 evidence first, then v1 raw attachments. */
export function evidenceCandidates(row) {
  const out = [];
  if (!row || typeof row !== 'object') return out;
  if (typeof row.evidence === 'string' && row.evidence) out.push(row.evidence);
  if (row.attachment && typeof row.attachment === 'object') {
    if (typeof row.attachment.path === 'string' && row.attachment.path) out.push(row.attachment.path);
    if (typeof row.attachment.name === 'string' && row.attachment.name) out.push(row.attachment.name);
  }
  if (typeof row.rawEvidence === 'string' && row.rawEvidence) out.push(row.rawEvidence);
  return [...new Set(out)];
}

/** Read the events for a ledger row (supports v1 migrated rows before their evidence field is added). */
export function readEventsForRow(root, row) {
  const tried = [];
  for (const rel of evidenceCandidates(row)) {
    const p = resolveInsideRoot(root, rel) || (path.isAbsolute(rel) ? rel : '');
    tried.push(rel);
    if (!p) continue;
    try {
      if (!fs.existsSync(p) || !fs.statSync(p).isFile()) continue;
      return { ok: true, events: readEventsFile(p), path: p, rel, tried };
    } catch (e) {
      tried.push(rel + ' :: ' + e.message);
    }
  }
  return { ok: false, reason: 'evidence-missing', tried, events: [] };
}

// ---------------------------------------------------------------------------
// Evidence normalisation
// ---------------------------------------------------------------------------

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (!content) return '';
  if (!Array.isArray(content)) {
    if (typeof content.text === 'string') return content.text;
    return '';
  }
  const parts = [];
  for (const b of content) {
    if (b == null) continue;
    if (typeof b === 'string') { parts.push(b); continue; }
    if (b.type === 'text' && typeof b.text === 'string') { parts.push(b.text); continue; }
    if (b.type === 'reasoning' && typeof b.text === 'string') { parts.push(b.text); continue; }
    if (b.type === 'image') { parts.push('[image]'); continue; }
    if (b.type === 'file') { parts.push('[file]' + (b.name ? ' ' + b.name : '')); continue; }
    if (b.type === 'tool-call') continue;
    parts.push('[' + (b.type || 'block') + ']');
  }
  return parts.join('\n');
}

function parseArgs(args) {
  if (args && typeof args === 'object') return args;
  if (typeof args !== 'string') return {};
  try { const v = JSON.parse(args); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
}

function sourceOfUserMessage(ev) {
  const d = ev && ev.data ? ev.data : {};
  return d.source && typeof d.source === 'object' ? d.source : {};
}

const FILE_OP = {
  read: 'read', write: 'write', edit: 'edit', apply_patch: 'patch', patch: 'patch',
  present: 'deliverable', delete: 'delete', move: 'move',
};

function filesFromTool(tool) {
  const out = [];
  const name = String(tool.name || '').toLowerCase();
  const argsRaw = tool.arguments ?? '';
  const a = parseArgs(argsRaw);
  const ok = tool.result ? tool.result.isError !== true : null;
  const push = (p, op) => {
    if (typeof p !== 'string' || !p.trim()) return;
    out.push({ path: p, operation: op, tool: tool.name || '', callId: tool.callId || '', ok, seq: tool.seq });
  };
  if (name === 'apply_patch' || name === 'patch') {
    const txt = typeof a.input === 'string' ? a.input : (typeof argsRaw === 'string' ? argsRaw : '');
    const re = /^\*\*\* (Add|Update|Delete) File: (.+)$/gm;
    let m;
    while ((m = re.exec(txt)) !== null) push(m[2].trim(), m[1] === 'Add' ? 'add' : m[1] === 'Delete' ? 'delete' : 'patch');
  }
  for (const k of ['file_path', 'filePath', 'path', 'target', 'filename', 'file']) {
    if (typeof a[k] === 'string') push(a[k], FILE_OP[name] || name || 'file');
  }
  if (Array.isArray(a.paths)) for (const p of a.paths) { if (typeof p === 'string') push(p, FILE_OP[name] || name || 'file'); }
  if (Array.isArray(a.files)) {
    for (const f of a.files) {
      if (typeof f === 'string') push(f, FILE_OP[name] || name || 'file');
      else if (f && typeof f.path === 'string') push(f.path, FILE_OP[name] || name || 'file');
    }
  }
  if (Array.isArray(a.edits)) {
    for (const e of a.edits) if (e && typeof e.path === 'string') push(e.path, 'edit');
  }
  return out;
}

/** Classify a turn's trigger from the user/message source kinds present. */
export function deriveTrigger(kindCounts) {
  const k = kindCounts || {};
  if ((k.user || 0) > 0 || (k.wechat || 0) > 0) return 'user';
  if (Object.keys(k).some((x) => String(x).startsWith('plugin:'))) return 'plugin';
  if ((k.schedule || 0) > 0) return 'schedule';
  if ((k['agent-message'] || 0) > 0) return 'agent';
  if ((k['subagent-settled'] || 0) > 0) return 'subagent';
  if (Object.keys(k).length === 0) return 'unknown';
  return 'other';
}

/**
 * Build the evidence bundle for one turn.
 * @param {object[]} rawEvents events from the turn (turn/start .. turn/end inclusive)
 * @param {{now?:number}} [opts]
 */
export function buildEvidence(rawEvents, opts = {}) {
  const events = Array.isArray(rawEvents) ? rawEvents : [];
  const user = [];
  const injectionMap = new Map();
  const injectionsOrder = [];
  const assistant = [];
  const reasoning = [];
  const tools = [];
  const toolByCallId = new Map();
  const errors = [];
  const delivered = [];
  const kindCounts = {};
  let headerEvent = null;
  let turnNumber = null;
  let startMs = 0;
  let endMs = 0;
  let endReason = '';
  let stepCount = 0;
  let eventCounts = {};

  const addInjection = (kind, ev, text, source) => {
    const src = source || {};
    const form = typeof src.form === 'string' ? src.form : '';
    const summary = typeof src.summary === 'string' ? src.summary : '';
    const key = `${kind}|${form}|${summary}|${sha1Short(text)}`;
    let g = injectionMap.get(key);
    if (!g) {
      g = { kind, form, summary, text, count: 0, firstSeq: ev.seq ?? null, lastSeq: ev.seq ?? null, firstTime: ev.time || 0, lastTime: ev.time || 0, chars: text.length };
      injectionMap.set(key, g);
      injectionsOrder.push(key);
    }
    g.count += 1;
    if (Number.isFinite(ev.seq)) { if (g.firstSeq == null) g.firstSeq = ev.seq; g.lastSeq = ev.seq; }
    if (ev.time) { if (!g.firstTime) g.firstTime = ev.time; g.lastTime = ev.time; }
    kindCounts[kind] = (kindCounts[kind] || 0) + 1;
  };

  for (const ev of events) {
    if (!ev || typeof ev.type !== 'string') continue;
    eventCounts[ev.type] = (eventCounts[ev.type] || 0) + 1;
    const d = ev.data && typeof ev.data === 'object' ? ev.data : {};
    if (ev.type === 'session' && !headerEvent) { headerEvent = ev; continue; }
    if (ev.type === 'turn/start') { if (Number.isInteger(d.turn)) turnNumber = d.turn; if (Number.isFinite(ev.time)) startMs = ev.time; continue; }
    if (ev.type === 'turn/end') { if (Number.isFinite(ev.time)) endMs = ev.time; endReason = (d.reason && (d.reason.kind || d.reason)) || ''; continue; }
    if (ev.type === 'step/start') { stepCount += 1; continue; }
    if (ev.type === 'user/message') {
      const source = sourceOfUserMessage(ev);
      const kind = typeof source.kind === 'string' && source.kind ? source.kind : 'unknown';
      const text = contentToText(d.content ?? (d.message && d.message.content));
      if (kind === 'user') {
        kindCounts[kind] = (kindCounts[kind] || 0) + 1;
        user.push({ seq: ev.seq ?? null, time: ev.time || 0, kind, text, chars: text.length });
      } else {
        addInjection(kind, ev, text, source);
      }
      continue;
    }
    if (ev.type === 'assistant/message') {
      const blocks = d.message && Array.isArray(d.message.content) ? d.message.content : [];
      for (const b of blocks) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'text' && typeof b.text === 'string' && b.text !== '') {
          assistant.push({ seq: ev.seq ?? null, time: ev.time || 0, step: d.step ?? null, text: b.text, chars: b.text.length });
        } else if (b.type === 'reasoning' && typeof b.text === 'string' && b.text !== '') {
          reasoning.push({ seq: ev.seq ?? null, time: ev.time || 0, step: d.step ?? null, text: b.text, chars: b.text.length });
        }
      }
      continue;
    }
    if (ev.type === 'tool/call') {
      const tool = {
        seq: ev.seq ?? null, time: ev.time || 0, step: d.step ?? null,
        name: String(d.name || 'unknown'), callId: String(d.callId || `seq-${ev.seq ?? ''}`),
        arguments: typeof d.arguments === 'string' ? d.arguments : JSON.stringify(d.arguments ?? ''),
        result: null,
      };
      tools.push(tool);
      toolByCallId.set(tool.callId, tool);
      continue;
    }
    if (ev.type === 'tool/result') {
      const m = d.message && typeof d.message === 'object' ? d.message : {};
      const callId = m.toolCallId || (m.source && m.source.callId) || '';
      let tool = callId ? toolByCallId.get(callId) : null;
      if (!tool) {
        tool = { seq: ev.seq ?? null, time: ev.time || 0, step: d.step ?? null, name: 'unknown', callId: String(callId || `seq-${ev.seq ?? ''}`), arguments: '', result: null };
        tools.push(tool);
        if (tool.callId) toolByCallId.set(tool.callId, tool);
      }
      const text = contentToText(m.content ?? (d.content ?? ''));
      const isError = m.isError === true || d.isError === true;
      tool.result = { text, isError, chars: text.length, seq: ev.seq ?? null };
      if (isError) errors.push({ callId: tool.callId, name: tool.name, text: text.slice(0, 2000), seq: ev.seq ?? null });
      continue;
    }
    if (ev.type === 'system/message' || ev.type === 'developer/message') {
      const text = contentToText(d.message && d.message.content);
      if (text) addInjection(ev.type, ev, text, { kind: ev.type, form: 'message', summary: '' });
      continue;
    }
    if (ev.type === 'deliverables/presented') {
      for (const f of (Array.isArray(d.files) ? d.files : [])) {
        if (f && typeof f.path === 'string') delivered.push({ path: f.path, description: f.description || '', callId: d.callId || '', seq: ev.seq ?? null });
      }
      continue;
    }
  }

  // derive file actions from tool calls (and presented deliverables)
  const files = [];
  const fileKeys = new Set();
  const addFile = (f) => {
    const k = `${f.operation}|${f.tool || ''}|${f.callId || ''}|${f.path}`;
    if (fileKeys.has(k)) return;
    fileKeys.add(k);
    files.push(f);
  };
  for (const t of tools) for (const f of filesFromTool(t)) addFile(f);
  for (const d of delivered) addFile({ path: d.path, operation: 'deliverable', tool: 'deliverables/presented', callId: d.callId, ok: null, seq: d.seq, description: d.description });

  const injections = injectionsOrder.map((k) => injectionMap.get(k));
  for (const t of tools) {
    if (t.result) {
      // make the count cheap; big text stays in the evidence (the API layer caps it for display)
    }
  }

  const meta = {
    schema: EVIDENCE_SCHEMA,
    turn: Number.isInteger(turnNumber) ? turnNumber : null,
    startMs: startMs || null,
    endMs: endMs || null,
    start: startMs || null,
    end: endMs || null,
    durationMs: startMs && endMs && endMs >= startMs ? endMs - startMs : null,
    endReason: endReason || '',
    stepCount,
    eventCount: events.length,
    eventTypes: eventCounts,
    trigger: deriveTrigger(kindCounts),
    sourceKinds: kindCounts,
    firstSeq: events.length ? (events[0].seq ?? null) : null,
    lastSeq: events.length ? (events[events.length - 1].seq ?? null) : null,
  };

  // `turn` argument can fill missing metadata (e.g. raw events lost the start event).
  if (opts && Number.isInteger(opts.turn) && meta.turn == null) meta.turn = opts.turn;

  return {
    schema: EVIDENCE_SCHEMA,
    meta,
    user,
    injections,
    assistant,
    reasoning,
    tools,
    files,
    errors,
    counts: {
      events: events.length,
      userMessages: user.length,
      injections: injections.reduce((n, g) => n + g.count, 0),
      injectionGroups: injections.length,
      assistantBlocks: assistant.length,
      reasoningBlocks: reasoning.length,
      tools: tools.length,
      toolResults: tools.filter((t) => t.result).length,
      toolErrors: errors.length,
      files: files.length,
      steps: stepCount,
      delivered: delivered.length,
    },
    delivered,
  };
}

/** Search text derived from an evidence bundle (excludes reasoning by default). */
export function buildSearchTexts(evidence) {
  const ev = evidence || {};
  const user = (ev.user || []).map((x) => x.text).join('\n');
  const injections = (ev.injections || []).map((x) => x.text).join('\n');
  const assistant = (ev.assistant || []).map((x) => x.text).join('\n');
  const tools = (ev.tools || []).map((t) => `${t.name || ''}\n${typeof t.arguments === 'string' ? t.arguments : ''}\n${t.result && t.result.text ? t.result.text : ''}`).join('\n');
  const files = (ev.files || []).map((f) => `${f.operation || ''} ${f.path || ''}`).join('\n');
  const reasoning = (ev.reasoning || []).map((x) => x.text).join('\n');
  return { user, injections, assistant, tools, files, reasoning };
}

/** The first human-visible snippet for a title. */
export function titleOfEvidence(evidence) {
  const ev = evidence || {};
  const firstUser = (ev.user || []).find((x) => x.text && x.text.trim());
  const firstAssistant = (ev.assistant || []).find((x) => x.text && x.text.trim());
  const txt = (firstUser && firstUser.text) || (firstAssistant && firstAssistant.text) || '';
  return txt.replace(/\s+/g, ' ').trim().slice(0, 120);
}

/** Render an evidence bundle to human-readable Markdown (used by /export). */
export function renderEvidenceMarkdown(evidence, row) {
  const ev = evidence || {};
  const meta = ev.meta || {};
  const r = row || {};
  const lines = [];
  lines.push(`# 会话证据 ${r.code || ''}`, '');
  lines.push(`- code: \`${r.code || ''}\``);
  lines.push(`- 时间: ${r.ts || ''}`);
  lines.push(`- session: \`${r.sid || ''}\` ｜ turn: ${r.turn ?? meta.turn ?? ''} ｜ trigger: ${r.trigger || meta.trigger || ''}`);
  lines.push(`- 结束: ${meta.endReason || r.endReason || ''} ｜ 事件数: ${meta.eventCount ?? ''}`);
  lines.push('', '## 用户说了什么', '');
  for (const u of ev.user || []) lines.push(u.text || '', '');
  if (!(ev.user || []).length) lines.push('（无 source.kind=user 的消息）', '');
  lines.push('## 提示词注入 / 非 user 输入', '');
  for (const g of ev.injections || []) {
    lines.push(`### ${g.kind}${g.form ? ' / ' + g.form : ''} × ${g.count}`, '');
    lines.push(g.text || '', '');
  }
  if (!(ev.injections || []).length) lines.push('（无）', '');
  lines.push('## Agent 反馈', '');
  for (const a of ev.assistant || []) lines.push(a.text || '', '');
  if (!(ev.assistant || []).length) lines.push('（无纯文本回复）', '');
  lines.push('## 工具调用与结果', '');
  for (const t of ev.tools || []) {
    lines.push(`### ${t.name}  \`${t.callId || ''}\`  (step ${t.step ?? '—'})`, '');
    lines.push('参数:', '```json', String(t.arguments || ''), '```');
    if (t.result) lines.push('结果' + (t.result.isError ? '（错误）' : '') + ':', '', String(t.result.text || ''), '');
    else lines.push('（无结果）', '');
  }
  if (!(ev.tools || []).length) lines.push('（无工具调用）', '');
  lines.push('## 文件相关动作', '');
  for (const f of ev.files || []) lines.push(`- ${f.operation || ''}: ${f.path || ''}（${f.tool || ''}${f.ok === false ? '，失败' : ''}）`);
  if (!(ev.files || []).length) lines.push('（无）');
  lines.push('', '## 引用', '', `ledger://${r.code || ''}`, '');
  return lines.join('\n');
}
