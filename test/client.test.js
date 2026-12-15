import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';

import { FIRST_PROMPT, LANES } from '../public/lanes.js';

const publicDir = new URL('../public/', import.meta.url);
const readPublic = (name) => fs.readFile(new URL(name, publicDir), 'utf8');

test('lanes are configured with the exact left and right model ids', () => {
  assert.equal(LANES.length, 2);
  assert.deepEqual(
    LANES.map((lane) => ({ side: lane.side, id: lane.id, model: lane.model })),
    [
      {
        side: 'left',
        id: 'left',
        model: 'deepseek-v4p1-flash-1214-ultrafast',
      },
      {
        side: 'right',
        id: 'right',
        model: 'deepseek-v4p1-flash-1214',
      },
    ],
  );
});

test('the first prompt is the expected preset', () => {
  assert.equal(FIRST_PROMPT, 'A metronome that locks to my taps.');
});

test('the browser never calls Fireworks or handles credentials', async () => {
  const files = ['app.js', 'lanes.js', 'document.js', 'gauge.js', 'index.html'];
  for (const file of files) {
    const source = await readPublic(file);
    assert.equal(source.includes('api.fireworks.ai'), false, `${file} calls Fireworks directly`);
    assert.equal(/Authorization|Bearer\s/i.test(source), false, `${file} references auth headers`);
  }
});

test('the client does not use timers to fake token speed', async () => {
  const source = await readPublic('app.js');
  assert.equal(/\bsetInterval\s*\(/.test(source), false);
  assert.equal(/\bsetTimeout\s*\(/.test(source), false);
  assert.match(source, /tokensPerSecond\(/);
});

test('the iframe is created in script only after a document is complete', async () => {
  const html = await readPublic('index.html');
  const app = await readPublic('app.js');

  assert.equal(html.includes('<iframe'), false);
  assert.equal(app.includes("document.createElement('iframe')"), true);

  const finalize = app.slice(app.indexOf('function finalizeLane'), app.indexOf('function failLane'));
  const completeBranch = finalize.slice(finalize.indexOf('if (document.complete)'));
  const mountCall = completeBranch.indexOf('mountPreview(lane, document.html)');
  assert.ok(mountCall > 0, 'mountPreview should be called in the complete branch');

  const beforeCompleteBranch = finalize.slice(0, finalize.indexOf('if (document.complete)'));
  assert.equal(beforeCompleteBranch.includes('mountPreview'), false);
});
