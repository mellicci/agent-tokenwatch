import fs from 'node:fs';
import path from 'node:path';
import { fingerprint, getPath } from '../normalize/common.mjs';
import { identifierOrUndefined } from '../privacy.mjs';
import { branchName, repositoryIdentity } from '../accounting/repository.mjs';
import { ANSWER, fuller, weight, readFileStates, readRecord, readStatus, recordError, updateStatus, writeRecord } from '../accounting/store.mjs';
import { accountingDir, recordFile, sessionKey, hasNote } from '../accounting/paths.mjs';
import { indexFile, refreshIndex } from '../accounting/index.mjs';
import { headOf, inFolders, ownable } from '../accounting/scope.mjs';
import { agentMeta } from '../accounting/agent-meta.mjs';
import { writeIds } from '../accounting/ids-file.mjs';
import { codexHookState } from '../accounting/codex-hook.mjs';
import { OutOfTime, ticker } from '../accounting/deadline.mjs';
import { takeLock } from '../install-lock.mjs';
import { LOSS_FIELDS } from '../accounting/gaps.mjs';
import { BUNDLED_PRICES, priceAnswer } from '../accounting/price.mjs';
import { loadPricing } from '../pricing.mjs';
import { AGENT_NAMES } from '../constants.mjs';
import { applyMapping, readContext } from './apply.mjs';
import { beginningMark, discoverSessions, fileId, nameHash, needsImport, recentlyWritten, sessionOfFile } from './discover.mjs';
import { resolveMapping } from './override.mjs';
import { readSessionRecords } from './reader.mjs';

// `import --session` and `sweep`: one session's files, read through the same
// closed mappings `tokenwatch import <agent>` uses, become that session's
// record. The record is a function of the files alone, so reading them again,
// in any order or at the same time as another process, gives the same bytes.
// Answers are keyed by message id and request id; which session an answer
// shared by two resumed sessions counts for is decided when costs are read.

const known = (value) => (value === undefined ? null : value);
const positive = (usage) => Object.entries(usage ?? {}).some(([, value]) => value > 0);

function tokensOf(usage, semantics) {
  const { cache_read: read, cache_write: write, cache_write_5m: write5m, cache_write_1h: write1h, output, reasoning } = usage;
  // Codex's input total contains the cached tokens; Claude's parts are separate.
  const fresh = semantics === 'cached_subset'
    ? (usage.input_total === undefined ? undefined : Math.max(0, usage.input_total - (read ?? 0) - (write ?? 0)))
    : usage.input_fresh;
  const total = write ?? (write5m === undefined && write1h === undefined ? undefined : (write5m ?? 0) + (write1h ?? 0));
  return [fresh, read, total, write5m, write1h, output, reasoning].map(known);
}

// The agent an answer two transcripts carry belongs to: the main one, else the
// first by id, whatever order they were read in.
const preferredAgent = (a, b) => (a === '' || b === '' ? '' : a < b ? a : b);

// Two files' copies of one answer: the fullest figures, under the preferred
// agent. Equally full copies keep that agent's line as it is.
function joined(a, b) {
  const agent = preferredAgent(a[ANSWER.agent], b[ANSWER.agent]);
  const tied = weight(a) === weight(b) && a[ANSWER.agent] !== b[ANSWER.agent];
  const best = [...(tied ? (a[ANSWER.agent] === agent ? a : b) : fuller(a, b))];
  best[ANSWER.agent] = agent;
  return best;
}

// No answer of any model comes near this: a larger figure is a broken line.
const MAX_TOKENS = 1e12;

