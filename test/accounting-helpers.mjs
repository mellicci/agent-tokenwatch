import { spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from './helpers.mjs';

export const BIN = fileURLToPath(new URL('../bin/tokenwatch.mjs', import.meta.url));
export const SALT = 'b'.repeat(64);

// A home of its own for one test: nothing here can reach the real ledger,
// settings or session folders.
export function world() {
  const root = tempDir('tw-acc-');
  const home = path.join(root, 'tw');
  const claude = path.join(root, 'claude');
  const codex = path.join(root, 'codex');
  for (const dir of [home, path.join(claude, 'projects', 'p'), path.join(codex, 'sessions')]) fs.mkdirSync(dir, { recursive: true });
  const env = { PATH: process.env.PATH, HOME: root, USERPROFILE: root, TOKENWATCH_HOME: home, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex };
  const run = (args, { input, extra } = {}) => spawnSync(process.execPath, [BIN, ...args], { env: { ...env, ...extra }, input, encoding: 'utf8', cwd: root });
  const runAsync = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env, stdio: 'ignore', cwd: root });
    child.on('exit', resolve);
  });
  const json = (args, options) => {
    const result = run([...args, '--json'], options);
    if (!result.stdout) throw new Error(`no output: ${result.status} ${result.stderr}`);
    return JSON.parse(result.stdout);
  };
  run(['paths']);
  const configFile = path.join(home, 'config.json');
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  fs.writeFileSync(configFile, JSON.stringify({ ...config, projectSalt: SALT }));
  return { root, home, claude, codex, env, run, runAsync, json, configFile };
}

export function at(second) {
  return new Date(Date.UTC(2026, 11, 20, 10, 0, second)).toISOString();
}

// One line of a Claude transcript. The same `id` twice is the same answer.
export function answer(session, id, second, usage = {}, extra = {}) {
  const { input = 10, read = 100, write = 20, output = 5, model = 'claude-sonnet-5-5' } = usage;
  return JSON.stringify({
    type: 'assistant', sessionId: session, requestId: `req_${id}`, timestamp: at(second), cwd: '/nowhere/repo', gitBranch: 'main',
    uuid: `u-${session}-${id}`, ...extra,
    message: {
      id: `msg_${id}`, model, role: 'assistant', content: [{ type: 'text', text: 'PRIVATE-REPLY' }],
      usage: { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: output }
    }
  });
}

export function writeSession(w, session, lines, { tail = '' } = {}) {
  const file = path.join(w.claude, 'projects', 'p', `${session}.jsonl`);
  fs.writeFileSync(file, `${lines.join('\n')}\n${tail}`);
  return file;
}

export function writeSubagent(w, session, agentId, lines, meta = {}, sub = '') {
  const dir = path.join(w.claude, 'projects', 'p', session, 'subagents', sub);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `agent-${agentId}.jsonl`);
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  fs.writeFileSync(path.join(dir, `agent-${agentId}.meta.json`), JSON.stringify({ agentType: 'worker', description: 'PRIVATE-DESCRIPTION', ...meta }));
  return file;
}

export function codexRollout(w, id, responses, { parent } = {}) {
  const lines = [
    { timestamp: at(0), type: 'session_meta', payload: { id, session_id: parent ?? id, cwd: '/nowhere/repo' } },
    { timestamp: at(1), type: 'turn_context', payload: { model: 'gpt-6-astra' } },
    ...responses.map(([response, second, input, cached, output]) => ({
      timestamp: at(second), type: 'token_usage_record',
      payload: { response_id: response, session_id: parent ?? id, thread_id: id, usage: { input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 1 } }
    }))
  ];
  const file = path.join(w.codex, 'sessions', `rollout-2026-12-20T10-00-00-${id}.jsonl`);
  fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  return file;
}

// The independent count the importer is checked against: its own reading of the
// files, sharing no code with `src/`.
export function independentCount(files) {
  const answers = new Map();
  for (const file of files) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const usage = row?.message?.usage;
      if (row?.type !== 'assistant' || !usage) continue;
      const figures = [usage.input_tokens ?? 0, usage.cache_read_input_tokens ?? 0, usage.cache_creation_input_tokens ?? 0, usage.output_tokens ?? 0];
      if (figures.some((value) => value > 0)) answers.set(`${row.message.id}|${row.requestId ?? ''}`, figures);
    }
  }
  const sum = [0, 0, 0, 0];
  for (const figures of answers.values()) figures.forEach((value, index) => { sum[index] += value; });
  return { answers: answers.size, input: sum[0], cache_read: sum[1], cache_write: sum[2], output: sum[3] };
}

export const counted = (report) => ({
  answers: report.answers, input: report.tokens.input, cache_read: report.tokens.cache_read,
  cache_write: report.tokens.cache_write, output: report.tokens.output
});

export function filesUnder(dir) {
  return fs.readdirSync(dir, { recursive: true }).map((name) => path.join(dir, name)).filter((file) => fs.statSync(file).isFile()).sort();
}

// Background imports are opt-in (`accounting.auto: true`); the hook tests that exercise them turn it on.
export function autoOn(w) {
  const config = JSON.parse(fs.readFileSync(w.configFile, 'utf8'));
  fs.writeFileSync(w.configFile, JSON.stringify({ ...config, accounting: { ...(config.accounting ?? {}), auto: true } }));
  return w;
}
