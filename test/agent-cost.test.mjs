import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { answer, at, world, writeSession, writeSubagent } from './accounting-helpers.mjs';

async function appendNote(w, session, row) {
  const { loadConfig } = await import('../src/config.mjs');
  const { appendNote: append } = await import('../src/accounting/store.mjs');
  append(loadConfig({ env: w.env }).config, 'claude', session, { ts: at(2), event: 'start', ...row });
}

const KINDS = ['input', 'cache_read', 'cache_write', 'output', 'total'];
const usage = (output) => ({ input: 10 * output, read: 100 * output, write: 20 * output, output });
const sums = (rows) => [rows.reduce((n, row) => n + row.answers, 0), ...KINDS.map((kind) => rows.reduce((n, row) => n + (row.tokens[kind] ?? 0), 0)),
  Math.round(rows.reduce((n, row) => n + (row.usd ?? 0), 0) * 1e6)];
const flat = (row) => sums([row]);

// p: main (2 answers), agent a1 (2, one of them written twice), its child a2,
// agent b1 that repeats a main answer as a forked agent does.
function made() {
  const w = world();
  writeSession(w, 'p', [answer('p', 'm1', 1, usage(1)), answer('p', 'm2', 20, usage(2))]);
  const a1 = writeSubagent(w, 'p', 'a1', [answer('p', 'x1', 2, usage(4)), answer('p', 'x1', 2, usage(4)), answer('p', 'x2', 30, usage(8))], { agentType: 'lane', spawnDepth: 1, description: 'SECRET' });
  const a2 = writeSubagent(w, 'p', 'a2', [answer('p', 'y1', 5, usage(16))], { agentType: 'helper', spawnDepth: 2, parentAgentId: 'a1' });
  writeSubagent(w, 'p', 'b1', [answer('p', 'm1', 1, usage(1)), answer('p', 'z1', 9, usage(32))], { agentType: 'fork', spawnDepth: 1 });
  w.run(['import', '--session', 'p']);
  return { w, a1, a2 };
}
const ask = (w, ...args) => w.json(['cost', '--session', 'p', ...args]);
const by = (report) => Object.fromEntries(report.agents.map((row) => [row.agent_id, row]));

test('every agent and the main thread, apart, add up to the session exactly', () => {
  const { w } = made();
  writeSession(w, 'started', [answer('started', 's1', 3, usage(64))]);
  w.run(['sweep']);
  const report = ask(w, '--agents');
  const rows = by(report);
  assert.deepEqual(Object.keys(rows), ['main', 'a1', 'a2', 'b1']);
  assert.deepEqual(Object.values(rows).map((row) => [row.parent_agent_id, row.agent_type, row.depth, row.answers, row.tokens.output, row.first_ts, row.last_ts, row.complete]), [
    [null, null, 0, 2, 3, at(1), at(20), true], [null, 'lane', 1, 2, 12, at(2), at(30), true],
    ['a1', 'helper', 2, 1, 16, at(5), at(5), true], [null, 'fork', 1, 1, 32, at(9), at(9), true]
  ]);
  const session = ask(w, '--no-children');
  assert.deepEqual(sums(report.agents), flat(session));
  assert.deepEqual(flat(report.total), flat(session));
  assert.deepEqual([report.complete, report.unknown], [true, []]);
  assert.ok(!JSON.stringify(report).includes('SECRET'));
  assert.deepEqual(ask(w, '--agents', '--full'), report);
});

test('rollup puts nested agents into their parent; apart otherwise', () => {
  const { w } = made();
  const report = ask(w, '--agents', '--rollup');
  const rows = by(report);
  assert.deepEqual(Object.keys(rows), ['main', 'a1', 'b1']);
  assert.deepEqual([rows.a1.tokens.output, rows.a1.answers, rows.a1.includes], [28, 3, ['a2']]);
  assert.deepEqual(sums(report.agents), flat(ask(w, '--no-children')));
  assert.equal(ask(w, '--agent', 'a1').tokens.output, 12);
  assert.equal(ask(w, '--agent', 'a1', '--rollup').tokens.output, 28);
  assert.equal(ask(w, '--agent', 'main', '--rollup').tokens.output, 3);
});

test('one agent in slices of time adds up to the agent', () => {
  const { w } = made();
  const whole = ask(w, '--agent', 'a1', '--rollup');
  const first = ask(w, '--agent', 'a1', '--rollup', '--since', at(0), '--until', at(10));
  const second = ask(w, '--agent', 'a1', '--rollup', '--since', at(11));
  assert.deepEqual([first.tokens.output, first.first_ts, first.last_ts, second.tokens.output], [20, at(2), at(5), 8]);
  assert.deepEqual(sums([first, second]), flat(whole));
  const none = ask(w, '--agent', 'a1', '--since', at(40));
  assert.deepEqual([none.answers, none.tokens.total, none.complete], [0, null, false]);
});

