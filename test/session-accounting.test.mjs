import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { SALT, answer, at, codexRollout, counted, filesUnder, independentCount, writeSession, writeSubagent, world, autoOn } from './accounting-helpers.mjs';

const cost = (w, session) => w.json(['cost', '--session', session]);
const CODEX_A = '0190aaaa-0000-7000-8000-000000000001';
const CODEX_B = '0190aaaa-0000-7000-8000-000000000002';

test('a session with nested subagents is counted token by token, nested in the tree', () => {
  const w = world();
  const file = writeSession(w, 's1', [answer('s1', 'a', 1), answer('s1', 'b', 2, { output: 7 })]);
  writeSubagent(w, 's1', 'one', [answer('s1', 'c', 3, {}, { agentId: 'one' })]);
  writeSubagent(w, 's1', 'two', [answer('s1', 'd', 4, {}, { agentId: 'two' })], { parentAgentId: 'one' }, 'deep');
  assert.equal(w.json(['import', '--session', file]).answers, 4);
  const report = cost(w, 's1');
  assert.deepEqual(counted(report), independentCount(filesUnder(path.join(w.claude, 'projects')).filter((f) => f.endsWith('.jsonl'))));
  assert.equal(report.complete, true);
  assert.equal(report.schema, 'tokenwatch-cost/1');
  // Per million: input 2, cache read 0.1, 5 minute write 2.5, output 10.
  assert.equal(report.usd, Number(((40 * 2 + 400 * 0.1 + 80 * 2.5 + 22 * 10) / 1e6).toFixed(9)));
  const { tree } = w.json(['tree', '--session', 's1']);
  assert.equal(tree.own.answers, 2);
  assert.equal(tree.total.answers, 4);
  assert.equal(tree.total.usd, report.usd);
  assert.deepEqual(tree.children.map((c) => [c.id, c.children.map((n) => n.id)]), [['one', ['two']]]);
  const stored = filesUnder(path.join(w.home, 'accounting')).map((f) => fs.readFileSync(f, 'utf8')).join('');
  for (const secret of ['PRIVATE', '/nowhere']) assert.ok(!stored.includes(secret), secret);
});

test('an answer carried into a resumed session counts once, for the session that wrote it', () => {
  const w = world();
  writeSession(w, 'old', [answer('old', 'a', 1), answer('old', 'b', 2)]);
  // The resumed file sorts first by name and starts with copies.
  writeSession(w, 'new', [answer('old', 'a', 1), answer('old', 'b', 2), answer('new', 'c', 9)]);
  w.run(['sweep']);
  assert.equal(cost(w, 'old').answers, 2);
  assert.equal(cost(w, 'new').answers, 1);
  assert.equal(w.json(['cost', '--since', at(0)]).answers, 3);
});

test('a copy does not take an answer from the session that wrote it, however small the copying session', () => {
  const w = world();
  writeSession(w, 'writer', [answer('writer', 'a', 1), answer('writer', 'b', 2), answer('writer', 'c', 3)]);
  writeSession(w, 'forked', [answer('writer', 'a', 1), answer('forked', 'd', 4)]);
  w.run(['sweep']);
  assert.equal(cost(w, 'writer').answers, 3);
  assert.equal(cost(w, 'forked').answers, 1);
});

test('an answer copied under the new session id still counts once, for the earlier session', () => {
  const w = world();
  writeSession(w, 'zz-first', [answer('zz-first', 'a', 1)]);
  writeSession(w, 'aa-second', [answer('aa-second', 'a', 1), answer('aa-second', 'b', 5)]);
  w.run(['sweep']);
  assert.equal(cost(w, 'zz-first').answers, 1);
  assert.equal(cost(w, 'aa-second').answers, 1);
});

test('the last line of a response gives its figures, and a compaction keeps earlier answers', () => {
  const w = world();
  const file = writeSession(w, 's', [answer('s', 'a', 1, { output: 1 }), answer('s', 'a', 2, { output: 50 })]);
  w.run(['import', '--session', file]);
  assert.equal(cost(w, 's').tokens.output, 50);
  // Rewritten without the old lines, as after a compaction or truncation.
  writeSession(w, 's', [JSON.stringify({ type: 'system', subtype: 'compact_boundary', sessionId: 's', timestamp: at(3) }), answer('s', 'b', 4)]);
  w.run(['import', '--session', file]);
  assert.equal(cost(w, 's').answers, 2);
  assert.equal(cost(w, 's').tokens.output, 55);
});

