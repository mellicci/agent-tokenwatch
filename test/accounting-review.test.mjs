// Fix round 1: one test per finding of the core review and per surviving mutant.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { BIN, SALT, answer, at, codexRollout, filesUnder, writeSession, writeSubagent, world, autoOn } from './accounting-helpers.mjs';

const cost = (w, session) => w.json(['cost', '--session', session]);
const rows = (w) => JSON.parse(w.run(['export']).stdout);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const now = () => ({ timestamp: new Date().toISOString() });
const settle = async (check) => {
  for (let i = 0; i < 100; i += 1) {
    if (check()) return true;
    await sleep(100);
  }
  return false;
};
const records = (w) => { try { return fs.readdirSync(path.join(w.home, 'accounting', 'sessions')).length; } catch { return 0; } };
const hook = (w, event, session, extra = {}, payload = {}) => w.run(['hook', 'claude', event],
  { input: JSON.stringify({ hook_event_name: event, session_id: session, cwd: w.root, ...payload }), extra });
const config = (w, patch) => fs.writeFileSync(w.configFile, JSON.stringify({ projectSalt: SALT, ...patch }));
const statusRow = (session, ts, usd, basis = 'provider_reported', id = `${session}-${ts}-${basis}`) => JSON.stringify({
  schema_version: 1, event_id: id, ts, agent: 'claude-code', source: 'statusline', kind: 'sample', session_id: session,
  cost: { delta_usd: usd, basis, currency: 'USD' }
});
const ledger = (w, lines) => fs.writeFileSync(path.join(w.home, 'events.jsonl'), `${lines.join('\n')}\n`);
const day = (n) => new Date(Date.UTC(2026, 11, n, 12)).toISOString();

// The accounting opt-out is a privacy setting: with it, no hook reads a session file.
test('accounting.auto false: hooks note labels and start no import and no sweep', async () => {
  const w = world();
  config(w, { accounting: { auto: false } });
  const file = writeSession(w, 's', [answer('s', 'a', 1)]);
  fs.writeFileSync(path.join(w.home, 'install-state.json'), JSON.stringify({ installs: { u: {} } }));
  hook(w, 'SessionStart', 's');
  hook(w, 'SessionEnd', 's', {}, { transcript_path: file });
  await sleep(1500);
  assert.equal(records(w), 0);
  assert.equal(fs.existsSync(path.join(w.home, 'accounting', 'sweep-started')), false);
  assert.equal(filesUnder(path.join(w.home, 'accounting', 'notes')).length, 1);
});

const HOSTILE = [
  'CC_TOKENWATCH_HOME=/srv/stage node /opt/other/tokenwatch.mjs hook claude Stop',
  '/opt/mine/audit.sh tokenwatch hook claude Stop --then-notify',
  // Shaped like ours, but there before the first install.
  'node /opt/team/tokenwatch.mjs hook claude Stop'
];

