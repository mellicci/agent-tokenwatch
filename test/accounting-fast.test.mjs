// Round 5: a question about a session or labels reads only its own sessions,
// and gives what reading the whole store gives.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { answer, at, codexRollout, filesUnder, writeSession, writeSubagent, world } from './accounting-helpers.mjs';

const notRoot = { skip: process.getuid?.() === 0 || process.platform === 'win32' };
const CODEX = (n) => `0199a0b0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const appendNote = async (w, session, row) => {
  const { loadConfig } = await import('../src/config.mjs');
  const { noteFile } = await import('../src/accounting/paths.mjs');
  const file = noteFile(loadConfig({ env: w.env }).config, 'claude', session);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // As an older copy writes it: the line, and no marker.
  fs.appendFileSync(file, `${JSON.stringify({ agent: 'claude', session_id: session, ts: at(0), event: 'start', ...row })}\n`);
};
const writeRun = (w, id, labels, from, to, extra = {}) => {
  const dir = path.join(w.home, 'accounting', 'runs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ run_id: id, labels, started: at(from), ended: at(to), ...extra }));
};
const statusRow = (session, usd) => JSON.stringify({ schema_version: 1, event_id: `e-${session}`, ts: at(5), agent: 'claude-code', source: 'statusline', kind: 'sample', session_id: session, cost: { delta_usd: usd, basis: 'provider_reported', currency: 'USD' } });

const RUNS = ['r1', 'r1.sub', 'r2', 'r3'];
const LANES = ['a', 'b'];

// A store with every way a session is linked and every way two share answers.
async function madeUp(seed) {
  const w = world();
  let state = seed;
  const random = (n) => { state = (state * 48271) % 2147483647; return state % n; };
  const sessions = [];
  const pick = () => sessions[random(sessions.length)];
  writeRun(w, 'w1', { work_run: 'r2' }, 100, 200);
  writeRun(w, 'w2', { work_run: 'r3', lane: 'b' }, 300, 400, { parent_session: 's001' });
  const lines = new Map();
  for (let i = 0; i < 48; i += 1) {
    const id = `s${String(i).padStart(3, '0')}`;
    const second = i * 9 + 2;
    const own = Array.from({ length: 1 + random(4) }, (_, k) => answer(id, `${id}-${k}`, second + k, { output: 1 + random(900) }));
    const kind = i < 4 ? 0 : random(8);
    let all = own;
    if (kind === 1) {
      // A fork: the other's lines, marked with where they came from.
      const source = pick();
      all = [...lines.get(source).map((line) => JSON.stringify({ ...JSON.parse(line), sessionId: id, forkedFrom: { sessionId: source, messageUuid: 'u' } })), ...own];
    } else if (kind === 2) {
      // A resume copy: the other's lines under their own session id.
      all = [...lines.get(pick()), ...own];
    } else if (kind === 3) {
      // Copied with nothing to say so: only the same beginning.
      all = [...lines.get(pick()).map((line) => JSON.stringify({ ...JSON.parse(line), sessionId: id })), ...own];
    }
    lines.set(id, all);
    writeSession(w, id, all);
    if (random(6) === 0) writeSubagent(w, id, `ag${i}`, [answer(id, `${id}-sub`, second + 5)]);
    const labels = random(3) ? undefined : { work_run: RUNS[random(RUNS.length)], ...(random(2) ? { lane: LANES[random(2)] } : {}) };
    const parent = sessions.length && random(3) === 0 ? pick() : undefined;
    if (labels || parent || random(4) === 0) {
      await appendNote(w, id, { ...(labels ? { labels } : {}), ...(parent ? { parent_session: parent } : {}) });
      if (random(5) === 0) await appendNote(w, id, { ts: at(second + 2), event: 'start', resumed: true, labels: { work_run: RUNS[random(RUNS.length)] } });
    }
    sessions.push(id);
  }
  for (let i = 0; i < 6; i += 1) codexRollout(w, CODEX(i), [[`x${i}`, i * 70 + 3, 100, 10, 7 + i]], i === 5 ? { parent: CODEX(0) } : {});
  fs.writeFileSync(path.join(w.home, 'events.jsonl'), `${[statusRow('s001', 2), statusRow('s007', 1)].join('\n')}\n`);
  return { w, sessions };
}

async function compare(w, queries) {
  const { loadConfig } = await import('../src/config.mjs');
  const { costReport } = await import('../src/accounting/report.mjs');
  const config = loadConfig({ env: w.env }).config;
  let answers = 0;
  for (const query of queries) {
    const fast = await costReport(config, { ...query, env: w.env });
    const full = await costReport(config, { ...query, env: w.env, full: true });
    assert.deepEqual(fast, full, JSON.stringify(query));
    answers += fast.answers;
  }
  return answers;
}

const queriesOf = (sessions) => [
  ...sessions.map((session) => ({ session })),
  ...[...Array(6).keys()].map((i) => ({ session: CODEX(i) })),
  ...RUNS.map((run) => ({ labels: { work_run: run } })),
  ...LANES.map((lane) => ({ labels: { lane } })),
  ...RUNS.flatMap((run) => LANES.map((lane) => ({ labels: { work_run: run, lane } }))),
  { labels: { work_run: 'r1' }, since: at(50), until: at(300) },
  { labels: { work_run: 'none' } },
  { session: 'nobody' }
];

test('every session and label: the fast reading equals the reading of the whole store', async () => {
  for (const seed of [3, 11, 29]) {
    const { w, sessions } = await madeUp(seed);
    w.run(['sweep']);
    assert.ok(await compare(w, queriesOf(sessions)) > 100);
  }
});

test('what an older copy wrote, grown files, new sessions and a deleted index are all folded in', async () => {
  const { w, sessions } = await madeUp(5);
  w.run(['sweep']);
  const queries = queriesOf(sessions);
  await compare(w, queries);
  await appendNote(w, 's002', { ts: at(1), labels: { work_run: 'late', lane: 'a' } });
  await appendNote(w, 's040', { ts: at(1), parent_session: 's002' });
  const late = w.json(['cost', '--label', 'work_run=late']);
  assert.ok(late.session_list.some((row) => row.session_id === 's002'));
  await compare(w, [...queries, { labels: { work_run: 'late' } }, { session: 's002' }]);
  // Grown, new and never imported, and a session no hook saw inside a run.
  fs.appendFileSync(path.join(w.claude, 'projects', 'p', 's002.jsonl'), `${answer('s002', 'more', 3)}\n`);
  writeSession(w, 'fresh', [answer('fresh', 'f', 350)]);
  await appendNote(w, 'fresh2', { labels: { work_run: 'r1' } });
  writeSession(w, 'fresh2', [answer('fresh2', 'g', 4)]);
  await compare(w, [...queries, { labels: { work_run: 'late' } }, { session: 'fresh' }, { session: 'fresh2' }]);
  fs.rmSync(path.join(w.home, 'accounting', 'index'), { recursive: true });
  await compare(w, queries);
});

test('a question about one session reads no other record', notRoot, async () => {
  const w = world();
  writeSession(w, 'mine', [answer('mine', 'a', 1)]);
  writeSession(w, 'other', [answer('other', 'b', 2)]);
  w.run(['sweep']);
  // Another session's record, marked already, then closed to reading: not this
  // question's.
  const other = filesUnder(path.join(w.home, 'accounting', 'sessions')).find((file) => fs.readFileSync(file, 'utf8').includes('"session_id":"other"'));
  fs.chmodSync(other, 0);
  const report = w.json(['cost', '--session', 'mine']);
  assert.deepEqual([report.complete, report.unknown], [true, []]);
  assert.equal(w.json(['cost', '--since', at(0)]).complete, false);
  fs.chmodSync(other, 0o600);
});

test('D1: a child labelled for run B under a session of run A counts in B only; a label covers runs started inside it', async () => {
  const w = world();
  writeSession(w, 'a', [answer('a', 'a', 1)]);
  writeSession(w, 'b', [answer('b', 'b', 2)]);
  writeSession(w, 'plain', [answer('plain', 'c', 3)]);
  writeSession(w, 'grand', [answer('grand', 'd', 4)]);
  writeSession(w, 'nested', [answer('nested', 'e', 5)]);
  await appendNote(w, 'a', { labels: { work_run: 'A' } });
  await appendNote(w, 'b', { labels: { work_run: 'B' }, parent_session: 'a' });
  await appendNote(w, 'plain', { parent_session: 'a' });
  await appendNote(w, 'grand', { parent_session: 'plain' });
  await appendNote(w, 'nested', { labels: { work_run: 'A.1' } });
  w.run(['sweep']);
  const listed = (run) => w.json(['cost', '--label', `work_run=${run}`]).session_list.map((row) => row.session_id);
  assert.deepEqual(listed('A'), ['a', 'grand', 'nested', 'plain']);
  assert.deepEqual(listed('B'), ['b']);
  assert.deepEqual(listed('A.1'), ['nested']);
});

test('a child that started before its parent took the label is not the label\'s', async () => {
  const w = world();
  writeSession(w, 'p', [answer('p', 'a', 1), answer('p', 'b', 20)]);
  writeSession(w, 'early', [answer('early', 'c', 2)]);
  writeSession(w, 'late', [answer('late', 'd', 30)]);
  await appendNote(w, 'p', { ts: at(0) });
  await appendNote(w, 'p', { ts: at(10), resumed: true, labels: { work_run: 'A' } });
  await appendNote(w, 'early', { parent_session: 'p' });
  await appendNote(w, 'late', { parent_session: 'p' });
  w.run(['sweep']);
  const listed = w.json(['cost', '--label', 'work_run=A']).session_list.map((row) => row.session_id);
  assert.deepEqual(listed, ['late', 'p']);
});

test('a session with history only in imported ledger rows is answered from the whole store', async () => {
  const w = world();
  writeSession(w, 's', [answer('s', 'a', 1)]);
  w.run(['sweep']);
  fs.writeFileSync(path.join(w.home, 'events.jsonl'), `${JSON.stringify({ schema_version: 1, event_id: 'i1', ts: at(2), agent: 'claude-code', source: 'import', kind: 'turn', session_id: 'gone', turn_id: 'msg_z', usage: { input_fresh: 7, output: 3 } })}\n`);
  const report = w.json(['cost', '--session', 'gone']);
  assert.deepEqual([report.answers, report.session_list[0].source], [1, 'ledger_import']);
  assert.equal(w.json(['cost', '--session', 's']).answers, 1);
});

const swept = (w, ...args) => w.json(['sweep', ...args]);
const stored = (w) => { try { return fs.readdirSync(path.join(w.home, 'accounting', 'sessions')).length; } catch { return 0; } };
const inFolder = (session, id, second, cwd) => answer(session, id, second, {}, { cwd });

test('D4: a scoped sweep imports what the run can own and only lists the rest', async () => {
  const w = world();
  writeSession(w, 'folder', [inFolder('folder', 'a', 1, '/work/space/inner')]);
  writeSession(w, 'sibling', [inFolder('sibling', 'b', 2, '/work/space-two')]);
  writeSession(w, 'labelled', [inFolder('labelled', 'c', 3, '/else')]);
  writeSession(w, 'child', [inFolder('child', 'd', 4, '/else')]);
  writeSession(w, 'grandchild', [inFolder('grandchild', 'e', 5, '/else')]);
  await appendNote(w, 'labelled', { labels: { work_run: 'A.1' } });
  await appendNote(w, 'child', { parent_session: 'labelled' });
  await appendNote(w, 'grandchild', { parent_session: 'child' });
  const byFolder = swept(w, '--folder', '/work/space');
  assert.deepEqual([byFolder.imported, byFolder.sessions, byFolder.others_count, byFolder.scoped, byFolder.out_of_time], [1, 1, 4, true, false]);
  assert.deepEqual(byFolder.others.map((other) => other.session_id).sort(), ['child', 'grandchild', 'labelled', 'sibling']);
  assert.ok(byFolder.others.every((other) => other.agent === 'claude-code' && other.modified));
  assert.equal(stored(w), 1);
  assert.deepEqual([swept(w, '--label', 'work_run=A').imported, stored(w)], [3, 4]);
  assert.equal(swept(w, '--session', 'sibling').imported, 1);
  assert.equal(swept(w).imported, 0);
  assert.equal(w.run(['sweep', '--folder']).status, 2);
});

test('D4: a label sweep takes the sessions no hook saw inside the run, and Codex children', () => {
  const w = world();
  const now = new Date().toISOString();
  writeRun(w, 'w1', { work_run: 'r' }, 0, 60);
  codexRollout(w, CODEX(1), [['a', 10, 100, 10, 5]]);
  codexRollout(w, CODEX(2), [['b', 11, 100, 10, 5]], { parent: CODEX(1) });
  writeSession(w, 'after', [answer('after', 'c', 1, {}, { timestamp: now })]);
  const result = swept(w, '--label', 'work_run=r');
  assert.deepEqual([result.imported, result.others.map((other) => other.session_id)], [2, ['after']]);
});

test('D4: the budget, a sweep of the same scope, another scope and a dead owner', async () => {
  const w = world();
  writeSession(w, 's', [answer('s', 'a', 1)]);
  const spent = w.run(['sweep', '--budget', '0', '--json']);
  assert.equal(spent.status, 1);
  // Spent before the listing: nothing is known, nothing is read.
  assert.deepEqual([JSON.parse(spent.stdout).out_of_time, JSON.parse(spent.stdout).sessions, stored(w)], [true, 0, 0]);
  const { processStart } = await import('../src/install-lock.mjs');
  const locks = path.join(w.home, 'accounting', 'locks');
  const { nameHash } = await import('../src/import/discover.mjs');
  const lock = path.join(locks, `sweep-${nameHash(JSON.stringify([[], [], []]))}.lock`);
  fs.mkdirSync(locks, { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, start: processStart(process.pid) }));
  const began = Date.now();
  const waited = swept(w, '--budget', '1');
  assert.deepEqual([waited.out_of_time, waited.imported, stored(w)], [true, 0, 0]);
  assert.ok(Date.now() - began >= 900);
  assert.equal(swept(w, '--session', 's', '--budget', '5').imported, 1);
  fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, start: '1' }));
  assert.deepEqual([swept(w, '--budget', '5').out_of_time, fs.existsSync(lock)], [false, false]);
});

const reading = async (w, query) => {
  await compare(w, [query]);
  const { loadConfig } = await import('../src/config.mjs');
  const { costReport } = await import('../src/accounting/report.mjs');
  return costReport(loadConfig({ env: w.env }).config, { ...query, env: w.env });
};

test('a fork that copied only later lines shares by its mark', async () => {
  const w = world();
  const source = [answer('o', 'first', 1), answer('o', 'later', 2)];
  writeSession(w, 'o', source);
  // As after a compaction: not the same beginning, only the mark ties them.
  writeSession(w, 'f', [JSON.stringify({ ...JSON.parse(source[1]), sessionId: 'f', forkedFrom: { sessionId: 'o', messageUuid: 'u' } }), answer('f', 'own', 3)]);
  w.run(['sweep']);
  assert.equal((await reading(w, { session: 'f' })).answers, 1);
  assert.equal((await reading(w, { session: 'o' })).answers, 2);
});

test('a session no hook saw and never imported, written during a run, and a torn note, count in a question by label', async () => {
  const w = world();
  writeSession(w, 'in', [answer('in', 'a', 1)]);
  await appendNote(w, 'in', { labels: { work_run: 'live' } });
  w.run(['sweep']);
  const dir = path.join(w.home, 'accounting', 'runs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'l.json'), JSON.stringify({ run_id: 'l', labels: { work_run: 'live' }, started: new Date(Date.now() - 60000).toISOString() }));
  writeSession(w, 'unseen', [answer('unseen', 'b', 2)]);
  const report = await reading(w, { labels: { work_run: 'live' } });
  assert.ok(report.unknown.some((item) => item.reason === 'session_running_not_imported'));
  fs.writeFileSync(path.join(w.home, 'accounting', 'notes', 'claude-0123456789abcdef01234567.jsonl'), '{torn');
  const torn = await reading(w, { labels: { work_run: 'live' } });
  assert.ok(torn.unknown.some((item) => item.reason === 'unreadable_accounting_file'));
});

test('D4: a Codex thread started by a session the run owns is owned', () => {
  const w = world();
  codexRollout(w, CODEX(1), [['a', 10, 100, 10, 5]]);
  codexRollout(w, CODEX(2), [['b', 11, 100, 10, 5]], { parent: CODEX(1) });
  codexRollout(w, CODEX(3), [['c', 12, 100, 10, 5]]);
  const result = swept(w, '--session', CODEX(1));
  assert.deepEqual([result.imported, result.others.map((other) => other.session_id)], [2, [CODEX(3)]]);
});

const store = (w, ...parts) => path.join(w.home, 'accounting', ...parts);
const marks = (w) => fs.readdirSync(store(w, 'index', 'v2'));

test('K5: a record or note that cannot be read is not stamped, and the whole store answers meanwhile', notRoot, async () => {
  const w = world();
  writeSession(w, 'p', [answer('p', 'a', 1, { output: 5 })]);
  writeSession(w, 'c', [answer('c', 'b', 2, { output: 10 })]);
  writeSession(w, 'n', [answer('n', 'c', 3, { output: 20 })]);
  w.run(['sweep']);
  await appendNote(w, 'n', { labels: { work_run: 'A' } });
  // The tie to the parent is held by the record alone.
  const { loadConfig } = await import('../src/config.mjs');
  const { readRecord, readFileStates, readHeader, writeRecord } = await import('../src/accounting/store.mjs');
  const { noteFile, recordFile } = await import('../src/accounting/paths.mjs');
  const config = loadConfig({ env: w.env }).config;
  const file = recordFile(config, 'claude', 'c');
  const { sig, v, bytes, ...summary } = readHeader(file);
  writeRecord(config, { ...readRecord(file), parent_session: 'p' }, sig, readFileStates(file), summary);
  for (const [locked, query, output] of [[file, ['--session', 'p'], 15], [noteFile(config, 'claude', 'n'), ['--label', 'work_run=A'], 20]]) {
    // Closed before it was ever marked.
    fs.rmSync(store(w, 'index'), { recursive: true });
    fs.chmodSync(locked, 0);
    const during = w.json(['cost', ...query]);
    assert.equal(during.complete, false);
    assert.ok(during.unknown.some((item) => item.reason === 'unreadable_accounting_file'));
    assert.ok(!marks(w).some((name) => name.startsWith(`done~${path.basename(locked)}~`)));
    fs.chmodSync(locked, 0o600);
    assert.equal(w.json(['cost', ...query]).tokens.output, output);
  }
});

test('K5: a read error that passes leaves no stamp', async () => {
  const w = world();
  writeSession(w, 's', [answer('s', 'a', 1)]);
  await appendNote(w, 's', { labels: { work_run: 'A' } });
  w.run(['sweep']);
  const { loadConfig } = await import('../src/config.mjs');
  const { refreshIndex } = await import('../src/accounting/index.mjs');
  const config = loadConfig({ env: w.env }).config;
  for (const kind of ['sessions', 'notes']) {
    fs.rmSync(store(w, 'index'), { recursive: true });
    const read = fs.readFileSync;
    fs.readFileSync = (file, ...rest) => {
      if (String(file).includes(`${path.sep}${kind}${path.sep}`)) throw Object.assign(new Error('passing'), { code: 'EIO' });
      return read(file, ...rest);
    };
    try { assert.equal(refreshIndex(config), null); } finally { fs.readFileSync = read; }
    assert.ok(!marks(w).some((name) => name.startsWith('done~') && name.includes(kind === 'notes' ? '.jsonl~' : '.json~')));
    assert.ok(refreshIndex(config));
  }
});

test('a lost marker or stamp is made again, and a file keeps one stamp', async () => {
  const w = world();
  writeSession(w, 'a', [answer('a', 'x', 1, { output: 100 })]);
  writeSession(w, 'b', [answer('b', 'y', 2, { output: 10 })]);
  await appendNote(w, 'a', { labels: { work_run: 'A' } });
  await appendNote(w, 'b', { labels: { work_run: 'A' } });
  w.run(['sweep']);
  const total = () => w.json(['cost', '--label', 'work_run=A']).tokens.output;
  assert.equal(total(), 110);
  const lose = (start) => marks(w).filter((name) => name.startsWith(start)).forEach((name) => fs.rmSync(store(w, 'index', 'v2', name)));
  fs.rmSync(store(w, 'index', 'v2', marks(w).find((name) => name.startsWith('label~'))));
  assert.equal(total(), 110);
  for (const start of ['label~', 'first~', 'done~']) {
    lose(start);
    assert.equal(total(), 110);
  }
  for (let i = 0; i < 5; i += 1) {
    fs.appendFileSync(path.join(w.claude, 'projects', 'p', 'a.jsonl'), `${answer('a', `more${i}`, 3 + i, { output: 1 })}\n`);
    w.run(['import', '--session', 'a']);
    await appendNote(w, 'a', { labels: { work_run: 'A' }, ts: at(10 + i) });
  }
  // Replaced by the importer itself, with no question in between.
  assert.equal(marks(w).filter((name) => name.startsWith('done~') && name.includes('.json~')).length, 2);
  assert.equal(total(), 115);
  const stamps = marks(w).filter((name) => name.startsWith('done~'));
  assert.equal(stamps.length, new Set(stamps.map((name) => name.split('~')[1])).size);
  assert.equal(stamps.length, 4);
});

test('ids and label values that differ only in case, or are long, are marked apart', notRoot, async () => {
  const w = world();
  const long = `L${'x'.repeat(150)}`;
  writeSession(w, 'Ab', [answer('Ab', 'a', 1, { output: 1 })]);
  writeSession(w, long, [answer(long, 'b', 2, { output: 2 })]);
  await appendNote(w, 'Ab', { labels: { lane: 'Zed', work_run: 'R' } });
  await appendNote(w, long, { labels: { lane: 'zed', work_run: `v.${'.'.repeat(60)}` } });
  w.run(['sweep']);
  assert.equal(w.json(['cost', '--label', 'lane=Zed']).tokens.output, 1);
  assert.equal(w.json(['cost', '--label', 'lane=zed']).tokens.output, 2);
  assert.equal(w.json(['cost', '--label', 'work_run=v']).tokens.output, 2);
  assert.equal(w.json(['cost', '--session', long]).tokens.output, 2);
  // No capital in a name: a file system that ignores case keeps them all.
  assert.ok(marks(w).every((name) => name === name.toLowerCase()));
  // A long name is read back, so its file is not read again to mark it anew.
  const record = filesUnder(store(w, 'sessions')).find((file) => fs.readFileSync(file, 'utf8').includes(`"session_id":"${long}"`));
  fs.chmodSync(record, 0);
  assert.equal(w.json(['cost', '--session', 'Ab']).complete, true);
  fs.chmodSync(record, 0o600);
});

test('a label of a run does not take one that only starts the same', async () => {
  const w = world();
  for (const [session, run, output] of [['a', 'feed0', 1], ['b', 'feed0.x', 2], ['c', 'feed01', 4]]) {
    writeSession(w, session, [answer(session, session, output, { output })]);
    await appendNote(w, session, { labels: { work_run: run } });
  }
  w.run(['sweep']);
  assert.equal(w.json(['cost', '--label', 'work_run=feed0']).tokens.output, 3);
  assert.equal(w.json(['cost', '--label', 'work_run=feed0', '--full']).tokens.output, 3);
});

test('D4: one large import is cut at the budget, and the session is not imported', () => {
  const w = world();
  writeSession(w, 'big', Array.from({ length: 150000 }, (_, i) => answer('big', `a${i}`, 1)));
  const began = Date.now();
  const result = w.run(['sweep', '--budget', '0.4', '--json']);
  const took = Date.now() - began;
  const body = JSON.parse(result.stdout);
  assert.deepEqual([result.status, body.out_of_time, body.imported, body.failed, body.deferred, stored(w)], [1, true, 0, 0, ['big'], 0]);
  assert.equal(w.json(['cost', '--session', 'big']).complete, false);
  const full = Date.now();
  assert.equal(swept(w).imported, 1);
  assert.ok(took < 0.8 * (Date.now() - full) + 500, `cut after ${took} ms`);
});

test('D4: the budget is looked at while one file is read', async () => {
  const w = world();
  writeSession(w, 'big', Array.from({ length: 30000 }, (_, i) => answer('big', `a${i}`, 1)));
  const { loadConfig } = await import('../src/config.mjs');
  const { sweep } = await import('../src/import/session.mjs');
  const config = loadConfig({ env: w.env }).config;
  // A clock that runs out after some looks at it: no look in the reading, no cut.
  const now = Date.now;
  let looks = 0;
  Date.now = () => now() + ((looks += 1) > 40 ? 3600000 : 0);
  let result;
  try { result = sweep(config, { env: w.env, budgetMs: 600000 }); } finally { Date.now = now; }
  assert.deepEqual([result.out_of_time, result.imported, result.deferred], [true, 0, ['big']]);
});

test('the sessions with no record behind a count are named, newest first, at most 50', async () => {
  const w = world();
  writeSession(w, 'p', [answer('p', 'a', 1)]);
  await appendNote(w, 'p', { labels: { work_run: 'A' } });
  w.run(['sweep']);
  writeSession(w, 'child', [answer('child', 'b', 7)]);
  await appendNote(w, 'child', { parent_session: 'p', ts: at(6), labels: { work_run: 'A' } });
  await appendNote(w, 'noted', { parent_session: 'p', ts: at(8), labels: { work_run: 'A' } });
  const entry = (report, reason) => report.unknown.find((item) => item.reason === reason);
  for (const query of [['--session', 'p'], ['--label', 'work_run=A'], ['--since', at(0)]]) {
    const report = w.json(['cost', ...query]);
    const running = entry(report, 'session_running_not_imported');
    assert.deepEqual([running.count, running.more, running.sessions.map((s) => [s.agent, s.session_id, s.started])], [1, 0, [['claude-code', 'child', at(7)]]]);
    assert.ok(Date.parse(running.sessions[0].modified) > 0);
    // Seen by a hook, no file: named with the note's time.
    assert.deepEqual(entry(report, 'session_not_imported').sessions, [{ agent: 'claude-code', session_id: 'noted', started: at(8), modified: null, noted: true, evidence: query[0] === '--label' ? 'label' : 'parent' }]);
  }
  for (let i = 0; i < 55; i += 1) writeSession(w, `n${String(i).padStart(2, '0')}`, [answer(`n${i}`, `z${i}`, 1)]);
  const many = entry(w.json(['cost', '--since', at(0)]), 'session_running_not_imported');
  assert.deepEqual([many.count, many.sessions.length, many.more], [56, 50, 6]);
  const times = many.sessions.map((s) => s.modified);
  assert.deepEqual(times, [...times].sort().reverse());
});

test('F1: one passing read error on a note leaves no stamp', async () => {
  const w = world();
  writeSession(w, 'p', [answer('p', 'a', 1, { output: 5 })]);
  writeSession(w, 'c', [answer('c', 'b', 2, { output: 10 })]);
  w.run(['sweep']);
  await appendNote(w, 'c', { parent_session: 'p', labels: { work_run: 'A' } });
  await appendNote(w, 'p', { labels: { work_run: 'A' } });
  const { loadConfig } = await import('../src/config.mjs');
  const { refreshIndex, childSessions } = await import('../src/accounting/index.mjs');
  const { noteFile } = await import('../src/accounting/paths.mjs');
  const config = loadConfig({ env: w.env }).config;
  const child = noteFile(config, 'claude', 'c');
  fs.rmSync(store(w, 'index'), { recursive: true, force: true });
  const read = fs.readFileSync;
  let failed = 0;
  fs.readFileSync = (file, ...rest) => {
    if (file === child && !failed++) throw Object.assign(new Error('passing'), { code: 'EIO' });
    return read(file, ...rest);
  };
  try { assert.equal(refreshIndex(config), null); } finally { fs.readFileSync = read; }
  assert.equal(failed, 1);
  assert.equal(childSessions(refreshIndex(config), 'p').length, 1);
  assert.equal(w.json(['cost', '--session', 'p']).tokens.output, 15);
  assert.equal(w.json(['cost', '--label', 'work_run=A']).tokens.output, 15);
});

test('F4: a grandchild that was never imported keeps session and label figures from reading complete', async () => {
  const w = world();
  writeSession(w, 'p', [answer('p', 'a', 1)]);
  writeSession(w, 'c', [answer('c', 'b', 2)]);
  await appendNote(w, 'p', { labels: { work_run: 'A' } });
  await appendNote(w, 'c', { parent_session: 'p' });
  w.run(['sweep']);
  const queries = [['--session', 'p'], ['--label', 'work_run=A']];
  const ask = (query, full) => w.json(['cost', ...query, ...full]);
  for (const query of queries) assert.equal(ask(query, []).complete, true);
  writeSession(w, 'g', [answer('g', 'c', 7)]);
  await appendNote(w, 'g', { parent_session: 'c' });
  await appendNote(w, 'gg', { parent_session: 'g' });
  for (const query of queries) {
    for (const full of [[], ['--full']]) {
      const report = ask(query, full);
      assert.equal(report.complete, false);
      assert.deepEqual(report.unknown.flatMap((item) => (item.sessions ?? []).map((s) => s.session_id)).sort(), ['g', 'gg']);
    }
  }
  const tree = w.json(['tree', '--session', 'p']);
  assert.deepEqual([tree.complete, tree.unknown.flatMap((item) => (item.sessions ?? []).map((s) => s.session_id)).sort()], [false, ['g', 'gg']]);
});

test('F4: a noted child with another value of the asked label is not the run\'s', async () => {
  const w = world();
  writeSession(w, 'p', [answer('p', 'a', 1)]);
  await appendNote(w, 'p', { labels: { work_run: 'A' } });
  w.run(['sweep']);
  await appendNote(w, 'other', { parent_session: 'p', labels: { work_run: 'B' } });
  await appendNote(w, 'under', { parent_session: 'other' });
  assert.equal(w.json(['cost', '--label', 'work_run=A']).complete, true);
  assert.equal(w.json(['cost', '--session', 'p']).complete, false);
});

test('F5: only a time leaves a transcript as a start time', async () => {
  const w = world();
  writeSession(w, 'p', [answer('p', 'a', 1)]);
  await appendNote(w, 'p', { labels: { work_run: 'A' } });
  w.run(['sweep']);
  writeSession(w, 'child', [JSON.stringify({ type: 'user', timestamp: 'SECRET prompt /home/x/key', message: { content: 'hello' } }), answer('child', 'b', 7)]);
  await appendNote(w, 'child', { parent_session: 'p', ts: 'SECRET note' });
  const output = w.run(['cost', '--session', 'p', '--json']).stdout;
  assert.ok(!output.includes('SECRET'));
  const [named] = JSON.parse(output).unknown.find((item) => item.sessions).sessions;
  assert.equal(named.started, at(7));
});

test('F5: a note time that is no time is not printed', async () => {
  const w = world();
  writeSession(w, 'p', [answer('p', 'a', 1)]);
  w.run(['sweep']);
  await appendNote(w, 'noted', { parent_session: 'p', ts: 'SECRET note' });
  const output = w.run(['cost', '--session', 'p', '--json']).stdout;
  assert.ok(!output.includes('SECRET'));
  assert.equal(JSON.parse(output).unknown.find((item) => item.sessions).sessions[0].started, null);
});
