import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The one Codex hook Tokenwatch adds, a SessionStart command in the user's
// hooks.json. Codex asks the user to approve a hook by its text (per
// CODEX_HOME), so the text names a small launcher whose path never moves; what
// the launcher runs may change with every upgrade. It prints nothing (Codex
// would give a SessionStart hook's output to the model) and never fails.
export const codexHooksFile = (env = process.env) => path.join(env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex'), 'hooks.json');

export const launcherPath = (config, platform = process.platform) =>
  path.join(path.dirname(config.installStateFile), 'bin', platform === 'win32' ? 'codex-hook.cmd' : 'codex-hook');

export const hookCommand = (launcher, platform = process.platform) =>
  (platform === 'win32' ? `"${launcher}"` : `/bin/sh '${launcher.replaceAll("'", `'\\''`)}'`);

export function launcherText({ node, cli, platform = process.platform }) {
  const quote = (text) => `'${text.replaceAll("'", `'\\''`)}'`;
  return platform === 'win32'
    ? `@echo off\r\n"${node}" "${cli}" hook codex SessionStart >nul 2>&1\r\nexit /b 0\r\n`
    : `#!/bin/sh\n# tokenwatch codex hook\n${quote(node)} ${quote(cli)} hook codex SessionStart >/dev/null 2>&1\nexit 0\n`;
}

const OURS = /[\\/]bin[\\/]codex-hook(\.cmd)?['"]?$/;

export function startCommands(document) {
  const entries = document?.hooks?.SessionStart;
  return (Array.isArray(entries) ? entries : []).flatMap((entry) => (Array.isArray(entry?.hooks) ? entry.hooks : []))
    .map((hook) => hook?.command).filter((command) => typeof command === 'string');
}

// `installed` or `absent` for the Codex home in use. Whether the user approved
// it cannot be told from here.
export function codexHookState(env = process.env) {
  try {
    return startCommands(JSON.parse(fs.readFileSync(codexHooksFile(env), 'utf8'))).some((command) => OURS.test(command)) ? 'installed' : 'absent';
  } catch {
    return 'absent';
  }
}
