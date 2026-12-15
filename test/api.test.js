import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import { LANES } from '../public/lanes.js';
import { createApp } from '../src/app.js';
import { FIREWORKS_URL } from '../src/fireworks.js';
import { MAX_OUTPUT_TOKENS } from '../src/prompt.js';

const SECRET = 'super-secret-value-123';
const PROMPT = 'A metronome that locks to my taps.';

function sseBody(payloads, { done = true } = {}) {
  const text =
    payloads
      .map((payload) => `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`)
      .join('') + (done ? 'data: [DONE]\n\n' : '');
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
}

function happyUpstream() {
  return new Response(
    sseBody([
      { choices: [{ delta: { role: 'assistant' }, finish_reason: null }] },
      { choices: [{ delta: { content: '<!DOCTYPE html>' }, finish_reason: null }] },
      {
        choices: [
          {
            delta: { content: '<html><body>ok</body></html>' },
            finish_reason: 'stop',
          },
        ],
      },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 } },
    ]),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  );
}

async function withServer(options, fn) {
  const server = http.createServer(createApp(options));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function postLane(baseUrl, laneId, prompt = PROMPT) {
  return fetch(`${baseUrl}/api/lanes/${laneId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt }),
  });
}

async function readEvents(response) {
  const text = await response.text();
  return text
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('GET /api/status reports readiness without exposing the key', async () => {
  await withServer({ apiKey: '' }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/status`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ready, false);
    assert.deepEqual(body.models, LANES.map((lane) => lane.model));
  });

  await withServer({ apiKey: SECRET }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/status`);
    const text = await response.text();
    assert.equal(JSON.parse(text).ready, true);
    assert.equal(text.includes(SECRET), false);
  });
});

test('lane requests fail fast when the server key is missing', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return happyUpstream();
  };

  await withServer({ apiKey: '', fetchImpl }, async (baseUrl) => {
    const response = await postLane(baseUrl, 'left');
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.match(body.error, /FIREWORKS_API_KEY/);
    assert.equal(calls, 0);
  });
});

for (const lane of LANES) {
  test(`POST /api/lanes/${lane.id} proxies a real stream to ${lane.model}`, async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      return happyUpstream();
    };

    await withServer({ apiKey: SECRET, fetchImpl }, async (baseUrl) => {
      const response = await postLane(baseUrl, lane.id);
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type'), /application\/x-ndjson/);
      assert.match(response.headers.get('cache-control'), /no-store/);

      const events = await readEvents(response);
      assert.deepEqual(
        events.map((event) => event.type),
        ['start', 'first', 'delta', 'delta', 'usage', 'done'],
      );
      assert.equal(events[0].model, lane.model);
      assert.equal(events[0].lane, lane.id);
      assert.equal(events[2].text, '<!DOCTYPE html>');
      assert.deepEqual(events[4].usage, { outputTokens: 20, inputTokens: 10, totalTokens: 30 });
      assert.equal(events[5].finishReason, 'stop');
      assert.equal(events[5].usage.outputTokens, 20);

      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, FIREWORKS_URL);
      assert.equal(calls[0].init.headers.Authorization, `Bearer ${SECRET}`);
      assert.equal(calls[0].body.model, lane.model);
      assert.equal(calls[0].body.stream, true);
      assert.deepEqual(calls[0].body.stream_options, { include_usage: true });
      assert.equal(calls[0].body.max_tokens, MAX_OUTPUT_TOKENS);
      assert.equal(calls[0].body.messages.at(-1).content, PROMPT);
      assert.equal(JSON.stringify(events).includes(SECRET), false);
    });
  });
}

test('lane requests validate lane, method, prompt, and body', async () => {
  const fetchImpl = async () => happyUpstream();

  await withServer({ apiKey: SECRET, fetchImpl }, async (baseUrl) => {
    const unknown = await postLane(baseUrl, 'middle');
    assert.equal(unknown.status, 404);

    const wrongMethod = await fetch(`${baseUrl}/api/lanes/left`);
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('allow'), 'POST');

    const empty = await postLane(baseUrl, 'left', '   ');
    assert.equal(empty.status, 400);

    const tooLong = await postLane(baseUrl, 'left', 'x'.repeat(4001));
    assert.equal(tooLong.status, 400);

    const malformed = await fetch(`${baseUrl}/api/lanes/left`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not json',
    });
    assert.equal(malformed.status, 400);
  });
});

test('upstream auth failures become sanitized stream errors', async () => {
  const fetchImpl = async () =>
    new Response(JSON.stringify({ error: { message: 'Invalid API key provided' } }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });

  await withServer({ apiKey: SECRET, fetchImpl }, async (baseUrl) => {
    const response = await postLane(baseUrl, 'right');
    assert.equal(response.status, 200);
    const events = await readEvents(response);
    assert.deepEqual(events.map((event) => event.type), ['start', 'error']);
    assert.match(events[1].message, /rejected the server API key/i);
    assert.equal(JSON.stringify(events).includes(SECRET), false);
  });
});

test('provider error details never echo the server key', async () => {
  const fetchImpl = async () =>
    new Response(
      JSON.stringify({ error: { message: `bad request for key ${SECRET}` } }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );

  await withServer({ apiKey: SECRET, fetchImpl }, async (baseUrl) => {
    const events = await readEvents(await postLane(baseUrl, 'left'));
    const error = events.find((event) => event.type === 'error');
    assert.ok(error);
    assert.equal(error.message.includes(SECRET), false);
    assert.match(error.message, /\[redacted\]/);
  });
});

test('static assets are served and the key never reaches the browser', async () => {
  await withServer({ apiKey: SECRET }, async (baseUrl) => {
    const paths = ['/', '/app.js', '/lanes.js', '/document.js', '/gauge.js', '/styles.css'];
    for (const pathname of paths) {
      const response = await fetch(`${baseUrl}${pathname}`);
      assert.equal(response.status, 200, pathname);
      const text = await response.text();
      assert.equal(text.includes(SECRET), false, `${pathname} leaked the key`);
    }

    const html = await (await fetch(`${baseUrl}/`)).text();
    assert.match(html, /Cadence/);
    assert.equal(html.includes('<iframe'), false);

    const traversal = await fetch(`${baseUrl}/%2e%2e%2fserver.js`);
    assert.ok([403, 404].includes(traversal.status), `unexpected traversal status ${traversal.status}`);
    assert.equal((await traversal.text()).includes('createApp'), false);

    const missing = await fetch(`${baseUrl}/nope.js`);
    assert.equal(missing.status, 404);
  });
});
