import { identifierOrUndefined } from '../privacy.mjs';

// The labels a run may carry to its child sessions. Keys are lower-case
// identifiers (a letter, then letters, digits or `_`, at most 32), values are
// short words: never a path, never free text. At most MAX_LABELS of them; what
// fails is dropped and counted. A key ending in `_run` also matches the runs
// started inside it (`a` covers `a.1`).
export const LABEL_KEY = /^[a-z][a-z0-9_]{0,31}$/;
export const MAX_LABELS = 16;
const VALUE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const MAX_LABELS_BYTES = 4096;

export function labelValue(value) {
  if (typeof value !== 'string' || !VALUE.test(value)) return undefined;
  return identifierOrUndefined(value);
}

export function cleanLabels(input) {
  if (input === undefined) return { labels: {}, dropped: 0 };
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { labels: {}, dropped: 1 };
  const labels = [];
  let dropped = 0;
  for (const [key, raw] of Object.entries(input)) {
    const value = LABEL_KEY.test(key) && key !== '__proto__' ? labelValue(typeof raw === 'number' ? String(raw) : raw) : undefined;
    if (value === undefined || labels.length >= MAX_LABELS) dropped += 1;
    else labels.push([key, value]);
  }
  return { labels: Object.fromEntries(labels.sort(([a], [b]) => a.localeCompare(b))), dropped };
}

// Two spellings of what a process inherited: the CC_TW_ one survives runtimes
// that scrub variable names containing TOKEN. When both are set and differ,
// TOKENWATCH_ wins and the difference is reported.
function inherited(env, name, short) {
  const long = env[name] || undefined;
  const other = env[short] || undefined;
  return { value: long ?? other, conflict: long !== undefined && other !== undefined && long !== other };
}

export function labelsFromEnv(env = process.env) {
  const { value: text, conflict } = inherited(env, 'TOKENWATCH_LABELS', 'CC_TW_LABELS');
  if (!text) return { labels: {}, dropped: 0, conflict };
  if (text.length > MAX_LABELS_BYTES) return { labels: {}, dropped: 1, conflict };
  try { return { ...cleanLabels(JSON.parse(text)), conflict }; } catch { return { labels: {}, dropped: 1, conflict }; }
}

export function parentFromEnv(env = process.env) {
  const { value, conflict } = inherited(env, 'TOKENWATCH_PARENT_SESSION', 'CC_TW_PARENT_SESSION');
  const parent = identifierOrUndefined(value);
  return { parent, dropped: value !== undefined && parent === undefined ? 1 : 0, conflict };
}
