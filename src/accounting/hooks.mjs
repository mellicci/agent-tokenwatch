import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureDir } from '../fs-util.mjs';
import { identifierOrUndefined } from '../privacy.mjs';
import { labelsFromEnv, parentFromEnv } from './labels.mjs';
import { indexFile } from './index.mjs';
import { accountingDir, noteFile, sweepStampFile } from './paths.mjs';
import { repositoryIdentity } from './repository.mjs';
import { appendNote, recordError } from './store.mjs';

// What a Claude Code session start and end add to accounting: a note of the
// labels and parent the session was given, and an import that runs beside the
// agent, never inside the hook. A session's end imports that session; a start
// begins a sweep for all the others, at most once an hour, which is what picks
// up crashed and killed sessions.
const BIN = fileURLToPath(new URL('../../bin/tokenwatch.mjs', import.meta.url));
export const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const CLAIM_STALE_MS = 60 * 1000;

// Whether this process is the one to start the hour's sweep. A stamp far in the
// future (a clock that jumped) counts as old.
export function claimSweep(config, now = Date.now()) {
  const stamp = sweepStampFile(config);
  const fresh = () => {
    try { return Math.abs(now - Number(fs.readFileSync(stamp, 'utf8'))) < SWEEP_INTERVAL_MS; } catch { return false; }
  };
  if (fresh()) return false;
  ensureDir(path.dirname(stamp));
  const claim = `${stamp}.claim`;
  try { fs.closeSync(fs.openSync(claim, 'wx', 0o600)); } catch {
    // A claim left by a process that died would stop every later sweep.
    try { if (Math.abs(Date.now() - fs.statSync(claim).mtimeMs) > CLAIM_STALE_MS) fs.unlinkSync(claim); } catch {}
    return false;
  }
  try {
    if (fresh()) return false;
    fs.writeFileSync(stamp, String(now), { mode: 0o600 });
    return true;
  } finally {
    try { fs.unlinkSync(claim); } catch {}
  }
}

export function startDetached(config, configFile, args, env = process.env, spawnProcess = spawn) {
  // Without a config file the child would fall back to whatever home the
  // environment names, which may not be this one: then nothing is started.
  if (typeof configFile !== 'string' || !fs.existsSync(configFile)) return;
  const childEnv = { ...env, TOKENWATCH_CONFIG: configFile };
  try {
    const child = spawnProcess(process.execPath, [BIN, ...args], { detached: true, stdio: 'ignore', env: childEnv, windowsHide: true });
    child.on('error', (error) => recordError(config, 'spawn', error));
    child.unref();
    return child.pid;
  } catch (error) {
    recordError(config, 'spawn', error);
  }
}

const IMPORT_SLOTS = 2;
const SLOT_STALE_MS = 30 * 60 * 1000;
const slotFile = (config, slot) => path.join(accountingDir(config), 'slots', String(slot));
const holder = (file) => { try { return Number(fs.readFileSync(file, 'utf8')); } catch { return undefined; } };
const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
};

// A slot is a file naming the process that imports. One whose process is gone,
// or that is far older than any import takes, is free again.
function takeSlot(config) {
  ensureDir(path.dirname(slotFile(config, 0)));
  for (let attempt = 0; attempt < 2; attempt += 1) {
    for (let slot = 0; slot < IMPORT_SLOTS; slot += 1) {
      const file = slotFile(config, slot);
      try { fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 }); return slot; } catch {}
      try {
        if (!alive(holder(file)) || Date.now() - fs.statSync(file).mtimeMs > SLOT_STALE_MS) fs.unlinkSync(file);
      } catch {}
    }
  }
  return undefined;
}

function holdSlot(config, slot, pid) {
  try { fs.writeFileSync(slotFile(config, slot), String(pid)); } catch {}
}

export function releaseSlot(config, slot, pid = process.pid) {
  if (!Number.isInteger(slot) || slot < 0 || slot >= IMPORT_SLOTS) return;
  if (holder(slotFile(config, slot)) !== pid) return;
  try { fs.unlinkSync(slotFile(config, slot)); } catch {}
}

const installed = (config) => {
  try { return Object.keys(JSON.parse(fs.readFileSync(config.installStateFile, 'utf8')).installs ?? {}).length > 0; } catch { return false; }
};

// What a session was given when it started or ended, by its own id. Of the
// payload only the id, the event, the source and the folder are used.
function noteSession(config, agent, sessionId, event, payload, env, now) {
  const labels = labelsFromEnv(env);
  const inherited = parentFromEnv(env);
  const identity = repositoryIdentity(payload.cwd, config.projectSalt);
  appendNote(config, agent, sessionId, {
    ts: new Date(now).toISOString(),
    event: event === 'SessionStart' ? 'start' : 'end',
    ...(event === 'SessionStart' && payload?.source === 'resume' ? { resumed: true } : {}),
    ...(Object.keys(labels.labels).length ? { labels: labels.labels } : {}),
    ...(labels.dropped + inherited.dropped ? { dropped: labels.dropped + inherited.dropped } : {}),
    ...(labels.conflict || inherited.conflict ? { conflict: true } : {}),
    ...(inherited.parent && inherited.parent !== sessionId ? { parent_session: inherited.parent } : {}),
    ...identity
  });
  indexFile(config, noteFile(config, agent, sessionId));
}

export function accountHook(config, configFile, eventName, payload, { agent = 'claude', env = process.env, spawnProcess, now = Date.now() } = {}) {
  const event = payload?.hook_event_name ?? eventName;
  if (event !== 'SessionStart' && event !== 'SessionEnd') return;
  const sessionId = identifierOrUndefined(payload?.session_id);
  if (!sessionId) return;
  noteSession(config, agent, sessionId, event, payload, env, now);
  // Codex has no session-end hook: its files are a sweep's to import.
  if (agent !== 'claude' || config.accounting?.auto !== true) return;   // opt-in: only an explicit `auto: true` reads session files in the background
  if (event === 'SessionEnd') {
    const file = payload.transcript_path;
    if (typeof file === 'string' && file.endsWith('.jsonl') && fs.existsSync(file)) {
      // At most two imports run at once; a session ending meanwhile is the sweep's.
      const slot = takeSlot(config);
      if (slot === undefined) return;
      const pid = startDetached(config, configFile, ['import', '--session', file, '--background', '--slot', String(slot)], env, spawnProcess);
      if (pid) holdSlot(config, slot, pid);
      else releaseSlot(config, slot);
    }
  } else if (installed(config) && claimSweep(config, now)) {
    // Only an installed Tokenwatch sweeps: a scratch home a hook was pointed at
    // for one run must not fill with every session on the machine.
    startDetached(config, configFile, ['sweep', '--background'], env, spawnProcess);
  }
}
