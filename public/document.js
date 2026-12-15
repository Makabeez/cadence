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

  const text = raw.replace(/^﻿/, '');
  const fence = /```(?:html)?[ \t]*\r?\n([\s\S]*?)```/i.exec(text);
  const candidate = fence && /<html[\s>]/i.test(fence[1]) ? fence[1] : text;

  const open = /<!doctype\s+html[^>]*>|<html[\s>]/i.exec(candidate);
  if (!open) return { complete: false, html: null };

  const start = open.index;
  const close = /<\/html\s*>/i.exec(candidate.slice(start));
  if (!close) return { complete: false, html: null };

  const html = candidate.slice(start, start + close.index + close[0].length).trim();
  if (!/<html[\s>]/i.test(html)) return { complete: false, html: null };

  return { complete: true, html };
}
