import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LANES } from '../public/lanes.js';
import { FireworksError, streamChatCompletion } from './fireworks.js';
import { MAX_OUTPUT_TOKENS, MAX_PROMPT_CHARS } from './prompt.js';

const PUBLIC_DIR = path.resolve(fileURLToPath(new URL('../public/', import.meta.url)));
const LANE_BY_ID = new Map(LANES.map((lane) => [lane.id, lane]));
const MAX_BODY_BYTES = 16 * 1024;
const DEFAULT_TIMEOUT_MS = 300_000;
// Each lane request opens one paid upstream stream. Two lanes per run, so the
// default allows two overlapping runs before new lanes get a 429.
const DEFAULT_MAX_CONCURRENT_STREAMS = 4;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
};

const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'SAMEORIGIN',
};

function httpError(status, message, headers = {}) {
  const error = new Error(message);
  error.status = status;
  error.headers = headers;
  return error;
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...BASE_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendText(res, status, text, extraHeaders = {}) {
  const body = `${text}\n`;
  res.writeHead(status, {
    ...BASE_HEADERS,
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let size = 0;
    const chunks = [];

    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        reject(httpError(413, 'Request body is too large.'));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(JSON.parse(text || 'null'));
      } catch {
        reject(httpError(400, 'Request body must be valid JSON.'));
      }
    });

    req.on('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

function publicStreamError(error, apiKey) {
  const clean = (text) => {
    let output = String(text || '');
    if (apiKey) output = output.split(apiKey).join('[redacted]');
    return output.trim();
  };

  if (error instanceof FireworksError) {
    if (error.status === 401 || error.status === 403) {
      return 'Fireworks rejected the server API key. Check FIREWORKS_API_KEY.';
    }
    if (error.status === 429) {
      return 'Fireworks rate-limited the request. Wait a moment and try again.';
    }
    if (error.status >= 500) {
      return 'Fireworks returned a server error. Try again in a moment.';
    }
    const detail = clean(error.message);
    return detail ? `Fireworks rejected the request: ${detail}` : 'Fireworks rejected the request.';
  }
  if (error?.name === 'TimeoutError') {
    return 'Fireworks took too long to respond.';
  }
  return 'Could not reach Fireworks from the server.';
}

async function handleLane(req, res, lane, config) {
  if (!config.apiKey && !config.replay) {
    sendJson(res, 503, {
      error: 'FIREWORKS_API_KEY is not set on the server. Add it to the server environment and restart.',
    });
    return;
  }

  let body;
  try {
    body = await readJson(req, MAX_BODY_BYTES);
  } catch (error) {
    if (error?.status) {
      sendJson(res, error.status, { error: error.message });
      return;
    }
    throw error;
  }

  const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
  if (!prompt) {
    sendJson(res, 400, { error: 'Prompt is required.' });
    return;
  }
  if (prompt.length > MAX_PROMPT_CHARS) {
    sendJson(res, 400, { error: `Prompt must be ${MAX_PROMPT_CHARS} characters or fewer.` });
    return;
  }

  if (config.activeStreams >= config.maxConcurrentStreams) {
    sendJson(
      res,
      429,
      { error: 'Too many lanes are already streaming. Wait for them to finish and try again.' },
      { 'Retry-After': '10' },
    );
    return;
  }

  res.writeHead(200, {
    ...BASE_HEADERS,
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-cache, no-store, no-transform',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  config.activeStreams += 1;
  try {
    if (config.replay) await streamReplay(res, lane, config.replay);
    else await streamUpstream(res, lane, prompt, config);
  } finally {
    config.activeStreams -= 1;
  }
}

/**
 * Replay a recorded run with its original timing. Every event, including the
 * provider-reported usage, comes from a real Fireworks stream captured by
 * `npm run bench`; only the clock is replayed.
 */
async function streamReplay(res, lane, replay) {
  const recorded = replay.lanes[lane.id];
  let clientClosed = false;
  const closed = new Promise((resolve) => {
    res.on('close', () => {
      if (!res.writableEnded) clientClosed = true;
      resolve();
    });
  });

  const send = (event) => {
    if (clientClosed || res.writableEnded || res.destroyed) return;
    res.write(`${JSON.stringify(event)}\n`);
  };

  send({ type: 'start', lane: lane.id, model: recorded.model, replay: true });

  const startedAt = performance.now();
  for (const { t, event } of recorded.events) {
    const wait = t - (performance.now() - startedAt);
    if (wait > 0) {
      let timer;
      await Promise.race([
        new Promise((resolve) => {
          timer = setTimeout(resolve, wait);
        }),
        closed,
      ]);
      clearTimeout(timer);
    }
    if (clientClosed) return;
    send(event);
  }
  if (!res.writableEnded) res.end();
}

async function streamUpstream(res, lane, prompt, config) {
  const upstream = new AbortController();
  let clientClosed = false;
  res.on('close', () => {
    if (!res.writableEnded) {
      clientClosed = true;
      upstream.abort();
    }
  });

  const send = (event) => {
    if (clientClosed || res.writableEnded || res.destroyed) return;
    res.write(`${JSON.stringify(event)}\n`);
  };

  send({ type: 'start', lane: lane.id, model: lane.model });

  const timeout = AbortSignal.timeout(config.timeoutMs);
  const signal = AbortSignal.any([upstream.signal, timeout]);

  try {
    for await (const event of streamChatCompletion({
      model: lane.model,
      prompt,
      apiKey: config.apiKey,
      signal,
      fetchImpl: config.fetchImpl,
      maxTokens: config.maxOutputTokens,
    })) {
      if (clientClosed) break;
      if (event.type === 'first') send({ type: 'first' });
      else if (event.type === 'delta') send({ type: 'delta', text: event.text });
      else if (event.type === 'usage') send({ type: 'usage', usage: event.usage });
      else if (event.type === 'done') {
        send({ type: 'done', finishReason: event.finishReason, usage: event.usage });
      }
    }
    if (!clientClosed && !res.writableEnded) res.end();
  } catch (error) {
    if (clientClosed) return;
    if (error?.name === 'AbortError') {
      if (!res.writableEnded) res.end();
      return;
    }
    send({ type: 'error', message: publicStreamError(error, config.apiKey) });
    if (!res.writableEnded) res.end();
  }
}

async function serveStatic(req, res, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    sendText(res, 400, 'Bad request.');
    return;
  }

  if (decoded.includes('\0')) {
    sendText(res, 400, 'Bad request.');
    return;
  }

  const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  if (relative.split('/').some((part) => part.startsWith('.'))) {
    sendText(res, 404, 'Not found.');
    return;
  }

  const filePath = path.resolve(PUBLIC_DIR, relative);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(`${PUBLIC_DIR}${path.sep}`)) {
    sendText(res, 403, 'Forbidden.');
    return;
  }

  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    sendText(res, 404, 'Not found.');
    return;
  }
  if (!stat.isFile()) {
    sendText(res, 404, 'Not found.');
    return;
  }

  const type = MIME_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
  res.writeHead(200, {
    ...BASE_HEADERS,
    'Content-Type': type,
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
  });

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const stream = createReadStream(filePath);
  stream.on('error', () => {
    if (!res.writableEnded) res.destroy();
  });
  stream.pipe(res);
}

async function route(req, res, config) {
  const url = new URL(req.url, 'http://localhost');
  const { pathname } = url;

  if (pathname === '/api/status') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET' });
      return;
    }
    sendJson(res, 200, {
      ready: Boolean(config.apiKey || config.replay),
      mode: config.replay ? 'replay' : 'live',
      models: LANES.map((lane) => lane.model),
      ...(config.replay
        ? { replay: { prompt: config.replay.prompt, recordedAt: config.replay.recordedAt } }
        : {}),
    });
    return;
  }

  const laneMatch = /^\/api\/lanes\/([a-z-]+)$/.exec(pathname);
  if (laneMatch) {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' });
      return;
    }
    const lane = LANE_BY_ID.get(laneMatch[1]);
    if (!lane) {
      sendJson(res, 404, { error: 'Unknown lane.' });
      return;
    }
    await handleLane(req, res, lane, config);
    return;
  }

  if (pathname.startsWith('/api/')) {
    sendJson(res, 404, { error: 'Not found.' });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendText(res, 405, 'Method not allowed.', { Allow: 'GET, HEAD' });
    return;
  }

  await serveStatic(req, res, pathname);
}

