import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { buildEvidence, writeEvidence } from '../lib/evidence.js';
import { appendTurn } from '../lib/ledger.js';

export const T0 = Date.parse('2026-12-22T12:00:00+08:00');

export function tmpDir(prefix = 'dl-v2-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows can hold sqlite briefly; temp will be cleaned by OS */ }
}

export function ev(seq, type, time, data) {
  return { type, seq, time, data };
}

export function userMsg(seq, time, text, source = { kind: 'user' }) {
  return ev(seq, 'user/message', time, { role: 'user', id: 'u-' + seq, source, content: [{ type: 'text', text }] });
}

export function assistantMsg(seq, time, { reasoning = '', text = [], toolCalls = [], step = 1 } = {}) {
  const content = [];
  if (reasoning) content.push({ type: 'reasoning', text: reasoning });
  for (const tc of toolCalls) content.push({ type: 'tool-call', id: tc.callId, name: tc.name, arguments: tc.arguments || '' });
  for (const t of text) content.push({ type: 'text', text: t });
  return ev(seq, 'assistant/message', time, { turn: 1, step, message: { role: 'assistant', content }, usage: {}, stream: [{ type: 'chunk' }] });
}

export function toolCall(seq, time, callId, name, args, step = 1, turn = 1) {
  return ev(seq, 'tool/call', time, { turn, step, callId, name, arguments: typeof args === 'string' ? args : JSON.stringify(args) });
}

export function toolResult(seq, time, callId, text, { isError = false, step = 1, turn = 1 } = {}) {
  return ev(seq, 'tool/result', time, { turn, step, message: { role: 'tool', toolCallId: callId, isError, content: [{ type: 'text', text }] } });
}

/**
 * Build a small closed turn with rich evidence.
 * options: turn, userText, injections [{kind,text,form,summary}], reasoning, assistantText,
 *          toolCalls [{callId,name,args,result,isError}], startMs, endReason
 */
export function makeTurn(opts = {}) {
  const turn = opts.turn ?? 1;
  const startMs = opts.startMs ?? T0;
  const events = [];
  let seq = 1;
  events.push(ev(seq++, 'turn/start', startMs, { turn }));
  if (opts.userText !== undefined) events.push(userMsg(seq++, startMs, opts.userText));
  for (const inj of opts.injections || []) {
    events.push(userMsg(seq++, startMs, inj.text, { kind: inj.kind || 'runtime-context', form: inj.form || 'notice', summary: inj.summary || '' }));
  }
  if (opts.systemText) events.push(ev(seq++, 'system/message', startMs + 1, { turn, step: 1, message: { role: 'system', content: [{ type: 'text', text: opts.systemText }] } }));
  const toolCalls = opts.toolCalls || [];
  if (opts.reasoning || opts.assistantText || toolCalls.length) {
    events.push(assistantMsg(seq++, startMs + 2, { reasoning: opts.reasoning || '', text: opts.assistantText || [], toolCalls }));
  }
  for (const tc of toolCalls) {
    events.push(toolCall(seq++, startMs + 3, tc.callId || ('call-' + tc.name), tc.name, tc.args || {}, 1, turn));
    events.push(toolResult(seq++, startMs + 4, tc.callId || ('call-' + tc.name), tc.result ?? 'ok', { isError: tc.isError === true, turn }));
  }
  events.push(ev(seq++, 'turn/end', startMs + 1000, { turn, reason: { kind: opts.endReason || 'completed' } }));
  return events;
}

export function makeRecord(root, { code, ts, sid, turn, seq, trigger = 'user', events, title = 'test turn' }) {
  const dateSeg = code.slice(0, 8);
  const w = writeEvidence(root, { code, dateSeg, events });
  const evd = buildEvidence(events, { turn });
  const record = {
    v: 4, code, ts, sid, turn, seq, status: 'ok', turnState: 'closed', src: 'session.v4.jsonl.zstd',
    trigger, endReason: 'completed', endedAt: ts, evidence: w.rel, evidenceSha256: w.sha256, evidenceBytes: w.bytes,
    counts: evd.counts, sourceKinds: evd.meta.sourceKinds, title,
  };
  fs.mkdirSync(path.join(root, 'ledger'), { recursive: true });
  const out = appendTurn(root, record, null);
  if (!out || !out.ok) throw new Error('appendTurn failed in fixture: ' + JSON.stringify(out));
  return record;
}

export function writeSessionZstd(filePath, events) {
  const text = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, zlib.zstdCompressSync(Buffer.from(text, 'utf8')));
}

export function sessionHeader(sid, createdAt, turn = 1) {
  return { type: 'session', version: 4, id: sid, createdAt, cwd: 'D:\\测试' };
}
