import { AGENT_NAMES } from '../constants.mjs';
import { COST_SCHEMA, linkAt, linkKey, loadAccounting, order } from './cost.mjs';
import { priceList } from './price.mjs';
import { addLoss, lossOf, missing, sessionStates } from './gaps.mjs';
import { sessionKey, hasNote } from './paths.mjs';
import { labelMatches } from './index.mjs';
import { loadScoped } from './scoped.mjs';
import { headOf, inFolders, isoTime } from './scope.mjs';
import { codexHookState } from './codex-hook.mjs';
import { ANSWER } from './store.mjs';
import { addAnswer, figures, mergeTotals, money, newTotals, unpricedList } from './sums.mjs';

// `tokenwatch cost` and `tokenwatch tree`. Fields are only ever added.
function childrenOf(sessions) {
  const children = new Map();
  for (const session of sessions.values()) {
    for (const parent of new Set(session.parts.map((part) => part.parent).filter(Boolean))) {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(session);
    }
  }
  return children;
}

// The chosen parts and, unless refused, everything started from their
// sessions. For a question by label (`asked`), a part of a child belongs to it
// only if it has no value of its own for those keys and its parent carried what
// was asked when the child started.
function withDescendants(sessions, chosen, named, asked) {
  const children = childrenOf(sessions);
  const byId = new Map([...sessions.values()].map((entry) => [entry.record.session_id, entry]));
  const out = new Map(chosen);
  const queue = [...out.values()].map(({ entry }) => entry.record.session_id);
  // A session asked for by name may have started others and left no files.
  if (named) queue.push(named);
  const inherited = new Set();
  const carried = (parent, child) => {
    if (!parent?.note) return true;
    const labels = linkAt(parent, String(child.record.first_ts)).labels;
    return asked.matches(labels) || (inherited.has(parent) && !asked.own(labels));
  };
  while (queue.length) {
    const id = queue.shift();
    for (const child of children.get(id) ?? []) {
      for (const part of child.parts) {
        if (part.parent !== id || out.has(part)) continue;
        if (asked && (asked.own(part.labels) || !carried(byId.get(id), child))) continue;
        out.set(part, { entry: child, how: part.how === 'unknown' ? 'session' : part.how });
        inherited.add(child);
        queue.push(child.record.session_id);
      }
    }
  }
  return out;
}

// The sessions a hook note ties to one in the answer, and theirs in turn: what
// is missing of any of them is missing from the answer.
function withNoted(seeds, notes, refused = () => false) {
  const ids = new Set(seeds);
  for (let size = -1; size !== ids.size;) {
    size = ids.size;
    for (const note of notes.values()) {
      if (ids.has(note.parent_session) && !refused(note)) ids.add(note.session_id);
    }
  }
  return ids;
}

// The status line's readings of one session, shared out over its listed rows by
// the time of each reading.
function statusFigures(entry, readings, rows, inRange) {
  const figure = new Map();
  for (const [ts, usd] of readings ?? []) {
    if (!inRange(ts)) continue;
    const key = linkKey(linkAt(entry, ts));
    let row = rows.find((item) => item.part.key === key);
    // With the whole session listed, a reading no row covers still counts once.
    if (!row && rows.length === entry.parts.length) row = [...rows].reverse().find((item) => String(item.part.first_ts) <= ts) ?? rows[0];
    if (row) figure.set(row.part, (figure.get(row.part) ?? 0) + usd);
  }
  return figure;
}

const partKeys = (entry, ts) => (entry.parts.length === 1 ? entry.parts[0].key : linkKey(linkAt(entry, ts)));

const MAX_NAMED = 50;