test('F1: install, repair and uninstall keep every hook the user had, byte for byte', () => {
  const w = world();
  const file = path.join(w.root, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const before = `${JSON.stringify({ hooks: { Stop: HOSTILE.map((command) => ({ hooks: [{ type: 'command', command }] })) } }, null, 2)}\n`;
  fs.writeFileSync(file, before);
  w.run(['install', '--agents', 'claude', '--scope', 'user']);
  w.run(['uninstall', '--scope', 'user']);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  w.run(['install', '--agents', 'claude', '--scope', 'user']);
  // An entry goes missing, so the repair rewrites the hooks.
  const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete settings.hooks.SessionEnd;
  // Added after the install: a line of the user's, and another copy's hook.
  const later = 'CC_X=1 node /opt/later/tokenwatch.mjs hook claude Stop';
  const stale = 'node /opt/old/tokenwatch.mjs hook claude Stop';
  settings.hooks.Stop.push({ hooks: [later, stale].map((command) => ({ type: 'command', command })) });
  fs.writeFileSync(file, JSON.stringify(settings));
  w.run(['install', '--agents', 'claude', '--scope', 'user', '--repair']);
  const commands = () => Object.values(JSON.parse(fs.readFileSync(file, 'utf8')).hooks ?? {}).flat().flatMap((entry) => entry.hooks.map((h) => h.command));
  for (const command of [...HOSTILE, later]) assert.ok(commands().includes(command), command);
  assert.ok(!commands().includes(stale));
  w.run(['uninstall', '--scope', 'user']);
  assert.deepEqual(commands().sort(), [...HOSTILE, later].sort());
});

test('F2: the status line figure is cut to the window and says how many sessions it covers', () => {
  const w = world();
  writeSession(w, 'with', [answer('with', 'a', 1, {}, { timestamp: day(20) })]);
  writeSession(w, 'without', [answer('without', 'b', 1, {}, { timestamp: day(20) })]);
  ledger(w, [statusRow('with', day(1), 900), statusRow('with', day(20), 1), statusRow('without', day(20), 5, 'configured_estimate')]);
  w.run(['sweep']);
  const report = w.json(['cost', '--since', day(19)]);
  assert.equal(report.status_line_usd, 1);
  assert.deepEqual(report.status_line_coverage, { sessions: 1, of: 2 });
  assert.match(w.run(['cost', '--since', day(19)]).stdout, /covers 1 of 2 sessions/);
  assert.equal(w.json(['cost', '--until', day(2)]).sessions, 0);
  assert.equal(w.json(['cost', '--until', day(19)]).sessions, 0);
  assert.equal(w.json(['cost', '--since', day(21)]).sessions, 0);
});

test('F3: an answer a metered session holds is not counted again for its copy', () => {
  const w = world();
  const shared = ['a', 'b', 'c', 'd'];
  writeSession(w, 'orig', shared.map((id, i) => answer('orig', id, i + 1)));
  // The copy rewrites the session id, as real resumed files do.
  writeSession(w, 'fork', [...shared.map((id, i) => answer('fork', id, i + 1)), answer('fork', 'e', 9)]);
  ledger(w, [statusRow('orig', at(5), 80)]);
  w.run(['sweep']);
  assert.deepEqual(rows(w).filter((row) => row.source === 'import').map((row) => row.turn_id), ['msg_e']);
  // And a copy the bulk import had already written is left out of the reports.
  fs.rmSync(path.join(w.home, 'accounting'), { recursive: true });
  ledger(w, [statusRow('orig', at(5), 80)]);
  w.run(['import', 'claude', '--since', '3650d', '--accept-unverified']);
  assert.ok(rows(w).filter((row) => row.source === 'import').length > 1);
  w.run(['sweep']);
  assert.deepEqual(rows(w).filter((row) => row.source === 'import' && row.session_id !== 'orig').map((row) => row.turn_id), ['msg_e']);
});

test('F4: a session resumed under another label is split at that time, never moved', async () => {
  const w = world();
  const lines = [answer('s', 'early', 1)];
  const step = async (name, id, output) => {
    hook(w, 'SessionStart', 's', { TOKENWATCH_LABELS: JSON.stringify({ work_step: name }) }, { source: 'resume' });
    await sleep(20);
    lines.push(answer('s', id, 0, { output }, now()));
    await sleep(20);
    hook(w, 'SessionEnd', 's', { TOKENWATCH_LABELS: JSON.stringify({ work_step: name }) });
    await sleep(20);
  };
  await step('build', 'a', 1000);
  await step('fix', 'b', 5);
  writeSession(w, 's', lines);
  w.run(['sweep']);
  const of = (name) => w.json(['cost', '--label', `work_step=${name}`]);
  assert.deepEqual([of('build').sessions, of('build').tokens.output], [1, 1000]);
  assert.deepEqual([of('fix').sessions, of('fix').tokens.output], [1, 5]);
  const all = cost(w, 's');
  assert.equal(all.sessions, 1);
  assert.equal(all.answers, 3);
  assert.deepEqual(all.session_list.map((row) => [row.labels.work_step ?? null, row.answers, row.split]),
    [[null, 1, true], ['build', 1, true], ['fix', 1, true]]);
  const since = w.json(['cost', '--since', at(0)]).session_list;
  assert.deepEqual(since.filter((row) => row.how === 'label').map((row) => row.labels.work_step), ['build', 'fix']);
  assert.equal(w.json(['tree', '--session', 's']).tree.split, true);
});

test('F5: the owner of shared answers stays when the original grows past the copy', async () => {
  const w = world();
  const shared = ['a', 'b', 'c', 'd'].map((id, i) => [id, i + 1]);
  const lines = (session) => shared.map(([id, second]) => answer(session, id, second));
  writeSession(w, 'orig', lines('orig'));
  writeSession(w, 'zfork', [...lines('zfork'), answer('zfork', 'f', 9)]);
  w.run(['sweep']);
  await dated(w, { orig: 1000, zfork: 2000 });
  writeSession(w, 'orig', [...lines('orig'), answer('orig', 'g', 10), answer('orig', 'h', 11)]);
  w.run(['sweep']);
  assert.deepEqual([cost(w, 'orig').answers, cost(w, 'zfork').answers], [6, 1]);
});

test('F6: differing copies of an answer keep the fullest figures, however they were read', () => {
  const w = world();
  const file = writeSession(w, 's', [answer('s', 'a', 1, { output: 500 })]);
  const sub = [answer('s', 'a', 1, { output: 5 }, { agentId: 'x' })];
  writeSubagent(w, 's', 'x', sub);
  w.run(['import', '--session', file]);
  assert.equal(cost(w, 's').tokens.output, 500);
  writeSubagent(w, 's', 'x', [...sub, answer('s', 'b', 2, { output: 1 }, { agentId: 'x' })]);
  w.run(['import', '--session', file]);
  assert.equal(cost(w, 's').tokens.output, 501);
  fs.rmSync(path.join(w.home, 'accounting'), { recursive: true });
  w.run(['import', '--session', file]);
  assert.equal(cost(w, 's').tokens.output, 501);
  // The same between two sessions.
  writeSession(w, 't', [answer('t', 'a', 1, { output: 5 })]);
  w.run(['sweep']);
  assert.equal(w.json(['cost', '--since', at(0)]).tokens.output, 501);
});

test('F7: an interrupt from the terminal reaches the command once', { skip: process.platform === 'win32' }, async () => {
  const w = world();
  const seen = path.join(w.root, 'seen');
  const script = `let n = 0; process.on('SIGINT', () => { n += 1; }); require('node:fs').writeFileSync(${JSON.stringify(seen)}, 'ready');
    setTimeout(() => { process.stdout.write(String(n)); process.exit(0); }, 2500);`;
  const child = spawn(process.execPath, [BIN, 'run', '--', process.execPath, '-e', script], { env: w.env, cwd: w.root, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  assert.ok(await settle(() => fs.existsSync(seen)));
  assert.ok(child.pid > 1);
  process.kill(-child.pid, 'SIGINT');
  const code = await new Promise((resolve) => child.on('exit', resolve));
  assert.deepEqual([code, out], [0, '1']);
});

test('F8: run runs the command whatever is wrong with Tokenwatch', () => {
  const w = world();
  fs.writeFileSync(w.configFile, '{ not json');
  const out = w.run(['run', '--label', 'lane=a', '--', process.execPath, '-e', 'process.stdout.write(process.env.TOKENWATCH_LABELS); process.exit(3)']);
  assert.deepEqual([out.status, out.stdout], [3, '{"lane":"a"}']);
  assert.match(out.stderr, /config/);
});

test('F9: an oversized or malformed line is reported and the figure is not complete', () => {
  const w = world();
  writeSession(w, 'big', [answer('big', 'a', 1), answer('big', 'b', 2, {}, { padding: 'x'.repeat(5 * 1024 * 1024) })]);
  writeSession(w, 'torn', [answer('torn', 'c', 1), '{ torn']);
  w.run(['sweep']);
  const big = cost(w, 'big');
  assert.equal(big.complete, false);
  assert.equal(big.session_list[0].complete, false);
  assert.ok(big.unknown.some((u) => u.reason === 'oversized_lines' && u.count === 1));
  assert.equal(cost(w, 'torn').complete, false);
  const bare = JSON.parse(answer('bare', 'z', 1));
  delete bare.message.id;
  delete bare.requestId;
  writeSession(w, 'bare', [JSON.stringify(bare)]);
  w.run(['sweep']);
  assert.ok(cost(w, 'bare').unknown.some((u) => u.reason === 'unkeyed_responses'));
});

test('F10: analyze says where the split by model is', () => {
  const w = world();
  ledger(w, [statusRow('s', day(20), 1)]);
  assert.match(w.run(['analyze']).stdout, /tokenwatch cost.*tokenwatch tree/);
});

test('F11: at most two imports run at once, and the rest is left to the sweep', async () => {
  const w = autoOn(world());
  const file = writeSession(w, 's', [answer('s', 'a', 1)]);
  const slots = path.join(w.home, 'accounting', 'slots');
  fs.mkdirSync(slots, { recursive: true });
  for (const slot of ['0', '1']) fs.writeFileSync(path.join(slots, slot), String(process.pid));
  hook(w, 'SessionEnd', 's', {}, { transcript_path: file });
  await sleep(1500);
  assert.equal(records(w), 0);
  // A slot whose process is gone is taken over, and freed afterwards.
  fs.writeFileSync(path.join(slots, '1'), String(spawnSync(process.execPath, ['-e', '']).pid));
  hook(w, 'SessionEnd', 's', {}, { transcript_path: file });
  assert.ok(await settle(() => records(w) === 1 && !fs.existsSync(path.join(slots, '1'))));
  assert.ok(fs.existsSync(path.join(slots, '0')));
});

test('F12: a failed write leaves no temporary file behind', { skip: process.platform === 'win32' }, () => {
  const w = world();
  writeSession(w, 's', [answer('s', 'a', 1)]);
  spawnSync('sh', ['-c', 'trap "" XFSZ; ulimit -f 0; exec "$0" "$@"', process.execPath, BIN, 'sweep'], { env: w.env, cwd: w.root });
  assert.deepEqual(filesUnder(w.home).filter((f) => f.endsWith('.tmp')), []);
});

// Windows refuses a control character in a file name, so the name this test needs cannot exist there.
test('F13: a session id from a file name cannot write to the terminal, and absurd figures are not summed', { skip: process.platform === 'win32' }, () => {
  const w = world();
  writeSession(w, 'bad\u001b[31mname', [answer('x', 'a', 1)]);
  writeSession(w, 'huge', [answer('huge', 'b', 1, { output: 1e308 })]);
  w.run(['sweep']);
  const listed = w.json(['cost', '--since', at(0)]).session_list.map((row) => row.session_id);
  const shown = w.run(['cost', '--since', at(0)]).stdout + w.run(['cost', '--since', at(0), '--json']).stdout
    + listed.map((id) => w.run(['tree', '--session', id]).stdout).join('');
  assert.equal(listed.length, 1);
  assert.match(listed[0], /^unnamed-[0-9a-f]{16}$/);
  assert.ok(!shown.includes('\u001b') && !shown.includes('\\u001b'));
  assert.ok(!shown.includes('Infinity') && !shown.includes('e+'));
  const huge = cost(w, 'huge');
  assert.equal(huge.complete, false);
  assert.ok(huge.unknown.some((u) => u.reason === 'implausible_figures'));
});

test('a fast mode answer has no list price', () => {
  const w = world();
  const line = JSON.parse(answer('s', 'a', 1));
  line.message.usage.speed = 'fast';
  writeSession(w, 's', [JSON.stringify(line)]);
  w.run(['sweep']);
  assert.equal(cost(w, 's').usd, null);
  assert.equal(cost(w, 's').unknown[0].reason, 'speed_not_priced');
});

test('a cache write split by lifetime is charged once, and the rest at the plain rate', () => {
  const w = world();
  const line = (id, total) => {
    const row = JSON.parse(answer('s', id, 1, { input: 0, read: 0, write: total, output: 0 }));
    row.message.usage.cache_creation = { ephemeral_5m_input_tokens: 600000, ephemeral_1h_input_tokens: 400000 };
    return JSON.stringify(row);
  };
  writeSession(w, 's', [line('a', 1000000)]);
  w.run(['sweep']);
  // 0.6M at 2.5 and 0.4M at 4 per million.
  assert.equal(cost(w, 's').usd, 3.1);
});

test('the long prompt tier begins above its figure, not at it', () => {
  const w = world();
  const prompt = (session, input) => writeSession(w, session, [answer(session, session, 1, { model: 'claude-haiku-5-5', input, read: 0, write: 0, output: 0 })]);
  prompt('at', 100000);
  prompt('over', 100001);
  w.run(['sweep']);
  assert.equal(cost(w, 'at').usd, 0.01);
  assert.equal(cost(w, 'over').usd, 0.0500005);
});

test('a last line without figures takes its answer out', () => {
  const w = world();
  writeSession(w, 's', [answer('s', 'a', 1), answer('s', 'b', 2), answer('s', 'b', 3, { input: 0, read: 0, write: 0, output: 0 })]);
  w.run(['sweep']);
  assert.equal(cost(w, 's').answers, 1);
});

test('a session that grew while the sweep read it is named', async () => {
  const w = world();
  const file = writeSession(w, 's', [answer('s', 'a', 1)]);
  writeSession(w, 'still', [answer('still', 'b', 1)]);
  const { sweep } = await import('../src/import/session.mjs');
  const { loadConfig } = await import('../src/config.mjs');
  const loaded = loadConfig({ env: w.env }).config;
  const result = sweep(loaded, { env: w.env, afterUnit: (unit) => { if (unit.session_id === 's') fs.appendFileSync(file, `${answer('s', 'c', 2)}\n`); } });
  assert.deepEqual(result.deferred, ['s']);
});

test('analyze and export add no row for a copy, nor for a metered session', () => {
  const w = world();
  writeSession(w, 'writer', [answer('writer', 'a', 1)]);
  writeSession(w, 'copier', [answer('writer', 'a', 1), answer('copier', 'b', 2)]);
  writeSession(w, 'live', [answer('live', 'c', 3)]);
  ledger(w, [statusRow('live', at(3), 2)]);
  w.run(['sweep']);
  assert.deepEqual(rows(w).filter((row) => row.source === 'import').map((row) => [row.session_id, row.turn_id]),
    [['writer', 'msg_a'], ['copier', 'msg_b']]);
});

test('an estimate in the ledger is never shown as the status line figure', () => {
  const w = world();
  writeSession(w, 's', [answer('s', 'a', 1)]);
  ledger(w, [JSON.stringify({ ...JSON.parse(statusRow('s', at(1), 9, 'configured_estimate')), note: 'provider_reported' })]);
  w.run(['sweep']);
  assert.equal(cost(w, 's').status_line_usd, null);
});

test('a copy never rewrites the imported row of the session that wrote the answer', () => {
  const w = world();
  writeSession(w, 'writer', [answer('writer', 'a', 1, { output: 500 })]);
  w.run(['import', 'claude', '--since', '3650d', '--accept-unverified']);
  w.run(['sweep']);
  writeSession(w, 'copier', [answer('writer', 'a', 1, { output: 5 }), answer('copier', 'b', 2)]);
  w.run(['sweep']);
  const row = rows(w).find((item) => item.turn_id === 'msg_a');
  assert.deepEqual([row.session_id, row.usage.output], ['writer', 500]);
});

test('equally full copies in two subagent files keep the preferred agent line', () => {
  const w = world();
  writeSession(w, 's', [answer('s', 'main', 1)]);
  writeSubagent(w, 's', 'a', [answer('s', 'x', 9, {}, { agentId: 'a' })]);
  writeSubagent(w, 's', 'b', [answer('s', 'x', 2, {}, { agentId: 'b' })]);
  w.run(['sweep']);
  assert.ok(rows(w).some((row) => row.turn_id === 'msg_x' && row.ts === at(9)));
});

// Sets (or, with none, removes) the file dates the records keep: not every file
// system the tests run on has birth times.
async function dated(w, dates = {}) {
  const { loadConfig } = await import('../src/config.mjs');
  const { readRecord, readFileStates, readHeader, writeRecord, recordFiles } = await import('../src/accounting/store.mjs');
  const loaded = loadConfig({ env: w.env }).config;
  for (const file of recordFiles(loaded)) {
    const record = readRecord(file);
    const { sig, v, bytes, ...summary } = readHeader(file);
    record.born = dates[record.session_id];
    writeRecord(loaded, record, sig, readFileStates(file), summary);
  }
}

// Re-check round: a figure is complete only when nothing is known to be missing.
const reasons = (report) => report.unknown.map((item) => item.reason);
const grow = (w, session, id) => fs.appendFileSync(writeSession(w, session, [answer(session, session, 1)]), `${answer(session, id, 2)}\n`);

// chmod 0 does not make a file unreadable on Windows, so the unreadable session cannot be made there.
test('R1: a session that grew or failed since its import is named by every report', { skip: process.platform === 'win32' }, () => {
  const w = world();
  writeSession(w, 'still', [answer('still', 'a', 1)]);
  writeSession(w, 'grown', [answer('grown', 'b', 1)]);
  w.run(['sweep']);
  assert.equal(w.json(['cost', '--since', at(0)]).complete, true);
  grow(w, 'grown', 'c');
  const locked = writeSession(w, 'locked', [answer('locked', 'd', 1)]);
  fs.chmodSync(locked, 0);
  w.run(['sweep', '--since', '2030-01-01']);
  const since = w.json(['cost', '--since', at(0)]);
  assert.equal(since.complete, false);
  assert.ok(reasons(since).includes('session_files_changed') && reasons(since).includes('session_not_imported'));
  const one = cost(w, 'grown');
  assert.deepEqual([one.complete, one.session_list[0].complete, one.tokens.total > 0], [false, false, true]);
  assert.equal(cost(w, 'still').complete, true);
  const tree = w.json(['tree', '--session', 'grown']);
  assert.deepEqual([tree.complete, reasons(tree)], [false, ['session_files_changed']]);
  assert.equal(w.json(['analyze', '--since', '3650d']).accounting.complete, false);
  assert.match(w.run(['analyze', '--since', '3650d']).stdout, /session_files_changed: 1/);
  assert.match(w.run(['export']).stderr, /incomplete: .*session_files_changed x1/);
  fs.chmodSync(locked, 0o600);
});

test('R2 and R3: rejected and oversized lines and unverified figures read the same in cost and tree', () => {
  const w = world();
  const bare = JSON.parse(answer('r', 'x', 2));
  delete bare.timestamp;
  writeSession(w, 'r', [answer('r', 'a', 1), JSON.stringify(bare)]);
  writeSession(w, 'o', [answer('o', 'b', 1), answer('o', 'c', 2, {}, { padding: 'x'.repeat(5 * 1024 * 1024) })]);
  codexRollout(w, 'cx', [['r1', 2, 100, 40, 7]]);
  w.run(['sweep']);
  for (const session of ['r', 'o']) {
    const report = cost(w, session);
    const tree = w.json(['tree', '--session', session]);
    assert.deepEqual([report.complete, report.session_list[0].complete, tree.complete], [false, false, false]);
    assert.deepEqual(tree.unknown, report.unknown);
  }
  const codex = w.json(['cost', '--since', '2000-01-01']).session_list.find((row) => row.agent === 'codex-cli');
  assert.ok(reasons(w.json(['tree', '--session', codex.session_id])).includes('codex_unverified_no_live_tokens'));
});

test('R4 and R9: a broken accounting file stops nothing, is named, and a cut record is read again', () => {
  const w = world();
  writeSession(w, 's', [answer('s', 'a', 1)]);
  hook(w, 'SessionStart', 's', { TOKENWATCH_LABELS: '{"lane":"a"}' });
  w.run(['run', '--', process.execPath, '-e', '']);
  w.run(['sweep']);
  const store = path.join(w.home, 'accounting');
  const [record] = filesUnder(path.join(store, 'sessions'));
  const whole = fs.readFileSync(record, 'utf8');
  const [note] = filesUnder(path.join(store, 'notes'));
  const [run] = filesUnder(path.join(store, 'runs'));
  const broken = {
    [run]: ['', '"str"', '[1]'], [note]: ['null\n5\n', '{torn'], [path.join(store, 'status.json')]: ['"str"', ''],
    [record]: [whole.slice(0, whole.indexOf('\n') + 20), '', '{"v":1}\n{"agent":"claude","session_id":"s","answers":"no"}\n']
  };
  for (const [file, values] of Object.entries(broken)) {
    const before = fs.readFileSync(file, 'utf8');
    for (const value of values) {
      fs.writeFileSync(file, value);
      for (const args of [['cost', '--since', at(0), '--json'], ['tree', '--session', 's'], ['analyze'], ['export']]) {
        assert.equal(w.run(args).status, 0, `${args[0]} with ${path.basename(file)}`);
      }
      const report = w.json(['cost', '--since', at(0)]);
      assert.ok(reasons(report).some((reason) => reason.startsWith('unreadable_')), path.basename(file));
      if (file === record) assert.equal(report.complete, false);
    }
    fs.writeFileSync(file, before);
  }
  fs.writeFileSync(record, whole.slice(0, whole.indexOf('\n') + 20));
  assert.equal(w.run(['sweep']).status, 0);
  assert.equal(cost(w, 's').answers, 1);
});

test('R5: a forked session owns nothing of its origin, however the files are dated or grow', async () => {
  const w = world();
  const shared = (session) => ['a', 'b'].map((id, i) => answer(session, id, i + 1, {}, session === 'orig' ? {} : { forkedFrom: { sessionId: 'orig', messageUuid: 'u' } }));
  writeSession(w, 'afork', [...shared('afork'), answer('afork', 'c', 9)]);
  writeSession(w, 'orig', shared('orig'));
  w.run(['sweep']);
  // The fork's file dated the older one, and it sorts first by name.
  await dated(w, { afork: 1000, orig: 2000 });
  assert.deepEqual([cost(w, 'orig').answers, cost(w, 'afork').answers], [2, 1]);
  assert.equal(cost(w, 'afork').complete, true);
});

test('R5: without a parent link the older file owns, at any length', async () => {
  const w = world();
  writeSession(w, 'zz', [answer('zz', 'a', 1), answer('zz', 'b', 2), answer('zz', 'c', 3)]);
  writeSession(w, 'aa', [answer('aa', 'a', 1), answer('aa', 'd', 4)]);
  w.run(['sweep']);
  await dated(w, { zz: 1000, aa: 2000 });
  assert.deepEqual([cost(w, 'zz').answers, cost(w, 'aa').answers], [3, 1]);
});

test('R5: where neither is known, the shared answers are marked on both rows', async () => {
  const w = world();
  writeSession(w, 'one', [answer('one', 'a', 1), answer('one', 'b', 2)]);
  writeSession(w, 'two', [answer('two', 'a', 1), answer('two', 'c', 3)]);
  w.run(['sweep']);
  await dated(w);
  const all = w.json(['cost', '--since', at(0)]);
  assert.deepEqual([all.answers, all.complete, reasons(all)], [3, true, ['shared_between_sessions']]);
  assert.deepEqual(all.session_list.map((row) => [row.shared_answers, row.complete]), [[1, false], [1, false]]);
  for (const session of ['one', 'two']) assert.equal(cost(w, session).complete, false);
});

const settingsOf = (w) => path.join(w.root, '.claude', 'settings.json');
const commandsOf = (w) => Object.values(JSON.parse(fs.readFileSync(settingsOf(w), 'utf8')).hooks ?? {}).flat().flatMap((entry) => entry.hooks.map((h) => h.command));
const edit = (w, change) => {
  const settings = JSON.parse(fs.readFileSync(settingsOf(w), 'utf8'));
  change(settings);
  fs.writeFileSync(settingsOf(w), JSON.stringify(settings));
};
const add = (w, eventName, command) => edit(w, (settings) => { settings.hooks[eventName].push({ hooks: [{ type: 'command', command }] }); });
const install = (w, ...more) => w.run(['install', '--agents', 'claude', '--scope', 'user', ...more]);
const uninstall = (w) => w.run(['uninstall', '--scope', 'user']);

test('R6: one install at a time, and a lock whose owner is gone is taken over', async () => {
  const w = world();
  const { processStart } = await import('../src/install-lock.mjs');
  const lock = path.join(w.home, 'install.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, start: processStart(process.pid) }));
  for (const run of [() => install(w), () => uninstall(w)]) {
    const out = run();
    assert.notEqual(out.status, 0);
    assert.match(out.stderr, new RegExp(`process ${process.pid}\\) is running`));
  }
  assert.equal(fs.existsSync(settingsOf(w)), false);
  for (const holder of [{ pid: spawnSync(process.execPath, ['-e', '']).pid }, { pid: process.pid, start: '1' }]) {
    if (holder.start && process.platform !== 'linux' && process.platform !== 'darwin') continue;
    fs.writeFileSync(lock, JSON.stringify(holder));
    assert.equal(install(w, '--force').status, 0);
    assert.equal(fs.existsSync(lock), false);
  }
});

test('R6: installs started together leave nothing behind after uninstall', async () => {
  for (let round = 0; round < 4; round += 1) {
    const w = world();
    const start = () => new Promise((resolve) => spawn(process.execPath, [BIN, 'install', '--agents', 'claude', '--scope', 'user'], { env: w.env, cwd: w.root, stdio: 'ignore' }).on('exit', resolve));
    const codes = await Promise.all([start(), start(), start()]);
    assert.ok(codes.includes(0));
    uninstall(w);
    assert.equal(fs.existsSync(settingsOf(w)), false);
  }
});

test('R7: with a record from before, a repair leaves every command it cannot prove is its own', () => {
  const w = world();
  install(w);
  const state = path.join(w.home, 'install-state.json');
  const saved = JSON.parse(fs.readFileSync(state, 'utf8'));
  for (const record of Object.values(saved.installs)) { delete record.claude.priorHooks; delete record.claude.removedHooks; }
  fs.writeFileSync(state, JSON.stringify(saved));
  const mine = 'node /opt/other/tokenwatch.mjs hook claude Stop';
  add(w, 'Stop', mine);
  edit(w, (settings) => { delete settings.hooks.SessionEnd; });
  const out = install(w, '--repair');
  assert.match(out.stdout + out.stderr, /were left in/);
  assert.ok(commandsOf(w).includes(mine));
  uninstall(w);
  assert.deepEqual(commandsOf(w), [mine]);
});

test('a repair takes only a command for its own event, run by node', () => {
  const w = world();
  install(w);
  const kept = ['node /opt/x/tokenwatch.mjs hook claude SessionStart', '/usr/bin/nodemon /opt/x/tokenwatch.mjs hook claude Stop'];
  for (const command of kept) add(w, 'Stop', command);
  const stale = 'node /opt/old/tokenwatch.mjs hook claude Stop';
  add(w, 'Stop', stale);
  edit(w, (settings) => { delete settings.hooks.SessionEnd; });
  install(w, '--repair');
  for (const command of kept) assert.ok(commandsOf(w).includes(command), command);
  assert.ok(!commandsOf(w).includes(stale));
  // A forced reinstall after it, then uninstall: the old copy does not return.
  install(w, '--force');
  uninstall(w);
  assert.deepEqual(commandsOf(w).sort(), [...kept].sort());
});

test('R8, R10 and odd hooks: what is not Tokenwatch\'s stays, and nothing is quoted', () => {
  const w = world();
  fs.mkdirSync(path.dirname(settingsOf(w)), { recursive: true });
  fs.writeFileSync(settingsOf(w), JSON.stringify({ hooks: { Stop: [{ matcher: 'm', hooks: [] }] } }));
  install(w);
  edit(w, (settings) => { settings.model = 'x'; });
  uninstall(w);
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsOf(w), 'utf8')).hooks.Stop, [{ matcher: 'm', hooks: [] }]);
  for (const hooks of ['secretvalue', { Stop: [null] }, { Stop: 'secretvalue' }, { Stop: [{ hooks: [null] }] }]) {
    const odd = world();
    fs.mkdirSync(path.dirname(settingsOf(odd)), { recursive: true });
    const text = JSON.stringify({ hooks });
    fs.writeFileSync(settingsOf(odd), text);
    const out = install(odd);
    assert.match(out.stdout + out.stderr, /not in the shape Claude Code reads/);
    assert.doesNotMatch(out.stdout + out.stderr, /secretvalue|TypeError|Cannot read/);
    assert.equal(fs.readFileSync(settingsOf(odd), 'utf8'), text);
  }
  if (process.platform === 'win32') return;
  const linked = world();
  fs.mkdirSync(path.dirname(settingsOf(linked)), { recursive: true });
  const target = path.join(linked.root, 'dotfiles', 'settings.json');
  fs.symlinkSync(target, settingsOf(linked));
  assert.match(install(linked).stdout, /symbolic link/);
  uninstall(linked);
  assert.equal(fs.readlinkSync(settingsOf(linked)), target);
});

// Round 3: "still running" apart from "data missing", and what a look left open.
const fileOf = (w, session) => path.join(w.claude, 'projects', 'p', `${session}.jsonl`);
const extend = (w, session, id, second = 3) => fs.appendFileSync(fileOf(w, session), `${answer(session, id, second)}\n`);
const stale = (file) => { const then = new Date(Date.now() - 3600 * 1000); fs.utimesSync(file, then, then); };
const state = (report) => [report.complete, report.as_of_reading, reasons(report)];
const since = (w) => w.json(['cost', '--since', at(0)]);
const notRoot = { skip: process.getuid?.() === 0 || process.platform === 'win32' };

test('L1: a session that only grew is still running, in every report', () => {
  const w = world();
  writeSession(w, 's', [answer('s', 'a', 1)]);
  writeSession(w, 'still', [answer('still', 'b', 1)]);
  w.run(['sweep']);
  assert.deepEqual(state(since(w)), [true, false, []]);
  extend(w, 's', 'c');
  const report = since(w);
  assert.deepEqual(state(report), [false, true, ['session_still_running']]);
  assert.deepEqual(Object.fromEntries(report.session_list.map((row) => [row.session_id, [row.complete, row.as_of_reading]])),
    { s: [false, true], still: [true, false] });
  assert.match(w.run(['cost', '--since', at(0)]).stdout, /as of the reading: a session is still running/);
  assert.deepEqual(state(w.json(['tree', '--session', 's'])), [false, true, ['session_still_running']]);
  assert.match(w.run(['tree', '--session', 's']).stdout, /as of the reading/);
  const audit = JSON.parse(w.run(['analyze', '--since', '3650d', '--format', 'json']).stdout).accounting;
  assert.deepEqual([audit.complete, audit.as_of_reading], [false, true]);
  assert.match(w.run(['analyze', '--since', '3650d']).stdout, /as of the reading/);
  assert.match(w.run(['export']).stderr, /as of the reading: session_still_running x1/);
  // Nothing written for a while: it is no longer running, and data is missing.
  stale(fileOf(w, 's'));
  assert.deepEqual(state(since(w)), [false, false, ['session_files_changed']]);
  assert.match(w.run(['cost', '--since', at(0)]).stdout, /incomplete, see unknown/);
});

test('L1: a new session being written adds nothing, so nothing is "as of the reading" beside it', () => {
  const w = world();
  writeSession(w, 'new', [answer('new', 'a', 1)]);
  assert.deepEqual(state(since(w)), [false, false, ['session_running_not_imported']]);
  assert.deepEqual(reasons(cost(w, 'new')), ['session_running_not_imported']);
  assert.deepEqual(reasons(w.json(['tree', '--session', 'new'])), ['session_running_not_imported']);
  writeSession(w, 'old', [answer('old', 'b', 1)]);
  w.run(['import', '--session', 'old']);
  assert.deepEqual(state(since(w)), [false, false, ['session_running_not_imported']]);
  extend(w, 'old', 'c');
  assert.deepEqual(state(since(w)), [false, false, ['session_still_running', 'session_running_not_imported']]);
  assert.match(w.run(['export']).stderr, /incomplete: .*session_running_not_imported x1/);
  w.run(['import', '--session', 'old']);
  stale(fileOf(w, 'new'));
  assert.deepEqual(state(since(w)), [false, false, ['session_not_imported']]);
});

test('L1: a truncated, rewritten, removed or unreadable file is missing data, however recent', notRoot, () => {
  const long = (session) => Array.from({ length: 40 }, (_, i) => answer(session, `n${i}`, i + 1));
  const w = world();
  writeSubagent(w, 's', 'one', [answer('s', 'sub', 2)]);
  const file = writeSession(w, 's', long('s'));
  w.run(['sweep']);
  const whole = fs.readFileSync(file, 'utf8');
  const changed = [false, false, ['session_files_changed']];
  writeSubagent(w, 's', 'two', [answer('s', 'sub2', 3)]);
  assert.deepEqual(state(since(w)), [false, true, ['session_still_running']]);
  // Longer, but not the same beginning, or not the same end of what was read.
  for (const text of [`${answer('s', 'z', 1)}\n${whole}`, `${whole.slice(0, -200)}${'x'.repeat(200)}${whole.slice(-200)}`, whole.slice(0, 400)]) {
    fs.writeFileSync(file, text);
    assert.ok(reasons(since(w)).includes('session_files_changed'));
    assert.equal(since(w).as_of_reading, false);
  }
  fs.writeFileSync(file, `${whole}${answer('s', 'more', 50)}\n`);
  assert.equal(since(w).as_of_reading, true);
  fs.chmodSync(file, 0);
  assert.deepEqual(state(since(w)), changed);
  fs.chmodSync(file, 0o600);
  fs.rmSync(path.join(w.claude, 'projects', 'p', 's', 'subagents', 'agent-one.jsonl'));
  assert.deepEqual(state(since(w)), changed);
});

test('L1: a loss next to a running session is not "as of the reading"; a cut record is not running', () => {
  const w = world();
  writeSession(w, 'bad', [answer('bad', 'a', 1), '{torn']);
  writeSession(w, 's', [answer('s', 'b', 1)]);
  w.run(['sweep']);
  extend(w, 's', 'c');
  assert.deepEqual(state(since(w)), [false, false, ['session_still_running', 'malformed_lines']]);
  assert.deepEqual(state(cost(w, 's')), [false, true, ['session_still_running']]);
  // The header still matches the files; the body does not.
  const other = world();
  writeSession(other, 'cut', [answer('cut', 'a', 1)]);
  other.run(['sweep']);
  const [cut] = filesUnder(path.join(other.home, 'accounting', 'sessions'));
  const text = fs.readFileSync(cut, 'utf8');
  fs.writeFileSync(cut, text.slice(0, text.indexOf('\n') + 20));
  assert.deepEqual(reasons(since(other)).filter((reason) => reason.startsWith('session_')), ['session_not_imported']);
});

test('L2: a period is not touched by a session that started after it', () => {
  const w = world();
  writeSession(w, 'early', [answer('early', 'a', 1, {}, { timestamp: day(1) })]);
  writeSession(w, 'late', [answer('late', 'b', 1, {}, { timestamp: day(20) })]);
  w.run(['sweep']);
  fs.appendFileSync(fileOf(w, 'late'), `${answer('late', 'c', 2, {}, { timestamp: day(21) })}\n`);
  for (const age of [() => {}, () => stale(fileOf(w, 'late'))]) {
    age();
    assert.deepEqual(state(w.json(['cost', '--since', day(0), '--until', day(2)])), [true, false, []]);
    assert.equal(w.json(['cost', '--since', day(0), '--until', day(22)]).complete, false);
  }
});

test('L4: a transcript folder that cannot be listed is named, also before the first import', notRoot, () => {
  for (const folder of [['p'], ['p', 's', 'subagents']]) {
    const w = world();
    writeSubagent(w, 's', 'one', [answer('s', 'sub', 2)]);
    writeSession(w, 's', [answer('s', 'a', 1)]);
    const locked = path.join(w.claude, 'projects', ...folder);
    fs.chmodSync(locked, 0);
    try {
      assert.ok(reasons(since(w)).includes('unreadable_session_folder'), 'before any import');
      assert.equal(w.json(['sweep']).unlisted, 1);
      const report = since(w);
      assert.deepEqual([report.complete, report.as_of_reading, reasons(report).includes('unreadable_session_folder')], [false, false, true]);
      assert.match(w.run(['doctor']).stdout, /1 transcript folder\(s\) could not be listed/);
    } finally {
      fs.chmodSync(locked, 0o700);
    }
  }
});

test('L5: a broken note line concerns its own session, and doctor names the file', () => {
  const w = world();
  for (const session of ['a', 'b']) {
    writeSession(w, session, [answer(session, session, 1)]);
    hook(w, 'SessionStart', session, { TOKENWATCH_LABELS: '{"lane":"x"}' });
  }
  w.run(['sweep']);
  const notes = path.join(w.home, 'accounting', 'notes');
  const name = `${path.basename(filesUnder(path.join(w.home, 'accounting', 'sessions')).find((f) => fs.readFileSync(f, 'utf8').includes('"session_id":"a"')), '.json')}.jsonl`;
  const note = path.join(notes, name);
  fs.appendFileSync(note, '{torn');
  assert.equal(cost(w, 'b').complete, true);
  assert.deepEqual(state(cost(w, 'a')), [false, false, ['unreadable_accounting_file']]);
  assert.equal(since(w).complete, false);
  assert.match(w.run(['doctor']).stdout, new RegExp(`notes/${name}`));
  // No line left to say whose it is by label: a question by label says so.
  fs.writeFileSync(note, '{torn');
  assert.equal(w.json(['cost', '--label', 'lane=x']).complete, false);
  assert.equal(cost(w, 'b').complete, true);
});

test('L5: a broken run file is named and spoils no other figure', () => {
  const w = world();
  writeSession(w, 's', [answer('s', 'a', 1)]);
  w.run(['run', '--label', 'lane=a', '--', process.execPath, '-e', '']);
  w.run(['sweep']);
  const [run] = filesUnder(path.join(w.home, 'accounting', 'runs'));
  fs.writeFileSync(run, '{torn');
  assert.deepEqual(state(since(w)), [true, false, ['unreadable_run_file']]);
  assert.deepEqual(state(cost(w, 's')), [true, false, ['unreadable_run_file']]);
  assert.match(w.run(['doctor']).stdout, new RegExp(`runs/${path.basename(run)}`));
  // It may have been the run of a session written before it and never imported.
  stale(writeSession(w, 'unseen', [answer('unseen', 'b', 2)]));
  assert.ok(reasons(w.json(['cost', '--label', 'lane=a'])).includes('session_not_imported'));
});

test('a never imported session written inside a run\'s window belongs to a question by its labels', () => {
  const w = world();
  const script = `require('fs').writeFileSync(${JSON.stringify(fileOf(w, 'inside'))}, ${JSON.stringify(`${answer('inside', 'a', 1)}\n`)})`;
  w.run(['run', '--label', 'lane=a', '--', process.execPath, '-e', script]);
  const report = w.json(['cost', '--label', 'lane=a']);
  assert.deepEqual([report.complete, reasons(report)], [false, ['session_running_not_imported']]);
  assert.ok(!reasons(w.json(['cost', '--label', 'lane=b'])).includes('session_running_not_imported'));
});

test('L6: a file name that is an address is neither stored nor printed', () => {
  const w = world();
  writeSubagent(w, 'bob@example.com', 'eve@example.com', [answer('s', 'sub', 2)]);
  writeSession(w, 'bob@example.com', [answer('s', 'a', 1)]);
  w.run(['sweep']);
  const stored = filesUnder(path.join(w.home, 'accounting')).map((f) => `${f}\n${fs.readFileSync(f, 'utf8')}`).join('\n');
  const printed = [['cost', '--since', at(0)], ['cost', '--since', at(0), '--json'], ['export'], ['doctor']].map((args) => w.run(args).stdout).join('');
  const [row] = since(w).session_list;
  assert.match(row.session_id, /^unnamed-[0-9a-f]{16}$/);
  const tree = w.run(['tree', '--session', row.session_id]).stdout;
  assert.doesNotMatch(stored + printed + tree, /example\.com|agent-eve|subagents/);
});

test('copied files without a fork mark: whichever is dated older owns, and the total is the same', async () => {
  const w = world();
  const shared = (session) => ['a', 'b'].map((id, i) => answer(session, id, i + 1));
  writeSession(w, 'x', shared('x'));
  writeSession(w, 'y', [...shared('y'), answer('y', 'c', 9)]);
  w.run(['sweep']);
  const seen = [];
  for (const dates of [{ x: 1000, y: 2000 }, { x: 2000, y: 1000 }]) {
    await dated(w, dates);
    const report = since(w);
    seen.push([report.answers, report.usd, cost(w, 'x').answers]);
  }
  assert.deepEqual([seen[0][0], seen[0][1]], [seen[1][0], seen[1][1]]);
  assert.equal(seen[0][0], 3);
  assert.notEqual(seen[0][2], seen[1][2]);
});

test('a dead lock that another process took while it was moved aside is put back', async () => {
  const w = world();
  const { processStart, withInstallLock } = await import('../src/install-lock.mjs');
  const lock = path.join(w.home, 'install.lock');
  const live = JSON.stringify({ pid: process.pid, start: processStart(process.pid) });
  fs.writeFileSync(lock, JSON.stringify({ pid: spawnSync(process.execPath, ['-e', '']).pid }));
  const rename = fs.renameSync;
  // Between the look at the dead lock and the move, another one takes it.
  fs.renameSync = (from, to) => {
    if (from === lock) fs.writeFileSync(lock, live);
    fs.renameSync = rename;
    return rename(from, to);
  };
  let worked = false;
  try {
    assert.throws(() => withInstallLock({ installStateFile: path.join(w.home, 'install-state.json') }, () => { worked = true; }), /is running/);
  } finally {
    fs.renameSync = rename;
  }
  assert.equal(worked, false);
  assert.equal(fs.readFileSync(lock, 'utf8'), live);
});

test('K1: a new session whose import fails is not running', notRoot, () => {
  const w = world();
  writeSession(w, 'old', [answer('old', 'a', 1)]);
  w.run(['sweep']);
  const store = path.join(w.home, 'accounting', 'sessions');
  writeSession(w, 'new', [answer('new', 'b', 1)]);
  extend(w, 'old', 'c');
  fs.chmodSync(store, 0o500);
  try {
    assert.equal(w.run(['sweep']).status, 1);
    assert.deepEqual(state(since(w)), [false, false, ['session_not_imported', 'session_files_changed']]);
  } finally {
    fs.chmodSync(store, 0o700);
  }
  w.run(['sweep']);
  assert.deepEqual(state(since(w)), [true, false, []]);
  // Imported again, it is a running session like any other.
  extend(w, 'old', 'd');
  assert.deepEqual(state(since(w)), [false, true, ['session_still_running']]);
});

test('K2: a row whose folder cannot be listed is not complete; another project\'s folder does not touch a named session', notRoot, () => {
  for (const folder of [['p', 's', 'subagents'], ['p', 's'], ['p']]) {
    const w = world();
    writeSubagent(w, 's', 'one', [answer('s', 'sub', 2)]);
    writeSession(w, 's', [answer('s', 'a', 1)]);
    const other = path.join(w.claude, 'projects', 'q');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 't.jsonl'), `${answer('t', 'b', 1)}\n`);
    w.run(['sweep']);
    const locked = path.join(w.claude, 'projects', ...folder);
    fs.chmodSync(locked, 0);
    try {
      const rows = Object.fromEntries(since(w).session_list.map((row) => [row.session_id, row]));
      assert.deepEqual([rows.s.complete, rows.s.as_of_reading, rows.s.unknown.map((item) => item.reason)], [false, false, ['unreadable_session_folder']]);
      assert.deepEqual([rows.t.complete, rows.t.unknown], [true, undefined]);
      assert.deepEqual(state(cost(w, 't')), [true, false, []]);
      assert.equal(w.json(['tree', '--session', 't']).complete, true);
      assert.ok(reasons(cost(w, 's')).includes('unreadable_session_folder'));
    } finally {
      fs.chmodSync(locked, 0o700);
    }
  }
});

