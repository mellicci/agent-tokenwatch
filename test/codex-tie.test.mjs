import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { answer, at, BIN, codexRollout, world, writeSession } from './accounting-helpers.mjs';

const A = '01a00000-0000-7000-8000-00000000000a';
const B = '01a00000-0000-7000-8000-00000000000b';

const hook = (w, id, { labels, cwd = '/nowhere/elsewhere', source = 'startup' } = {}) => w.run(['hook', 'codex', 'SessionStart'], {
  input: JSON.stringify({ session_id: id, hook_event_name: 'SessionStart', source, cwd, transcript_path: '/nonexistent', prompt: 'SECRET' }),
  extra: labels ? { CC_TW_LABELS: JSON.stringify(labels) } : {}
});
const lines = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
const codexDir = (w) => path.join(w.root, '.codex');
const install = (w, extra = []) => w.json(['install', '--agent', 'codex', '--codex-config', path.join(codexDir(w), 'config.toml'), ...extra]);
const hooksFile = (w) => path.join(codexDir(w), 'hooks.json');
const hookCommands = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).hooks.SessionStart.flatMap((entry) => entry.hooks.map((each) => each.command));
const posix = { skip: process.platform === 'win32' };

test('G1: --ids-out names every unread session of cost and every other session of a sweep, past both caps', () => {
  const w = world();
  for (let i = 0; i < 230; i += 1) writeSession(w, `n${String(i).padStart(3, '0')}`, [answer(`n${i}`, `z${i}`, 1)]);
  const ids = path.join(w.root, 'ids.jsonl');
  const report = w.json(['cost', '--since', at(0), '--ids-out', ids]);
  const named = report.unknown.find((item) => item.reason === 'session_running_not_imported');
  assert.deepEqual([named.count, named.sessions.length, named.more, report.ids_file], [230, 50, 180, { written: true, lines: 230 }]);
  const all = lines(ids);
  assert.equal(new Set(all.map((line) => line.session_id)).size, 230);
  assert.deepEqual(Object.keys(all[0]), ['list', 'agent', 'session_id', 'started', 'modified', 'noted', 'evidence']);
  assert.deepEqual([all[0].list, all[0].started, all[0].noted], ['session_running_not_imported', at(1), false]);
  assert.equal(fs.statSync(ids).mode & 0o777, process.platform === 'win32' ? fs.statSync(ids).mode & 0o777 : 0o600);
  const other = path.join(w.root, 'other.jsonl');
  const swept = w.run(['sweep', '--session', 'n000', '--ids-out', other, '--json']);
  const body = JSON.parse(swept.stdout);
  assert.deepEqual([swept.status, body.others.length, body.others_count, body.ids_file], [0, 200, 229, { written: true, lines: 229 }]);
  assert.equal(body.others[0].noted, false);
  assert.deepEqual([lines(other).length, lines(other)[0].list, lines(other)[0].started], [229, 'other', at(1)]);
  // Without the option nothing of it is in the answer.
  assert.ok(!('ids_file' in w.json(['cost', '--since', at(0)])));
});

test('G1: a path that is there, a link or a folder is not written, and the answer stays', posix, () => {
  const w = world();
  writeSession(w, 's', [answer('s', 'a', 1)]);
  const held = path.join(w.root, 'held');
  fs.writeFileSync(held, 'mine');
  const link = path.join(w.root, 'link');
  fs.symlinkSync(path.join(w.root, 'target'), link);
  for (const file of [held, link, w.root, path.join(w.root, 'no', 'such')]) {
    for (const command of [['cost', '--since', at(0)], ['sweep']]) {
      const result = w.run([...command, '--ids-out', file, '--json']);
      assert.deepEqual([result.status, JSON.parse(result.stdout).ids_file], [0, { written: false, lines: 0 }]);
    }
  }
  assert.equal(fs.readFileSync(held, 'utf8'), 'mine');
  assert.ok(!fs.existsSync(path.join(w.root, 'target')));
  assert.equal(w.run(['cost', '--since', at(0), '--ids-out']).status, 2);
  assert.equal(w.run(['sweep', '--ids-out']).status, 2);
});

test('G2: the Codex hook notes labels and parent, prints nothing and stores no ledger row', () => {
  const w = world();
  const result = hook(w, A, { labels: { work_run: 'r1' } });
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', '']);
  assert.ok(!fs.existsSync(path.join(w.home, 'events.jsonl')));
  const notes = fs.readdirSync(path.join(w.home, 'accounting', 'notes'));
  assert.ok(notes.length === 1 && notes[0].startsWith('codex-'));
  const [row] = lines(path.join(w.home, 'accounting', 'notes', notes[0]));
  assert.deepEqual([row.agent, row.session_id, row.event, row.labels], ['codex', A, 'start', { work_run: 'r1' }]);
  assert.ok(!JSON.stringify(row).includes('SECRET') && !JSON.stringify(row).includes('elsewhere'));
});

