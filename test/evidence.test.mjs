import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { answer, at, world, writeSession } from './accounting-helpers.mjs';

const RUN = 'work_run=r1';
const uuid = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;

async function appendNote(w, session, row, agent = 'claude') {
  const { loadConfig } = await import('../src/config.mjs');
  const { appendNote: append } = await import('../src/accounting/store.mjs');
  append(loadConfig({ env: w.env }).config, agent, session, { ts: new Date().toISOString(), event: 'start', ...row });
}

// A run that is open now, its folder, one recorded session and a place for the rest.
async function world2() {
  const w = world();
  const folder = path.join(w.root, 'repo');
  fs.mkdirSync(folder);
  const folders = path.join(w.root, 'folders');
  fs.writeFileSync(folders, `${folder}\n`);
  w.run(['run', '--label', RUN, '--', process.execPath, '-e', '']);
  const file = path.join(w.home, 'accounting', 'runs');
  for (const name of fs.readdirSync(file)) {
    const run = JSON.parse(fs.readFileSync(path.join(file, name), 'utf8'));
    delete run.ended;
    fs.writeFileSync(path.join(file, name), JSON.stringify(run));
  }
  writeSession(w, 'own', [answer('own', 'a', 1)]);
  await appendNote(w, 'own', { labels: { work_run: 'r1' } });
  w.run(['sweep', '--session', 'own']);
  return { w, folder, folders };
}
const session = (w, id, cwd) => writeSession(w, id, [answer(id, `m-${id}`, 2, {}, cwd === null ? { cwd: undefined } : { cwd })]);
const rollout = (w, id, cwd) => fs.writeFileSync(path.join(w.codex, 'sessions', `rollout-2026-12-20T10-00-00-${id}.jsonl`),
  `${JSON.stringify({ timestamp: at(0), type: 'session_meta', payload: { id, session_id: id, cwd } })}\n`);
const listed = (report) => report.unknown.flatMap((item) => item.sessions ?? []);
const told = (entries) => Object.fromEntries(entries.map((entry) => [entry.session_id, [entry.evidence, entry.in_folders]]));
const label = (w, ...args) => w.json(['cost', '--label', RUN, ...args]);

test('w21 and w20: another job\'s hookless Claude and noteless Codex elsewhere are named apart and leave the figure complete', async () => {
  const { w, folders } = await world2();
  session(w, 'foreign', '/somewhere/else');
  rollout(w, uuid(1), '/somewhere/else');
  const before = label(w);
  assert.deepEqual([before.complete, told(listed(before))], [false, { foreign: ['none', undefined], [uuid(1)]: ['none', undefined] }]);
  assert.ok(!('other_in_window' in before));
  const report = label(w, '--folders', folders);
  assert.deepEqual([report.complete, report.unknown, report.as_of_reading], [true, [], false]);
  assert.deepEqual([report.other_in_window.count, report.other_in_window.more, told(report.other_in_window.sessions)],
    [2, 0, { foreign: ['none', false], [uuid(1)]: ['none', false] }]);
  assert.deepEqual(label(w, '--folders', folders, '--full'), report);
  assert.ok(!JSON.stringify(report).includes('/somewhere') && !JSON.stringify(report).includes(w.root));
});

test('the run\'s own label, child and folders keep the figure from reading complete', async () => {
  const { w, folder, folders } = await world2();
  const cases = [
    ['labelled', '/somewhere/else', { labels: { work_run: 'r1' } }, ['label', false]],
    ['child', '/somewhere/else', { parent_session: 'own' }, ['parent', false]],
    ['inside', path.join(folder, 'deep'), undefined, ['none', true]],
    ['nofolder', null, undefined, ['none', 'unknown']]
  ];
  for (const [id, cwd, note, expected] of cases) {
    session(w, id, cwd);
    if (note) await appendNote(w, id, note);
    const report = label(w, '--folders', folders);
    assert.deepEqual([report.complete, told(listed(report)), report.other_in_window.count], [false, { [id]: expected }, 0], id);
    fs.rmSync(path.join(w.claude, 'projects', 'p', `${id}.jsonl`));
    fs.rmSync(path.join(w.home, 'accounting', 'notes'), { recursive: true });
    await appendNote(w, 'own', { labels: { work_run: 'r1' } });
  }
  // Seen by a hook, no file: its folder is not known, its parent is.
  await appendNote(w, 'noted', { parent_session: 'own' });
  assert.deepEqual(told(listed(label(w, '--folders', folders))), { noted: ['parent', 'unknown'] });
});

test('another run\'s labelled session is no part of the answer at all', async () => {
  const { w, folder, folders } = await world2();
  session(w, 'theirs', folder);
  await appendNote(w, 'theirs', { labels: { work_run: 'r2' } });
  const report = label(w, '--folders', folders);
  assert.deepEqual([report.complete, listed(report), report.other_in_window.count], [true, [], 0]);
});

test('w16: any number of another job\'s sessions, every one in the file, the figure complete', async () => {
  const { w, folders } = await world2();
  for (let i = 0; i < 300; i += 1) session(w, `f${i}`, '/somewhere/else');
  const ids = path.join(w.root, 'ids');
  const report = label(w, '--folders', folders, '--ids-out', ids);
  assert.deepEqual([report.complete, report.other_in_window.count, report.other_in_window.sessions.length, report.other_in_window.more, report.ids_file.lines],
    [true, 300, 50, 250, 300]);
  const lines = fs.readFileSync(ids, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(lines.every((line) => line.list === 'other_in_window' && line.evidence === 'none' && line.in_folders === false));
});

test('sweep says in_folders of what it leaves out; --since and --session say it and keep their own rule', async () => {
  const { w, folder, folders } = await world2();
  session(w, 'out', '/somewhere/else');
  session(w, 'in', folder);
  const swept = w.json(['sweep', '--session', 'own', '--folders', folders]);
  assert.deepEqual(told(swept.others), { out: ['none', false], in: ['none', true] });
  assert.ok(!('in_folders' in w.json(['sweep', '--session', 'own']).others[0]));
  session(w, 'new', '/somewhere/else');
  await appendNote(w, 'new', { parent_session: 'own' });
  const since = w.json(['cost', '--since', at(0), '--folders', folders]);
  assert.deepEqual([since.complete, told(listed(since)), 'other_in_window' in since],
    [false, { in: ['none', true], out: ['none', false], new: ['parent', false] }, false]);
  assert.deepEqual(told(listed(w.json(['cost', '--session', 'own', '--folders', folders]))), { new: ['parent', false] });
});

test('a folders file that cannot be used is refused', async () => {
  const { w } = await world2();
  const bad = path.join(w.root, 'bad');
  fs.writeFileSync(bad, 'relative/folder\n');
  for (const value of [[bad], [path.join(w.root, 'none')], []]) {
    for (const command of [['cost', '--label', RUN], ['sweep']]) assert.equal(w.run([...command, '--folders', ...value]).status, 2);
  }
});
