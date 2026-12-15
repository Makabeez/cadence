import assert from 'node:assert/strict';
import test from 'node:test';

import {
  formatCount,
  formatDuration,
  formatRate,
  tokensPerSecond,
} from '../public/gauge.js';

test('tokensPerSecond divides output tokens by elapsed seconds', () => {
  assert.equal(tokensPerSecond(100, 2000), 50);
  assert.equal(tokensPerSecond(450, 1000), 450);
  assert.equal(tokensPerSecond(0, 1500), 0);
});

test('tokensPerSecond refuses invalid measurements instead of inventing one', () => {
  assert.equal(tokensPerSecond(100, 0), null);
  assert.equal(tokensPerSecond(100, -5), null);
  assert.equal(tokensPerSecond(Number.NaN, 1000), null);
  assert.equal(tokensPerSecond(null, 1000), null);
  assert.equal(tokensPerSecond(100, Infinity), null);
});

test('formatters show a dash when a value is unavailable', () => {
  assert.equal(formatRate(42.345), '42.3');
  assert.equal(formatRate(null), '—');
  assert.equal(formatCount(1284), '1,284');
  assert.equal(formatCount(undefined), '—');
  assert.equal(formatDuration(450), '450 ms');
  assert.equal(formatDuration(1234), '1.23 s');
  assert.equal(formatDuration(null), '—');
});
