import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MAX_IMPORT_DIR_DEPTH } from '../constants.mjs';
import { identifierOrUndefined } from '../privacy.mjs';
import { readHeader, recordIntact } from '../accounting/store.mjs';
import { recordFile } from '../accounting/paths.mjs';
import { resolveSessionDir } from './sessions.mjs';

// Which sessions have files on disk, by name and size alone: listing them opens
// no session file (`beginningMark` hashes two pieces of one, parsing nothing). A Claude session is `<project>/<id>.jsonl` plus everything
// under `<project>/<id>/` (its subagents); a Codex session is one rollout file.
const CODEX_ID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const WANTED = /(\.jsonl|\.meta\.json)$/;

// A folder or file that is there but cannot be looked at is named in `unlisted`:
// whatever it holds is missing from every figure.
const gone = (error) => error?.code === 'ENOENT' || error?.code === 'ENOTDIR';

// `unlisted` maps each such place to the session it belongs to, or null.
function entriesOf(dir, unlisted, sessionId = null) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch (error) {
    if (!gone(error)) unlisted?.set(dir, sessionId);
    return [];
  }
}

// What a file name may be printed or stored as: an id, never an address.
export const fileId = (name) => (name.includes('@') ? undefined : identifierOrUndefined(name));

export const nameHash = (name) => crypto.createHash('sha256').update(name).digest('hex').slice(0, 16);

// A mark of a file's first `size` bytes, from two pieces of them: a file that
// only grew keeps it.
const MARK_BYTES = 4096;

export function beginningMark(file, size) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.alloc(MARK_BYTES);
    for (const at of [0, Math.max(0, size - MARK_BYTES)]) {
      const read = fs.readSync(fd, buffer, 0, Math.min(MARK_BYTES, size), at);
      hash.update(buffer.subarray(0, read));
    }
    return hash.digest('hex').slice(0, 16);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function walk(dir, out, unlisted, sessionId = null, depth = 0) {
  if (depth > MAX_IMPORT_DIR_DEPTH) return;
  for (const entry of entriesOf(dir, unlisted, sessionId)) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file, out, unlisted, sessionId, depth + 1);
    else if (entry.isFile() && WANTED.test(entry.name)) out.push(file);
  }
}

// A file name is printed by the reports: one that is no identifier (control
// characters, a path) is counted under a hash of itself.
const sessionName = (name) => fileId(name) ?? `unnamed-${nameHash(name)}`;

function addFile(units, agent, sessionId, file, rel, unlisted, tick) {
  tick?.();
  const id = sessionName(sessionId);
  let stat;
  try { stat = fs.statSync(file); } catch (error) {
    if (!gone(error)) unlisted?.set(`${path.dirname(file)}|${id}`, id);
    return;
  }
  const key = `${agent}|${id}`;
  if (!units.has(key)) units.set(key, { agent, session_id: id, files: [] });
  units.get(key).files.push({ file, rel, size: stat.size, mtimeMs: stat.mtimeMs, born: stat.birthtimeMs });
}

export function codexSessionId(file) {
  const stem = path.basename(file, '.jsonl');
  return CODEX_ID.exec(stem)?.[1] ?? stem;
}

// `only` names one session, `wanted` chooses among all; neither looks further
// into a session it passes over.
function claudeProject(units, dir, only, unlisted, wanted = () => true, tick) {
  for (const entry of entriesOf(dir, unlisted)) {
    const file = path.join(dir, entry.name);
    if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      const id = entry.name.slice(0, -6);
      if ((!only || id === only) && wanted('claude', sessionName(id))) addFile(units, 'claude', id, file, entry.name, unlisted, tick);
    } else if (entry.isDirectory() && (!only || entry.name === only) && wanted('claude', sessionName(entry.name))) {
      const found = [];
      walk(file, found, unlisted, sessionName(entry.name));
      for (const each of found) addFile(units, 'claude', entry.name, each, path.relative(dir, each), unlisted, tick);
    }
  }
}

function finish(units) {
  const out = [];
  for (const unit of units.values()) {
    // Only a .meta.json and no transcript is not a session.
    if (!unit.files.some((entry) => entry.file.endsWith('.jsonl'))) continue;
    unit.files.sort((a, b) => a.rel.localeCompare(b.rel) || a.file.localeCompare(b.file));
    unit.signature = crypto.createHash('sha256')
      .update(unit.files.map((entry) => `${entry.rel}|${entry.size}|${entry.mtimeMs}`).join('\n')).digest('hex').slice(0, 32);
    unit.mtimeMs = Math.max(...unit.files.map((entry) => entry.mtimeMs));
    out.push(unit);
  }
  return out.sort((a, b) => a.agent.localeCompare(b.agent) || a.session_id.localeCompare(b.session_id));
}

// Every session on disk, or only the one named.
export function discoverSessions(config, { env = process.env, sessionId, unlisted, wanted, tick } = {}) {
  const units = new Map();
  const claude = resolveSessionDir('claude', config, env);
  if (claude) {
    for (const project of entriesOf(claude, unlisted)) {
      if (!project.isDirectory()) continue;
      const dir = path.join(claude, project.name);
      if (sessionId && !fs.existsSync(path.join(dir, `${sessionId}.jsonl`)) && !fs.existsSync(path.join(dir, sessionId))) continue;
      claudeProject(units, dir, sessionId, unlisted, wanted, tick);
    }
  }
  const codex = resolveSessionDir('codex', config, env);
  if (codex) {
    const found = [];
    walk(codex, found, unlisted);
    for (const file of found) {
      if (!path.basename(file).startsWith('rollout-') || !file.endsWith('.jsonl')) continue;
      const id = codexSessionId(file);
      if ((!sessionId || id === sessionId) && (!wanted || wanted('codex', sessionName(id)))) addFile(units, 'codex', id, file, path.basename(file), unlisted, tick);
    }
  }
  return finish(units);
}

// The one session a session file belongs to, for a path handed in by a hook.
export function sessionOfFile(file) {
  const resolved = path.resolve(file);
  if (!resolved.endsWith('.jsonl')) return undefined;
  const units = new Map();
  const name = path.basename(resolved);
  if (name.startsWith('rollout-')) addFile(units, 'codex', codexSessionId(resolved), resolved, name);
  else {
    // A subagent's own file stands for its whole session.
    const parts = resolved.split(path.sep);
    const at = parts.lastIndexOf('subagents');
    const id = at > 0 ? parts[at - 1] : name.slice(0, -6);
    claudeProject(units, at > 0 ? parts.slice(0, at - 1).join(path.sep) : path.dirname(resolved), id);
  }
  return finish(units)[0];
}

// A session written this recently may still be running.
export const RUNNING_MS = 15 * 60 * 1000;

export const recentlyWritten = (mtimeMs, now = Date.now()) => Math.abs(now - mtimeMs) <= RUNNING_MS;

export function needsImport(config, unit) {
  const file = recordFile(config, unit.agent, unit.session_id);
  const header = readHeader(file);
  return header?.sig !== unit.signature || !recordIntact(file, header)
    // A half-written line was let pass; quiet since, it is read again.
    || Boolean(header.partial && !recentlyWritten(unit.mtimeMs));
}