// Which sessions a count of unrecorded ones stands for: the last written first,
// each with when it began. From its file, else from the first hook note.
// The sessions behind a count, last written first. `all` takes every one of
// them, for the caller who asked for the file.
function namedSessions(config, keys, units, notes, { all, evidence, within }) {
  const found = [...keys].map((key) => {
    const unit = units.get(key);
    const at = key.indexOf('|');
    return { key, unit, agent: key.slice(0, at), session_id: key.slice(at + 1), modified: unit?.mtimeMs ?? -Infinity };
  }).sort((a, b) => b.modified - a.modified || order(a.key, b.key));
  const named = ({ key, unit, agent, session_id, modified }) => ({
    agent: AGENT_NAMES[agent] ?? agent, session_id,
    started: (unit && headOf(unit).started) || (isoTime(notes.get(key)?.ts) ?? null),
    modified: unit ? new Date(modified).toISOString() : null,
    noted: hasNote(config, agent, session_id),
    evidence: evidence(key),
    ...(within ? { in_folders: within(key) } : {})
  });
  const entries = (all ? found : found.slice(0, MAX_NAMED)).map(named);
  return { entries, sessions: entries.slice(0, MAX_NAMED), more: Math.max(0, found.length - MAX_NAMED) };
}

// Everything known to be missing from the figures over these sessions, the same
// for every report. `rows` maps each listed entry to the keys of its listed
// parts; `inScope` says whether a session on disk belongs to the question.
function unknownOf(config, env, loaded, { rows, inScope, inRange, total, unverified, named, empty, byLabel = false, asked, unread, evidence, folders }) {
  const { sessions, notes, unreadable, brokenNotes, brokenRuns, unreadableStatus, wanted } = loaded;
  const running = new Set();
  const starting = new Set();
  const waiting = new Set();
  const changed = new Set();
  const unlisted = new Map();
  // Which note files speak of a session this question covers.
  const covered = new Set();
  const cover = (agent, sessionId) => covered.add(`${sessionKey(agent, sessionId)}.jsonl`);
  const units = sessionStates(config, env, unlisted, wanted);
  for (const unit of units) {
    if (!inScope(unit)) continue;
    cover(unit.agent, unit.session_id);
    if (unit.state === 'fresh') continue;
    ({ running, starting, absent: waiting, changed })[unit.state].add(unit.key);
  }
  // Sessions a hook saw but whose files are not imported.
  let dropped = 0;
  for (const [key, note] of notes) {
    if (!named(note)) continue;
    cover(note.agent, note.session_id);
    dropped += note.dropped;
    if (!sessions.has(key) && !running.has(key) && !starting.has(key)) waiting.add(key);
  }
  for (const [entry] of rows) cover(entry.record.agent, entry.record.session_id);
  const byKey = new Map(units.map((unit) => [unit.key, unit]));
  const inside = new Map();
  const within = folders && ((key) => {
    if (!inside.has(key)) inside.set(key, inFolders(folders, byKey.get(key)));
    return inside.get(key);
  });
  const why = (key) => evidence(key, notes.get(key));
  // With the run's folders known, a session that only ran in the same time and
  // demonstrably elsewhere is another's: named, and no gap in a label's figure.
  const elsewhere = new Set();
  if (byLabel && within) {
    for (const set of [starting, waiting]) {
      for (const key of set) if (why(key) === 'none' && within(key) === false) { elsewhere.add(key); set.delete(key); }
    }
  }
  const losses = {};
  const shared = new Set();
  let ambiguous = false;
  for (const [entry] of rows) {
    addLoss(losses, entry.record);
    for (const item of entry.shared ?? []) {
      if (!inRange(item.ts)) continue;
      const listed = item.holders.filter((holder) => rows.get(holder)?.has(partKeys(holder, item.ts))).length;
      if (!listed) continue;
      shared.add(item.id);
      // Counted once in a total over all who hold it; over some of them only,
      // whether it belongs there is not known.
      if (listed < item.holders.length) ambiguous = true;
    }
  }
  // A folder that cannot be listed: of the session it is named for, else it may
  // hold any session that is not found on disk.
  const owners = [...unlisted.values()];
  const unowned = owners.filter((id) => id === null).length;
  const onDisk = new Set(units.map((unit) => unit.key));
  const hidden = new Map();
  for (const [entry] of rows) {
    const { agent, session_id: id } = entry.record;
    const key = `${agent}|${id}`;
    const count = owners.filter((owner) => owner === id).length + (onDisk.has(key) ? 0 : unowned);
    if (count) hidden.set(key, count);
  }
  // A question about named sessions takes only the folders that can be theirs.
  const found = new Set(units.map((unit) => unit.session_id));
  const lostSight = asked && (!asked.size || [...asked].some((id) => !found.has(id)));
  const unseen = asked ? owners.filter((id) => (id === null ? lostSight : asked.has(id))).length : owners.length;
  // A broken note file concerns its own session and no other question. With no
  // line of it readable, its labels are unknown to a question by label.
  const read = new Set([...notes.values()].map((note) => `${sessionKey(note.agent, note.session_id)}.jsonl`));
  const broken = [...brokenNotes].filter((name) => covered.has(name) || (byLabel && !read.has(name))).length;
  const gaps = missing({ running: running.size, starting: starting.size, waiting: waiting.size, changed: changed.size, unlisted: unseen, unreadable: unreadable + broken, losses });
  const unrecorded = { session_running_not_imported: starting, session_not_imported: waiting };
  const unknown = gaps.unknown.map((item) => {
    if (!unrecorded[item.reason]) return item;
    const { entries, ...named } = namedSessions(config, unrecorded[item.reason], byKey, notes, { all: Boolean(unread), evidence: why, within });
    unread?.push(...entries.map((entry) => ({ list: item.reason, ...entry })));
    return { ...item, ...named };
  });
  let setApart;
  if (byLabel && within) {
    const { entries, ...named } = namedSessions(config, elsewhere, byKey, notes, { all: Boolean(unread), evidence: why, within });
    unread?.push(...entries.map((entry) => ({ list: 'other_in_window', ...entry })));
    setApart = { count: elsewhere.size, ...named };
  }
  // Named, and no more: which session a broken run file linked is not known.
  if (brokenRuns) unknown.push({ reason: 'unreadable_run_file', count: brokenRuns });
  if (empty) unknown.push({ reason: 'no_usage_recorded', count: empty });
  unknown.push(...unpricedList(total));
  if (unverified) unknown.push({ reason: 'codex_unverified_no_live_tokens', count: unverified });
  if (shared.size) unknown.push({ reason: 'shared_between_sessions', count: shared.size });
  if (unreadableStatus) unknown.push({ reason: 'unreadable_status_file', count: unreadableStatus });
  if (dropped) unknown.push({ reason: 'labels_dropped', count: dropped });
  const other = ambiguous || Boolean(empty) || total.unpriced.size > 0 || total.low.size > 0;
  const incomplete = gaps.incomplete || other;
  return { unknown, other_in_window: setApart, incomplete, asOfReading: running.size > 0 && !gaps.lost && !other, waiting: waiting.size + starting.size, changed, running, hidden };
}

