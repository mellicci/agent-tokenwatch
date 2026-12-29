import { AGENT_NAMES } from '../constants.mjs';
import { priceAnswer } from './price.mjs';
import { ANSWER } from './store.mjs';

// Totals that stay null until something was measured: never a zero for
// "unknown".
const KINDS = [['input', 'fresh'], ['cache_read', 'read'], ['cache_write', 'write'], ['cache_write_5m', 'write5m'], ['cache_write_1h', 'write1h'], ['output', 'output'], ['reasoning', 'reasoning']];
const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function newTotals() {
  return { answers: 0, tokens: Object.fromEntries(KINDS.map(([name]) => [name, null])), usd: null, unpriced: new Map(), low: new Map() };
}

export function addAnswer(totals, pricing, agent, answer) {
  totals.answers += 1;
  for (const [name, position] of KINDS) {
    const value = answer[ANSWER[position]];
    if (value !== null && value !== undefined) totals.tokens[name] = (totals.tokens[name] ?? 0) + value;
  }
  const priced = priceAnswer(pricing, AGENT_NAMES[agent], answer);
  if (priced.usd === null) {
    const key = `${priced.reason}|${answer[ANSWER.model] ?? 'unknown'}`;
    totals.unpriced.set(key, (totals.unpriced.get(key) ?? 0) + 1);
  } else totals.usd = (totals.usd ?? 0) + priced.usd;
  if (priced.low) {
    const key = `priced_too_low|${answer[ANSWER.model]}`;
    totals.low.set(key, (totals.low.get(key) ?? 0) + 1);
  }
}

export function mergeTotals(into, from) {
  into.answers += from.answers;
  for (const [name, value] of Object.entries(from.tokens)) if (value !== null) into.tokens[name] = (into.tokens[name] ?? 0) + value;
  if (from.usd !== null) into.usd = (into.usd ?? 0) + from.usd;
  for (const [key, count] of from.low) into.low.set(key, (into.low.get(key) ?? 0) + count);
  for (const [key, count] of from.unpriced) into.unpriced.set(key, (into.unpriced.get(key) ?? 0) + count);
}

// Sums are made in one fixed order and rounded once, so the same answers give
// the same figure.
export const money = (value) => (value === null ? null : Number(value.toFixed(9)));

export function figures(totals) {
  const tokens = { ...totals.tokens };
  const parts = ['input', 'cache_read', 'cache_write', 'output'].map((name) => tokens[name]);
  tokens.total = parts.every((value) => value === null) ? null : parts.reduce((sum, value) => sum + (value ?? 0), 0);
  return { answers: totals.answers, tokens, usd: money(totals.usd) };
}

export function unpricedList(totals) {
  return [...totals.unpriced, ...totals.low].sort(([a], [b]) => order(a, b)).map(([key, count]) => {
    const [reason, model] = key.split('|');
    return { reason, model, count };
  });
}