test('a killed session with a half written last line is imported, and again once the line is whole', () => {
  const w = world();
  const next = answer('s', 'b', 2);
  const file = writeSession(w, 's', [answer('s', 'a', 1)], { tail: next.slice(0, 60) });
  // Killed a while ago: a half line in a file still being written is not broken.
  const quiet = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(file, quiet, quiet);
  assert.equal(w.json(['sweep']).imported, 1);
  assert.equal(cost(w, 's').answers, 1);
  assert.ok(cost(w, 's').unknown.some((u) => u.reason === 'malformed_lines'));
  fs.appendFileSync(file, `${next.slice(60)}\n`);
  assert.equal(w.json(['sweep']).imported, 1);
  assert.equal(cost(w, 's').answers, 2);
  assert.equal(w.json(['sweep']).imported, 0);
});

test('a file that grows while it is read is read again by the next sweep', async () => {
  const w = world();
  const lines = Array.from({ length: 4000 }, (_, i) => answer('s', `a${i}`, 1));
  const file = writeSession(w, 's', lines);
  const running = w.runAsync(['sweep']);
  for (let i = 0; i < 40; i += 1) {
    fs.appendFileSync(file, `${answer('s', `b${i}`, 2)}\n`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(await running, 0);
  w.run(['sweep']);
  assert.equal(cost(w, 's').answers, 4040);
});

test('two sweeps at once leave the same store as one', async () => {
  const w = world();
  for (let i = 0; i < 40; i += 1) writeSession(w, `s${i}`, [answer(`s${i}`, `a${i}`, i), answer(`s${i}`, `b${i}`, i)]);
  assert.deepEqual(await Promise.all([w.runAsync(['sweep']), w.runAsync(['sweep'])]), [0, 0]);
  assert.equal(w.json(['cost', '--since', at(0)]).answers, 80);
  assert.equal(filesUnder(path.join(w.home, 'accounting', 'sessions')).length, 40);
});

test('five random import orders and a parallel import give byte identical exports', async () => {
  const sessions = 12;
  const build = () => {
    const w = world();
    const files = [];
    for (let i = 0; i < sessions; i += 1) {
      // Each session resumes the one before it.
      const lines = [answer(`s${i}`, `own${i}`, i + 1)];
      if (i) lines.unshift(answer(`s${i - 1}`, `own${i - 1}`, i));
      files.push(writeSession(w, `s${i}`, lines));
    }
    files.push(codexRollout(w, CODEX_A, [['resp_1', 30, 1000, 400, 50]]));
    return { w, files };
  };
  const snapshot = (w) => ({
    export: w.run(['export']).stdout,
    csv: w.run(['export', '--format', 'csv']).stdout,
    cost: w.run(['cost', '--since', at(0), '--json']).stdout,
    // `born` is when this copy of the file was created: it differs from one
    // built world to the next wherever the file system has birth times.
    records: filesUnder(path.join(w.home, 'accounting', 'sessions'))
      .map((f) => JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8').split('\n')[1]), born: undefined })).join('')
  });
  const results = [];
  let seed = 7;
  const random = () => { seed = (seed * 48271) % 2147483647; return seed; };
  for (let round = 0; round < 5; round += 1) {
    const { w, files } = build();
    const order = files.map((file) => [random(), file]).sort(([a], [b]) => a - b);
    for (const [, file] of order) w.run(['import', '--session', file]);
    results.push(snapshot(w));
  }
  const { w, files } = build();
  for (let i = 0; i < files.length; i += 3) await Promise.all(files.slice(i, i + 3).map((file) => w.runAsync(['import', '--session', file])));
  results.push(snapshot(w));
  for (const part of ['export', 'csv', 'cost', 'records']) assert.equal(new Set(results.map((r) => r[part])).size, 1, part);
  assert.equal(JSON.parse(results[0].export).length, sessions + 1);
});

test('export does not repeat what the ledger already holds', () => {
  const w = world();
  writeSession(w, 's', [answer('s', 'a', 1)]);
  w.run(['sweep']);
  assert.equal(JSON.parse(w.run(['export']).stdout).length, 1);
  w.run(['import', 'claude', '--since', '3650d', '--accept-unverified']);
  assert.equal(JSON.parse(w.run(['export']).stdout).length, 1);
  assert.equal(cost(w, 's').answers, 1);
});

test('a session live capture metered gets no second rows in export', () => {
  const w = world();
  writeSession(w, 's', [answer('s', 'a', 1)]);
  w.run(['sweep']);
  fs.writeFileSync(path.join(w.home, 'events.jsonl'), `${JSON.stringify({ schema_version: 1, event_id: 'live1', ts: at(1), agent: 'claude-code', source: 'statusline', kind: 'sample', session_id: 's', cost: { amount_usd: 1, delta_usd: 0.25, basis: 'provider_reported', currency: 'USD' } })}\n`);
  assert.equal(JSON.parse(w.run(['export']).stdout).length, 1);
  const report = cost(w, 's');
  assert.equal(report.status_line_usd, 0.25);
  assert.equal(report.usd, Number(((10 * 2 + 100 * 0.1 + 20 * 2.5 + 5 * 10) / 1e6).toFixed(9)));
});

test('a codex rollout is counted, its cached input apart, and linked to its parent thread', () => {
  const w = world();
  codexRollout(w, CODEX_A, [['resp_1', 5, 1000, 400, 50]]);
  codexRollout(w, CODEX_B, [['resp_2', 9, 100, 0, 5]], { parent: CODEX_A });
  w.run(['sweep']);
  const report = cost(w, CODEX_A);
  assert.equal(report.sessions, 2);
  assert.equal(report.tokens.input, 700);
  assert.equal(report.tokens.cache_read, 400);
  assert.equal(report.linked.session, 2);
});

test('a model without a price is named, never priced at zero', () => {
  const w = world();
  writeSession(w, 's', [answer('s', 'a', 1, { model: 'claude-mystery-9' })]);
  w.run(['sweep']);
  const report = cost(w, 's');
  assert.equal(report.usd, null);
  assert.equal(report.complete, false);
  assert.deepEqual(report.unknown, [{ reason: 'no_price', model: 'claude-mystery-9', count: 1 }]);
});

test('haiku 5.5 past 100k of prompt uses the higher tier', () => {
  const w = world();
  writeSession(w, 's', [answer('s', 'a', 1, { model: 'claude-haiku-5-5', input: 200000, read: 0, write: 0, output: 0 })]);
  w.run(['sweep']);
  assert.equal(cost(w, 's').usd, 0.1);
});

test('nothing measured is unknown, not zero', () => {
  const w = world();
  const report = cost(w, 'never');
  assert.equal(report.usd, null);
  assert.equal(report.tokens.input, null);
  assert.deepEqual(report.unknown, [{ reason: 'session_not_found', count: 1 }]);
  assert.equal(w.run(['import', '--session', 'never']).status, 1);
});

test('run passes the exit code, signal and output through and sets both variable names', () => {
  const w = world();
  const script = 'process.stdout.write(JSON.stringify([process.env.TOKENWATCH_LABELS, process.env.CC_TW_LABELS, process.argv.slice(1)])); process.exit(7)';
  const out = w.run(['run', '--label', 'lane=a', '--label=intent=14', '--', process.execPath, '-e', script, '--', '--help', '--label']);
  assert.equal(out.status, 7);
  const [mine, fallback, args] = JSON.parse(out.stdout);
  assert.equal(mine, '{"intent":"14","lane":"a"}');
  assert.equal(fallback, mine);
  assert.deepEqual(args, ['--help', '--label']);
  // Windows has no POSIX signals: a child there ends with an exit code only.
  if (process.platform !== 'win32') assert.equal(w.run(['run', '--', 'sh', '-c', 'kill -TERM $$']).signal, 'SIGTERM');
  // Off Windows a missing command is 127; on Windows it goes through cmd.exe (so its built-ins work), which answers 1.
  assert.equal(w.run(['run', '--', 'no-such-command-here']).status, process.platform === 'win32' ? 1 : 127);
  assert.equal(w.run(['run', '--label', 'lane=a']).status, 2);
});

test('a nested run adds to the outer labels and keeps the calling session as parent', () => {
  const w = world();
  const script = 'process.stdout.write(process.env.TOKENWATCH_LABELS + " " + process.env.CC_TW_PARENT_SESSION)';
  const out = w.run(['run', '--label', 'lane=in', '--', process.execPath, '-e', script], {
    extra: { TOKENWATCH_LABELS: '{"intent":"14","lane":"out"}', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'caller' }
  });
  assert.equal(out.stdout, '{"intent":"14","lane":"in"} caller');
});

function hook(w, event, session, extra = {}, payload = {}) {
  return w.run(['hook', 'claude', event], { input: JSON.stringify({ hook_event_name: event, session_id: session, cwd: w.root, ...payload }), extra });
}

test('labels and parent reach a session through its hooks, and filters are AND-ed', () => {
  const w = world();
  writeSession(w, 'kid', [answer('kid', 'a', 1)]);
  writeSession(w, 'other', [answer('other', 'b', 1)]);
  hook(w, 'SessionStart', 'kid', { TOKENWATCH_LABELS: '{"work_run":"r1","lane":"a"}', TOKENWATCH_PARENT_SESSION: 'boss' });
  hook(w, 'SessionStart', 'other', { CC_TW_LABELS: '{"lane":"a"}' });
  w.run(['sweep']);
  assert.equal(w.json(['cost', '--label', 'lane=a']).sessions, 2);
  const one = w.json(['cost', '--label', 'lane=a', '--label', 'work_run=r1']);
  assert.equal(one.sessions, 1);
  assert.equal(one.linked.label, 1);
  // The parent has no files of its own; what it started is still found.
  assert.equal(cost(w, 'boss').answers, 1);
  assert.equal(w.json(['tree', '--session', 'boss']).tree.total.answers, 1);
  assert.equal(w.run(['cost', '--label', 'Secret!=x']).status, 2);
});

test('labels are validated, TOKENWATCH_ wins over CC_TW_, and doctor counts both', () => {
  const w = world();
  writeSession(w, 's', [answer('s', 'a', 1)]);
  hook(w, 'SessionStart', 's', {
    TOKENWATCH_LABELS: '{"lane":"a","project":"/home/someone/x","No te":"hi","intent":"two words"}',
    CC_TW_LABELS: '{"lane":"b"}', TOKENWATCH_PARENT_SESSION: '../etc'
  });
  w.run(['sweep']);
  const report = cost(w, 's');
  assert.deepEqual(report.session_list[0].labels, { lane: 'a' });
  assert.equal(report.session_list[0].parent_session, null);
  assert.equal(report.unknown.find((u) => u.reason === 'labels_dropped').count, 4);
  const stored = filesUnder(path.join(w.home, 'accounting', 'notes')).map((f) => fs.readFileSync(f, 'utf8')).join('');
  assert.ok(!stored.includes('someone') && !stored.includes('two words') && !stored.includes('etc'));
  const check = w.json(['doctor']).checks.find((c) => c.id === 'accounting:labels');
  assert.match(check.detail, /4 inherited .* 1 session\(s\)/);
});

test('a session no hook saw is matched by time only inside one run window', () => {
  const w = world();
  const runs = path.join(w.home, 'accounting', 'runs');
  fs.mkdirSync(runs, { recursive: true });
  fs.writeFileSync(path.join(runs, 'r.json'), JSON.stringify({ run_id: 'r', labels: { lane: 'a' }, started: at(0), ended: at(20) }));
  codexRollout(w, CODEX_A, [['resp_1', 5, 10, 0, 5]]);
  writeSession(w, 'late', [answer('late', 'a', 40)]);
  w.run(['sweep']);
  const report = w.json(['cost', '--label', 'lane=a']);
  assert.equal(report.sessions, 1);
  assert.equal(report.linked['time-window'], 1);
  // Two runs that disagree overlap: nothing is matched.
  fs.writeFileSync(path.join(runs, 'q.json'), JSON.stringify({ run_id: 'q', labels: { lane: 'b' }, started: at(0), ended: at(20) }));
  assert.equal(w.json(['cost', '--label', 'lane=a']).sessions, 0);
  assert.equal(w.json(['cost', '--label', 'lane=b']).sessions, 0);
});

test('a hook never fails: broken store, broken config', () => {
  const w = world();
  fs.writeFileSync(path.join(w.home, 'accounting'), 'a file where the folder goes');
  const blocked = hook(w, 'SessionStart', 's');
  assert.deepEqual([blocked.status, blocked.stderr], [0, '']);
  fs.writeFileSync(w.configFile, '{ not json');
  const broken = hook(w, 'SessionEnd', 's');
  assert.deepEqual([broken.status, broken.stderr], [0, '']);
});

const settle = async (check) => {
  for (let i = 0; i < 100; i += 1) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
};
const records = (w) => { try { return fs.readdirSync(path.join(w.home, 'accounting', 'sessions')).length; } catch { return 0; } };
const swept = (w) => { try { return JSON.parse(fs.readFileSync(path.join(w.home, 'accounting', 'status.json'), 'utf8')).last_sweep; } catch { return undefined; } };

test('a session end imports its own session beside the agent', async () => {
  const w = autoOn(world());
  const file = writeSession(w, 's', [answer('s', 'a', 1)]);
  writeSession(w, 'other', [answer('other', 'b', 1)]);
  hook(w, 'SessionEnd', 's', {}, { transcript_path: file });
  assert.ok(await settle(() => records(w) === 1));
  assert.equal(cost(w, 's').answers, 1);
});

test('a session start sweeps only when installed, at most once an hour, and a clock jump does not stop it', async () => {
  const w = autoOn(world());
  writeSession(w, 's', [answer('s', 'a', 1)]);
  const stamp = path.join(w.home, 'accounting', 'sweep-started');
  hook(w, 'SessionStart', 'x');
  assert.equal(fs.existsSync(stamp), false);
  fs.writeFileSync(path.join(w.home, 'install-state.json'), JSON.stringify({ installs: { u: {} } }));
  hook(w, 'SessionStart', 'x');
  assert.ok(await settle(() => swept(w)));
  assert.equal(records(w), 1);
  const first = fs.readFileSync(stamp, 'utf8');
  hook(w, 'SessionStart', 'y');
  assert.equal(fs.readFileSync(stamp, 'utf8'), first);
  fs.writeFileSync(stamp, String(Date.now() + 10 * 86_400_000));
  const before = swept(w).started;
  hook(w, 'SessionStart', 'z');
  assert.ok(Number(fs.readFileSync(stamp, 'utf8')) < Date.now() + 1000);
  assert.ok(await settle(() => swept(w).started !== before));
});

test('by default the session hooks read no session file: no import at the end, no sweep at the start', async () => {
  const w = world();
  const file = writeSession(w, 's', [answer('s', 'a', 1)]);
  fs.writeFileSync(path.join(w.home, 'install-state.json'), JSON.stringify({ installs: { u: {} } }));
  hook(w, 'SessionEnd', 's', {}, { transcript_path: file });
  hook(w, 'SessionStart', 'x');
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(records(w), 0);
  assert.equal(swept(w), undefined);
  assert.equal(fs.existsSync(path.join(w.home, 'accounting', 'sweep-started')), false);
});

test('doctor shows the last sweep, the last error, what waits and the size', () => {
  const w = world();
  writeSession(w, 's', [answer('s', 'a', 1)]);
  const check = (id) => w.json(['doctor']).checks.find((c) => c.id === `accounting:${id}`);
  hook(w, 'SessionStart', 's');
  assert.match(check('pending').detail, /^1 session/);
  w.run(['sweep']);
  assert.match(check('pending').detail, /^0 session/);
  assert.match(check('sweep').detail, /1 sessions, 1 imported, 0 failed/);
  assert.equal(check('last-error').status, 'ok');
  assert.match(check('size').detail, /accounting store [\d.]+ MB in \d+ files/);
  fs.rmSync(path.join(w.home, 'accounting', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(w.home, 'accounting', 'sessions'), '');
  w.run(['sweep']);
  assert.equal(check('last-error').status, 'warn');
});

test('install writes the session hooks, repair updates an older install without doubling, uninstall removes them', () => {
  const w = world();
  const settingsFile = path.join(w.root, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, '{}\n');
  w.run(['install', '--agents', 'claude', '--scope', 'user']);
  const commands = (event) => (JSON.parse(fs.readFileSync(settingsFile, 'utf8')).hooks?.[event] ?? []).flatMap((e) => e.hooks.map((h) => h.command));
  assert.equal(commands('SessionStart').length, 1);
  assert.equal(commands('SessionEnd').length, 1);
  // An older install: another copy's command, and no SessionEnd hook.
  const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  settings.hooks.SessionStart[0].hooks[0].command = 'node "/old/tokenwatch.mjs" hook claude SessionStart';
  delete settings.hooks.SessionEnd;
  settings.hooks.SessionStart.push({ hooks: [{ type: 'command', command: 'echo mine' }] });
  fs.writeFileSync(settingsFile, JSON.stringify(settings));
  w.run(['install', '--agents', 'claude', '--scope', 'user', '--repair']);
  assert.equal(commands('SessionStart').filter((c) => /hook\W+claude/.test(c)).length, 1);
  assert.ok(!commands('SessionStart').some((c) => c.includes('/old/')));
  assert.ok(commands('SessionStart').includes('echo mine'));
  assert.equal(commands('SessionEnd').length, 1);
  w.run(['uninstall', '--scope', 'user']);
  assert.ok(![...commands('SessionStart'), ...commands('SessionEnd')].some((c) => c.includes('tokenwatch')));
});

test('speed: status on 100,000 rows, a hook, and an empty sweep of 2,000 sessions', () => {
  const w = world();
  const row = JSON.stringify({ schema_version: 1, event_id: 'x', ts: at(1), agent: 'claude-code', source: 'hook', kind: 'turn', session_id: 'old' });
  fs.writeFileSync(path.join(w.home, 'events.jsonl'), `${Array.from({ length: 100_000 }, (_, i) => row.replace('"x"', `"e${i}"`)).join('\n')}\n`);
  for (let i = 0; i < 2000; i += 1) writeSession(w, `s${i}`, [answer(`s${i}`, `a${i}`, 1)]);
  w.run(['sweep']);
  const median = (run) => Array.from({ length: 3 }, () => {
    const start = process.hrtime.bigint();
    run();
    return Number(process.hrtime.bigint() - start) / 1e6;
  }).sort((a, b) => a - b)[1];
  const times = {
    status: median(() => w.run(['status', '--agent', 'claude'])),
    hook: median(() => hook(w, 'SessionStart', 'h')),
    sweep: median(() => w.run(['sweep']))
  };
  console.log(`speed ms ${JSON.stringify(times)}`);
  assert.ok(times.status < 500, `status ${times.status}`);
  assert.ok(times.hook < 300, `hook ${times.hook}`);
  assert.ok(times.sweep < 2000, `sweep ${times.sweep}`);
});

test('the answer key is message id and request id together', () => {
  const w = world();
  const first = answer('s', 'a', 1);
  writeSession(w, 's', [first, first.replace('"req_a"', '"req_other"')]);
  w.run(['sweep']);
  assert.equal(cost(w, 's').answers, 2);
  assert.deepEqual(counted(cost(w, 's')), independentCount(filesUnder(path.join(w.claude, 'projects'))));
});

test('a grown session reads only its changed files and gives the record a fresh read gives', () => {
  const w = world();
  const main = [answer('s', 'a', 1), answer('s', 'shared', 2)];
  const file = writeSession(w, 's', main);
  const sub = writeSubagent(w, 's', 'one', [answer('s', 'b', 3, {}, { agentId: 'one' })]);
  // A whole-second time, so it can be put back exactly.
  const then = new Date(Date.UTC(2026, 11, 20));
  fs.utimesSync(sub, then, then);
  w.run(['import', '--session', file]);
  // The subagent file gets another answer while keeping its size and time: a
  // second import that opened it would count that one too.
  const stat = fs.statSync(sub);
  const before = fs.readFileSync(sub, 'utf8');
  fs.writeFileSync(sub, before.replaceAll('_b"', '_z"'));
  fs.utimesSync(sub, then, then);
  writeSubagent(w, 's', 'two', [answer('s', 'shared', 2, {}, { agentId: 'two' })]);
  w.run(['import', '--session', file]);
  const body = () => JSON.parse(fs.readFileSync(filesUnder(path.join(w.home, 'accounting', 'sessions'))[0], 'utf8').split('\n')[1]);
  const grown = body();
  assert.equal(Object.keys(grown.answers).length, 3);
  fs.writeFileSync(sub, before);
  fs.rmSync(path.join(w.home, 'accounting', 'sessions'), { recursive: true });
  w.run(['import', '--session', file]);
  assert.deepEqual(grown, body());
});

test('worktrees share their repository as project, with branch and worktree apart, also after removal', () => {
  const w = world();
  const repo = path.join(w.root, 'repo');
  const tree = path.join(w.root, 'lane');
  fs.mkdirSync(path.join(repo, '.git', 'worktrees', 'lane'), { recursive: true });
  fs.mkdirSync(tree);
  fs.writeFileSync(path.join(tree, '.git'), `gitdir: ${path.join(repo, '.git', 'worktrees', 'lane')}\n`);
  const line = (session, cwd, branch) => answer(session, session, 1, {}, { cwd, gitBranch: branch });
  writeSession(w, 'm', [line('m', repo, 'main')]);
  const file = writeSession(w, 'l', [line('l', tree, 'lane/x')]);
  w.run(['sweep']);
  const [l, m] = w.json(['cost', '--since', at(0)]).session_list;
  assert.equal(l.project_id, m.project_id);
  assert.deepEqual([l.branch, m.branch], ['lane/x', 'main']);
  assert.notEqual(l.worktree, m.worktree);
  fs.rmSync(tree, { recursive: true });
  fs.appendFileSync(file, `${line('l', tree, 'lane/x').replaceAll('_l"', '_l2"')}\n`);
  w.run(['sweep']);
  assert.equal(cost(w, 'l').session_list[0].project_id, m.project_id);
});

test('accounting never changes the ledger, and removing its folder undoes it', () => {
  const w = world();
  const ledger = path.join(w.home, 'events.jsonl');
  const old = `${JSON.stringify({ schema_version: 1, event_id: 'old', ts: at(1), agent: 'claude-code', source: 'hook', kind: 'turn', session_id: 's' })}\n`;
  fs.writeFileSync(ledger, old);
  writeSession(w, 's', [answer('s', 'a', 1)]);
  w.run(['sweep']);
  w.run(['cost', '--session', 's']);
  w.run(['export']);
  assert.equal(fs.readFileSync(ledger, 'utf8'), old);
  fs.rmSync(path.join(w.home, 'accounting'), { recursive: true });
  assert.equal(JSON.parse(w.run(['export']).stdout).length, 1);
});

const rows = (w) => JSON.parse(w.run(['export']).stdout);

test('a session running during the bulk import is deferred and named, and the others are imported', async () => {
  const w = world();
  writeSession(w, 'done', [answer('done', 'a', 1)]);
  const running = writeSession(w, 'open', [answer('open', 'b', 2)]);
  const { runImport } = await import('../src/import/run.mjs');
  const { loadConfig } = await import('../src/config.mjs');
  const { config } = loadConfig({ env: w.env });
  const result = await runImport(config, {
    agent: 'claude', env: w.env, acceptUnverified: true,
    afterRead: () => fs.appendFileSync(running, `${answer('open', 'c', 3)}\n`)
  });
  assert.deepEqual(result.record.sessions_deferred, ['open']);
  assert.equal(result.record.responses_written, 1);
  assert.equal(w.json(['sweep']).imported, 2);
  assert.equal(cost(w, 'open').answers, 2);
});

test('the sweep names a session it could not finish and imports the rest', () => {
  const w = world();
  writeSession(w, 'bad', [answer('bad', 'a', 1)]);
  writeSession(w, 'good', [answer('good', 'b', 1)]);
  const blocked = path.join(w.home, 'accounting', 'sessions');
  const { createHash } = process.getBuiltinModule('node:crypto');
  fs.mkdirSync(path.join(blocked, `claude-${createHash('sha256').update('bad').digest('hex').slice(0, 24)}.json`), { recursive: true });
  const out = w.run(['sweep', '--json']);
  const result = JSON.parse(out.stdout);
  assert.deepEqual([result.imported, result.failed, result.deferred], [1, 1, ['bad']]);
  assert.match(w.json(['doctor']).checks.find((c) => c.id === 'accounting:sweep').detail, /next sweep: bad/);
});

test('a half written answer the bulk import froze is replaced by the final figures', () => {
  const w = world();
  const file = writeSession(w, 's', [answer('s', 'a', 1, { output: 1 })]);
  w.run(['import', 'claude', '--since', '3650d', '--accept-unverified']);
  fs.appendFileSync(file, `${answer('s', 'a', 2, { output: 900 })}\n`);
  const ledger = fs.readFileSync(path.join(w.home, 'events.jsonl'), 'utf8');
  w.run(['sweep']);
  assert.equal(cost(w, 's').tokens.output, 900);
  const [row, ...more] = rows(w);
  assert.equal(more.length, 0);
  assert.equal(row.usage.output, 900);
  assert.equal(fs.readFileSync(path.join(w.home, 'events.jsonl'), 'utf8'), ledger);
});

test('an interactive session is counted in full: one list price total, each subagent under its own model', () => {
  const w = world();
  writeSession(w, 's', [answer('s', 'a', 1, { model: 'claude-opus-5-6' })]);
  writeSubagent(w, 's', 'h', [answer('s', 'b', 2, { model: 'claude-haiku-5-5' }, { agentId: 'h' })]);
  fs.writeFileSync(path.join(w.home, 'events.jsonl'), `${JSON.stringify({ schema_version: 1, event_id: 'live1', ts: at(1), agent: 'claude-code', source: 'statusline', kind: 'sample', session_id: 's', model: 'claude-opus-5-6', cost: { delta_usd: 7, basis: 'provider_reported', currency: 'USD' } })}\n`);
  w.run(['sweep']);
  const report = cost(w, 's');
  assert.deepEqual(report.models.map((m) => m.model), ['claude-haiku-5-5', 'claude-opus-5-6']);
  assert.equal(report.usd_basis, 'list_price');
  assert.ok(report.usd < 0.01);
  assert.equal(report.status_line_usd, 7);
  const { tree } = w.json(['tree', '--session', 's']);
  assert.deepEqual([tree.models, tree.children[0].models], [['claude-opus-5-6'], ['claude-haiku-5-5']]);
  assert.equal(rows(w).length, 1);
});

test('a price file without tiers takes them from the shipped list; a tier with no rate is marked', () => {
  const w = world();
  const own = path.join(w.root, 'own.json');
  fs.writeFileSync(own, JSON.stringify({ version: 'mine', models: [{ agent: 'claude-code', match: 'claude-haiku-5-5*', input_per_million: 0.1, output_per_million: 0.5 }] }));
  fs.writeFileSync(w.configFile, JSON.stringify({ projectSalt: SALT, pricingFile: own }));
  writeSession(w, 's', [answer('s', 'a', 1, { model: 'claude-haiku-5-5', input: 200000, read: 0, write: 0, output: 0 })]);
  codexRollout(w, CODEX_A, [['resp_1', 5, 300000, 0, 10]]);
  codexRollout(w, CODEX_B, [['resp_2', 5, 10, 0, 1]]);
  w.run(['sweep']);
  const report = cost(w, 's');
  assert.equal(report.usd, 0.1);
  assert.equal(report.price_version, 'mine+bundled-tiers:2026-12-22');
  fs.writeFileSync(w.configFile, JSON.stringify({ projectSalt: SALT }));
  codexRollout(w, CODEX_A, [['resp_1', 5, 300000, 0, 10]].map(([, ...rest]) => ['resp_3', ...rest]));
  fs.writeFileSync(path.join(w.codex, 'sessions', `rollout-2026-12-20T10-00-00-${CODEX_A}.jsonl`), fs.readFileSync(path.join(w.codex, 'sessions', `rollout-2026-12-20T10-00-00-${CODEX_A}.jsonl`), 'utf8').replace('gpt-6-astra', 'gpt-6.2-sol'));
  w.run(['sweep']);
  const low = cost(w, CODEX_A);
  assert.ok(low.unknown.some((u) => u.reason === 'priced_too_low' && u.model === 'gpt-6.2-sol'));
  assert.equal(low.complete, false);
});

test('codex figures say they are unverified', () => {
  const w = world();
  codexRollout(w, CODEX_A, [['resp_1', 5, 10, 0, 5]]);
  w.run(['sweep']);
  const report = cost(w, CODEX_A);
  assert.equal(report.session_list[0].verification, 'unverified');
  assert.ok(report.unknown.some((u) => u.reason === 'codex_unverified_no_live_tokens' && u.count === 1));
});

test('dated Sonnet 5 ids are priced, and a Fable id the list does not know stays unknown', () => {
  const w = world();
  writeSession(w, 'dated', [answer('dated', 'a', 1, { model: 'claude-sonnet-5-20261001', input: 1000000, read: 0, write: 0, output: 0 })]);
  writeSession(w, 'next', [answer('next', 'b', 1, { model: 'claude-fable-6' })]);
  writeSession(w, 'known', [answer('known', 'c', 1, { model: 'claude-fable-5-2', input: 1000000, read: 0, write: 0, output: 0 })]);
  w.run(['sweep']);
  assert.equal(cost(w, 'dated').usd, 2);
  assert.equal(cost(w, 'known').usd, 8);
  const next = cost(w, 'next');
  assert.equal(next.usd, null);
  assert.deepEqual(next.unknown, [{ reason: 'no_price', model: 'claude-fable-6', count: 1 }]);
});
