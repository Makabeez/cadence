import http from 'node:http';

import { createApp } from './src/app.js';

try {
  process.loadEnvFile?.('.env');
} catch (error) {
  if (error?.code !== 'ENOENT') {
    console.warn(`Could not load .env: ${error.message}`);
  }
}

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST ?? '0.0.0.0';
const apiKey = process.env.FIREWORKS_API_KEY ?? '';

if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error('PORT must be an integer between 0 and 65535.');
  process.exit(1);
}

const server = http.createServer(createApp({ apiKey }));

server.listen(port, host, () => {
  const shownHost = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
  console.log(`Cadence listening on http://${shownHost}:${port}`);
  if (!apiKey) {
    console.warn('FIREWORKS_API_KEY is not set. The UI will load, but lanes cannot run until it is set and the server is restarted.');
  }
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
