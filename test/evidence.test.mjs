import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { buildEvidence, buildSearchTexts, titleOfEvidence, writeEvidence, readEventsForRow, evidenceRelPath, encodeEvidence } from '../lib/evidence.js';
import { makeTurn, tmpDir, cleanup } from './helpers.mjs';

test('buildEvidence: sections, injections grouping, tools, files, errors', () => {
  const events = makeTurn({
    userText: '请查一下上周的决定',
    injections: [
      { kind: 'time-context', form: 'snapshot', text: 'time context' },
      { kind: 'first-person-reasoning', form: 'notice', text: 'voice notice' },
      { kind: 'first-person-reasoning', form: 'notice', text: 'voice notice' },
    ],
    systemText: 'system update',
    reasoning: 'inner private thought',
    assistantText: ['final answer'],
    toolCalls: [
      { callId: 'c1', name: 'read', args: { file_path: 'C:\\a.txt' }, result: 'file content' },
      { callId: 'c2', name: 'apply_patch', args: { input: '*** Begin Patch\n*** Add File: C:\\b.txt\n+hi\n*** Update File: C:\\c.txt\n@@\n*** End Patch' }, result: 'patched' },
      { callId: 'c3', name: 'pwsh', args: { command: 'ls' }, result: 'Error: x', isError: true },
    ],
  });
  const ev = buildEvidence(events);
  assert.equal(ev.meta.turn, 1);
  assert.equal(ev.meta.trigger, 'user');
  assert.equal(ev.meta.endReason, 'completed');
  assert.equal(ev.counts.userMessages, 1);
  assert.equal(ev.user[0].text, '请查一下上周的决定');
  const byKind = Object.fromEntries(ev.injections.map((g) => [g.kind, g]));
  assert.equal(byKind['time-context'].count, 1);
  assert.equal(byKind['first-person-reasoning'].count, 2, 'identical injections are grouped and counted');
  assert.equal(byKind['first-person-reasoning'].text, 'voice notice');
  assert.ok(byKind['system/message'], 'system/message updates appear as injections');
  assert.equal(ev.assistant.length, 1);
  assert.equal(ev.assistant[0].text, 'final answer');
  assert.equal(ev.reasoning.length, 1, 'reasoning is separated from assistant text');
  assert.equal(ev.tools.length, 3);
  assert.deepEqual(ev.tools.map((t) => t.name), ['read', 'apply_patch', 'pwsh']);
  assert.equal(ev.tools[0].result.text, 'file content');
  assert.equal(ev.tools[2].result.isError, true);
  assert.equal(ev.errors.length, 1);
  assert.equal(ev.errors[0].name, 'pwsh');
  assert.ok(ev.files.some((f) => f.path === 'C:\\a.txt' && f.operation === 'read'));
  assert.ok(ev.files.some((f) => f.path === 'C:\\b.txt' && f.operation === 'add'));
  assert.ok(ev.files.some((f) => f.path === 'C:\\c.txt' && f.operation === 'patch'));
  assert.ok(titleOfEvidence(ev).includes('请查一下'));
  const st = buildSearchTexts(ev);
  assert.ok(st.user.includes('请查一下'));
  assert.ok(st.tools.includes('file content'));
  assert.ok(!st.assistant.includes('inner private thought'), 'reasoning must not leak into the default search text');
  assert.ok(st.reasoning.includes('inner private thought'));
});

test('evidence storage: zstd, stream dedupe, idempotent write, conflict detection', () => {
  const root = tmpDir();
  try {
    const events = makeTurn({ userText: 'storage test', assistantText: ['stored answer'], reasoning: 'r' });
    const code = '20261222-abcdef123456-A-00000001';
    const w = writeEvidence(root, { code, dateSeg: '20261222', events });
    assert.equal(w.existed, false);
    assert.ok(w.rel.endsWith('.jsonl.zst'));
    assert.ok(fs.existsSync(path.join(root, w.rel)));
    const row = { evidence: w.rel };
    const back = readEventsForRow(root, row);
    assert.equal(back.ok, true);
    assert.equal(back.events.length, events.length);
    const am = back.events.find((e) => e.type === 'assistant/message');
    assert.equal(am.data.stream, undefined, 'duplicated stream chunks are removed from stored evidence');
    assert.equal(am.data.message.content[0].text, 'r');
    const ev2 = buildEvidence(back.events);
    assert.equal(ev2.user[0].text, 'storage test');
    assert.equal(ev2.assistant[0].text, 'stored answer');

    const again = writeEvidence(root, { code, dateSeg: '20261222', events });
    assert.equal(again.existed, true, 'same content is idempotent');
    assert.equal(again.sha256, w.sha256);

    const changed = makeTurn({ userText: 'storage test CHANGED', assistantText: ['stored answer'], reasoning: 'r' });
    assert.throws(() => writeEvidence(root, { code, dateSeg: '20261222', events: changed }), (e) => e && e.code === 'EVIDENCE_CONFLICT');

    const enc = encodeEvidence(events);
    assert.ok(enc.bytes < Buffer.byteLength(enc.text, 'utf8'), 'zstd evidence is smaller than its JSONL text');
  } finally { cleanup(root); }
});

test('evidenceRelPath uses code date month', () => {
  assert.equal(evidenceRelPath('20261222-abcdef123456-A-00000001', '20261222'), 'evidence/2026-12/20261222-abcdef123456-A-00000001.jsonl.zst');
  assert.throws(() => evidenceRelPath('../evil', '20261222'));
});
