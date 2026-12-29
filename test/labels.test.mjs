import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanLabels, MAX_LABELS } from '../src/accounting/labels.mjs';

test('a label key is any lower-case identifier; other keys and long lists are dropped and counted', () => {
  assert.deepEqual(cleanLabels({ run: 'r1', team_lane: 'a', step2: 3 }), { labels: { run: 'r1', step2: '3', team_lane: 'a' }, dropped: 0 });
  for (const key of ['Run', '1run', 'a-b', 'a b', '/etc', '', 'x'.repeat(33), '__proto__']) {
    assert.equal(cleanLabels(JSON.parse(`{${JSON.stringify(key)}:"v"}`)).dropped, 1, key);
  }
  const many = Object.fromEntries(Array.from({ length: MAX_LABELS + 3 }, (_, i) => [`k${i}`, 'v']));
  const cleaned = cleanLabels(many);
  assert.equal(Object.keys(cleaned.labels).length, MAX_LABELS);
  assert.equal(cleaned.dropped, 3);
});
