import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureDir } from '../fs-util.mjs';
import { OutOfTime } from './deadline.mjs';
import { accountingDir, sessionKey } from './paths.mjs';
import { ANSWER, noteRows, readRecord } from './store.mjs';

// What lets a question about one session or one label read only its own
// records: one empty file per fact and per stored file that says it, all in one
// directory. Each record and note also has a stamp of the state it was marked
// in, with the number of its markers. Whatever has no current stamp (written by
// an older copy, or since) or fewer markers than the stamp says is marked again
// before the next answer; deleting the directory rebuilds it. A new layout
// takes a new number.
const INDEX_VERSION = 2;

export const indexDir = (config) => path.join(accountingDir(config), 'index', `v${INDEX_VERSION}`);

// Ids and label values as parts of a file name: no '~' (the separator), '=',
// ':' or a capital, which a file system that ignores case would merge.
const encode = (text) => encodeURIComponent(String(text)).replaceAll('.', '%2E').replaceAll('*', '%2A')
  .replaceAll('~', '%7E').replace(/%[0-9A-F]{2}|[A-Z]/g, (found) => (found[0] === '%' ? found : `^${found.toLowerCase()}`));
const decode = (text) => decodeURIComponent(text.replace(/\^([a-z])/g, (all, letter) => letter.toUpperCase()));
export const entryName = (agent, sessionId) => `${agent}=${encode(sessionId)}`;
const entryOf = (name) => {
  const at = name.indexOf('=');
  return { agent: name.slice(0, at), session_id: decode(name.slice(at + 1)) };
};

const DAY_MS = 24 * 60 * 60 * 1000;
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const hash = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 24);

function names(dir) {
  try { return fs.readdirSync(dir); } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

// A name too long for a file system is kept inside its file.
const LONG = 200;
const fileName = (name) => (name.length > LONG ? `long~${hash(name)}` : name);

function write(config, name) {
  const file = path.join(indexDir(config), fileName(name));
  const once = () => fs.writeFileSync(file, name.length > LONG ? name : '', { flag: 'wx', mode: 0o600 });
  try { once(); } catch (error) {
    if (error.code === 'EEXIST') return;
    if (error.code !== 'ENOENT') throw error;
    ensureDir(path.dirname(file));
    try { once(); } catch (again) { if (again.code !== 'EEXIST') throw again; }
  }
}

function listing(config) {
  const dir = indexDir(config);
  const found = [];
  for (const name of names(dir)) {
    if (!name.startsWith('long~')) { found.push(name); continue; }
    const full = fs.readFileSync(path.join(dir, name), 'utf8');
    if (fileName(full) === name) found.push(full);
  }
  return found;
}

const remove = (config, name) => fs.rmSync(path.join(indexDir(config), fileName(name)), { force: true });
const stampOf = (stat) => `${Math.round(stat.mtimeMs * 1000)}-${stat.size}-${stat.ino}`;
// The stored file a marker or a stamp is of.
const sourceOf = (name) => (name.startsWith('done~') ? name.split('~')[1] : name.slice(name.lastIndexOf('~@') + 2));

// The key of the first answer a record holds: a copy of a session's beginning
// holds it too, whether or not the copy says where it came from.
export function firstAnswer(record) {
  let found;
  for (const [key, answer] of Object.entries(record.answers)) {
    const ts = String(answer[ANSWER.ts]);
    if (!found || ts < found[0] || (ts === found[0] && key < found[1])) found = [ts, key];
  }
  return found ? hash(`${record.agent}|${found[1]}`) : undefined;
}

function noteFacts(rows) {
  const facts = [];
  for (const row of rows) {
    const name = entryName(row.agent, row.session_id);
    for (const [key, value] of Object.entries(row.labels ?? {})) facts.push(['label', encode(key), encode(value), name]);
    if (typeof row.parent_session === 'string') facts.push(['parent', encode(row.parent_session), name]);
  }
  return facts;
}

function recordFacts(record) {
  const facts = [];
  const name = entryName(record.agent, record.session_id);
  if (typeof record.parent_session === 'string') facts.push(['parent', encode(record.parent_session), name]);
  for (const source of [...(record.forked_from ?? []), ...(record.copied_from ?? [])]) {
    facts.push(['link', name, entryName(record.agent, source)], ['link', entryName(record.agent, source), name]);
  }
  const started = Date.parse(record.first_ts);
  if (Number.isFinite(started)) facts.push(['time', day(started), String(started), name]);
  const first = firstAnswer(record);
  if (first) facts.push(['first', first, name]);
  return facts;
}

// Marks one stored file, `sessions/<key>.json` or `notes/<key>.jsonl`, and
// drops what `old` holds of it that is no longer so. The stamp is taken before
// the reading: a change in between leaves it stale. Null, and no stamp, when the
// file cannot be read.
function markFile(config, file, stat, old) {
  const source = path.basename(file);
  let facts;
  if (file.endsWith('.jsonl')) {
    // One reading: what is stamped is what was read, or nothing is.
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
    const bad = [];
    const rows = noteRows(text, file, bad);
    // A torn line is passed over; a file that gives no line at all is looked at apart.
    facts = !rows.length && bad.length ? [['unread', path.basename(file, '.jsonl')]] : noteFacts(rows);
  } else {
    const record = readRecord(file);
    if (!record) return null;
    facts = recordFacts(record);
  }
  const marks = new Set(facts.map((parts) => `${parts.join('~')}~@${source}`));
  for (const name of marks) write(config, name);
  const stamp = `done~${source}~${stampOf(stat)}~${marks.size}`;
  write(config, stamp);
  for (const name of old) if (name !== stamp && !marks.has(name)) remove(config, name);
  return [...marks, stamp];
}

// Called by whoever writes a record or a note. A failure here costs the next
// question one reading, never a token: the file keeps no current stamp.
export function indexFile(config, file) {
  try {
    const stat = fs.statSync(file);
    const source = path.basename(file);
    const old = listing(config).filter((name) => sourceOf(name) === source);
    markFile(config, file, stat, old);
  } catch {}
}

// Marks whatever is not marked as it stands, and returns what the markers say.
// Null when some file cannot be read or marked: the question is then answered
// from the whole store.
export function refreshIndex(config, tick = () => {}, { partial = false } = {}) {
  try {
    const held = new Map();
    for (const name of listing(config)) {
      const source = sourceOf(name);
      if (!held.has(source)) held.set(source, []);
      held.get(source).push(name);
    }
    let whole = true;
    for (const [kind, suffix] of [['sessions', '.json'], ['notes', '.jsonl']]) {
      const dir = path.join(accountingDir(config), kind);
      for (const source of names(dir)) {
        if (!source.endsWith(suffix)) continue;
        tick();
        const file = path.join(dir, source);
        let stat;
        try { stat = fs.statSync(file); } catch (error) {
          if (error.code !== 'ENOENT') whole = false;
          continue;
        }
        const old = held.get(source) ?? [];
        const current = `done~${source}~${stampOf(stat)}~`;
        const stamp = old.find((name) => name.startsWith(current));
        const stamps = old.filter((name) => name.startsWith('done~'));
        if (stamp && stamps.length === 1 && old.length - 1 === Number(stamp.slice(current.length))) continue;
        const marked = markFile(config, file, stat, old);
        if (marked) held.set(source, marked);
        else whole = false;
      }
    }
    // `partial`: what could be marked is enough to choose what to read next.
    return whole || partial ? snapshot(held) : null;
  } catch (error) {
    if (error instanceof OutOfTime) throw error;
    return null;
  }
}

// The markers by what they are asked by.
function snapshot(held) {
  const index = { label: new Map(), parent: new Map(), link: new Map(), first: new Map(), time: new Map(), unread: [] };
  const put = (map, key, value) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(value);
  };
  for (const list of held.values()) {
    for (const name of list) {
      const [kind, ...parts] = name.split('~');
      parts.pop();
      if (kind === 'label') put(index.label, parts[0], [parts[1], parts[2]]);
      else if (kind === 'time') put(index.time, parts[0], [Number(parts[1]), parts[2]]);
      else if (kind === 'unread') index.unread.push(parts[0]);
      else if (index[kind]) put(index[kind], parts[0], parts[1]);
    }
  }
  return index;
}

