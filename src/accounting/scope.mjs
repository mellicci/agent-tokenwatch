import fs from 'node:fs';
import path from 'node:path';
import { childSessions, labelledSessions, labelMatches, refreshIndex } from './index.mjs';
import { noteFile } from './paths.mjs';
import { repositoryIdentity } from './repository.mjs';
import { readRuns } from './store.mjs';

// Which sessions on disk a run can own (D4): those working in its folders,
// those a hook or a `run` record ties to its labels, and what the named
// sessions started. The sweep imports these and only lists the rest.
const HEAD_BYTES = 256 * 1024;

// Where a session worked, when it began and, for Codex, whose thread it is:
// from the first lines of its main file.
export const isoTime = (value) => {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
};

export function headOf(unit) {
  const main = unit.files.find(({ rel }) => !rel.includes(path.sep) && rel.endsWith('.jsonl')) ?? unit.files[0];
  const head = { file: main.file };
  let fd;
  try {
    fd = fs.openSync(main.file, 'r');
    const buffer = Buffer.alloc(Math.min(HEAD_BYTES, main.size));
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    for (const line of buffer.toString('utf8', 0, read).split('\n')) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const where = unit.agent === 'codex' ? row?.payload?.cwd : row?.cwd;
      if (!head.cwd && typeof where === 'string') head.cwd = where;
      // A time or nothing: the field is free text in a file, and it is printed.
      if (!head.started) head.started = isoTime(row?.timestamp);
      if (unit.agent === 'codex' && row?.type === 'session_meta' && row.payload?.session_id !== unit.session_id) head.parent = row.payload?.session_id;
      if (head.cwd && head.started) break;
    }
  } catch {} finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return head;
}

const inside = (folder, dir) => dir === folder || dir.startsWith(folder.endsWith(path.sep) ? folder : `${folder}${path.sep}`);
// Claude Code names a project's folder after the working folder.
const projectName = (folder) => folder.replace(/[^A-Za-z0-9]/g, '-');

function worksIn(folders, unit, head) {
  if (head.cwd) return folders.some((folder) => inside(folder, path.resolve(head.cwd)));
  const project = path.basename(path.dirname(head.file));
  return unit.agent === 'claude' && folders.some((folder) => project === projectName(folder) || project.startsWith(`${projectName(folder)}-`));
}

// Whether the folder a session recorded for itself is one of `folders` or below:
// 'unknown' when it recorded none and its project folder's name does not say.
export function inFolders(folders, unit, head = unit && headOf(unit)) {
  if (!unit) return 'unknown';
  if (head.cwd) return worksIn(folders, unit, head);
  return worksIn(folders, unit, head) ? true : 'unknown';
}

// A file the caller wrote: one absolute folder per line. Undefined when it is
// not that.
export function readFolders(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return undefined; }
  const folders = text.split(/\r?\n/).filter((line) => line.trim());
  return folders.every((folder) => path.isAbsolute(folder)) ? folders.map((folder) => path.resolve(folder)) : undefined;
}

export function ownable(config, units, { folders = [], labels = {}, sessions = [] }, tick = () => {}) {
  const index = refreshIndex(config, tick, { partial: true });
  // Without the markers a scope would be silently narrower: take everything.
  if (!index) return () => true;
  const wanted = Object.entries(labels);
  const runs = readRuns(config);
  const matching = wanted.length ? runs.filter((run) => wanted.every(([key, value]) => labelMatches(key, value, run.labels?.[key]))) : [];
  const resolved = folders.map((folder) => path.resolve(folder));
  const ids = new Set(sessions);
  if (wanted.length) {
    const [first, ...others] = wanted.map(([key, value]) => new Set(labelledSessions(index, key, value).map((item) => item.session_id)));
    for (const id of first) if (others.every((set) => set.has(id))) ids.add(id);
  }
  const heads = new Map();
  const head = (unit) => {
    tick();
    if (!heads.has(unit)) heads.set(unit, headOf(unit));
    return heads.get(unit);
  };
  const projects = new Map();
  const projectOf = (cwd) => {
    if (!projects.has(cwd)) projects.set(cwd, repositoryIdentity(cwd, config.projectSalt).project_id);
    return projects.get(cwd);
  };
  // No hook saw it, so only its time and project can tie it to such a run.
  const duringRun = (unit) => matching.length > 0 && !fs.existsSync(noteFile(config, unit.agent, unit.session_id))
    && matching.some((run) => {
      if (!(unit.mtimeMs >= Date.parse(run.started))) return false;
      const { started, cwd } = head(unit);
      if (run.ended && started && started > run.ended) return false;
      return !run.project_id || !cwd || !projectOf(cwd) || projectOf(cwd) === run.project_id;
    });
  for (const unit of units) {
    if ((resolved.length && worksIn(resolved, unit, head(unit))) || duringRun(unit)) ids.add(unit.session_id);
  }
  // Everything started from any of them, by a note, a record or a run record.
  const pending = units.filter((unit) => unit.agent === 'codex' && !ids.has(unit.session_id));
  const queue = [...ids];
  while (queue.length) {
    const parent = queue.pop();
    const children = [
      ...childSessions(index, parent).map((item) => item.session_id),
      ...pending.filter((unit) => head(unit).parent === parent).map((unit) => unit.session_id)
    ];
    for (const id of children) if (!ids.has(id)) { ids.add(id); queue.push(id); }
  }
  return (unit) => ids.has(unit.session_id);
}
