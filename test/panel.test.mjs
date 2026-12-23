import test from 'node:test';
import assert from 'node:assert/strict';

import { listSessions } from '../tools/ledgerapi.js';
import { API_ROUTES, runPanelRoute, createPanelResource } from '../tools/panelapi.js';
import { makeRecord, makeTurn, tmpDir, cleanup } from './helpers.mjs';

function seed(root) {
  makeRecord(root, {
    code: '20261120-abcdef123456-A-00000001', ts: '2026-11-20T10:00:00+08:00',
    sid: 'session-aaaa', turn: 1, seq: 1, title: '阿尔法会话·第一轮',
    events: makeTurn({ turn: 1, userText: '跨月前 Alpha 共同词' }),
  });
  makeRecord(root, {
    code: '20261120-abcdef123456-A-00000002', ts: '2026-12-01T10:00:00+08:00',
    sid: 'session-aaaa', turn: 2, seq: 2, title: '阿尔法会话·第二轮标题',
    events: makeTurn({ turn: 2, userText: '跨月后 星云计划 共同词' }),
  });
  makeRecord(root, {
    code: '20261222-bbbbbb123456-A-00000001', ts: '2026-12-22T12:00:00+08:00',
    sid: 'session-bbbb', turn: 1, seq: 1, title: '贝塔会话·星云',
    events: makeTurn({ turn: 1, userText: '第三会话 星云 共同词' }),
  });
}

test('listSessions: per-conversation options with earliest title, turn count, time range and newest-first order', () => {
  const root = tmpDir();
  try {
    seed(root);
    const r = listSessions(root);
    assert.equal(r.ok, true);
    assert.equal(r.total, 2);
    assert.deepEqual(r.sessions.map((s) => s.sid), ['session-bbbb', 'session-aaaa'], 'sessions sorted by lastTs descending');
    const a = r.sessions.find((s) => s.sid === 'session-aaaa');
    assert.equal(a.title, '阿尔法会话·第一轮', 'uses the earliest turn title, not the latest');
    assert.equal(a.turns, 2);
    assert.equal(a.firstTs, '2026-11-20T10:00:00+08:00');
    assert.equal(a.lastTs, '2026-12-01T10:00:00+08:00');
    const b = r.sessions.find((s) => s.sid === 'session-bbbb');
    assert.equal(b.title, '贝塔会话·星云');
    assert.equal(b.turns, 1);
  } finally { cleanup(root); }
});

test('panel API: sessions route is registered/read-only and search?sid scopes results to the chosen conversation', async () => {
  const root = tmpDir();
  try {
    seed(root);
    assert.ok(API_ROUTES.includes('sessions'), 'sessions route is listed for registration');
    const env = { getRoot: () => root, offsetMinutes: 480 };
    const list = runPanelRoute(env, 'sessions', {});
    assert.equal(list.status, 200);
    assert.equal(list.json.ok, true);
    assert.equal(list.json.total, 2);

    // Exercise the real web-standard Request -> Response resource used by DSH.
    const resource = createPanelResource(env);
    const res = await resource(new Request('http://127.0.0.1:61445/dialog-ledger/api/sessions'));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.sessions.length, 2);

    const scoped = runPanelRoute(env, 'search', { query: '共同词', sid: 'session-bbbb', limit: '20' });
    assert.equal(scoped.status, 200);
    assert.equal(scoped.json.ok, true);
    assert.equal(scoped.json.total, 1);
    assert.equal(scoped.json.rows[0].sid, 'session-bbbb');

    const all = runPanelRoute(env, 'search', { query: '共同词', limit: '20' });
    assert.equal(all.json.total, 3, 'empty/omitted sid keeps the original all-conversations behavior');

    const res2 = await resource(new Request('http://127.0.0.1:61445/dialog-ledger/api/search?query=' + encodeURIComponent('共同词') + '&sid=session-aaaa'));
    assert.equal(res2.status, 200);
    const scoped2 = await res2.json();
    assert.equal(scoped2.total, 2);
    assert.ok(scoped2.rows.every((row) => row.sid === 'session-aaaa'));
  } finally { cleanup(root); }
});