test('G2: a noted Codex session is its run\'s wherever it worked, and says that it is noted', () => {
  const w = world();
  hook(w, A, { labels: { work_run: 'r1' } });
  hook(w, B, { labels: { work_run: 'r2' } });
  codexRollout(w, A, [['x', 2, 100, 0, 5]]);
  codexRollout(w, B, [['y', 3, 200, 0, 7]]);
  w.run(['sweep']);
  for (const [run, id, output] of [['r1', A, 5], ['r2', B, 7]]) {
    const report = w.json(['cost', '--label', `work_run=${run}`]);
    assert.deepEqual(report.session_list.map((row) => [row.session_id, row.how, row.noted]), [[id, 'label', true]]);
    assert.equal(report.tokens.output, output);
  }
});

test('G2: a session with a note and no label is never matched to a run by time; one without a note says so', () => {
  const w = world();
  w.run(['run', '--label', 'work_run=r1', '--', process.execPath, '-e', '']);
  hook(w, A);
  codexRollout(w, A, [['x', 2, 100, 0, 5]]);
  codexRollout(w, B, [['y', 3, 200, 0, 7]]);
  w.run(['sweep']);
  const rows = w.json(['cost', '--since', at(0)]).session_list;
  assert.deepEqual(rows.map((row) => [row.session_id, row.noted, row.how === 'time-window']).sort(), [[A, true, false], [B, false, false]]);
});

test('G2: codex_hook follows the Codex home in use', () => {
  const w = world();
  writeSession(w, 's', [answer('s', 'a', 1)]);
  const states = () => [w.json(['cost', '--since', at(0)]).codex_hook, w.json(['sweep']).codex_hook];
  assert.deepEqual(states(), ['absent', 'absent']);
  install({ ...w, root: w.root });
  // The world's CODEX_HOME is another folder than the one installed into.
  assert.deepEqual(states(), ['absent', 'absent']);
  assert.equal(w.json(['cost', '--since', at(0)], { extra: { CODEX_HOME: codexDir(w) } }).codex_hook, 'installed');
});

test('G2: install adds the hook beside the user\'s and uninstall gives the file back byte for byte', posix, () => {
  const w = world();
  const before = '{\n    "hooks": { "SessionStart": [ {"hooks": [{"type": "command", "command": "echo mine"}]} ] }\n}\n';
  fs.mkdirSync(codexDir(w), { recursive: true });
  fs.writeFileSync(hooksFile(w), before);
  const record = install(w);
  const launcher = path.join(w.home, 'bin', 'codex-hook');
  assert.deepEqual(hookCommands(hooksFile(w)), ['echo mine', `/bin/sh '${launcher}'`]);
  assert.equal(record.codex.hook.launcher, launcher);
  assert.ok(fs.readFileSync(launcher, 'utf8').includes('hook codex SessionStart >/dev/null 2>&1'));
  // Again, after the user added another behind ours: the text and its place stay, so does the approval.
  const after = JSON.parse(fs.readFileSync(hooksFile(w), 'utf8'));
  after.hooks.SessionStart.push({ hooks: [{ type: 'command', command: 'echo later' }] });
  fs.writeFileSync(hooksFile(w), JSON.stringify(after));
  const bytes = fs.readFileSync(hooksFile(w), 'utf8');
  install(w, ['--force']);
  assert.equal(fs.readFileSync(hooksFile(w), 'utf8'), bytes);
  w.run(['uninstall']);
  assert.deepEqual(hookCommands(hooksFile(w)), ['echo mine', 'echo later']);
  assert.ok(!fs.existsSync(launcher));

  fs.writeFileSync(hooksFile(w), before);
  install(w);
  install(w, ['--force']);
  w.run(['uninstall']);
  assert.equal(fs.readFileSync(hooksFile(w), 'utf8'), before);
  fs.rmSync(hooksFile(w));
  install(w);
  install(w, ['--force']);
  w.run(['uninstall']);
  assert.ok(!fs.existsSync(hooksFile(w)));
});

