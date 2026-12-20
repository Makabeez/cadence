import fs from 'node:fs';
import http from 'node:http';
import { parseArgs } from 'node:util';

import { createApp } from './src/app.js';

try {
  process.loadEnvFile?.('.env');
} catch (error) {
  if (error?.code !== 'ENOENT') {
    console.warn(`Could not load .env: ${error.message}`);
  }
}

const { values: args } = parseArgs({
  options: { replay: { type: 'string' } },
  strict: true,
});

const port = Number(process.env.PORT || 3000);
// Loopback by default: the lane endpoints spend your Fireworks credits, so
// exposing them to a network is an explicit choice (HOST=0.0.0.0).
const host = process.env.HOST || '127.0.0.1';
const apiKey = process.env.FIREWORKS_API_KEY ?? '';

if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error('PORT must be an integer between 0 and 65535.');
  process.exit(1);
}

let replay = null;
if (args.replay) {
  try {
    replay = JSON.parse(fs.readFileSync(args.replay, 'utf8'));
  } catch (error) {
    console.error(
      error?.code === 'ENOENT'
        ? `Replay fixture not found: ${args.replay}. Record one with "npm run bench" (needs FIREWORKS_API_KEY).`
        : `Could not read replay fixture ${args.replay}: ${error.message}`,
    );
    process.exit(1);
  }
}

let handler;
try {
  handler = createApp({ apiKey: replay ? '' : apiKey, replay });
} catch (error) {
  console.error(`Invalid replay fixture: ${error.message}`);
  process.exit(1);
}

const server = http.createServer(handler);

server.listen(port, host, () => {
  const shownHost = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
  console.log(`Cadence listening on http://${shownHost}:${port}`);
  if (replay) {
    console.log(`Replay mode: serving the run recorded ${replay.recordedAt ?? '(date unknown)'}. No API key is used.`);
  } else if (!apiKey) {
    console.warn('FIREWORKS_API_KEY is not set. The UI will load, but lanes cannot run until it is set and the server is restarted.');
  }
  if (host === '0.0.0.0' || host === '::') {
    console.warn('Listening on all interfaces. Anyone who can reach this port can spend your Fireworks credits.');
  }
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
