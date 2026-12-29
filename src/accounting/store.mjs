import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, writeTextAtomic, atomicWriteJson } from '../fs-util.mjs';
import { AGENT_NAMES } from '../constants.mjs';
import { accountingDir, noteFile, recordFile, runsDir, statusFile } from './paths.mjs';

export const RECORD_VERSION = 1;
const HEADER_BYTES = 1024;

// Positions in one stored answer.
export const ANSWER = { ts: 0, model: 1, fresh: 2, read: 3, write: 4, write5m: 5, write1h: 6, output: 7, reasoning: 8, agent: 9, speed: 10, copied: 11 };

// A record is three lines: a short header, which the sweep reads alone to know
// whether the session's files have changed; the body; and what was read of each
// file, so a grown session reads only the files that changed. All are replaced
// together, so none can describe a body it did not come with.
export function readHeader(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(HEADER_BYTES);
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const header = JSON.parse(buffer.toString('utf8', 0, read).split('\n', 1)[0]);
    return header?.v === RECORD_VERSION ? header : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// A store file is a cache of what was seen: one that cannot be read or holds
// something else is treated as absent, and named in `bad` by whoever asks.
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const note = (bad, file, error) => { if (error?.code !== 'ENOENT') bad?.push(path.basename(file)); };

function readObject(file, bad) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (isObject(value)) return value;
    bad?.push(path.basename(file));
  } catch (error) {
    note(bad, file, error);
  }
  return undefined;
}

// Whether a record is as long as its header says it was written.
export function recordIntact(file, header) {
  if (header.bytes === undefined) return true;
  try { return fs.statSync(file).size === header.bytes; } catch { return false; }
}

export function readRecord(file, bad) {
  try {
    const [first, second] = fs.readFileSync(file, 'utf8').split('\n');
    if (JSON.parse(first)?.v === RECORD_VERSION) {
      const record = JSON.parse(second);
      if (isObject(record) && AGENT_NAMES[record.agent] && typeof record.session_id === 'string'
        && isObject(record.answers) && Object.values(record.answers).every(Array.isArray)) return record;
    }
    bad?.push(path.basename(file));
  } catch (error) {
    note(bad, file, error);
  }
  return undefined;
}

// Per file of a record, under a hash of its name: [size and time, malformed,
// oversized, unkeyed, rejected, implausible, mark of the beginning].
export function readFileStates(file) {
  try {
    const [first, , third] = fs.readFileSync(file, 'utf8').split('\n');
    const states = JSON.parse(first)?.v === RECORD_VERSION && third ? JSON.parse(third) : {};
    return isObject(states) && Object.values(states).every(Array.isArray) ? states : {};
  } catch {
    return {};
  }
}

export function writeRecord(config, record, signature, files = {}, summary = {}) {
  const file = recordFile(config, record.agent, record.session_id);
  ensureDir(path.dirname(file));
  const rest = `${JSON.stringify(record)}\n${JSON.stringify(files)}\n`;
  // The header carries the whole file's length, so a cut file is seen as such.
  const head = (bytes) => `${JSON.stringify({ v: RECORD_VERSION, sig: signature, ...summary, bytes })}\n`;
  let bytes = 0;
  while (bytes !== Buffer.byteLength(head(bytes) + rest)) bytes = Buffer.byteLength(head(bytes) + rest);
  writeTextAtomic(file, head(bytes) + rest);
}

function listFiles(dir, suffix, bad) {
  try { return fs.readdirSync(dir).filter((name) => name.endsWith(suffix)).sort().map((name) => path.join(dir, name)); } catch (error) { note(bad, dir, error); return []; }
}

export const recordFiles = (config, bad) => listFiles(path.join(accountingDir(config), 'sessions'), '.json', bad);

export function readRecords(config, bad) {
  return recordFiles(config, bad).map((file) => readRecord(file, bad)).filter(Boolean);
}

// One appended line per hook call: small enough to be written whole, so two
// hooks of one session never overwrite each other.
export function appendNote(config, agent, sessionId, note) {
  const file = noteFile(config, agent, sessionId);
  ensureDir(path.dirname(file));
  fs.appendFileSync(file, `${JSON.stringify({ agent, session_id: sessionId, ...note })}\n`, { mode: 0o600 });
}