function readUnit(unit, mapping, config, cache, states = {}, tick = () => {}) {
  const answers = new Map();
  const agents = new Map();
  const summaries = [];
  const from = new Map();
  const read = {};
  let mainRead = false;
  const salt = config.projectSalt;
  let cwd;
  let branch;
  let parentSession;
  const forkedFrom = new Set();
  const copiedFrom = new Set();
  // The main file first, so an answer a forked subagent's transcript repeats
  // stays with the agent that made it.
  const depth = (entry) => entry.rel.split(path.sep).length;
  const files = [...unit.files].sort((a, b) => depth(a) - depth(b) || a.rel.localeCompare(b.rel));
  for (const { file, rel, size, mtimeMs } of files) {
    if (file.endsWith('.meta.json')) {
      const id = fileId(path.basename(file, '.meta.json').replace(/^agent-/, ''));
      if (id) agents.set(id, { ...agents.get(id), ...agentMeta(file) });
      continue;
    }
    const subagent = unit.agent === 'claude' && rel.includes(path.sep) && path.basename(file).startsWith('agent-')
      ? fileId(path.basename(file, '.jsonl').slice(6)) : undefined;
    // A file unchanged since the record was written is in that record already.
    const state = `${size}|${mtimeMs}`;
    // A file is kept under a hash of its name: names are not ids.
    const kept = nameHash(rel);
    if (states[kept]?.[0] === state && !(states[kept][7] && !recentlyWritten(mtimeMs))) { read[kept] = states[kept]; continue; }
    if (!rel.includes(path.sep)) mainRead = true;
    const counts = {};
    let unkeyed = 0;
    let rejected = 0;
    let implausible = 0;
    let context = {};
    let unterminated = false;
    let lines = 0;
    tick();
    for (const line of readSessionRecords(file, counts, { onUnterminated: () => { unterminated = true; } })) {
      if ((lines += 1) % 256 === 0) tick();
      context = { ...context, ...readContext(line, mapping.context, { projectSalt: salt }) };
      const where = unit.agent === 'codex' ? line.payload?.cwd : line.cwd;
      if (typeof where === 'string' && where && !cwd) cwd = where;
      if (!subagent) branch = branchName(unit.agent === 'codex' ? line.payload?.git?.branch : line.gitBranch, salt) ?? branch;
      // Claude marks each line a fork copied with the session it came from.
      if (unit.agent === 'claude' && !subagent) {
        const source = identifierOrUndefined(line.forkedFrom?.sessionId);
        if (source && source !== unit.session_id) forkedFrom.add(source);
      }
      if (unit.agent === 'codex' && line.type === 'session_meta') {
        const root = identifierOrUndefined(line.payload?.session_id);
        if (root && root !== unit.session_id) parentSession = root;
      }
      const rowContext = { ...context, session_id: context.session_id ?? unit.session_id };
      if (mapping.summary) {
        const summary = applyMapping(line, mapping.summary, { context: rowContext, projectSalt: salt });
        if (summary?.usage && !summary.rejected) summaries.push(summary);
      }
      const row = applyMapping(line, mapping.record, { context: rowContext, projectSalt: salt });
      if (!row) continue;
      if (row.rejected) { rejected += 1; continue; }
      const empty = !positive(row.usage);
      let key = row.response_id;
      if (!key) {
        if (empty) continue;
        key = `unkeyed-${fingerprint([row.ts, row.model, row.usage])}`;
        unkeyed += 1;
      }
      const request = identifierOrUndefined(line.requestId);
      if (request) key = `${key}|${request}`;
      const agentId = subagent ?? identifierOrUndefined(line.agentId) ?? '';
      if (Object.values(row.usage ?? {}).some((value) => value > MAX_TOKENS)) { implausible += 1; continue; }
      const previous = answers.get(key);
      const elsewhere = previous && from.get(key) !== rel;
      // A response spans several lines; the last carries its final figures, and
      // a last line with none takes the response out (D23).
      if (empty) { if (!elsewhere) answers.delete(key); continue; }
      const speed = identifierOrUndefined(getPath(line, 'message.usage.speed'));
      const thinking = getPath(line, 'message.usage.output_tokens_details.thinking_tokens');
      const tokens = tokensOf(row.usage, mapping.semantics);
      if (Number.isInteger(thinking) && tokens[6] === null) tokens[6] = thinking;
      const copied = unit.agent === 'claude' && row.session_id !== unit.session_id ? 1 : 0;
      if (copied) {
        const source = identifierOrUndefined(row.session_id);
        if (source) copiedFrom.add(source);
      }
      const next = [row.ts, config.privacy?.storeModelNames === false ? null : known(row.model), ...tokens,
        agentId, speed && speed !== 'standard' ? speed : null, copied];
      answers.set(key, elsewhere ? joined(previous, next) : next);
      if (!elsewhere) from.set(key, rel);
    }
    // The last line of a file being written is half there, not broken.
    const partial = unterminated && recentlyWritten(mtimeMs) ? 1 : 0;
    read[kept] = [state, (counts.malformed_lines ?? 0) - partial, counts.oversized_lines ?? 0, unkeyed, rejected, implausible, beginningMark(file, size), ...(partial ? [1] : [])];
  }
  // A Codex rollout without per-response records still has running totals.
  if (unit.agent === 'codex' && !answers.size && summaries.length) {
    const last = summaries.at(-1);
    answers.set(`session-summary-${unit.session_id}`, [last.ts, known(last.model), ...tokensOf(last.usage, mapping.semantics), '', null, 0]);
  }
  for (const answer of answers.values()) {
    const id = answer[ANSWER.agent];
    if (id && !agents.has(id)) agents.set(id, {});
  }
  return {
    answers, agents, branch, parentSession, forkedFrom, copiedFrom, states: sorted(Object.entries(read)), mainRead,
    identity: repositoryIdentity(cwd, salt, cache)
  };
}

