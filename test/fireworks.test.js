import assert from 'node:assert/strict';
import test from 'node:test';

import {
  FIREWORKS_URL,
  FireworksError,
  normalizeUsage,
  parseSSE,
  streamChatCompletion,
} from '../src/fireworks.js';
import { MAX_OUTPUT_TOKENS } from '../src/prompt.js';

function readableFromChunks(chunks) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

async function collect(iterable) {
  const items = [];
  for await (const item of iterable) items.push(item);
  return items;
}

function sseLine(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

test('parseSSE handles CRLF, comments, multi-line data, and split chunks', async () => {
  const source =
    ': keepalive\r\n\r\n' +
    'data: {"a":1}\r\n\r\n' +
    'event: message\n' +
    'data: line one\n' +
    'data: line two\n\n' +
    'data: [DONE]\n\n';
  const chunks = [source.slice(0, 9), source.slice(9, 31), source.slice(31, 62), source.slice(62)];

  const payloads = await collect(parseSSE(readableFromChunks(chunks)));
  assert.deepEqual(payloads, ['{"a":1}', 'line one\nline two', '[DONE]']);
});

test('streamChatCompletion sends the Fireworks request and yields real events', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return new Response(
      readableFromChunks([
        sseLine({ choices: [{ delta: { role: 'assistant' }, finish_reason: null }] }),
        sseLine({ choices: [{ delta: { content: '<!DOCTYPE html>' }, finish_reason: null }] }),
        sseLine({
          choices: [
            { delta: { content: '<html><body>ok</body></html>' }, finish_reason: 'stop' },
          ],
        }),
        sseLine({
          choices: [],
          usage: { prompt_tokens: 12, completion_tokens: 34, total_tokens: 46 },
        }),
        'data: [DONE]\n\n',
      ]),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    );
  };

  const events = await collect(
    streamChatCompletion({
      model: 'deepseek-v4p1-flash-1214-ultrafast',
      prompt: 'A metronome that locks to my taps.',
      apiKey: 'test-key',
      fetchImpl,
    }),
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, FIREWORKS_URL);
  assert.equal(calls[0].url, 'https://api.fireworks.ai/inference/v1/chat/completions');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer test-key');
  assert.equal(calls[0].init.headers.Accept, 'text/event-stream');

  const body = calls[0].body;
  assert.equal(body.model, 'deepseek-v4p1-flash-1214-ultrafast');
  assert.equal(body.stream, true);
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.equal(body.max_tokens, MAX_OUTPUT_TOKENS);
  assert.equal(body.max_tokens, 65536);
  assert.equal(body.messages.at(-1).content, 'A metronome that locks to my taps.');
  assert.equal(body.messages[0].role, 'system');

  assert.deepEqual(
    events.map((event) => event.type),
    ['first', 'delta', 'delta', 'usage', 'done'],
  );
  assert.equal(events[1].text, '<!DOCTYPE html>');
  assert.deepEqual(events[3].usage, { outputTokens: 34, inputTokens: 12, totalTokens: 46 });
  assert.equal(events[4].finishReason, 'stop');
  assert.deepEqual(events[4].usage, events[3].usage);
});

test('reasoning deltas start the clock but are not emitted as document content', async () => {
  const fetchImpl = async () =>
    new Response(
      readableFromChunks([
        sseLine({ choices: [{ delta: { reasoning_content: 'thinking...' } }] }),
        sseLine({ choices: [{ delta: { content: '<html></html>' }, finish_reason: 'stop' }] }),
        'data: [DONE]\n\n',
      ]),
      { status: 200 },
    );

  const events = await collect(
    streamChatCompletion({
      model: 'deepseek-v4p1-flash-1214',
      prompt: 'hi',
      apiKey: 'test-key',
      fetchImpl,
    }),
  );

  assert.deepEqual(events.map((event) => event.type), ['first', 'delta', 'done']);
  assert.equal(events[1].text, '<html></html>');
  assert.equal(events[2].usage, null);
});

test('streamChatCompletion surfaces upstream HTTP errors', async () => {
  const fetchImpl = async () =>
    new Response(JSON.stringify({ error: { message: 'Model not found' } }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });

  await assert.rejects(
    () =>
      collect(
        streamChatCompletion({
          model: 'missing-model',
          prompt: 'hi',
          apiKey: 'test-key',
          fetchImpl,
        }),
      ),
    (error) => {
      assert.ok(error instanceof FireworksError);
      assert.equal(error.status, 404);
      assert.equal(error.message, 'Model not found');
      return true;
    },
  );
});

test('streamChatCompletion rejects a stream that closes without finishing', async () => {
  const fetchImpl = async () =>
    new Response(
      readableFromChunks([sseLine({ choices: [{ delta: { content: '<!DOCTYPE html>' } }] })]),
      { status: 200 },
    );

  await assert.rejects(
    () =>
      collect(
        streamChatCompletion({
          model: 'deepseek-v4p1-flash-1214',
          prompt: 'hi',
          apiKey: 'test-key',
          fetchImpl,
        }),
      ),
    (error) => {
      assert.ok(error instanceof FireworksError);
      assert.equal(error.status, 502);
      assert.match(error.message, /closed the stream/i);
      return true;
    },
  );
});

test('normalizeUsage requires a finite completion token count', () => {
  assert.deepEqual(
    normalizeUsage({ prompt_tokens: 5, completion_tokens: 0, total_tokens: 5 }),
    { outputTokens: 0, inputTokens: 5, totalTokens: 5 },
  );
  assert.equal(normalizeUsage({ prompt_tokens: 5 }), null);
  assert.equal(normalizeUsage(null), null);
});