/**
 * Validate a replay fixture written by scripts/bench.js. Throws on anything
 * that does not match, so a bad fixture fails at startup instead of mid-demo.
 */
export function validateReplay(replay) {
  if (!replay || typeof replay !== 'object' || typeof replay.prompt !== 'string') {
    throw new Error('Replay fixture must include a prompt.');
  }
  for (const lane of LANES) {
    const recorded = replay.lanes?.[lane.id];
    if (!recorded || !Array.isArray(recorded.events) || recorded.events.length === 0) {
      throw new Error(`Replay fixture has no events for the ${lane.id} lane.`);
    }
    let last = 0;
    for (const entry of recorded.events) {
      if (typeof entry?.t !== 'number' || !Number.isFinite(entry.t) || entry.t < last) {
        throw new Error(`Replay fixture timestamps for the ${lane.id} lane must be ascending numbers.`);
      }
      if (typeof entry.event?.type !== 'string') {
        throw new Error(`Replay fixture has an event without a type in the ${lane.id} lane.`);
      }
      last = entry.t;
    }
    if (typeof recorded.model !== 'string') recorded.model = lane.model;
  }
  return replay;
}

function positiveInteger(value) {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

export function createApp(options = {}) {
  const config = {
    apiKey: options.apiKey ?? process.env.FIREWORKS_API_KEY ?? '',
    fetchImpl: options.fetchImpl ?? fetch,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxOutputTokens:
      options.maxOutputTokens ??
      positiveInteger(process.env.FIREWORKS_MAX_OUTPUT_TOKENS) ??
      MAX_OUTPUT_TOKENS,
    maxConcurrentStreams:
      options.maxConcurrentStreams ??
      positiveInteger(process.env.CADENCE_MAX_CONCURRENT_STREAMS) ??
      DEFAULT_MAX_CONCURRENT_STREAMS,
    replay: options.replay ? validateReplay(options.replay) : null,
    activeStreams: 0,
  };

  return function handler(req, res) {
    route(req, res, config).catch((error) => {
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      const status = Number.isInteger(error?.status) ? error.status : 500;
      const message = status === 500 ? 'Internal server error.' : error.message;
      if (status === 500) console.error(error);
      sendJson(res, status, { error: message }, error?.headers ?? {});
    });
  };
}
