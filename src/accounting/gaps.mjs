import fs from 'node:fs';
import path from 'node:path';
import { beginningMark, discoverSessions, nameHash, recentlyWritten } from '../import/discover.mjs';
import { accountingDir, recordFile, sessionKey } from './paths.mjs';
import { readFileStates, readHeader, readNotes, readRecord, readStatus, recordFiles, recordIntact } from './store.mjs';

// What is known to be missing from a figure. One place, used by every report:
// a figure is complete only when nothing here names it.
export const LOSS_FIELDS = ['malformed_lines', 'oversized_lines', 'unkeyed_responses', 'implausible_figures', 'rejected_identifiers'];
// The ones that mean tokens are not counted; an answer without ids is counted.
const LOST = LOSS_FIELDS.filter((name) => name !== 'unkeyed_responses');

export const lossOf = (record) => LOST.reduce((sum, name) => sum + (record?.[name] ?? 0), 0);

const readable = (file) => {
  try { fs.accessSync(file, fs.constants.R_OK); return true; } catch { return false; }
};

// Whether a session's files only grew since its record was written: each file
// read then is still there, the same or longer with the same beginning.
function onlyGrew(unit, record) {
  const now = new Map(unit.files.map((entry) => [nameHash(entry.rel), entry]));
  const states = readFileStates(record);
  if (!Object.keys(states).length) return false;
  for (const [name, [state, , , , , , mark]] of Object.entries(states)) {
    const entry = now.get(name);
    if (!entry) return false;
    now.delete(name);
    const [size, mtimeMs] = String(state).split('|').map(Number);
    if (entry.size === size && entry.mtimeMs === mtimeMs) continue;
    if (!(entry.size > size) || !mark || beginningMark(entry.file, size) !== mark) return false;
  }
  return [...now.values()].every((entry) => readable(entry.file));
}

// Every session on disk with how its record stands against its files. A report
// imports nothing: of a file that grew, two pieces are hashed and none is read
// as records. `running` is a stored session still being written, whose missing
// part is new and nothing else; `starting` one being written with no record yet,
// of which nothing is counted.
export function sessionStates(config, env = process.env, unlisted = new Map(), wanted) {
  const now = Date.now();
  const status = readStatus(config);
  const failed = new Set(Array.isArray(status.failed_sessions) ? status.failed_sessions : []);
  return discoverSessions(config, { env, unlisted, wanted }).map((unit) => {
    const file = recordFile(config, unit.agent, unit.session_id);
    const header = readHeader(file);
    const live = recentlyWritten(unit.mtimeMs, now) && !failed.has(sessionKey(unit.agent, unit.session_id));
    let state;
    if (header && recordIntact(file, header)) {
      if (header.sig === unit.signature) state = !header.partial ? 'fresh' : live ? 'running' : 'changed';
      else state = live && onlyGrew(unit, file) ? 'running' : 'changed';
    } else {
      // A record that is there but cut or damaged is not a session still running.
      state = !fs.existsSync(file) && live && unit.files.every((entry) => readable(entry.file)) ? 'starting' : 'absent';
    }
    return { key: `${unit.agent}|${unit.session_id}`, agent: unit.agent, session_id: unit.session_id, mtimeMs: unit.mtimeMs, files: unit.files, state };
  });
}

export function addLoss(sums, record) {
  for (const name of LOSS_FIELDS) if (record?.[name]) sums[name] = (sums[name] ?? 0) + record[name];
}

// The `unknown` entries for what is missing, in one fixed order, and whether
// any of them takes tokens out of the figures.
export function missing({ running = 0, starting = 0, waiting = 0, changed = 0, unlisted = 0, unreadable = 0, losses = {} }) {
  const unknown = [];
  if (running) unknown.push({ reason: 'session_still_running', count: running });
  if (starting) unknown.push({ reason: 'session_running_not_imported', count: starting });
  if (waiting) unknown.push({ reason: 'session_not_imported', count: waiting });
  if (changed) unknown.push({ reason: 'session_files_changed', count: changed });
  if (unlisted) unknown.push({ reason: 'unreadable_session_folder', count: unlisted });
  if (unreadable) unknown.push({ reason: 'unreadable_accounting_file', count: unreadable });
  for (const name of LOSS_FIELDS) if (losses[name]) unknown.push({ reason: name, count: losses[name] });
  // `lost`: something is missing that is not a running session's newest part.
  const lost = Boolean(starting || waiting || changed || unlisted || unreadable || lossOf(losses));
  return { unknown, incomplete: lost || Boolean(running), lost };
}

// For `analyze` and `export`, which read the ledger: everything on this machine
// that changed since `since` and is not in the accounting store, and what the
// stored sessions lost.
export function ledgerGaps(config, { env = process.env, since } = {}) {
  const sinceMs = since ? Date.parse(since) : -Infinity;
  const bad = [];
  const losses = {};
  for (const file of recordFiles(config, bad)) {
    const header = readHeader(file);
    if (!header || !recordIntact(file, header)) { bad.push(file); continue; }
    if (header.lost) addLoss(losses, header.lost);
    else addLoss(losses, readRecord(file, bad));
  }
  const badNotes = [];
  readNotes(config, badNotes);
  for (const name of badNotes) {
    let written = Infinity;
    try { written = fs.statSync(path.join(accountingDir(config), 'notes', name)).mtimeMs; } catch {}
    if (!(written < sinceMs)) bad.push(name);
  }
  // Session folders are looked at only once accounting has stored something
  // here: until then `analyze` and `export` open none.
  const unlisted = new Map();
  const states = fs.existsSync(path.join(accountingDir(config), 'sessions'))
    ? sessionStates(config, env, unlisted).filter((unit) => !(unit.mtimeMs < sinceMs)) : [];
  const found = missing({
    running: states.filter((unit) => unit.state === 'running').length,
    starting: states.filter((unit) => unit.state === 'starting').length,
    waiting: states.filter((unit) => unit.state === 'absent').length,
    changed: states.filter((unit) => unit.state === 'changed').length,
    unlisted: unlisted.size,
    unreadable: new Set(bad.map((name) => name.split(/[\\/]/).pop())).size,
    losses
  });
  return { ...found, asOfReading: found.incomplete && !found.lost };
}