test('K3: a half-written last line of a file being written is not a broken line; once quiet it is', () => {
  const w = world();
  const file = writeSession(w, 's', [answer('s', 'a', 1)], { tail: answer('s', 'b', 2).slice(0, 40) });
  w.run(['sweep']);
  assert.deepEqual(state(since(w)), [false, true, ['session_still_running']]);
  fs.appendFileSync(file, `${answer('s', 'b', 2).slice(40)}\n`);
  assert.deepEqual(state(since(w)), [false, true, ['session_still_running']]);
  w.run(['sweep']);
  assert.deepEqual([state(since(w)), since(w).answers], [[true, false, []], 2]);
  // Cut for good: quiet, it counts as missing, and the next import says why.
  fs.appendFileSync(file, '{"cut');
  w.run(['sweep']);
  stale(file);
  w.run(['import', '--session', 's']);
  assert.deepEqual(state(since(w)), [false, false, ['malformed_lines']]);
});

test('K3: a half-written line that stays is found once its file is quiet', async () => {
  const w = world();
  writeSession(w, 's', [answer('s', 'a', 1)], { tail: '{"cut' });
  w.run(['sweep']);
  const { loadConfig } = await import('../src/config.mjs');
  const { discoverSessions, needsImport, RUNNING_MS } = await import('../src/import/discover.mjs');
  const loaded = loadConfig({ env: w.env }).config;
  const [unit] = discoverSessions(loaded, { env: w.env });
  assert.equal(needsImport(loaded, unit), false);
  assert.equal(needsImport(loaded, { ...unit, mtimeMs: unit.mtimeMs - RUNNING_MS - 1000 }), true);
});