// The rows of one note file.
export function readNoteFile(file, bad) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) { note(bad, file, error); return []; }
  return noteRows(text, file, bad);
}

export function noteRows(text, file, bad) {
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch {}
    if (isObject(row) && typeof row.session_id === 'string') rows.push(row);
    else bad?.push(path.basename(file));
  }
  return rows;
}

// The notes of one session: every hook row in time order (labels and parent hold
// from one row to the next), and the folded links that belong to the session.
export function readNotes(config, bad, files) {
  const notes = new Map();
  for (const file of files ?? listFiles(path.join(accountingDir(config), 'notes'), '.jsonl', bad)) {
    const rows = readNoteFile(file, bad);
    rows.sort((a, b) => String(a.ts).localeCompare(String(b.ts)) || JSON.stringify(a).localeCompare(JSON.stringify(b)));
    for (const row of rows) {
      const key = `${row.agent}|${row.session_id}`;
      const held = notes.get(key) ?? { agent: row.agent, session_id: row.session_id, list: [], dropped: 0, conflicts: 0, ts: row.ts };
      held.list.push(row);
      held.dropped = Math.max(held.dropped, Number(row.dropped) || 0);
      held.conflicts = Math.max(held.conflicts, row.conflict ? 1 : 0);
      for (const field of ['parent_session', 'project_id', 'project_how', 'worktree', 'head_branch']) if (row[field]) held[field] = row[field];
      notes.set(key, held);
    }
  }
  return notes;
}

// The note whose labels hold at one time. Before the first note its labels
// hold too, unless that note says the session was resumed: what came earlier
// then belongs to whoever ran it before. A later end speaks for a start that no
// hook saw.
export function noteAt(list, ts) {
  let after = 0;
  while (after < list.length && String(list[after].ts) <= ts) after += 1;
  const before = list[after - 1];
  const next = list[after];
  if (!before) return next?.resumed ? undefined : next;
  return before.event === 'end' && next?.event === 'end' ? next : before;
}

// How full one copy of an answer's figures is.
export const weight = (answer) => (answer[ANSWER.output] ?? 0) * 1e12 + (answer[ANSWER.fresh] ?? 0) + (answer[ANSWER.read] ?? 0) + (answer[ANSWER.write] ?? 0);

// The fuller of two copies, whichever order they are given in.
export function fuller(a, b) {
  return weight(b) > weight(a) || (weight(a) === weight(b) && JSON.stringify(b) < JSON.stringify(a)) ? b : a;
}

export function writeRun(config, run) {
  ensureDir(runsDir(config));
  atomicWriteJson(path.join(runsDir(config), `${run.run_id}.json`), run);
}

export function readRuns(config, bad) {
  return listFiles(runsDir(config), '.json', bad).map((file) => readObject(file, bad)).filter(Boolean);
}

export function readStatus(config, bad) {
  return readObject(statusFile(config), bad) ?? {};
}

// Read-modify-write of a diagnostics file: a lost update between two processes
// costs a timestamp, never a token.
export function updateStatus(config, patch) {
  try {
    ensureDir(accountingDir(config));
    atomicWriteJson(statusFile(config), { ...readStatus(config), ...patch });
  } catch {}
}

// An error is kept as where it happened and its code. Never its message, which
// can quote a path or a line of a session file.
export function recordError(config, where, error) {
  const code = typeof error?.code === 'string' ? error.code : error?.name ?? 'Error';
  updateStatus(config, { last_error: { ts: new Date().toISOString(), where, code: String(code).replace(/[^A-Za-z0-9_]/g, '_').slice(0, 40) } });
}

export function storeSize(config) {
  let bytes = 0;
  let files = 0;
  const walk = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else { try { bytes += fs.statSync(file).size; files += 1; } catch {} }
    }
  };
  walk(accountingDir(config));
  let ledger = 0;
  try { ledger = fs.statSync(config.dataFile).size; } catch {}
  return { accounting_bytes: bytes, accounting_files: files, ledger_bytes: ledger };
}