const sorted = (map) => Object.fromEntries([...map].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

let bundled;

// Rows, token sums and whether any answer is in a long-prompt tier, for the
// header: `analyze` reads a body only when these differ from its imported rows.
function summaryOf(record) {
  bundled ??= loadPricing(BUNDLED_PRICES);
  const t = [0, 0, 0, 0];
  let tier = false;
  const answers = Object.values(record.answers);
  for (const answer of answers) {
    [ANSWER.fresh, ANSWER.read, ANSWER.write, ANSWER.output].forEach((position, at) => { t[at] += answer[position] ?? 0; });
    if (priceAnswer(bundled, AGENT_NAMES[record.agent], answer).tiered) tier = true;
  }
  const lost = Object.fromEntries(LOSS_FIELDS.filter((name) => record[name]).map((name) => [name, record[name]]));
  return { n: answers.length, t, ...(tier ? { tier: 1 } : {}), lost };
}

function importUnit(config, unit, mappings, cache, tick = () => {}) {
  mappings[unit.agent] ??= resolveMapping({ agent: unit.agent, config }).mapping;
  const mapping = mappings[unit.agent];
  const file = recordFile(config, unit.agent, unit.session_id);
  const previous = readRecord(file);
  const current = previous && previous.mapping_id === mapping.mapping_id && previous.mapping_version === mapping.mapping_version;
  const read = readUnit(unit, mapping, config, cache, current ? readFileStates(file) : {}, tick);
  // History already imported stays while its session is known, even if lines
  // left the file since (a rewritten or truncated transcript).
  for (const [key, answer] of Object.entries(previous?.answers ?? {})) {
    const now = read.answers.get(key);
    read.answers.set(key, now ? joined(now, answer) : answer);
  }
  for (const [id, meta] of Object.entries(previous?.agents ?? {})) read.agents.set(id, { ...meta, ...read.agents.get(id) });
  // A project resolved to its repository stays so after its worktree is removed.
  const identity = previous && (!read.mainRead || (previous.project_how === 'repository' && read.identity.project_how !== 'repository'))
    ? previous : read.identity;
  const [malformed, oversized, unkeyed, rejected, implausible] = [1, 2, 3, 4, 5].map((at) => Object.values(read.states).reduce((sum, state) => sum + (state[at] ?? 0), 0));
  const times = [...read.answers.values()].map((answer) => answer[ANSWER.ts]).sort();
  const forked = [...new Set([...(previous?.forked_from ?? []), ...read.forkedFrom])].sort();
  const copiedFrom = [...new Set([...(previous?.copied_from ?? []), ...read.copiedFrom])].sort();
  // When the session's first file was created, kept from the first import: a
  // file written anew later is not a later session.
  const births = unit.files.filter(({ rel }) => !rel.includes(path.sep) && rel.endsWith('.jsonl')).map(({ born }) => born).filter((born) => born > 0);
  const born = previous?.born ?? (births.length ? Math.min(...births) : undefined);
  const record = {
    agent: unit.agent,
    session_id: unit.session_id,
    mapping_id: mapping.mapping_id,
    mapping_version: mapping.mapping_version,
    parent_session: read.parentSession ?? previous?.parent_session,
    project_id: identity.project_id,
    project_how: identity.project_how,
    worktree: identity.worktree,
    branch: read.branch ?? previous?.branch,
    born,
    ...(forked.length ? { forked_from: forked } : {}),
    ...(copiedFrom.length ? { copied_from: copiedFrom } : {}),
    first_ts: times[0],
    last_ts: times.at(-1),
    malformed_lines: malformed,
    oversized_lines: oversized,
    unkeyed_responses: unkeyed,
    rejected_identifiers: rejected,
    implausible_figures: implausible,
    agents: sorted(read.agents),
    answers: sorted(read.answers)
  };
  const partial = Object.values(read.states).some((state) => state[7]);
  tick();
  writeRecord(config, record, unit.signature, read.states, { ...summaryOf(record), ...(partial ? { partial: 1 } : {}) });
  indexFile(config, file);
  return record;
}

// One session, named by its id or by one of its files. Idempotent: an unchanged
// session is left as it is.
export function importSession(config, target, { env = process.env } = {}) {
  let unit;
  let isFile = false;
  try { isFile = fs.statSync(target).isFile(); } catch {}
  if (isFile) unit = sessionOfFile(target);
  else if (identifierOrUndefined(target) && !String(target).includes('/')) unit = discoverSessions(config, { env, sessionId: target })[0];
  if (!unit) return { status: 'not_found', exitCode: 1 };
  const base = { agent: unit.agent, session_id: unit.session_id, files: unit.files.length, exitCode: 0 };
  if (!needsImport(config, unit)) return { ...base, status: 'unchanged' };
  let record;
  try {
    record = importUnit(config, unit, {}, new Map());
  } catch (error) {
    noteImports(config, [unit], []);
    throw error;
  }
  noteImports(config, [], [unit]);
  return { ...base, status: 'imported', answers: Object.keys(record.answers).length };
}

// Which sessions failed at their last import, by the hash their record is named
// by: such a session is not one still running.
function noteImports(config, failed, done) {
  const before = readStatus(config).failed_sessions;
  const held = new Set(Array.isArray(before) ? before : []);
  const size = held.size;
  for (const unit of done) held.delete(sessionKey(unit.agent, unit.session_id));
  for (const unit of failed) held.add(sessionKey(unit.agent, unit.session_id));
  if (failed.length || held.size !== size) updateStatus(config, { failed_sessions: [...held].slice(-500) });
}

function changedSince({ file, size, mtimeMs }) {
  try {
    const stat = fs.statSync(file);
    return stat.size !== size || stat.mtimeMs !== mtimeMs;
  } catch {
    return true;
  }
}

const MAX_WAIT_MS = 10 * 60 * 1000;
const MAX_OTHERS = 200;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Every new or grown session, or with `folders`, `labels` or `sessions` only
// those a run can own, the rest listed. Waits for a sweep of the same scope
// only, and stops inside `budgetMs`.
export function sweep(config, { env = process.env, since, afterUnit, folders = [], labels = {}, sessions = [], budgetMs, idsOut, within } = {}) {
  const scoped = folders.length > 0 || sessions.length > 0 || Object.keys(labels).length > 0;
  const scope = JSON.stringify([[...folders].sort(), Object.entries(labels).sort(), [...sessions].sort()]);
  const deadline = Date.now() + (budgetMs ?? Infinity);
  const patience = Math.min(deadline, Date.now() + MAX_WAIT_MS);
  const file = path.join(accountingDir(config), 'locks', `sweep-${nameHash(scope)}.lock`);
  let lock = takeLock(file);
  while (!lock.release && Date.now() < patience) {
    pause(Math.min(100, Math.max(1, patience - Date.now())));
    lock = takeLock(file);
  }
  const result = { sessions: 0, imported: 0, unchanged: 0, failed: 0, answers: 0, unlisted: 0, scoped, out_of_time: false, others_count: 0 };
  const listed = (answer) => (idsOut === undefined ? answer : { ...answer, ids_file: writeIds(idsOut, answer.unread) });
  const done = (answer) => {
    const { unread, ...out } = listed(answer);
    return { ...out, codex_hook: codexHookState(env) };
  };
  if (!lock.release) return done({ ...result, out_of_time: true, deferred: [], others: [], unread: [] });
  try {
    return done(sweepLocked(config, { env, since, afterUnit, folders, labels, sessions, scoped, deadline, result, all: idsOut !== undefined, within }));
  } finally {
    lock.release();
  }
}

function sweepLocked(config, { env, since, afterUnit, folders, labels, sessions, scoped, deadline, result, all, within }) {
  const sinceMs = since ? new Date(since).getTime() : -Infinity;
  const started = new Date().toISOString();
  if (!scoped) updateStatus(config, { last_sweep_started: started });
  // Sessions that failed, or grew while they were read: the next sweep takes
  // them, and the others are imported all the same.
  const deferred = [];
  const others = [];
  const mappings = {};
  const cache = new Map();
  const unlisted = new Map();
  const failed = [];
  const done = [];
  // The budget covers the listing and the reading of file heads too: cut there,
  // nothing is imported and nothing is known about what there is.
  const tick = ticker(deadline);
  let units = [];
  let mine = () => true;
  try {
    units = discoverSessions(config, { env, unlisted, tick }).filter((unit) => !(unit.mtimeMs < sinceMs));
    if (scoped) mine = ownable(config, units, { folders, labels, sessions }, tick);
  } catch (error) {
    if (!(error instanceof OutOfTime)) throw error;
    result.out_of_time = true;
    units = [];
  }
  for (const unit of units) {
    if (!mine(unit)) { others.push(unit); continue; }
    result.sessions += 1;
    if (!needsImport(config, unit)) { result.unchanged += 1; continue; }
    if (Date.now() >= deadline) {
      result.out_of_time = true;
      deferred.push(unit.session_id);
      continue;
    }
    try {
      result.answers += Object.keys(importUnit(config, unit, mappings, cache, tick).answers).length;
      result.imported += 1;
      done.push(unit);
      afterUnit?.(unit);
      if (unit.files.some(changedSince)) deferred.push(unit.session_id);
    } catch (error) {
      // Cut at the budget: not imported, and no failure of the session.
      if (error instanceof OutOfTime) {
        result.out_of_time = true;
        deferred.push(unit.session_id);
        continue;
      }
      // One unreadable session must not stop the others.
      result.failed += 1;
      failed.push(unit);
      deferred.push(unit.session_id);
      recordError(config, 'sweep', error);
    }
  }
  result.unlisted = unlisted.size;
  result.others_count = others.length;
  noteImports(config, failed, done);
  try { refreshIndex(config, tick); } catch (error) {
    // The next question marks what is left.
    if (!(error instanceof OutOfTime)) throw error;
  }
  const summary = { started, finished: new Date().toISOString(), ...result, deferred: deferred.slice(0, 20) };
  updateStatus(config, scoped ? { last_scoped_sweep: summary } : { last_sweep: summary });
  others.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const named = (unit) => ({ agent: AGENT_NAMES[unit.agent], session_id: unit.session_id, modified: new Date(unit.mtimeMs).toISOString(), noted: hasNote(config, unit.agent, unit.session_id),
    // Outside what the run owns: no label and no parent ties it.
    evidence: 'none', ...(within ? { in_folders: inFolders(within, unit) } : {}) });
  return {
    ...result,
    deferred,
    others: others.slice(0, MAX_OTHERS).map(named),
    unread: all ? others.map((unit) => ({ list: 'other', ...named(unit), started: headOf(unit).started ?? null })) : []
  };
}
