import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { migrateV1Root } from '../tools/migrate-v1.mjs';
import { readAll } from '../lib/ledger.js';
import { sha256Hex } from '../lib/evidence.js';
import { searchLedger, getTurn } from '../tools/ledgerapi.js';
import { makeTurn, tmpDir, cleanup, T0 } from './helpers.mjs';

test('migrateV1Root: codes/seq preserved, raw attachment becomes compressed evidence, index built', () => {
  const base = tmpDir();
  const src = path.join(base, 'v1root'); const dst = path.join(base, 'v2root');
  try {
    const code = '20261222-dddddd123456-A-00000001';
    const evDir = path.join(src, '2026年12月', '12月总“完整原文”');
    fs.mkdirSync(evDir, { recursive: true });
    const rawName = code + ' 原始事件.json';
    const rawAbs = path.join(evDir, rawName);
    const events = makeTurn({ turn: 1, userText: 'v1 迁移测试 证据旧词', assistantText: ['migration answer'], reasoning: 'r', toolCalls: [{ name: 'write', args: { file_path: 'C:\\new.txt', content: 'hello' }, result: 'written' }] });
    fs.writeFileSync(rawAbs, events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    const sha = sha256Hex(fs.readFileSync(rawAbs));
    const relRaw = path.join('2026年12月', '12月总“完整原文”', rawName);
    const v1row = {
      v: 3, code, ts: '2026-12-22T12:00:00+08:00', sid: 'session-dddddd123456-0000-4000-8000-000000000001',
      turn: 1, seq: 1, status: 'ok', turnState: 'closed', src: 'session.v4.jsonl.zstd',
      doc: '2026年12月/12月总“完整原文”/' + code + ' 完整原文.md', docHash: 'deadbeef', docSha256: 'deadbeef', docFileSha256: 'deadbeef',
      attachment: { path: relRaw, name: rawName, sha256: sha, bytes: fs.statSync(rawAbs).size },
    };
    fs.mkdirSync(path.join(src, 'ledger'), { recursive: true });
    fs.writeFileSync(path.join(src, 'ledger', '2026-12-22.jsonl'), JSON.stringify(v1row) + '\n', 'utf8');

    const st = migrateV1Root({ srcRoot: src, dstRoot: dst, log: console });
    assert.equal(st.errors.length, 0, JSON.stringify(st.errors));
    assert.equal(st.srcRows, 1);
    assert.equal(st.migrated, 1);
    assert.equal(st.srcRows, st.dstRows);
    assert.equal(st.indexed, 1);
    const all = readAll(dst, { repairTornTail: false });
    assert.equal(all.records.length, 1);
    const r = all.records[0];
    assert.equal(r.code, code);
    assert.equal(r.seq, 1);
    assert.equal(r.turn, 1);
    assert.equal(r.ts, v1row.ts);
    assert.equal(r.sid, v1row.sid);
    assert.equal(r.migratedFrom, 'v1');
    assert.ok(r.evidence && r.evidence.endsWith('.jsonl.zst'));
    assert.equal(fs.existsSync(path.join(dst, r.evidence)), true);
    assert.ok(fs.existsSync(path.join(dst, 'ledger', '.index', 'search.sqlite')));
    const sr = searchLedger(dst, { query: '证据旧词', limit: 5 });
    assert.equal(sr.ok, true);
    assert.equal(sr.total, 1);
    assert.equal(sr.rows[0].code, code);
    const t = getTurn(dst, code);
    assert.equal(t.ok, true);
    assert.equal(t.evidence.user[0].text.includes('v1 迁移测试'), true);
    assert.equal(t.evidence.tools[0].name, 'write');
    // src was not rewritten
    assert.equal(readAll(src, { repairTornTail: false }).records.length, 1);
    assert.ok(!fs.existsSync(path.join(src, 'ledger', '.index', 'search.sqlite')), 'migration never writes into the v1 source root');
  } finally { cleanup(base); }
});
