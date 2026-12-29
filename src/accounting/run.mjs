import crypto from 'node:crypto';
import os from 'node:os';
import { detectHostAgent, hostSessionId } from '../host.mjs';
import { identifierOrUndefined } from '../privacy.mjs';
import { findOnPath, spawnPortable } from '../spawn.mjs';
import { cleanLabels, labelsFromEnv, parentFromEnv } from './labels.mjs';
import { repositoryIdentity } from './repository.mjs';
import { recordError, writeRun } from './store.mjs';

// `tokenwatch run --label k=v -- <command>`: the command's own output, exit
// code and signals, with the labels and the calling session in its environment
// for every child's hooks to read.
export function parseLabelArgs(args) {
  const pairs = [];
  const rest = [];
  for (let index = 0; index < args.length; index += 1) {
    let text;
    if (args[index] === '--label') text = args[index += 1] ?? '';
    else if (args[index].startsWith('--label=')) text = args[index].slice(8);
    else { rest.push(args[index]); continue; }
    const at = text.indexOf('=');
    pairs.push(at < 1 ? [text, ''] : [text.slice(0, at), text.slice(at + 1)]);
  }
  const cleaned = cleanLabels(Object.fromEntries(pairs));
  return { labels: cleaned.labels, dropped: cleaned.dropped, given: pairs.length, rest };
}

export function childEnvironment(env, labels) {
  const merged = Object.fromEntries(Object.entries({ ...labelsFromEnv(env).labels, ...labels }).sort(([a], [b]) => a.localeCompare(b)));
  // The session calling `run` is the parent; outside an agent the parent an
  // outer run named carries through.
  const host = detectHostAgent(env).agent;
  const parent = identifierOrUndefined(host ? hostSessionId(host, env).sessionId : undefined) ?? parentFromEnv(env).parent;
  const out = { ...env };
  for (const name of ['TOKENWATCH_LABELS', 'CC_TW_LABELS', 'TOKENWATCH_PARENT_SESSION', 'CC_TW_PARENT_SESSION']) delete out[name];
  if (Object.keys(merged).length) out.TOKENWATCH_LABELS = out.CC_TW_LABELS = JSON.stringify(merged);
  if (parent) out.TOKENWATCH_PARENT_SESSION = out.CC_TW_PARENT_SESSION = parent;
  return { env: out, labels: merged, parent };
}

export function runLabelled(config, args, env = process.env) {
  const split = args.indexOf('--');
  const parsed = parseLabelArgs(split === -1 ? args : args.slice(0, split));
  const [command, ...rest] = split === -1 ? [] : args.slice(split + 1);
  if (!command || parsed.rest.length) {
    process.stderr.write('usage: tokenwatch run [--label key=value ...] -- <command> [args]\n');
    return Promise.resolve(2);
  }
  if (parsed.dropped) process.stderr.write(`tokenwatch run: ${parsed.dropped} label(s) dropped (unknown key or not a short word)\n`);
  const child = childEnvironment(env, parsed.labels);
  const run = { run_id: crypto.randomUUID(), labels: child.labels, parent_session: child.parent, started: new Date().toISOString() };
  const note = () => {
    if (!config) return;
    try {
      run.project_id ??= repositoryIdentity(process.cwd(), config.projectSalt).project_id;
      writeRun(config, run);
    } catch (error) {
      recordError(config, 'run', error);
    }
  };
  note();
  return new Promise((resolve) => {
    if (process.platform !== 'win32' && !command.includes('/') && !findOnPath(command, child.env)) {
      process.stderr.write(`tokenwatch run: ${command}: command not found\n`);
      resolve(127);
      return;
    }
    const spawned = spawnPortable(command, rest, { stdio: 'inherit', env: child.env, windowsHide: true });
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT', 'SIGUSR1', 'SIGUSR2'];
    // A terminal's interrupt and quit reach the whole process group, so the
    // command already has them: they are only held here until it ends.
    const forward = (signal) => {
      if (signal === 'SIGINT' || signal === 'SIGQUIT') return;
      try { spawned.kill(signal); } catch {}
    };
    for (const signal of signals) process.on(signal, forward);
    const finish = () => {
      for (const signal of signals) process.removeListener(signal, forward);
      run.ended = new Date().toISOString();
      note();
    };
    spawned.on('error', (error) => {
      finish();
      process.stderr.write(`tokenwatch run: ${command}: ${error.code ?? 'cannot be started'}\n`);
      resolve(error.code === 'ENOENT' ? 127 : 126);
    });
    spawned.on('exit', (code, signal) => {
      finish();
      if (!signal) { resolve(code ?? 1); return; }
      // Die of the same signal, so the caller sees what it would have seen.
      process.kill(process.pid, signal);
      setTimeout(() => resolve(128 + (os.constants.signals[signal] ?? 0)), 200);
    });
  });
}
