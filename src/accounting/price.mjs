import { fileURLToPath } from 'node:url';
import { loadPricing } from '../pricing.mjs';
import { ANSWER } from './store.mjs';

// List prices for stored answers: the user's price file when one is configured,
// else the dated list shipped with the package. A model with no price is named,
// never counted as zero.
export const BUNDLED_PRICES = fileURLToPath(new URL('../../prices.json', import.meta.url));

// A user's price file without long-prompt tiers takes them from the shipped
// list, so a long prompt is not priced too low; the version then names both.
export function priceList(config) {
  if (!config.pricingFile) return loadPricing(BUNDLED_PRICES);
  const own = loadPricing(config.pricingFile);
  const bundled = loadPricing(BUNDLED_PRICES);
  return { ...own, _version: `${own._version}+bundled-tiers:${bundled._version}`, _tiers: bundled };
}

// Compiled once: a large session asks hundreds of thousands of times.
const compiled = new Map();

function matcher(glob) {
  let found = compiled.get(glob);
  if (!found) {
    found = new RegExp(`^${String(glob).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i');
    compiled.set(glob, found);
  }
  return found;
}

export function priceFor(pricing, agentName, model) {
  if (!model) return undefined;
  return pricing.models.find((entry) => (!entry.agent || entry.agent === '*' || entry.agent === agentName)
    && matcher(entry.match ?? entry.model ?? '*').test(model));
}

// { usd } or { usd: null, reason }.
export function priceAnswer(pricing, agentName, answer) {
  const model = answer[ANSWER.model];
  if (!model) return { usd: null, reason: 'model_unknown' };
  let entry = priceFor(pricing, agentName, model);
  if (!entry || entry.unknown) return { usd: null, reason: 'no_price' };
  if (answer[ANSWER.speed]) return { usd: null, reason: 'speed_not_priced' };
  const value = (name) => answer[ANSWER[name]] ?? 0;
  const context = value('fresh') + value('read') + value('write');
  if (!entry.above_input_tokens && pricing._tiers) {
    const shipped = priceFor(pricing._tiers, agentName, model);
    if (shipped?.above_input_tokens && context > shipped.above_input_tokens) entry = shipped;
  }
  const tiered = Boolean(entry.above_input_tokens) && context > entry.above_input_tokens;
  // A rate the list lacks for long prompts falls back to the short one, and the
  // answer is marked as priced too low.
  let low = false;
  const rate = (name) => {
    if (!tiered) return entry[name];
    if (entry.above?.[name] !== undefined) return entry.above[name];
    if (entry[name] !== undefined) low = true;
    return entry[name];
  };
  const split = value('write5m') + value('write1h');
  const parts = [
    [value('fresh'), rate('input_per_million')],
    [value('read'), rate('cache_read_per_million')],
    [value('write5m'), rate('cache_write_5m_per_million') ?? rate('cache_write_per_million')],
    [value('write1h'), rate('cache_write_1h_per_million') ?? rate('cache_write_per_million')],
    // Writes reported without a lifetime, and any part the split leaves out.
    [Math.max(0, value('write') - split), rate('cache_write_per_million') ?? rate('cache_write_5m_per_million')],
    [value('output'), rate('output_per_million')]
  ];
  let usd = 0;
  for (const [tokens, price] of parts) {
    if (!tokens) continue;
    if (!Number.isFinite(price)) return { usd: null, reason: 'no_price' };
    usd += tokens * price;
  }
  return { usd: usd / 1e6, ...(tiered ? { tiered } : {}), ...(low ? { low } : {}) };
}
