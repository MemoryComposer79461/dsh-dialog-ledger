#!/usr/bin/env node
/**
 * Build a clean v2 root from a v1 account root.
 *
 *   node tools/migrate-v1.mjs --src <v1Root> --dst <newV2Root>
 *
 * Reads v1 ledger rows + raw event attachments, writes compressed evidence
 * and new v2 ledger rows (codes/seq/ts unchanged), then rebuilds the index.
 * It never modifies srcRoot. Run v1->v2 cutover only after stopping v1.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readAll, appendTurn } from '../lib/ledger.js';
import { buildEvidence, readEventsForRow, writeEvidence, titleOfEvidence, sha256Hex } from '../lib/evidence.js';
import { parseCode, isoTime } from '../lib/encoder.js';
import { rebuildIndex } from '../lib/searchindex.js';

export function migrateV1Root({ srcRoot, dstRoot, log = console }) {
  if (!srcRoot || !dstRoot) throw new Error('srcRoot and dstRoot required');
  if (path.resolve(srcRoot) === path.resolve(dstRoot)) throw new Error('srcRoot and dstRoot must differ');
  if (fs.existsSync(dstRoot) && fs.readdirSync(dstRoot).length > 0) throw new Error('dstRoot exists and is not empty: ' + dstRoot);
  fs.mkdirSync(path.join(dstRoot, 'ledger'), { recursive: true });
  const all = readAll(srcRoot, { repairTornTail: false });
  if (!all || all.ok !== true) throw new Error('v1 ledger unreadable: ' + JSON.stringify((all && all.readErrors || []).slice(0, 3)));
  const stat = { srcRows: all.records.length, migrated: 0, skipped: 0, warnings: [], errors: [] };
  const codes = new Set();
  for (const row of all.records) {
    try {
      const p = parseCode(row.code);
      if (!p) throw new Error('bad code');
      const read = readEventsForRow(srcRoot, row);
      if (!read.ok) throw new Error('raw events missing: ' + JSON.stringify(read.tried));
      if (row.attachment && row.attachment.sha256) {
        try {
          const actual = sha256Hex(fs.readFileSync(read.path));
          if (actual !== row.attachment.sha256) throw new Error('attachment sha mismatch');
        } catch (e) { throw new Error('attachment verification failed: ' + (e && e.message ? e.message : String(e))); }
      }
      const ev = buildEvidence(read.events, { turn: row.turn });
      const w = writeEvidence(dstRoot, { code: row.code, dateSeg: p.date, events: read.events });
      const rec = {
        v: 4,
        code: row.code,
        ts: row.ts,
        sid: row.sid,
        turn: row.turn,
        seq: row.seq,
        status: row.status || 'ok',
        turnState: 'closed',
        src: row.src || 'session.v4.jsonl.zstd',
        trigger: ev.meta.trigger,
        endReason: ev.meta.endReason || '',
        endedAt: row.ts,
        evidence: w.rel,
        evidenceSha256: w.sha256,
        evidenceBytes: w.bytes,
        counts: ev.counts,
        sourceKinds: ev.meta.sourceKinds,
        title: titleOfEvidence(ev),
        migratedFrom: 'v1',
      };
      const out = appendTurn(dstRoot, rec, codes);
      if (!out || out.ok !== true) throw new Error('appendTurn failed: ' + ((out && out.reason) || '?'));
      if (out.skipped) { stat.skipped += 1; } else { stat.migrated += 1; codes.add(row.code); }
    } catch (e) {
      stat.errors.push({ code: row.code, message: e && e.message ? e.message : String(e) });
      log.warn?.('migrate row failed: ' + row.code + ' :: ' + (e && e.message ? e.message : String(e)));
    }
  }
  const outAll = readAll(dstRoot, { repairTornTail: false });
  const idx = rebuildIndex(dstRoot, outAll.records);
  stat.indexed = idx.indexed; stat.indexSkipped = idx.skipped;
  stat.dstRows = outAll.records.length;
  return stat;
}

async function main() {
  const args = process.argv.slice(2);
  const get = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : ''; };
  const src = get('--src'); const dst = get('--dst');
  if (!src || !dst) { console.error('usage: node tools/migrate-v1.mjs --src <v1Root> --dst <newV2Root>'); process.exit(2); }
  const stat = migrateV1Root({ srcRoot: src, dstRoot: dst });
  console.log(JSON.stringify(stat, null, 2));
  if (stat.errors.length) process.exit(1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) await main();
