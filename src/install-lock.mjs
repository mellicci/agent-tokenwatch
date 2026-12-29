import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createJsonExclusively, ensureDir } from './fs-util.mjs';

// One install, repair or uninstall at a time: two at once each save a record
// over the other's, and an uninstall then leaves hooks behind.
const UNREADABLE_STALE_MS = 60 * 1000;

// When a process began, so that another one that got its number later is not
// taken for it. Undefined where the system does not say.
export function processStart(pid) {
  try {
    if (process.platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    }
    if (process.platform === 'darwin') return spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', windowsHide: true }).stdout.trim() || undefined;
  } catch {}
  return undefined;
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

const textOf = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return undefined; } };

function dead(file, text) {
  let holder;
  try { holder = JSON.parse(text); } catch {
    try { return Date.now() - fs.statSync(file).mtimeMs > UNREADABLE_STALE_MS; } catch { return true; }
  }
  if (!alive(holder?.pid)) return true;
  const start = processStart(holder.pid);
  return Boolean(holder.start && start && holder.start !== start);
}

// The lock at `file` for this process: `release` when it is ours, else the
// process that holds it. One whose owner is gone is taken over.
export function takeLock(file) {
  ensureDir(path.dirname(file));
  const mine = { pid: process.pid, start: processStart(process.pid) };
  for (let attempt = 0; !createJsonExclusively(file, mine); attempt += 1) {
    const text = textOf(file);
    if (attempt < 3 && text === undefined) continue;
    if (attempt < 3 && dead(file, text)) {
      // Moved aside first, so of two that see it dead only one removes it.
      const aside = `${file}.${process.pid}.dead`;
      try {
        fs.renameSync(file, aside);
        if (textOf(aside) !== text) fs.linkSync(aside, file);
      } catch {}
      try { fs.unlinkSync(aside); } catch {}
      continue;
    }
    let pid;
    try { pid = JSON.parse(text).pid; } catch {}
    return { pid };
  }
  return { release: () => { try { fs.unlinkSync(file); } catch {} } };
}

export function withInstallLock(config, work) {
  const file = path.join(path.dirname(config.installStateFile), 'install.lock');
  const { release, pid } = takeLock(file);
  if (!release) throw new Error(`another tokenwatch install or uninstall${Number.isInteger(pid) ? ` (process ${pid})` : ''} is running; try again when it has ended (lock: ${file})`);
  try {
    return work();
  } finally {
    release();
  }
}
