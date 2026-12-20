import assert from 'node:assert/strict';
import test from 'node:test';

import { extractCompleteDocument } from '../public/document.js';

test('extracts a plain complete document', () => {
  const raw = '<!DOCTYPE html>\n<html lang="en"><body><h1>Metronome</h1></body></html>';
  assert.deepEqual(extractCompleteDocument(raw), { complete: true, html: raw });
});

test('strips markdown fences and surrounding prose', () => {
  const raw = [
    'Here is your app:',
    '```html',
    '<!doctype html>',
    '<html>',
    '<body>Tap along</body>',
    '</html>',
    '```',
    'Enjoy!',
  ].join('\n');

  const result = extractCompleteDocument(raw);
  assert.equal(result.complete, true);
  assert.equal(result.html.startsWith('<!doctype html>'), true);
  assert.equal(result.html.endsWith('</html>'), true);
});

test('trims prose before and after an unfenced document', () => {
  const raw =
    'Sure — here you go.\n<!DOCTYPE html>\n<html><body>ok</body></html>\nLet me know if you want changes.';
  const result = extractCompleteDocument(raw);
  assert.deepEqual(result, {
    complete: true,
    html: '<!DOCTYPE html>\n<html><body>ok</body></html>',
  });
});

test('rejects a truncated document that has no closing html tag', () => {
  const raw = '<!DOCTYPE html>\n<html><body><button>Tap</button><script>let x = 1;';
  assert.deepEqual(extractCompleteDocument(raw), { complete: false, html: null });
});

test('rejects fragments without an html root', () => {
  assert.deepEqual(extractCompleteDocument('<div>just a fragment</div>'), {
    complete: false,
    html: null,
  });
  assert.deepEqual(extractCompleteDocument(''), { complete: false, html: null });
  assert.deepEqual(extractCompleteDocument(null), { complete: false, html: null });
});

test('accepts uppercase tags and whitespace in the closing tag', () => {
  const raw = '<!DOCTYPE HTML><HTML><BODY>ok</BODY></HTML >';
  const result = extractCompleteDocument(raw);
  assert.equal(result.complete, true);
  assert.equal(result.html, raw);
});

test('falls back to the full output when the document itself contains a fence', () => {
  const html = [
    '<!DOCTYPE html>',
    '<html><body><script>',
    'const help = `Usage:',
    '```',
    'tap tap tap',
    '```',
    '`;',
    '</script></body></html>',
  ].join('\n');
  const raw = `Here it is:\n\`\`\`html\n${html}\n\`\`\`\nDone.`;
  assert.deepEqual(extractCompleteDocument(raw), { complete: true, html });
});
