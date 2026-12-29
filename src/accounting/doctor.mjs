import fs from 'node:fs';
import path from 'node:path';
import { startCommands } from './codex-hook.mjs';
import { recordFile } from './paths.mjs';
import { readHeader, readNotes, readRuns, readStatus, recordFiles, recordIntact, storeSize } from './store.mjs';

// What a silent hook or background import cannot say itself: when the last
// sweep ran, what failed last, what is on disk and not imported, how big the
// stores are.
const megabytes = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`;

// Whether Codex's hook is where install put it, as install wrote it. Whether
// the user approved it in Codex cannot be seen from here.
function codexHookChecks(config) {
  let installs = {};
  try { installs = JSON.parse(fs.readFileSync(config.installStateFile, 'utf8')).installs ?? {}; } catch {}
  return Object.entries(installs).filter(([, record]) => record.codex).map(([key, record]) => {
    const hook = record.codex.hook;
    let commands = [];
    try { commands = startCommands(JSON.parse(fs.readFileSync(hook.path, 'utf8'))); } catch {}
    const there = Boolean(hook?.command) && commands.includes(hook.command) && fs.existsSync(hook.launcher);
    const changed = !there && commands.some((command) => hook?.launcher && command.includes(hook.launcher));
    const detail = there
      ? `the Codex hook is installed in ${hook.path}. Codex runs it only once approved with /hooks, per CODEX_HOME and per hook text; this check cannot see that.`
      : changed ? `the Codex hook in ${hook.path}: its text changed since it was installed, so Codex asks for approval again. Reinstall, then approve it with /hooks.`
        : 'the Codex hook is absent: Codex sessions are not tied to labels. Reinstall for Codex, then approve it with /hooks.';
    return { id: `${key}:codex-hook`, status: there ? 'ok' : hook?.command ? 'warn' : 'info', detail };
  });
}

export function accountingChecks(config) {
  if (!config.accounting) return [];
  const checks = [];
  const status = readStatus(config);
  const sweep = status.last_sweep;
  checks.push(sweep
    ? { id: 'accounting:sweep', status: sweep.failed || sweep.unlisted ? 'warn' : 'ok',
      detail: `last sweep finished at ${sweep.finished}: ${sweep.sessions} sessions, ${sweep.imported} imported, ${sweep.failed} failed.${sweep.unlisted ? ` ${sweep.unlisted} transcript folder(s) could not be listed: what they hold is not counted.` : ''}${sweep.deferred?.length ? ` Left for the next sweep: ${sweep.deferred.join(', ')}.` : ''}${status.last_sweep_started > sweep.started ? ` A sweep started at ${status.last_sweep_started} has not finished.` : ''}` }
    : { id: 'accounting:sweep', status: 'info', detail: status.last_sweep_started
      ? `a sweep started at ${status.last_sweep_started} and has not finished.`
      : 'no sweep has run yet; run: tokenwatch sweep' });
  const error = status.last_error;
  checks.push(error
    ? { id: 'accounting:last-error', status: 'warn', detail: `last error at ${error.ts} in ${error.where}: ${error.code}. Run the same command by hand with TOKENWATCH_DEBUG=1 to see it.` }
    : { id: 'accounting:last-error', status: 'ok', detail: 'no accounting error recorded.' });
  // Doctor opens no session folder, so this counts what the hooks saw; a sweep
  // is what lists every session file.
  const badNotes = [];
  const notes = readNotes(config, badNotes);
  const badRuns = [];
  readRuns(config, badRuns);
  const badRecords = [];
  for (const file of recordFiles(config, badRecords)) {
    const header = readHeader(file);
    if (!header || !recordIntact(file, header)) badRecords.push(path.basename(file));
  }
  // The store's own file names, never what is in them.
  const broken = [['sessions', badRecords], ['notes', badNotes], ['runs', badRuns]]
    .flatMap(([dir, names]) => [...new Set(names)].map((name) => `${dir}/${name.replace(/[^\w.-]/g, '?')}`));
  if (broken.length) {
    checks.push({ id: 'accounting:files', status: 'warn',
      detail: `${broken.length} accounting file(s) cannot be read in full: ${broken.slice(0, 10).join(', ')}${broken.length > 10 ? ', ...' : ''}. A sweep rewrites a session record; a broken note or run file stays until it is removed.` });
  }
  let waiting = 0;
  for (const note of notes.values()) if (!fs.existsSync(recordFile(config, note.agent, note.session_id))) waiting += 1;
  waiting = Math.max(waiting, sweep?.failed ?? 0);
  checks.push({ id: 'accounting:pending', status: waiting ? 'info' : 'ok',
    detail: `${waiting} session(s) seen by a hook or failed in the last sweep and not yet imported${waiting ? '; run: tokenwatch sweep' : ''}.` });
  checks.push(...codexHookChecks(config));
  const size = storeSize(config);
  checks.push({ id: 'accounting:size', status: 'info',
    detail: `ledger ${megabytes(size.ledger_bytes)}, accounting store ${megabytes(size.accounting_bytes)} in ${size.accounting_files} files. The accounting store is never pruned.` });
  let dropped = 0;
  let conflicts = 0;
  for (const note of notes.values()) {
    dropped += note.dropped;
    conflicts += note.conflicts;
  }
  if (dropped || conflicts) {
    checks.push({ id: 'accounting:labels', status: 'warn',
      detail: `${dropped} inherited label(s) or parent id(s) dropped as not a known key or short word; ${conflicts} session(s) where TOKENWATCH_ and CC_TW_ differed (TOKENWATCH_ was used).` });
  }
  return checks;
}