// A question about a session or labels reads only the sessions it is about;
// `full` reads the whole store for it, to the same figures.
export async function costReport(config, { session, labels, since, until, children = true, full = false, env = process.env, unread, alone = false, collect, folders } = {}) {
  const pricing = priceList(config);
  const wanted = Object.entries(labels ?? {});
  const narrow = !full && Boolean(session || wanted.length);
  const loaded = (narrow && await loadScoped(config, { session, wanted })) || await loadAccounting(config);
  const { sessions, notes, runs, statusLine, brokenRunMs } = loaded;
  const noteOf = loaded.noteOf ?? ((unit) => notes.get(unit.key));
  const matches = (value) => wanted.every(([key, label]) => labelMatches(key, label, value?.[key]));
  const ownLabel = (value) => wanted.some(([key]) => value?.[key] !== undefined);
  let chosen = new Map();
  for (const entry of sessions.values()) {
    if (session && entry.record.session_id !== session) continue;
    for (const part of entry.parts) {
      if (wanted.length && !matches(part.labels)) continue;
      chosen.set(part, { entry, how: session ? 'session' : part.how });
    }
  }
  if ((session || wanted.length) && children && !alone) {
    chosen = withDescendants(sessions, chosen, session, wanted.length ? { matches, own: ownLabel } : undefined);
  }
  const inRange = (ts) => (!since || ts >= since) && (!until || ts <= until);
  const total = newTotals();
  const models = new Map();
  const linked = { label: new Set(), session: new Set(), 'time-window': new Set(), unknown: new Set() };
  const listed = new Map();
  // Entries the question touches, listed or not, with their listed parts.
  const touched = new Map();
  const ordered = [...chosen].sort(([a, x], [b, y]) => order(x.entry.record.session_id, y.entry.record.session_id)
    || order(x.entry.record.agent, y.entry.record.agent) || order(String(a.first_ts), String(b.first_ts)) || order(a.key, b.key));
  for (const [part, { entry, how }] of ordered) {
    const { record } = entry;
    const own = newTotals();
    let first = null;
    let last = null;
    for (const { answer } of part.answers) {
      if (!inRange(answer[ANSWER.ts])) continue;
      first ??= answer[ANSWER.ts];
      last = answer[ANSWER.ts];
      addAnswer(own, pricing, record.agent, answer);
      addAnswer(total, pricing, record.agent, answer);
      const id = `${AGENT_NAMES[record.agent]}|${answer[ANSWER.model] ?? 'unknown'}`;
      if (!models.has(id)) models.set(id, newTotals());
      addAnswer(models.get(id), pricing, record.agent, answer);
    }
    const shared = (entry.shared ?? []).filter((item) => inRange(item.ts) && partKeys(entry, item.ts) === part.key).length;
    // A time window leaves out a session with nothing in it, but not what it
    // is known to have lost, which has no time of its own.
    const lost = lossOf(record) && !(until && record.first_ts > until) && !(since && record.last_ts < since);
    if (own.answers || shared || lost || !(since || until)) {
      if (!touched.has(entry)) touched.set(entry, new Set());
      touched.get(entry).add(part.key);
    }
    if (!own.answers && !shared && (since || until)) continue;
    if (!listed.has(entry)) listed.set(entry, []);
    linked[how].add(entry);
    listed.get(entry).push({ part, how, own, first, last, shared });
  }
  const ids = new Set([...touched.keys()].map((entry) => entry.record.session_id));
  if (session) ids.add(session);
  const labelled = (note) => note.list.some((row) => matches(row.labels));
  // As for stored sessions, one with a value of its own for an asked label is
  // not taken for its parent's.
  // `alone`: the session itself, nothing it started.
  const family = alone ? new Set([session]) : session ? withNoted(ids, notes)
    : wanted.length ? withNoted([...ids, ...[...notes.values()].filter(labelled).map((note) => note.session_id)], notes,
      (note) => !labelled(note) && note.list.some((row) => ownLabel(row.labels)))
      : ids;
  const noteNames = (note) => (session || wanted.length ? family.has(note.session_id) : note.list.some((row) => inRange(String(row.ts))));
  const sinceMs = since ? Date.parse(since) : -Infinity;
  // Which sessions on disk the question covers, stored or not.
  const inScope = (unit) => {
    // One whose record starts after the period is no part of it, however it grew.
    if (until && String(sessions.get(unit.key)?.record.first_ts ?? '') > until) return false;
    if (session) return family.has(unit.session_id);
    if (!wanted.length) {
      const first = notes.get(unit.key)?.ts;
      return !(unit.mtimeMs < sinceMs) && !(until && first && String(first) > until);
    }
    if (family.has(unit.session_id)) return true;
    const note = noteOf(unit);
    if (note) return noteNames(note);
    // Never imported and never seen by a hook: it may belong to a run whose
    // window it was written in.
    // A run file that cannot be read may have been this one's, if the session
    // was written no later than it.
    return !sessions.has(unit.key) && (brokenRunMs >= unit.mtimeMs || runs.some((run) => matches(run.labels)
      && unit.mtimeMs >= Date.parse(run.started) && !(run.ended && unit.mtimeMs > Date.parse(run.ended))));
  };
  const rowsSeen = [...listed.values()].flat();
  const unverified = [...listed].filter(([entry]) => entry.record.agent === 'codex')
    .reduce((sum, [, rows]) => sum + rows.reduce((n, row) => n + row.own.answers, 0), 0);
  const empty = rowsSeen.filter((row) => !row.own.answers && !row.shared).length;
  const found = unknownOf(config, env, loaded, { rows: touched, inScope, inRange, total, unverified, named: noteNames, empty, byLabel: !session && wanted.length > 0, asked: session || wanted.length ? ids : undefined, unread, folders,
    // Why a session with no record is listed here: its note carries the label
    // asked, something ties it to a session in the answer, or only its time.
    evidence: (key, note) => {
      if (note && wanted.length && labelled(note)) return 'label';
      const id = key.slice(key.indexOf('|') + 1);
      // A time window's answer holds the sessions, not yet what hangs below.
      return (session || wanted.length ? family.has(id) : ids.has(note?.parent_session)) ? 'parent' : 'none';
    } });
  const list = [];
  let statusTotal = null;
  let covered = 0;
  for (const [entry, rows] of listed) {
    const { record } = entry;
    const status = statusFigures(entry, statusLine.get(record.session_id), rows, inRange);
    if (status.size) covered += 1;
    const key = `${record.agent}|${record.session_id}`;
    const hidden = found.hidden.get(key);
    const lost = lossOf(record) || found.changed.has(key) || hidden;
    const running = found.running.has(key);
    for (const { part, how, own, first, last, shared } of rows) {
      const onStatusLine = status.get(part);
      if (onStatusLine !== undefined) statusTotal = (statusTotal ?? 0) + onStatusLine;
      list.push({
        session_id: record.session_id, agent: AGENT_NAMES[record.agent], how,
        project_id: entry.project_id ?? null, branch: entry.branch ?? null, worktree: entry.worktree ?? null,
        parent_session: part.parent ?? null, labels: part.labels,
        split: entry.parts.length > 1, first_ts: first, last_ts: last,
        source: record.from_ledger ? 'ledger_import' : 'session_files',
        ...figures(own), shared_answers: shared,
        complete: own.answers > 0 && !own.unpriced.size && !own.low.size && !lost && !shared && !running,
        as_of_reading: own.answers > 0 && !own.unpriced.size && !own.low.size && !lost && !shared && running,
        // Codex has no live token capture to check its files against.
        ...(record.agent === 'codex' ? { verification: 'unverified', noted: hasNote(config, record.agent, record.session_id) } : {}),
        ...(hidden ? { unknown: [{ reason: 'unreadable_session_folder', count: hidden }] } : {}),
        status_line_usd: onStatusLine === undefined ? null : money(onStatusLine)
      });
    }
  }
  collect?.(listed, pricing);
  const unknown = found.unknown;
  if (!list.length && !found.waiting) unknown.push({ reason: session ? 'session_not_found' : 'no_session_matches', count: 1 });
  const sum = figures(total);
  return {
    schema: COST_SCHEMA,
    kind: 'cost',
    query: { ...(session ? { session } : {}), ...(wanted.length ? { labels: Object.fromEntries(wanted) } : {}), ...(since ? { since } : {}), ...(until ? { until } : {}) },
    sessions: listed.size,
    ...sum,
    usd_basis: 'list_price',
    price_version: pricing._version,
    codex_hook: codexHookState(env),
    complete: sum.answers > 0 && !found.incomplete,
    as_of_reading: sum.answers > 0 && found.asOfReading,
    status_line_usd: money(statusTotal),
    status_line_coverage: { sessions: covered, of: listed.size },
    linked: Object.fromEntries(Object.entries(linked).map(([how, set]) => [how, set.size])),
    models: [...models].sort(([a], [b]) => order(a, b)).map(([id, totals]) => {
      const [agent, model] = id.split('|');
      return { agent, model, ...figures(totals), ...(totals.unpriced.size || totals.low.size ? { unpriced: unpricedList(totals)[0].reason } : {}) };
    }),
    session_list: list,
    unknown,
    ...(found.other_in_window ? { other_in_window: found.other_in_window } : {})
  };
}

