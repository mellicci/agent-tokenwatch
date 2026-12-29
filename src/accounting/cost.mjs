import fs from 'node:fs';
import path from 'node:path';
import { AGENT_NAMES } from '../constants.mjs';
import { priceAnswer, priceList } from './price.mjs';
import { ANSWER, fuller, noteAt, readNotes, readRecords, readRuns, readStatus } from './store.mjs';
import { scanLedger } from './ledger.mjs';
import { runsDir } from './paths.mjs';

export const COST_SCHEMA = 'tokenwatch-cost/1';
const KINDS = [['input', 'fresh'], ['cache_read', 'read'], ['cache_write', 'write'], ['cache_write_5m', 'write5m'], ['cache_write_1h', 'write1h'], ['output', 'output'], ['reasoning', 'reasoning']];

export const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
// Sessions whose only history is rows an earlier `tokenwatch import <agent>`
// put in the ledger (their files may be gone).
function ledgerRecords(imported, known, messages) {
  const records = new Map();
  for (const event of imported) {
    const agent = Object.keys(AGENT_NAMES).find((key) => AGENT_NAMES[key] === event.agent);
    if (!agent || known.has(`${agent}|${event.session_id}`) || messages.has(event.turn_id)) continue;
    let record = records.get(`${agent}|${event.session_id}`);
    if (!record) {
      record = { agent, session_id: event.session_id, project_id: event.project_id, project_how: 'directory', agents: {}, answers: {}, from_ledger: true };
      records.set(`${agent}|${event.session_id}`, record);
    }
    const usage = event.usage ?? {};
    const fresh = usage.semantics === 'cached_subset' && usage.input_total !== undefined
      ? Math.max(0, usage.input_total - (usage.cache_read ?? 0) - (usage.cache_write ?? 0)) : usage.input_fresh;
    const values = [fresh, usage.cache_read, usage.cache_write, usage.cache_write_5m, usage.cache_write_1h, usage.output, usage.reasoning];
    record.answers[event.turn_id] = [event.ts, event.model ?? null, ...values.map((value) => (value <= 1e12 ? value : null)), '', null, 0];
    if (!record.first_ts || event.ts < record.first_ts) record.first_ts = event.ts;
  }
  return [...records.values()];
}

const earliest = (a, b) => order(String(a.record.first_ts), String(b.record.first_ts))
  || order(a.record.session_id, b.record.session_id) || order(a.record.agent, b.record.agent);

// Whose an answer carried by several sessions is, from things that do not change
// as sessions grow: the one that wrote it under its own id; else the one the
// others were forked from; else the one whose file is oldest. With none of
// these it is not known, and said so.
function ownerOf(holders) {
  const own = holders.filter((holder) => !holder.answer[ANSWER.copied]);
  let left = own.length ? own : holders;
  const ids = new Set(left.map((holder) => holder.record.session_id));
  const roots = left.filter((holder) => !(holder.record.forked_from ?? (holder.record.parent_session ? [holder.record.parent_session] : []))
    .some((source) => ids.has(source)));
  if (roots.length) left = roots;
  if (left.length === 1) return { holder: left[0], known: true };
  const born = [...left].sort((a, b) => (a.record.born ?? 0) - (b.record.born ?? 0) || earliest(a, b));
  if (born.every((holder) => holder.record.born > 0) && born[0].record.born < born[1].record.born) return { holder: born[0], known: true };
  // A guess, shown as one: the shorter session, which a copy is not.
  const size = (holder) => Object.keys(holder.record.answers).length;
  return { holder: [...left].sort((a, b) => String(a.record.first_ts).localeCompare(String(b.record.first_ts)) || size(a) - size(b) || earliest(a, b))[0], known: false };
}

// Each answer counts once, however many session files carry it. Where the
// copies differ, the fullest figures are used.
export function deduplicate(records) {
  const found = new Map();
  for (const record of [...records].sort((a, b) => earliest({ record: a }, { record: b }))) {
    for (const [key, answer] of Object.entries(record.answers)) {
      const id = `${record.agent}|${key}`;
      const held = found.get(id);
      if (!held) found.set(id, { key, best: answer, holders: [{ record, answer }] });
      else {
        held.holders.push({ record, answer });
        held.best = fuller(held.best, answer);
      }
    }
  }
  const bySession = new Map();
  const at = (record) => bySession.get(`${record.agent}|${record.session_id}`);
  for (const record of records) bySession.set(`${record.agent}|${record.session_id}`, { record, answers: [], shared: [] });
  for (const { key, best, holders } of found.values()) {
    const { holder: { record, answer }, known } = holders.length > 1 ? ownerOf(holders) : { holder: holders[0], known: true };
    const merged = [answer[ANSWER.ts], ...best.slice(1, ANSWER.agent), answer[ANSWER.agent], best[ANSWER.speed], answer[ANSWER.copied]];
    at(record).answers.push({ key, answer: merged });
    if (!known) {
      const item = { id: `${record.agent}|${key}`, ts: merged[ANSWER.ts], holders: holders.map((each) => at(each.record)) };
      for (const each of item.holders) each.shared.push(item);
    }
  }
  for (const session of bySession.values()) session.answers.sort((a, b) => order(a.answer[ANSWER.ts], b.answer[ANSWER.ts]) || order(a.key, b.key));
  return bySession;
}

