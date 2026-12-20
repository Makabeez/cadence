/**
 * Extract a complete HTML document from model output.
 *
 * A lane is only considered complete when the output contains an <html> root
 * and a closing </html>. Markdown fences and surrounding prose are tolerated,
 * but a truncated document never is.
 */
export function extractCompleteDocument(raw) {
  if (typeof raw !== 'string' || raw.length === 0) {
    return { complete: false, html: null };
  }

  const text = raw.replace(/^\uFEFF/, '');
  const fence = /```(?:html)?[ \t]*\r?\n([\s\S]*?)```/i.exec(text);

  // Prefer the fenced block, but fall back to the whole output: a document can
  // legitimately contain ``` (for example inside a JS template string), which
  // ends the non-greedy fence match early.
  const candidates = fence && /<html[\s>]/i.test(fence[1]) ? [fence[1], text] : [text];
  for (const candidate of candidates) {
    const html = completeDocumentIn(candidate);
    if (html) return { complete: true, html };
  }
  return { complete: false, html: null };
}

function completeDocumentIn(candidate) {
  const open = /<!doctype\s+html[^>]*>|<html[\s>]/i.exec(candidate);
  if (!open) return null;

  const start = open.index;
  const close = /<\/html\s*>/i.exec(candidate.slice(start));
  if (!close) return null;

  const html = candidate.slice(start, start + close.index + close[0].length).trim();
  if (!/<html[\s>]/i.test(html)) return null;
  return html;
}
