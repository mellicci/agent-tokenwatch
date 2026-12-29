import fs from 'node:fs';
import { assemble } from './cost.mjs';
import { scanLedgerFor } from './ledger.mjs';
import {
  childSessions, labelledSessions, labelMatches, linkedSessions, recordName, recordNames, refreshIndex, sameBeginning,
  sessionsStartedIn, unreadNotes
} from './index.mjs';
import { accountingDir, noteFile, recordFile } from './paths.mjs';
import { readNotes, readRecord, readRuns, readStatus } from './store.mjs';

// The part of the store a question about one session or some labels needs, in
// the shape `loadAccounting` gives for all of it, so the same figures follow:
// the sessions asked for, what they started, and every session that shares an
// answer with one of them (whose it is depends on all who hold it). Null when
// only the whole store can answer.
const AGENTS = ['claude', 'codex'];
const keyOf = (agent, sessionId) => `${agent}|${sessionId}`;

function intersect(sets) {
  const [first, ...others] = sets.map((list) => new Map(list.map((item) => [keyOf(item.agent, item.session_id), item])));
  return [...first].filter(([key]) => others.every((set) => set.has(key))).map(([, item]) => item);
}

export async function loadScoped(config, { session, wanted }) {
  const index = refreshIndex(config);
  if (!index) return null;
  const bad = [];
  const badRuns = [];
  const runs = readRuns(config, badRuns);
  const matching = session ? [] : runs.filter((run) => wanted.every(([key, value]) => labelMatches(key, value, run.labels?.[key])));
  const records = new Map();
  // Every session looked at, and whether what it started is looked at too.
  const seen = new Map();
  const queue = [];
  const add = (agent, sessionId, asked) => queue.push({ agent, sessionId, asked });
  const addAll = (list, asked) => { for (const item of list) add(item.agent, item.session_id, asked); };
  const started = (parent) => {
    addAll(childSessions(index, parent), true);
    addAll(sessionsStartedIn(index, runs.filter((run) => run.parent_session === parent)), true);
  };
  if (session) {
    for (const agent of AGENTS) add(agent, session, true);
  } else {
    addAll(intersect(wanted.map(([key, value]) => labelledSessions(index, key, value))), true);
    addAll(sessionsStartedIn(index, matching), true);
  }
  while (queue.length) {
    const { agent, sessionId, asked } = queue.pop();
    const key = keyOf(agent, sessionId);
    const known = seen.get(key);
    if (known === undefined) {
      const record = readRecord(recordFile(config, agent, sessionId), bad);
      if (record) records.set(key, record);
      addAll(linkedSessions(index, agent, sessionId), false);
      if (record) addAll(sameBeginning(index, record), false);
    } else if (known || !asked) continue;
    seen.set(key, Boolean(asked || known));
    if (asked) started(sessionId);
  }
  const unrecorded = recordNames(config);
  const hasRecord = (sessionId) => AGENTS.some((agent) => unrecorded.has(recordName(agent, sessionId)));
  const ids = new Set([...seen.keys()].map((key) => key.slice(key.indexOf('|') + 1)));
  if (session) ids.add(session);
  const recorded = new Set([...records.values()].map((record) => record.session_id));
  // History that is only ledger rows is shared out over the whole ledger.
  const { statusLine, ledgerOnly } = await scanLedgerFor(config, {
    ids, recorded, hasRecord,
    windows: matching.filter((run) => run.started && run.ended).map((run) => [run.started, run.ended])
  });
  if (ledgerOnly) return null;

  const badNotes = [];
  const noteFiles = [...seen.keys()].map((key) => noteFile(config, ...[key.slice(0, key.indexOf('|')), key.slice(key.indexOf('|') + 1)]));
  if (!session) for (const name of unreadNotes(index)) noteFiles.push(`${accountingDir(config)}/notes/${name}.jsonl`);
  const notes = readNotes(config, badNotes, [...new Set(noteFiles)].filter((file) => fs.existsSync(file)));
  const badStatus = [];
  readStatus(config, badStatus);
  const loaded = assemble(config, { records: [...records.values()], notes, badNotes, runs, badRuns, statusLine, bad });
  // A session with no record may still belong to a run by its time.
  const open = !session && (matching.length > 0 || badRuns.length > 0);
  loaded.wanted = (agent, sessionId) => seen.has(keyOf(agent, sessionId)) || (open && !unrecorded.has(recordName(agent, sessionId)));
  loaded.noteOf = (unit) => notes.get(unit.key) ?? readNotes(config, undefined, [noteFile(config, unit.agent, unit.session_id)]).get(unit.key);
  return loaded;
}
