import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AGENT_NAMES } from '../constants.mjs';
import { makeEvent } from '../schema.mjs';
import { deduplicate } from './cost.mjs';
import { accountingDir, recordFile } from './paths.mjs';
import { priceAnswer, priceList } from './price.mjs';
import { ANSWER, readHeader, readRecord } from './store.mjs';

// The accounting store as ledger-shaped rows, for `analyze` and `export`, over
// rows already read. It adds only what the ledger lacks (a session live capture
// metered keeps its status-line figures alone), and an imported row that froze
// a half-written answer, or was priced without its long-prompt tier, is shown
// with the session file's figures. The ledger file itself is never changed.
const value = (answer, name) => answer[ANSWER[name]] ?? undefined;
const AGENTS = Object.keys(AGENT_NAMES);

const usageOf = (answer) => ({
  input_fresh: value(answer, 'fresh'), cache_read: value(answer, 'read'), cache_write: value(answer, 'write'),
  cache_write_5m: value(answer, 'write5m'), cache_write_1h: value(answer, 'write1h'), output: value(answer, 'output')
});

// The four figures a record's header sums, from an imported ledger row.
function figuresOf(usage = {}) {
  const fresh = usage.semantics === 'cached_subset' && usage.input_total !== undefined
    ? Math.max(0, usage.input_total - (usage.cache_read ?? 0) - (usage.cache_write ?? 0)) : usage.input_fresh;
  return [fresh ?? 0, usage.cache_read ?? 0, usage.cache_write ?? 0, usage.output ?? 0];
}

const metersUsage = (event) => Boolean(event.usage || event.usage_cumulative || event.billing
  || Number.isFinite(event.cost?.amount_usd) || Number.isFinite(event.cost?.delta_usd));

export function withAccounting(config, events) {
  const dir = path.join(accountingDir(config), 'sessions');
  let names;
  try { names = fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort(); } catch { return events; }
  const metered = new Set();
  const imported = new Map();
  const turns = new Map();
  events.forEach((event, index) => {
    if (event.source !== 'import') {
      if (metersUsage(event)) metered.add(event.session_id);
      return;
    }
    turns.set(event.turn_id, index);
    const sum = imported.get(event.session_id) ?? { rows: 0, figures: [0, 0, 0, 0] };
    sum.rows += 1;
    figuresOf(event.usage).forEach((figure, at) => { sum.figures[at] += figure; });
    imported.set(event.session_id, sum);
  });
  // Most records say nothing new, and their name or header shows it: a metered
  // session, or one whose imported rows already sum to the same figures.
  const byName = (ids) => new Map([...ids].flatMap((id) => AGENTS.map((agent) => [path.basename(recordFile(config, agent, String(id))), id])));
  const skipped = byName(metered);
  const held = byName(imported.keys());
  const records = [];
  for (const name of names) {
    if (skipped.has(name)) continue;
    const file = path.join(dir, name);
    const sum = imported.get(held.get(name));
    if (sum) {
      const header = readHeader(file);
      if (header && !header.tier && header.n === sum.rows && header.t?.every((figure, at) => figure === sum.figures[at])) continue;
    }
    const record = readRecord(file);
    if (record) records.push(record);
  }
  // What live capture metered is counted there: a copy of it in another
  // session is neither added nor kept from an earlier bulk import.
  const meteredTurns = new Set();
  if (records.length || turns.size) {
    for (const name of names) {
      if (!skipped.has(name)) continue;
      for (const key of Object.keys(readRecord(path.join(dir, name))?.answers ?? {})) meteredTurns.add(key.split('|')[0]);
    }
  }
  const copyOfMetered = (event) => event.source === 'import' && meteredTurns.has(event.turn_id) && !metered.has(event.session_id);
  if (!records.length && !events.some(copyOfMetered)) return events;
  const pricing = priceList(config);
  const out = [...events];
  const added = [];
  for (const { record, answers } of deduplicate(records).values()) {
    for (const { key, answer } of answers) {
      // A copy of another session's answer is that session's row.
      if (answer[ANSWER.copied]) continue;
      const turn = key.split('|')[0];
      const at = turns.get(turn);
      // (A metered session's own record is not read: its keys are all here.)
      if (at === undefined && meteredTurns.has(turn)) continue;
      const priced = priceAnswer(pricing, AGENT_NAMES[record.agent], answer);
      const cost = priced.usd === null ? undefined : { amount_usd: priced.usd, basis: 'configured_estimate', currency: 'USD', price_version: pricing._version };
      if (at !== undefined) {
        const row = events[at];
        const usage = usageOf(answer);
        const same = figuresOf(row.usage).every((figure, i) => figure === figuresOf(usage)[i]);
        if (same && !priced.tiered) continue;
        out[at] = { ...row, ...(same ? {} : { usage: { ...row.usage, ...usage, semantics: 'components', input_total: undefined } }), ...(cost ? { cost } : {}) };
        continue;
      }
      added.push(makeEvent({
        agent: record.agent, ts: answer[ANSWER.ts], source: 'import', kind: 'usage', event_name: 'import.response',
        event_id: `tw-${crypto.createHash('sha256').update(`${record.agent}|${key}`).digest('hex').slice(0, 32)}`,
        session_id: record.session_id, turn_id: turn, model: value(answer, 'model'), project_id: record.project_id,
        usage: { ...usageOf(answer), semantics: 'components', basis: 'transcript' },
        cost,
        import: { mapping_id: record.mapping_id, mapping_version: record.mapping_version, run_id: 'accounting', verification: 'unverified' }
      }));
    }
  }
  added.sort((a, b) => a.ts.localeCompare(b.ts) || a.event_id.localeCompare(b.event_id));
  for (const event of added) out.push(event);
  return out.filter((event) => !copyOfMetered(event));
}