const modelsOf = (entry, agent) => [...new Set(entry.answers.filter(({ answer }) => answer[ANSWER.agent] === agent)
  .map(({ answer }) => answer[ANSWER.model] ?? 'unknown'))].sort();

// One session: its main agent, its subagents (nested ones under their parent)
// and the sessions started from it.
export async function treeReport(config, { session, env = process.env }) {
  const pricing = priceList(config);
  const loaded = await loadAccounting(config);
  const { sessions, notes } = loaded;
  const children = childrenOf(sessions);
  const base = { schema: COST_SCHEMA, kind: 'tree', query: { session }, usd_basis: 'list_price', price_version: pricing._version };
  const root = [...sessions.values()].filter((entry) => entry.record.session_id === session)
    .sort((a, b) => order(a.record.agent, b.record.agent))[0];
  const gapsOver = (entries, total, unverified, empty) => {
    const ids = new Set([session, ...entries.map((entry) => entry.record.session_id)]);
    const rows = new Map(entries.map((entry) => [entry, new Set(entry.parts.map((part) => part.key))]));
    const family = withNoted(ids, notes);
    const named = (note) => family.has(note.session_id);
    const inScope = (unit) => family.has(unit.session_id);
    return unknownOf(config, env, loaded, { rows, inScope, inRange: () => true, total, unverified, named, empty, asked: ids, evidence: () => 'parent' });
  };
  if (!root && !children.has(session)) {
    const found = gapsOver([], newTotals(), 0, 0);
    return { ...base, tree: null, complete: false, as_of_reading: false, unknown: [...found.unknown, ...(found.waiting ? [] : [{ reason: 'session_not_found', count: 1 }])] };
  }
  const seen = new Set();
  const finish = (node, own, nested) => {
    const total = newTotals();
    mergeTotals(total, own);
    for (const child of nested) mergeTotals(total, child.sum);
    return { sum: total, out: { ...node, own: figures(own), total: figures(total), children: nested.map((child) => child.out) } };
  };
  const sessionNode = (entry, how) => {
    seen.add(entry);
    const { record } = entry;
    const perAgent = new Map([['', newTotals()]]);
    for (const id of Object.keys(record.agents ?? {})) perAgent.set(id, newTotals());
    for (const { answer } of entry.answers) {
      const id = answer[ANSWER.agent];
      if (!perAgent.has(id)) perAgent.set(id, newTotals());
      addAnswer(perAgent.get(id), pricing, record.agent, answer);
    }
    const parentOf = (id) => {
      const parent = record.agents?.[id]?.parent;
      return parent && parent !== id && perAgent.has(parent) ? parent : '';
    };
    const under = new Map();
    for (const id of [...perAgent.keys()].filter(Boolean).sort()) {
      const parent = parentOf(id);
      if (!under.has(parent)) under.set(parent, []);
      under.get(parent).push(id);
    }
    const placed = new Set();
    const agentNode = (id) => {
      placed.add(id);
      const meta = record.agents?.[id] ?? {};
      const nested = (under.get(id) ?? []).filter((child) => !placed.has(child)).map(agentNode);
      const how = meta.parent && parentOf(id) !== meta.parent ? 'unknown' : 'session';
      return finish({ kind: 'subagent', id, agent_type: meta.type ?? null, how, models: modelsOf(entry, id) }, perAgent.get(id), nested);
    };
    const agents = (under.get('') ?? []).map(agentNode);
    // A loop in the recorded parents must not lose its members.
    for (const id of [...perAgent.keys()].filter(Boolean).sort()) if (!placed.has(id)) agents.push(agentNode(id));
    const started = (children.get(record.session_id) ?? []).filter((child) => !seen.has(child))
      .sort((a, b) => order(String(a.record.first_ts), String(b.record.first_ts)) || order(a.record.session_id, b.record.session_id))
      .map((child) => sessionNode(child, child.how === 'unknown' ? 'session' : child.how));
    return finish({ kind: 'session', id: record.session_id, agent: AGENT_NAMES[record.agent], how, labels: entry.labels, split: (entry.parts?.length ?? 0) > 1, models: modelsOf(entry, '') }, perAgent.get(''), [...agents, ...started]);
  };
  // Without files of its own the session is an empty node over what it started.
  const tree = sessionNode(root ?? { record: { session_id: session, agent: 'claude' }, answers: [], labels: {}, parts: [] }, 'session');
  const entries = [...seen].filter((entry) => entry.parts.length);
  const unverified = entries.filter((entry) => entry.record.agent === 'codex').reduce((sum, entry) => sum + entry.answers.length, 0);
  const found = gapsOver(entries, tree.sum, unverified, root ? 0 : 1);
  return { ...base, tree: tree.out, complete: tree.sum.answers > 0 && !found.incomplete, as_of_reading: tree.sum.answers > 0 && found.asOfReading, unknown: found.unknown };
}