test('an agent that is not there is said, never 0', () => {
  const { w } = made();
  const none = ask(w, '--agent', 'nobody');
  assert.deepEqual([none.tokens.total, none.complete, none.unknown[0].reason], [null, false, 'agent_not_found']);
  const gone = w.json(['cost', '--session', 'nothing', '--agent', 'a1']);
  assert.deepEqual([gone.complete, gone.unknown[0].reason], [false, 'session_not_found']);
  assert.deepEqual(w.json(['cost', '--session', 'nothing', '--agents']).agents, []);
  for (const args of [['cost', '--agents'], ['cost', '--session', 'p', '--agent'], ['cost', '--session', 'p', '--agent', 'a1', '--agents'], ['cost', '--session', 'p', '--agents', '--label', 'work_run=x']]) {
    assert.equal(w.run(args).status, 2);
  }
});

test('an agent file not read is named and keeps its own figure from reading complete, not the others', () => {
  const { w, a2 } = made();
  fs.appendFileSync(a2, `${answer('p', 'y2', 40, usage(1))}\n`);
  writeSubagent(w, 'p', 'new', [answer('p', 'n1', 41, usage(1))], { parentAgentId: 'b1' });
  const report = ask(w, '--agents');
  const rows = by(report);
  assert.deepEqual([rows.a1.complete, rows.main.complete, rows.b1.complete], [true, true, true]);
  assert.deepEqual([rows.a2.complete, rows.a2.as_of_reading, rows.new.complete, rows.new.tokens.total], [false, true, false, null]);
  assert.deepEqual([report.complete, report.unknown[0].reason, report.unknown[0].agents.sort()], [false, 'agent_not_read', ['a2', 'new']]);
  assert.deepEqual(ask(w, '--agent', 'a1', '--rollup').unknown, [{ reason: 'agent_not_read', count: 1, agents: ['a2'] }]);
  assert.equal(ask(w, '--agent', 'a1').complete, true);
  assert.equal(ask(w, '--agent', 'b1', '--rollup').complete, false);
  // Long quiet, it is not a session still running.
  const old = new Date(Date.now() - 3600000);
  fs.utimesSync(a2, old, old);
  assert.equal(ask(w, '--agent', 'a2').as_of_reading, false);
});

test('a lost line marks the agent that lost it', () => {
  const { w, a1 } = made();
  fs.appendFileSync(a1, 'not json\n');
  w.run(['import', '--session', 'p']);
  const rows = by(ask(w, '--agents'));
  assert.deepEqual([rows.a1.complete, rows.a1.unknown[0].reason, rows.a2.complete, rows.main.complete], [false, 'malformed_lines', true, true]);
});

test('an agent file that cannot be read is named', { skip: process.getuid?.() === 0 || process.platform === 'win32' }, () => {
  const { w } = made();
  const file = writeSubagent(w, 'p', 'locked', [answer('p', 'k', 8, usage(1))]);
  fs.chmodSync(file, 0);
  w.run(['import', '--session', 'p']);
  const report = ask(w, '--agents');
  fs.chmodSync(file, 0o600);
  assert.equal(report.complete, false);
  assert.ok(report.unknown[0].agents.includes('locked'));
  assert.equal(by(report).locked.complete, false);
});

test('a session never imported lists its agents with nothing counted', () => {
  const w = world();
  writeSession(w, 'p', [answer('p', 'm1', 1)]);
  writeSubagent(w, 'p', 'a1', [answer('p', 'x1', 2)]);
  const report = ask(w, '--agents');
  assert.deepEqual([report.complete, report.total.answers, report.agents.map((row) => [row.agent_id, row.complete])], [false, 0, [['main', false], ['a1', false]]]);
});

test('what the session started is no agent of it and does not touch its lines', async () => {
  const { w } = made();
  writeSession(w, 'started', [answer('started', 's1', 3, usage(64))]);
  await appendNote(w, 'started', { parent_session: 'p' });
  w.run(['sweep']);
  await appendNote(w, 'never', { parent_session: 'p' });
  const report = ask(w, '--agents');
  assert.deepEqual([report.total.tokens.output, report.complete, report.unknown], [63, true, []]);
  assert.equal(ask(w, '--agent', 'main').tokens.output, 3);
});

test('rollup follows the whole chain, and a half written line is not read yet', () => {
  const { w, a2 } = made();
  writeSubagent(w, 'p', '0z', [answer('p', 'a0', 3, usage(128))], { parentAgentId: 'a2' });
  w.run(['import', '--session', 'p']);
  assert.equal(ask(w, '--agent', 'a1', '--rollup').tokens.output, 156);
  fs.appendFileSync(a2, '{"type":"assis');
  w.run(['import', '--session', 'p']);
  const half = ask(w, '--agent', 'a2');
  assert.deepEqual([half.complete, half.unknown[0].reason, ask(w, '--agent', 'a1').complete], [false, 'agent_not_read', true]);
});