// A session no hook ever saw (Codex, or a run without hooks) is matched to a
// labelled run only when it began inside a run's window, in the same project
// where both are known.
function windowOf(runs, record) {
  if (!record.first_ts) return undefined;
  const found = runs.filter((run) => run.started && run.ended && record.first_ts >= run.started && record.first_ts <= run.ended
    && (!run.project_id || !record.project_id || run.project_id === record.project_id));
  if (!found.length) return undefined;
  // Nested runs cover one another; the innermost carries all the outer labels.
  // Two runs that disagree overlap, and then nothing is matched.
  const inner = [...found].sort((a, b) => order(b.started, a.started) || order(a.ended, b.ended))[0];
  const agrees = found.every((run) => Object.entries(run.labels ?? {}).every(([key, value]) => inner.labels?.[key] === value));
  return agrees ? inner : undefined;
}

const linkOf = (labels, parent) => (Object.keys(labels).length ? 'label' : parent ? 'session' : 'unknown');

// The link that held at one time in a session: what an answer (or a status line
// reading) of that time belongs to.
export function linkAt(session, ts) {
  if (!session.note) return session.fixed;
  const row = noteAt(session.note.list, ts);
  const labels = row?.labels ?? {};
  let parent = session.record.parent_session ?? row?.parent_session;
  if (parent === session.record.session_id) parent = undefined;
  return { how: linkOf(labels, parent), labels, parent };
}

export const linkKey = (link) => JSON.stringify([link.how, link.labels, link.parent ?? null]);

// A session with several links is split into one part per link.
function split(session) {
  const parts = new Map();
  const part = (link, first) => {
    const key = linkKey(link);
    if (!parts.has(key)) parts.set(key, { ...link, key, first_ts: first, answers: [] });
    return parts.get(key);
  };
  for (const item of session.answers) part(linkAt(session, item.answer[ANSWER.ts]), item.answer[ANSWER.ts]).answers.push(item);
  if (!parts.size) part(session.note ? linkAt(session, String(session.note.list.at(-1).ts)) : session.fixed, session.record.first_ts);
  return [...parts.values()];
}

// Every session with its owned answers and its links, each link with how it
// was made.
export async function loadAccounting(config) {
  const bad = [];
  const records = readRecords(config, bad);
  const { statusLine, imported } = await scanLedger(config);
  const known = new Set(records.map((record) => `${record.agent}|${record.session_id}`));
  const messages = new Set();
  for (const record of records) for (const key of Object.keys(record.answers)) messages.add(key.split('|')[0]);
  // Broken note and run files are kept apart: each concerns one session only.
  const badNotes = [];
  const notes = readNotes(config, badNotes);
  const badRuns = [];
  const runs = readRuns(config, badRuns);
  return assemble(config, { records: [...records, ...ledgerRecords(imported, known, messages)], notes, badNotes, runs, badRuns, statusLine, bad });
}

export function assemble(config, { records, notes, badNotes, runs, badRuns, statusLine, bad }) {
  const sessions = deduplicate(records);
  let brokenRunMs = -Infinity;
  for (const name of badRuns) {
    try { brokenRunMs = Math.max(brokenRunMs, fs.statSync(path.join(runsDir(config), name)).mtimeMs); } catch {}
  }
  const badStatus = [];
  readStatus(config, badStatus);
  for (const [key, session] of sessions) {
    const { record } = session;
    const note = notes.get(key);
    session.note = note;
    const better = note?.project_how === 'repository' && record.project_how !== 'repository' ? note : record;
    session.project_id = better.project_id ?? note?.project_id;
    session.worktree = better.worktree;
    session.branch = record.branch ?? note?.head_branch;
    if (!note) {
      const parent = record.parent_session === record.session_id ? undefined : record.parent_session;
      session.fixed = { how: linkOf({}, parent), labels: {}, parent };
      const run = parent ? undefined : windowOf(runs, { ...record, project_id: session.project_id });
      if (run) session.fixed = { how: 'time-window', labels: { ...run.labels }, parent: run.parent_session === record.session_id ? undefined : run.parent_session };
    }
    session.parts = split(session);
    // What the whole session carries: the labels every part agrees on.
    const [first, ...others] = session.parts;
    session.labels = Object.fromEntries(Object.entries(first.labels).filter(([name, value]) => others.every((part) => part.labels[name] === value)));
    session.how = session.parts.find((part) => part.how !== 'unknown')?.how ?? 'unknown';
    session.parent = session.parts.find((part) => part.parent)?.parent;
  }
  return { sessions, notes, runs, statusLine, brokenRunMs, brokenRuns: new Set(badRuns).size, brokenNotes: new Set(badNotes), unreadable: new Set(bad).size, unreadableStatus: badStatus.length };
}