test('K3: a file that only went quiet is read again, not taken from the last reading', async () => {
  const w = world();
  const file = writeSession(w, 's', [answer('s', 'a', 1)], { tail: '{"cut' });
  w.run(['sweep']);
  // As if 15 minutes had passed: the same file, and the record's note of it dated alike.
  stale(file);
  const { loadConfig } = await import('../src/config.mjs');
  const { readFileStates, readHeader, readRecord, recordFiles, writeRecord } = await import('../src/accounting/store.mjs');
  const loaded = loadConfig({ env: w.env }).config;
  const [record] = recordFiles(loaded);
  const { sig, v, bytes, ...summary } = readHeader(record);
  const states = readFileStates(record);
  const { size, mtimeMs } = fs.statSync(file);
  for (const value of Object.values(states)) value[0] = `${size}|${mtimeMs}`;
  writeRecord(loaded, readRecord(record), sig, states, summary);
  assert.equal(w.json(['sweep']).imported, 1);
  assert.deepEqual(state(since(w)), [false, false, ['malformed_lines']]);
});

test('K4: a running session next to an unpriced model is not "as of the reading"', () => {
  const w = world();
  writeSession(w, 's', [answer('s', 'a', 1)]);
  writeSession(w, 'u', [answer('u', 'b', 1, { model: 'nobody-knows-this-9' })]);
  w.run(['sweep']);
  extend(w, 's', 'c');
  const report = since(w);
  assert.deepEqual([report.complete, report.as_of_reading], [false, false]);
  assert.ok(reasons(report).includes('session_still_running'));
  assert.equal(cost(w, 's').as_of_reading, true);
});
