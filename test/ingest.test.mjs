import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { runIngest } from '../lib/v2ingest.js';
import { readAll } from '../lib/ledger.js';
import { searchLedger, getTurn } from '../tools/ledgerapi.js';
import { makeTurn, sessionHeader, writeSessionZstd, tmpDir, cleanup, T0 } from './helpers.mjs';

test('runIngest: initial capture, schedule trigger, idempotent rescan, incremental append', () => {
  const base = tmpDir();
  const root = path.join(base, 'root');
  const sessionsBase = path.join(base, 'sessions');
  const sid = 'session-cccccccccccc-0000-4000-8000-000000000001';
  const file = path.join(sessionsBase, 'session-cccccccccccc-0000-4000-8000-000000000001', 'session.v4.jsonl.zstd');
  try {
    const header = sessionHeader(sid, T0 - 5000);
    const t1 = makeTurn({ turn: 1, startMs: T0, userText: 'ingest first 独角兽证据', assistantText: ['first answer'], toolCalls: [{ name: 'read', args: { file_path: 'C:\\x.txt' }, result: 'x-content' }] });
    const t2 = makeTurn({ turn: 2, startMs: T0 + 60000, injections: [{ kind: 'schedule', form: 'notice', text: 'scheduled wakeup' }], assistantText: ['scheduled work'] });
    t2[0].data.turn = 2;
    // fix the turn numbers on all events of t2 (the helper's assistant/tool events default turn=1; boundary events matter for readTurnsFrom)
    for (const e of t2) if (e.data && typeof e.data === 'object' && 'turn' in e.data) e.data.turn = 2;
    writeSessionZstd(file, [header, ...t1, ...t2]);

    const st = runIngest({ root, sessionsBase, nowMs: T0 + 120000, log: {} });
    assert.equal(st.ok, true, JSON.stringify(st.errors));
    assert.equal(st.newTurns, 2);
    assert.equal(st.errors.length, 0);
    let all = readAll(root, { repairTornTail: false });
    assert.equal(all.ok, true);
    assert.equal(all.records.length, 2);
    const r1 = all.records.find((r) => r.turn === 1);
    const r2 = all.records.find((r) => r.turn === 2);
    assert.ok(r1 && r2);
    assert.equal(r1.code, '20261222-cccccccccccc-A-00000001');
    assert.equal(r2.code, '20261222-cccccccccccc-A-00000002');
    assert.equal(r1.trigger, 'user');
    assert.equal(r2.trigger, 'schedule');
    assert.ok(fs.existsSync(path.join(root, r1.evidence)));
    assert.ok(fs.existsSync(path.join(root, r2.evidence)));
    assert.equal(r1.seq, 1); assert.equal(r2.seq, 2);

    const s = searchLedger(root, { query: '独角兽证据', limit: 5 });
    assert.equal(s.total, 1);
    assert.equal(s.rows[0].code, r1.code);
    const t = getTurn(root, r1.code);
    assert.equal(t.ok, true);
    assert.equal(t.evidence.user[0].text.includes('独角兽证据'), true);
    assert.equal(t.evidence.tools[0].name, 'read');
    assert.equal(t.evidencePath, r1.evidence);

    // unchanged file -> skip
    const st2 = runIngest({ root, sessionsBase, nowMs: T0 + 180000, log: {} });
    assert.equal(st2.newTurns, 0);
    assert.equal(st2.skippedSources, 1);
    assert.equal(readAll(root, { repairTornTail: false }).records.length, 2);

    // append turn 3, rewrite the same session file
    const t3 = makeTurn({ turn: 3, startMs: T0 + 120000, userText: '第三轮 增量', assistantText: ['third answer'] });
    for (const e of t3) if (e.data && typeof e.data === 'object' && 'turn' in e.data) e.data.turn = 3;
    writeSessionZstd(file, [header, ...t1, ...t2, ...t3]);
    const st3 = runIngest({ root, sessionsBase, nowMs: T0 + 240000, log: {} });
    assert.equal(st3.ok, true, JSON.stringify(st3.errors));
    assert.equal(st3.newTurns, 1);
    all = readAll(root, { repairTornTail: false });
    assert.equal(all.records.length, 3);
    const r3 = all.records.find((r) => r.turn === 3);
    assert.ok(r3);
    assert.equal(r3.code, '20261222-cccccccccccc-A-00000003');
    assert.equal(r3.seq, 3);
    const s3 = searchLedger(root, { query: '增量', limit: 5 });
    assert.equal(s3.total, 1);
    const h = searchLedger(root, { days: 1, nowMs: T0 + 300000, limit: 10 });
    assert.equal(h.total, 3);
  } finally { cleanup(base); }
});
