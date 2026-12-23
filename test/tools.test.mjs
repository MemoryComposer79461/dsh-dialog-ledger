import test from 'node:test';
import assert from 'node:assert/strict';

import { buildToolDefs, TOOL_NAMES } from '../tools/toolface.js';
import { viewEvidence } from '../tools/ledgerapi.js';
import { buildEvidence } from '../lib/evidence.js';
import { makeTurn, tmpDir, cleanup } from './helpers.mjs';

test('buildToolDefs: exactly three tools, new search/evidence params, health returns caller sessionId', async () => {
  const root = tmpDir();
  try {
    const defs = buildToolDefs({ root, offsetMinutes: 480, now: () => Date.now() });
    assert.equal(defs.length, 3);
    assert.deepEqual(defs.map((d) => d.name), [TOOL_NAMES.search, TOOL_NAMES.turn, TOOL_NAMES.health]);
    const search = defs.find((d) => d.name === 'ledger_search');
    for (const k of ['query', 'from', 'to', 'days', 'month', 'sid', 'order', 'limit', 'cursor']) assert.ok(search.parameters.properties[k], 'search param ' + k);
    const turn = defs.find((d) => d.name === 'ledger_turn');
    for (const k of ['code', 'includeReasoning', 'full', 'neighbors']) assert.ok(turn.parameters.properties[k], 'turn param ' + k);
    const health = await defs.find((d) => d.name === 'ledger_health').execute({}, { agent: { id: 'session-me' } });
    assert.equal(health.sessionId, 'session-me');
    assert.equal(health.ledgerOk, true);
  } finally { cleanup(root); }
});

test('viewEvidence: default caps + full view', () => {
  const tools = [];
  for (let i = 0; i < 20; i++) tools.push({ name: 'read', callId: 'c' + i, args: { file_path: 'C:\\f' + i + '.txt' }, result: 'R'.repeat(5000) });
  const events = makeTurn({ userText: 'U'.repeat(9000), assistantText: ['A'.repeat(9000)], toolCalls: tools });
  const ev = buildEvidence(events);
  const slim = viewEvidence(ev, {});
  assert.equal(slim.tools.length, 15);
  assert.equal(slim.toolsOmitted, 5);
  assert.equal(slim.user[0].truncated, true);
  assert.equal(slim.user[0].chars, 9000);
  assert.equal(slim.assistant[0].truncated, true);
  assert.equal(slim.tools[0].result.truncated, true);
  assert.equal(slim.tools[0].result.chars, 5000);
  assert.equal(slim.truncated, true);
  assert.equal(slim.reasoning, undefined);
  const full = viewEvidence(ev, { full: true });
  assert.equal(full.tools.length, 20);
  assert.equal(full.user[0].text.length, 9000);
  assert.equal(full.assistant[0].text.length, 9000);
  assert.equal(full.tools[19].result.text.length, 5000);
  assert.equal(full.toolsOmitted, undefined);
  assert.equal(full.truncated, false);
  const withR = viewEvidence(ev, { includeReasoning: true });
  assert.equal(Array.isArray(withR.reasoning), true);
});