const listed = (map, key) => map.get(key) ?? [];

export const childSessions = (index, parentId) => listed(index.parent, encode(parentId)).map(entryOf);
export const linkedSessions = (index, agent, sessionId) => listed(index.link, entryName(agent, sessionId)).map(entryOf);
export const sameBeginning = (index, record) => {
  const first = firstAnswer(record);
  return first ? listed(index.first, first).map(entryOf) : [];
};
export const unreadNotes = (index) => index.unread;

// A label value asked for also means the runs started inside it.
export const labelMatches = (key, wanted, value) => value === wanted
  || (key.endsWith('_run') && typeof value === 'string' && value.startsWith(`${wanted}.`));

export function labelledSessions(index, key, wanted) {
  return listed(index.label, encode(key)).filter(([value]) => labelMatches(key, wanted, decode(value))).map(([, entry]) => entryOf(entry));
}

// Sessions whose first answer falls in the window of one of these runs.
export function sessionsStartedIn(index, runs) {
  const found = [];
  for (const run of runs) {
    const from = Date.parse(run.started);
    const to = Date.parse(run.ended);
    if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
    for (let at = Math.floor(from / DAY_MS); at <= Math.floor(to / DAY_MS); at += 1) {
      for (const [started, entry] of listed(index.time, day(at * DAY_MS))) {
        if (started >= from && started <= to) found.push(entryOf(entry));
      }
    }
  }
  return found;
}

// The names of the records there are, to tell a session never imported.
export function recordNames(config) {
  return new Set(names(path.join(accountingDir(config), 'sessions')));
}

export const recordName = (agent, sessionId) => `${sessionKey(agent, sessionId)}.json`;
