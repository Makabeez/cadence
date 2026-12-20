import assert from 'node:assert/strict';
import test from 'node:test';

import { LANES } from '../public/lanes.js';
import { COALESCE_MS, createRecorder, formatMarkdown, median, summarize } from '../src/bench.js';

test('the recorder keeps first/usage/done exact and never replays text early', () => {
  const rec = createRecorder();
  rec.record(100, { type: 'first' });
  rec.record(150, { type: 'delta', text: '<!DOCTYPE html><html>' });
  rec.record(150 + COALESCE_MS - 1, { type: 'delta', text: '<body>' });
  rec.record(400, { type: 'delta', text: 'ok</body></html>' });
  rec.record(401, { type: 'usage', usage: { outputTokens: 300 } });
  rec.record(402, { type: 'done', finishReason: 'stop', usage: { outputTokens: 300 } });

  const { events, metrics } = rec.result();
  assert.deepEqual(events.map((e) => e.event.type), ['first', 'delta', 'delta', 'usage', 'done']);
  assert.equal(events[1].event.text, '<!DOCTYPE html><html><body>');
  assert.equal(events[1].t, 150 + COALESCE_MS - 1, 'merged delta takes the later timestamp');
  assert.equal(metrics.ttfbMs, 100);
  assert.equal(metrics.streamMs, 302);
  assert.equal(metrics.outputTokens, 300);
  assert.ok(Math.abs(metrics.tokPerSec - 300 / 0.302) < 1e-9);
  assert.equal(metrics.completeDocument, true);
});

test('the recorder reports n/a instead of inventing a rate', () => {
  const rec = createRecorder();
  rec.record(10, { type: 'first' });
  rec.record(20, { type: 'delta', text: '<html>' });
  rec.record(30, { type: 'done', finishReason: 'length', usage: null });
  const { metrics } = rec.result();
  assert.equal(metrics.tokPerSec, null);
  assert.equal(metrics.completeDocument, false);
});

test('median handles odd, even, and empty inputs', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([null, undefined]), null);
});

test('summary and markdown use only successful runs and show n/a for gaps', () => {
  const ok = (tokPerSec) => ({
    metrics: { tokPerSec, ttfbMs: 500, totalMs: 9000, outputTokens: 1000, completeDocument: true },
  });
  const runs = [
    { lanes: { left: ok(300), right: ok(100) } },
    { lanes: { left: ok(200), right: { error: 'boom', metrics: {} } } },
  ];
  const summary = summarize(runs, LANES);
  assert.equal(summary.left.medianTokPerSec, 250);
  assert.equal(summary.left.minTokPerSec, 200);
  assert.equal(summary.right.ok, 1);
  assert.equal(summary.right.errors, 1);
  assert.equal(summary.right.completeDocuments, 1);

  const md = formatMarkdown({ summary, lanes: LANES, runs, prompt: 'p', recordedAt: 'now' });
  assert.match(md, /\| Ultrafast \|/);
  assert.match(md, /2\.50×/);
  assert.match(md, /1\/2/);

  const empty = summarize([{ lanes: { left: { error: 'x', metrics: {} }, right: { error: 'y', metrics: {} } } }], LANES);
  const emptyMd = formatMarkdown({ summary: empty, lanes: LANES, runs: [{}], prompt: 'p', recordedAt: 'now' });
  assert.match(emptyMd, /n\/a \(n\/a–n\/a\) \| n\/a \| n\/a/);
  assert.equal(emptyMd.includes('×'), false);
});

test('a fast continuous stream is bucketed, not collapsed into one chunk', () => {
  const rec = createRecorder();
  rec.record(0, { type: 'first' });
  // 1000 deltas, 2 ms apart: 2 s of streaming.
  for (let i = 0; i < 1000; i += 1) rec.record(10 + i * 2, { type: 'delta', text: 'x' });
  const deltas = rec.result().events.filter((e) => e.event.type === 'delta');
  // Each bucket holds every delta within COALESCE_MS of its first one:
  // ceil(25 / 2) = 13 deltas per bucket -> ceil(1000 / 13) = 77 buckets.
  const perBucket = Math.ceil(COALESCE_MS / 2);
  assert.equal(deltas.length, Math.ceil(1000 / perBucket));
  assert.equal(deltas.map((e) => e.event.text).join('').length, 1000, 'no text lost');
  for (let i = 1; i < deltas.length; i += 1) assert.ok(deltas[i].t > deltas[i - 1].t);
});
