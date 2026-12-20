import { extractCompleteDocument } from '../public/document.js';
import { tokensPerSecond } from '../public/gauge.js';

// Deltas that arrive within COALESCE_MS of the start of the current bucket are
// merged into one replay event. The window is anchored at the bucket start (not
// slid forward), so a fast continuous stream still yields one event per ~25 ms
// instead of collapsing into a few huge chunks. The merged event keeps the
// LATER timestamp, so a replay never shows text earlier than it arrived.
export const COALESCE_MS = 25;

/**
 * Records one lane's stream as replayable NDJSON events with timestamps in ms
 * relative to the moment the request was sent.
 */
export function createRecorder() {
  const events = [];
  let raw = '';
  let firstAt = null;
  let doneAt = null;
  let usage = null;
  let finishReason = null;
  let bucketStart = null;

  return {
    record(t, event) {
      if (event.type === 'first') {
        if (firstAt !== null) return;
        firstAt = t;
        events.push({ t, event: { type: 'first' } });
      } else if (event.type === 'delta') {
        raw += event.text;
        const last = events.at(-1);
        if (last?.event.type === 'delta' && t - bucketStart < COALESCE_MS) {
          last.event.text += event.text;
          last.t = t;
        } else {
          bucketStart = t;
          events.push({ t, event: { type: 'delta', text: event.text } });
        }
      } else if (event.type === 'usage') {
        usage = event.usage;
        events.push({ t, event: { type: 'usage', usage: event.usage } });
      } else if (event.type === 'done') {
        doneAt = t;
        finishReason = event.finishReason ?? null;
        usage = event.usage ?? usage;
        events.push({ t, event: { type: 'done', finishReason, usage } });
      }
    },

    result() {
      const outputTokens = typeof usage?.outputTokens === 'number' ? usage.outputTokens : null;
      const streamMs = firstAt !== null && doneAt !== null ? doneAt - firstAt : null;
      return {
        events,
        metrics: {
          ttfbMs: firstAt,
          streamMs,
          totalMs: doneAt,
          outputTokens,
          tokPerSec: outputTokens === null ? null : tokensPerSecond(outputTokens, streamMs),
          finishReason,
          completeDocument: extractCompleteDocument(raw).complete,
          contentChars: raw.length,
        },
      };
    },
  };
}

export function median(values) {
  const sorted = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * runs: [{ lanes: { [laneId]: { metrics, error? } } }]
 */
export function summarize(runs, lanes) {
  const perLane = {};
  for (const lane of lanes) {
    const metrics = runs.map((run) => run.lanes[lane.id]).filter((r) => r && !r.error).map((r) => r.metrics);
    perLane[lane.id] = {
      model: lane.model,
      variant: lane.variant,
      runs: runs.length,
      ok: metrics.length,
      errors: runs.length - metrics.length,
      completeDocuments: metrics.filter((m) => m.completeDocument).length,
      medianTokPerSec: median(metrics.map((m) => m.tokPerSec)),
      medianTtfbMs: median(metrics.map((m) => m.ttfbMs)),
      medianTotalMs: median(metrics.map((m) => m.totalMs)),
      medianOutputTokens: median(metrics.map((m) => m.outputTokens)),
      minTokPerSec: metrics.length ? Math.min(...metrics.map((m) => m.tokPerSec ?? Infinity)) : null,
      maxTokPerSec: metrics.length ? Math.max(...metrics.map((m) => m.tokPerSec ?? -Infinity)) : null,
    };
    for (const key of ['minTokPerSec', 'maxTokPerSec']) {
      if (!Number.isFinite(perLane[lane.id][key])) perLane[lane.id][key] = null;
    }
  }
  return perLane;
}

const fmt = (value, digits = 1, suffix = '') =>
  typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(digits)}${suffix}` : 'n/a';

const seconds = (ms) => (typeof ms === 'number' && Number.isFinite(ms) ? ms / 1000 : null);

export function formatMarkdown({ summary, lanes, runs, prompt, recordedAt }) {
  const lines = [
    `Prompt: "${prompt}" · ${runs.length} run(s) · both lanes fired concurrently · recorded ${recordedAt}`,
    '',
    '| Lane | Model | Median tok/s (min–max) | Median request → first byte | Median request → done | Median output tokens | Complete docs |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const lane of lanes) {
    const s = summary[lane.id];
    lines.push(
      `| ${lane.variant} | \`${lane.model}\` | ${fmt(s.medianTokPerSec)} (${fmt(s.minTokPerSec)}–${fmt(s.maxTokPerSec)}) | ${fmt(seconds(s.medianTtfbMs), 2, ' s')} | ${fmt(seconds(s.medianTotalMs), 2, ' s')} | ${fmt(s.medianOutputTokens, 0)} | ${s.completeDocuments}/${s.runs} |`,
    );
  }
  const [a, b] = lanes.map((lane) => summary[lane.id].medianTokPerSec);
  if (typeof a === 'number' && typeof b === 'number' && b > 0) {
    lines.push('', `Median throughput ratio ${lanes[0].variant} ÷ ${lanes[1].variant}: **${(a / b).toFixed(2)}×**`);
  }
  return lines.join('\n');
}
