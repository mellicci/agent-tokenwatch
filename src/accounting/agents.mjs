import { discoverSessions, fileId, nameHash, recentlyWritten } from '../import/discover.mjs';
import path from 'node:path';
import { agentMeta } from './agent-meta.mjs';
import { missing } from './gaps.mjs';
import { recordFile } from './paths.mjs';
import { costReport } from './report.mjs';
import { ANSWER, readFileStates, readHeader, recordIntact } from './store.mjs';
import { addAnswer, figures, newTotals, unpricedList } from './sums.mjs';

// What each sub-agent of one session cost, and the session's own main thread:
// the very answers `cost --session` counts, grouped by the agent that made
// them, so the lines add up to the session. A sub-agent is complete when its
// own files are read as they stand; the main thread growing does not undo that.
export const MAIN = 'main';
// What a record keeps per file, after its size and time, as the importer writes it.
const FILE_LOSSES = ['malformed_lines', 'oversized_lines', 'unkeyed_responses', 'rejected_identifiers', 'implausible_figures'];
// What no single agent can be cleared of.
const EVERYONES = new Set(['unreadable_accounting_file', 'unreadable_session_folder', 'shared_between_sessions', 'session_not_found']);

// The session's files by agent: read as they stand or not, and what was lost.
function agentFiles(config, session, env) {
  const unit = discoverSessions(config, { env, sessionId: session }).find((each) => each.agent === 'claude');
  const agents = new Map();
  if (!unit) return agents;
  const file = recordFile(config, unit.agent, unit.session_id);
  const header = readHeader(file);
  const states = header && recordIntact(file, header) ? readFileStates(file) : {};
  const of = (id) => {
    if (!agents.has(id)) agents.set(id, { files: 0, unread: 0, stale: 0, losses: {}, meta: {} });
    return agents.get(id);
  };
  for (const entry of unit.files) {
    const own = entry.rel.includes(path.sep) && path.basename(entry.file).startsWith('agent-');
    const id = own ? fileId(path.basename(entry.file).replace(/^agent-/, '').replace(/(\.meta\.json|\.jsonl)$/, '')) : '';
    if (id === undefined) continue;
    if (entry.file.endsWith('.meta.json')) { if (own) of(id).meta = agentMeta(entry.file); continue; }
    const held = of(id);
    held.files += 1;
    const state = states[nameHash(entry.rel)];
    if (state?.[0] !== `${entry.size}|${entry.mtimeMs}` || state[7]) {
      held.unread += 1;
      if (!recentlyWritten(entry.mtimeMs)) held.stale += 1;
    }
    FILE_LOSSES.forEach((name, at) => { if (state?.[at + 1]) held.losses[name] = (held.losses[name] ?? 0) + state[at + 1]; });
  }
  return agents;
}