test('G2: a hooks.json that cannot be edited is left alone and said', () => {
  const w = world();
  fs.mkdirSync(codexDir(w), { recursive: true });
  for (const text of ['{ broken', '{ // note\n}', '{"hooks": {"SessionStart": "x"}}']) {
    fs.writeFileSync(hooksFile(w), text);
    const record = install(w, ['--force']);
    assert.ok(record.codex.warning.includes('Codex hook was not added'));
    assert.equal(fs.readFileSync(hooksFile(w), 'utf8'), text);
  }
});

test('G2: doctor says installed, absent or changed, and never whether it is trusted', posix, () => {
  const w = world();
  install(w);
  const check = () => w.json(['doctor']).checks.find((item) => item.id === 'user:codex-hook');
  assert.deepEqual([check().status, check().detail.includes('installed in')], ['ok', true]);
  assert.ok(!/not trusted/i.test(check().detail));
  const text = fs.readFileSync(hooksFile(w), 'utf8');
  fs.writeFileSync(hooksFile(w), text.replace("codex-hook'", "codex-hook' --x"));
  assert.ok(check().detail.includes('its text changed since it was installed'));
  fs.writeFileSync(hooksFile(w), '{}');
  assert.deepEqual([check().status, check().detail.includes('is absent')], ['warn', true]);
});

// The real Codex against a model made up on this machine: no network, no login.
const CODEX = spawnSync('codex', ['--version']).status === 0;
// Each response has an id of its own, as a provider's do.
const events = (id) => [
  { type: 'response.created', response: { id } },
  { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: `m-${id}`, content: [{ type: 'output_text', text: 'ok' }] } },
  { type: 'response.completed', response: { id, usage: { input_tokens: 11, output_tokens: 3, total_tokens: 14, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } }
];

test('G2: the installed hook ties a real codex run as a runner that drops TOKEN names starts it, and an unapproved one stays untied', { skip: !CODEX || process.platform === 'win32', timeout: 180000 }, async () => {
  const w = world();
  let responses = 0;
  const server = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      if (request.method !== 'POST') { response.writeHead(404); response.end(); return; }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      responses += 1;
      response.end(events(`resp-${responses}`).map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    install(w);
    const config = path.join(codexDir(w), 'config.toml');
    fs.writeFileSync(config, `model_provider = "fake"\n${fs.readFileSync(config, 'utf8')}\n[model_providers.fake]\nname = "fake"\nbase_url = "http://127.0.0.1:${server.address().port}/v1"\nwire_api = "responses"\n`);
    const work = path.join(w.root, 'work');
    fs.mkdirSync(work);
    // As such a runner starts it: no variable with TOKEN in its name reaches codex.
    const codex = (run, { trusted = true, resume } = {}) => new Promise((resolve) => {
      const env = { PATH: process.env.PATH, HOME: w.root, CODEX_HOME: codexDir(w), ...(run ? { CC_TW_LABELS: JSON.stringify({ work_run: run }) } : {}) };
      const args = ['exec', ...(resume ? ['resume', resume] : []), '--json', '-c', 'approval_policy="never"', ...(resume ? [] : ['-s', 'read-only', '-C', work]),
        '-m', 'gpt-6-astra', '--skip-git-repo-check', ...(trusted ? ['--dangerously-bypass-hook-trust'] : []), '--', 'say ok'];
      const child = spawn('codex', args, { env, cwd: work, stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.on('close', (code) => resolve({ code, id: /"thread_id":"([^"]+)"/.exec(out)?.[1] }));
    });
    const [one, two] = await Promise.all([codex('r1'), codex('r2')]);
    const unapproved = await codex('r3', { trusted: false });
    const again = await codex('r1', { resume: one.id });
    assert.deepEqual([one.code, two.code, unapproved.code, again.code, again.id], [0, 0, 0, 0, one.id]);
    // The wiring's reading: the default store, under the same home.
    const env = { TOKENWATCH_HOME: path.join(w.root, '.tokenwatch'), CODEX_HOME: codexDir(w) };
    w.run(['sweep'], { extra: env });
    for (const [run, seat] of [['r1', one], ['r2', two]]) {
      const report = w.json(['cost', '--label', `work_run=${run}`], { extra: env });
      assert.deepEqual([report.codex_hook, report.session_list.map((row) => [row.session_id, row.how, row.noted])], ['installed', [[seat.id, 'label', true]]]);
      // One turn, and two for the seat that was resumed.
      assert.equal(report.tokens.total, run === 'r1' ? 28 : 14);
    }
    assert.equal(w.json(['cost', '--label', 'work_run=r3'], { extra: env }).sessions, 0);
    const bare = w.json(['cost', '--session', unapproved.id], { extra: env }).session_list[0];
    assert.deepEqual([bare.noted, bare.labels], [false, {}]);
  } finally {
    server.close();
  }
});
