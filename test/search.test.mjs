import test from 'node:test';
import assert from 'node:assert/strict';

import { searchLedger, getTurn, summarize } from '../tools/ledgerapi.js';
import { makeRecord, makeTurn, tmpDir, cleanup } from './helpers.mjs';

function seed(root) {
  const a = makeRecord(root, {
    code: '20261120-abcdef123456-A-00000001', ts: '2026-11-20T10:00:00+08:00',
    sid: 'session-aaaa', turn: 1, seq: 1, trigger: 'user',
    events: makeTurn({ turn: 1, userText: '跨月前的内容 Alpha 共同词' }),
  });
  const b = makeRecord(root, {
    code: '20261120-abcdef123456-A-00000002', ts: '2026-12-01T10:00:00+08:00',
    sid: 'session-aaaa', turn: 2, seq: 2, trigger: 'user',
    events: makeTurn({ turn: 2, userText: '跨月后的关键词 星云计划 共同词', injections: [{ kind: 'time-context', text: 'time says 12-01' }] }),
  });
  const c = makeRecord(root, {
    code: '20261222-bbbbbb123456-A-00000001', ts: '2026-12-22T12:00:00+08:00',
    sid: 'session-bbbb', turn: 1, seq: 1, trigger: 'user',
    events: makeTurn({ turn: 1, userText: '第三会话 星云 共同词' }),
  });
  return { a, b, c };
}

test('searchLedger: full-text, snippets, recent order, cross-month occurrence month', () => {
  const root = tmpDir();
  try {
    seed(root);
    const r = searchLedger(root, { query: '星云', limit: 10 });
    assert.equal(r.ok, true);
    assert.equal(r.total, 2, 'two-character Chinese query must fall back to substring search');
    assert.equal(r.rows[0].code, '20261222-bbbbbb123456-A-00000001', 'default order is recent-first');
    assert.equal(r.rows[1].code, '20261120-abcdef123456-A-00000002');
    assert.ok(r.rows[0].snippets.some((s) => s.field === 'user' && s.text.includes('星云')));
    assert.equal(r.order, 'recent');

    const nov = searchLedger(root, { month: '2026-11', limit: 10 });
    assert.equal(nov.total, 1);
    assert.equal(nov.rows[0].code, '20261120-abcdef123456-A-00000001');
    const dec = searchLedger(root, { month: '2026-12', limit: 10 });
    assert.equal(dec.total, 2, 'the December turn of a November session must be found under its occurrence month');
    assert.deepEqual(new Set(dec.rows.map((x) => x.code)), new Set(['20261120-abcdef123456-A-00000002', '20261222-bbbbbb123456-A-00000001']));
    const alpha = searchLedger(root, { query: 'Alpha', limit: 10 });
    assert.equal(alpha.total, 1);
    assert.equal(alpha.rows[0].code, '20261120-abcdef123456-A-00000001');
  } finally { cleanup(root); }
});

test('searchLedger: date range, days, sid filter, pagination and lazy index rebuild', () => {
  const root = tmpDir();
  try {
    const { c } = seed(root);
    const fromTo = searchLedger(root, { from: '2026-12-01', to: '2026-12-01', limit: 10 });
    assert.equal(fromTo.total, 1);
    assert.equal(fromTo.rows[0].code, '20261120-abcdef123456-A-00000002');
    const days = searchLedger(root, { days: 1, nowMs: Date.parse('2026-12-22T13:00:00+08:00'), limit: 10 });
    assert.equal(days.total, 1);
    assert.equal(days.rows[0].code, c.code);
    const sid = searchLedger(root, { sid: 'session-aaaa', limit: 10 });
    assert.equal(sid.total, 2);
    const first = searchLedger(root, { query: '共同词', limit: 2 });
    assert.equal(first.total, 3);
    assert.equal(first.rows.length, 2);
    assert.ok(first.nextCursor);
    const second = searchLedger(root, { query: '共同词', limit: 2, cursor: first.nextCursor });
    assert.equal(second.rows.length, 1);
    assert.equal(second.nextCursor, null);
    // add a new turn after the index was built; search must notice the ledger grew and rebuild
    const d = makeRecord(root, {
      code: '20261222-bbbbbb123456-A-00000002', ts: '2026-12-22T13:30:00+08:00',
      sid: 'session-bbbb', turn: 2, seq: 2, trigger: 'user',
      events: makeTurn({ turn: 2, userText: '索引重建后的 新词条' }),
    });
    const rebuilt = searchLedger(root, { query: '新词条', limit: 10 });
    assert.equal(rebuilt.ok, true);
    assert.equal(rebuilt.total, 1);
    assert.equal(rebuilt.rows[0].code, d.code);
  } finally { cleanup(root); }
});

test('getTurn: whole-turn evidence view, citation, neighbors and health includes caller sessionId', () => {
  const root = tmpDir();
  try {
    const { b } = seed(root);
    const t = getTurn(root, b.code, { neighbors: 1 });
    assert.equal(t.ok, true);
    assert.equal(t.citation.code, b.code);
    assert.equal(t.citation.uri, 'ledger://' + b.code);
    assert.equal(t.evidence.user[0].text.includes('星云计划'), true);
    assert.equal(t.evidence.injections[0].kind, 'time-context');
    assert.equal(t.evidence.assistant.length, 0, 'fixture has no assistant text');
    assert.equal(t.neighbors.before[0].turn, 1);
    assert.equal(t.neighbors.after.length, 0);
    searchLedger(root, { limit: 1 }); // builds the derived index lazily
    const h = summarize(root, { sessionId: 'session-me' });
    assert.equal(h.ledgerOk, true);
    assert.equal(h.rows, 3);
    assert.equal(h.sessions, 2);
    assert.equal(h.sessionId, 'session-me');
    assert.equal(h.indexStale, false);
    const missing = getTurn(root, '20261222-000000000000-A-99999999');
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, 'not-found');
  } finally { cleanup(root); }
});