export async function agentsReport(config, { session, agent, since, until, rollup = false, env = process.env, full = false }) {
  let listed;
  let pricing;
  const base = await costReport(config, { session, env, full, alone: true, collect: (parts, prices) => { listed = parts; pricing = prices; } });
  const files = agentFiles(config, session, env);
  const answers = new Map([['', []]]);
  const meta = new Map();
  for (const [entry, rows] of listed) {
    for (const [id, held] of Object.entries(entry.record.agents ?? {})) meta.set(id, { ...held });
    for (const { part } of rows) {
      for (const { answer } of part.answers) {
        const id = answer[ANSWER.agent];
        if (!answers.has(id)) answers.set(id, []);
        answers.get(id).push({ agent: entry.record.agent, answer });
      }
    }
  }
  for (const [id, held] of files) meta.set(id, { ...held.meta, ...meta.get(id) });
  const ids = [...new Set(['', ...answers.keys(), ...meta.keys(), ...files.keys()])];
  const parentOf = (id) => {
    const parent = meta.get(id)?.parent;
    return id && parent && parent !== id && ids.includes(parent) ? parent : null;
  };
  // A loop in the recorded parents ends where it closes.
  const under = (id) => {
    const found = new Set([id]);
    for (let size = 0; size !== found.size;) {
      size = found.size;
      for (const each of ids) if (each && found.has(parentOf(each))) found.add(each);
    }
    return [...found];
  };
  const everyones = base.unknown.filter((item) => EVERYONES.has(item.reason));
  const inRange = (ts) => (!since || ts >= since) && (!until || ts <= until);

  const line = (id, members) => {
    const total = newTotals();
    let first = null;
    let last = null;
    const unread = [];
    let stale = 0;
    const losses = {};
    for (const member of members) {
      for (const { agent: runtime, answer } of answers.get(member) ?? []) {
        const ts = answer[ANSWER.ts];
        if (!inRange(ts)) continue;
        if (first === null || ts < first) first = ts;
        if (last === null || ts > last) last = ts;
        addAnswer(total, pricing, runtime, answer);
      }
      // One with no file of its own has its lines in the main one.
      const held = files.get(member) ?? (files.size ? files.get('') : undefined);
      if (!held || held.unread) unread.push(member || MAIN);
      stale += held ? held.stale : 1;
      for (const [name, count] of Object.entries(held?.losses ?? {})) losses[name] = (losses[name] ?? 0) + count;
    }
    const sum = figures(total);
    const lost = missing({ losses }).unknown;
    const other = lost.length > 0 || everyones.length > 0 || total.unpriced.size > 0 || total.low.size > 0;
    const unknown = [
      ...(unread.length ? [{ reason: 'agent_not_read', count: unread.length, agents: unread }] : []),
      ...lost, ...unpricedList(total), ...everyones
    ];
    return {
      agent_id: id || MAIN, parent_agent_id: parentOf(id), agent_type: meta.get(id)?.type ?? null, depth: id ? meta.get(id)?.depth ?? null : 0,
      ...(members.length > 1 ? { includes: members.filter((member) => member !== id).sort() } : {}),
      ...sum, first_ts: first, last_ts: last,
      complete: sum.answers > 0 && !unread.length && !other,
      as_of_reading: sum.answers > 0 && unread.length > 0 && !stale && !other,
      unknown
    };
  };

  const head = {
    schema: base.schema,
    query: { session, ...(agent ? { agent } : {}), ...(since ? { since } : {}), ...(until ? { until } : {}), ...(rollup ? { rollup: true } : {}) },
    usd_basis: base.usd_basis, price_version: base.price_version
  };
  if (agent) {
    const id = agent === MAIN ? '' : agent;
    const known = ids.includes(id) && (answers.has(id) || meta.has(id) || files.has(id)) && listed.size + files.size > 0;
    if (!known) {
      const none = figures(newTotals());
      const reason = listed.size + files.size ? 'agent_not_found' : 'session_not_found';
      return { ...head, kind: 'agent', agent_id: agent, ...none, first_ts: null, last_ts: null, complete: false, as_of_reading: false, unknown: [{ reason, count: 1 }, ...everyones.filter((item) => item.reason !== reason)] };
    }
    return { ...head, kind: 'agent', ...line(id, rollup && id ? under(id) : [id]) };
  }
  const tops = ids.filter((id) => !rollup || !parentOf(id));
  const agents = listed.size + files.size ? tops.map((id) => line(id, rollup && id ? under(id) : [id])) : [];
  agents.sort((a, b) => (a.agent_id === MAIN ? -1 : b.agent_id === MAIN ? 1 : String(a.first_ts).localeCompare(String(b.first_ts)) || a.agent_id.localeCompare(b.agent_id)));
  const total = newTotals();
  for (const list of answers.values()) for (const { agent: runtime, answer } of list) if (inRange(answer[ANSWER.ts])) addAnswer(total, pricing, runtime, answer);
  const sum = figures(total);
  const unread = [...files].filter(([, held]) => held.unread).map(([id]) => id || MAIN);
  return {
    ...head, kind: 'agents', agents, total: sum,
    complete: base.complete && !unread.length, as_of_reading: base.as_of_reading,
    unknown: [...(unread.length ? [{ reason: 'agent_not_read', count: unread.length, agents: unread }] : []), ...base.unknown]
  };
}
