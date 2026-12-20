import { FIRST_PROMPT, LANES } from './lanes.js';
import { extractCompleteDocument } from './document.js';
import {
  formatCount,
  formatDuration,
  formatRate,
  tokensPerSecond,
} from './gauge.js';

const STATUS_LABELS = {
  idle: 'Idle',
  connecting: 'Connecting',
  streaming: 'Streaming',
  complete: 'Complete',
  incomplete: 'Incomplete',
  error: 'Error',
  stopped: 'Stopped',
};

const TERMINAL_STATUSES = new Set(['complete', 'incomplete', 'error', 'stopped']);

const state = {
  ready: false,
  mode: 'live',
  running: false,
  runSeq: 0,
  lanes: new Map(),
};

let promptInput;
let runButton;
let runLabel;
let stopButton;
let composer;
let composerError;
let composerNote;
let serverPill;
let serverText;
let liveRegion;

function collectRefs(root) {
  const q = (name) => root.querySelector(`[data-${name}]`);
  return {
    status: q('status'),
    statusText: q('status-text'),
    model: q('model'),
    copy: q('copy'),
    gauge: q('gauge'),
    gaugeState: q('gauge-state'),
    rate: q('rate'),
    tokens: q('tokens'),
    elapsed: q('elapsed'),
    ttfb: q('ttfb'),
    tabs: q('tabs'),
    tabPreview: root.querySelector('[data-tab="preview"]'),
    tabSource: root.querySelector('[data-tab="source"]'),
    stageLabel: q('stage-label'),
    stage: q('stage'),
    notice: q('notice'),
    noticeTitle: q('notice-title'),
    noticeText: q('notice-text'),
    placeholder: q('placeholder'),
    source: q('source'),
    sourceCode: q('source-code'),
    preview: q('preview'),
  };
}

function announce(message) {
  if (liveRegion) liveRegion.textContent = message;
}

function setStatus(lane, status) {
  lane.status = status;
  lane.refs.status.dataset.status = status;
  lane.refs.statusText.textContent = STATUS_LABELS[status] ?? status;
}

function setGauge(lane, { rate = null, state: gaugeState = 'waiting' } = {}) {
  lane.gaugeRate = rate;
  lane.refs.rate.textContent = formatRate(rate);
  lane.refs.rate.classList.toggle('is-empty', rate === null);
  lane.refs.gaugeState.textContent = gaugeState;
  lane.refs.gauge.dataset.gaugeState = gaugeState;
  lane.refs.gauge.setAttribute(
    'aria-label',
    rate === null
      ? `Throughput gauge: ${gaugeState}`
      : `Throughput gauge: ${formatRate(rate)} output tokens per second`,
  );
}

function showNotice(lane, tone, title, text) {
  lane.refs.notice.dataset.tone = tone;
  lane.refs.noticeTitle.textContent = title;
  lane.refs.noticeText.textContent = text;
  lane.refs.notice.hidden = false;
}

function resetLane(lane) {
  lane.raw = '';
  lane.pendingText = '';
  lane.requestAt = null;
  lane.firstByteAt = null;
  lane.usage = null;
  lane.doneAt = null;
  lane.gaugeRate = null;
  lane.autoScroll = true;
  lane.activeTab = 'preview';
  lane.iframeMounted = false;

  lane.refs.preview.replaceChildren();
  lane.refs.preview.hidden = true;
  lane.refs.source.hidden = true;
  lane.refs.sourceCode.replaceChildren();
  lane.refs.source.scrollTop = 0;
  lane.refs.notice.hidden = true;
  lane.refs.notice.dataset.tone = '';
  lane.refs.noticeTitle.textContent = '';
  lane.refs.noticeText.textContent = '';
  lane.refs.placeholder.hidden = false;
  lane.refs.tabs.hidden = true;
  lane.refs.tabPreview.setAttribute('aria-pressed', 'true');
  lane.refs.tabSource.setAttribute('aria-pressed', 'false');
  lane.refs.stage.dataset.mode = 'placeholder';
  lane.refs.stage.dataset.hasSource = 'false';
  lane.refs.stageLabel.textContent = 'Stage';
  lane.refs.tokens.textContent = '—';
  lane.refs.elapsed.textContent = '—';
  lane.refs.ttfb.textContent = '—';
  setGauge(lane, { rate: null, state: 'waiting' });
  setStatus(lane, 'idle');
}

function queueSourceText(lane, text) {
  lane.raw += text;
  lane.pendingText += text;
  if (lane.renderQueued) return;

  lane.renderQueued = true;
  requestAnimationFrame(() => {
    lane.renderQueued = false;
    if (!lane.pendingText) return;
    lane.refs.sourceCode.append(document.createTextNode(lane.pendingText));
    lane.pendingText = '';
    if (lane.autoScroll) lane.refs.source.scrollTop = lane.refs.source.scrollHeight;
  });
}

function flushSource(lane) {
  if (lane.pendingText) {
    lane.refs.sourceCode.append(document.createTextNode(lane.pendingText));
    lane.pendingText = '';
  }
  if (lane.autoScroll && !lane.refs.source.hidden) {
    lane.refs.source.scrollTop = lane.refs.source.scrollHeight;
  }
}

function markFirstByte(lane) {
  if (lane.firstByteAt !== null) return;
  lane.firstByteAt = performance.now();
  if (lane.requestAt !== null) {
    lane.refs.ttfb.textContent = formatDuration(lane.firstByteAt - lane.requestAt);
  }
  setStatus(lane, 'streaming');
  setGauge(lane, { rate: null, state: 'measuring' });
  lane.refs.stageLabel.textContent = 'Waiting for document content…';
}

function revealSource(lane) {
  if (lane.refs.stage.dataset.mode === 'source') return;
  lane.refs.stageLabel.textContent = 'Live source';
  lane.refs.placeholder.hidden = true;
  lane.refs.notice.hidden = true;
  lane.refs.preview.hidden = true;
  lane.refs.tabs.hidden = true;
  lane.refs.source.hidden = false;
  lane.refs.stage.dataset.mode = 'source';
  lane.refs.stage.dataset.hasSource = 'true';
}

function mountPreview(lane, html) {
  if (lane.iframeMounted) return;

  const iframe = document.createElement('iframe');
  iframe.className = 'preview-frame';
  iframe.title = `Preview from ${lane.config.model}`;
  iframe.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals allow-popups');
  iframe.setAttribute('allow', 'autoplay; fullscreen');
  iframe.setAttribute('referrerpolicy', 'no-referrer');
  iframe.srcdoc = html;

  lane.refs.preview.replaceChildren(iframe);
  lane.iframeMounted = true;
}

function selectTab(lane, tab) {
  if (lane.status !== 'complete') return;
  const showPreview = tab === 'preview';
  lane.activeTab = tab;
  lane.refs.preview.hidden = !showPreview;
  lane.refs.source.hidden = showPreview;
  lane.refs.tabPreview.setAttribute('aria-pressed', String(showPreview));
  lane.refs.tabSource.setAttribute('aria-pressed', String(!showPreview));
  lane.refs.stageLabel.textContent = showPreview ? 'Preview' : 'Source';
  if (!showPreview) lane.refs.source.scrollTop = 0;
}

function finalizeLane(lane, event) {
  const doneAt = performance.now();
  lane.doneAt = doneAt;

  const usage = event.usage ?? lane.usage;
  if (usage && typeof usage.outputTokens === 'number') {
    lane.usage = usage;
    lane.refs.tokens.textContent = formatCount(usage.outputTokens);
  }

  const elapsedMs = lane.firstByteAt === null ? null : doneAt - lane.firstByteAt;
  if (usage && typeof usage.outputTokens === 'number' && elapsedMs !== null) {
    lane.refs.elapsed.textContent = formatDuration(elapsedMs);
    const rate = tokensPerSecond(usage.outputTokens, elapsedMs);
    setGauge(lane, { rate, state: rate === null ? 'unavailable' : 'locked' });
  } else {
    setGauge(lane, { rate: null, state: 'unavailable' });
  }

  lane.pendingText = '';
  const result = extractCompleteDocument(lane.raw);

  if (result.complete) {
    lane.refs.sourceCode.textContent = result.html;
    lane.refs.source.scrollTop = 0;
    mountPreview(lane, result.html);
    lane.refs.notice.hidden = true;
    lane.refs.placeholder.hidden = true;
    lane.refs.tabs.hidden = false;
    lane.refs.source.hidden = true;
    lane.refs.preview.hidden = false;
    lane.refs.tabPreview.setAttribute('aria-pressed', 'true');
    lane.refs.tabSource.setAttribute('aria-pressed', 'false');
    lane.refs.stageLabel.textContent = 'Preview';
    lane.refs.stage.dataset.mode = 'complete';
    lane.refs.stage.dataset.hasSource = 'true';
    lane.activeTab = 'preview';
    setStatus(lane, 'complete');

    const rateText =
      lane.gaugeRate === null
        ? 'Gauge unavailable.'
        : `${formatRate(lane.gaugeRate)} tokens per second.`;
    announce(`${lane.config.label} complete. ${rateText} Preview mounted.`);
    return;
  }

  flushSource(lane);
  lane.refs.placeholder.hidden = true;
  lane.refs.preview.hidden = true;
  lane.refs.tabs.hidden = true;
  lane.refs.source.hidden = lane.raw.length === 0;
  lane.refs.stageLabel.textContent = 'Incomplete document';
  lane.refs.stage.dataset.mode = 'incomplete';
  lane.refs.stage.dataset.hasSource = lane.raw.length > 0 ? 'true' : 'false';
  showNotice(
    lane,
    'warning',
    'Document incomplete',
    'The stream ended before a complete HTML document arrived, so no preview was mounted.',
  );
  setStatus(lane, 'incomplete');
  announce(`${lane.config.label} ended with an incomplete document. No preview was mounted.`);
}

function failLane(lane, message) {
  if (TERMINAL_STATUSES.has(lane.status)) return;

  flushSource(lane);
  setStatus(lane, 'error');
  setGauge(lane, { rate: null, state: 'unavailable' });
  lane.refs.stageLabel.textContent = 'Stream failed';
  lane.refs.placeholder.hidden = true;
  lane.refs.preview.hidden = true;
  lane.refs.tabs.hidden = true;
  lane.refs.source.hidden = lane.raw.length === 0;
  lane.refs.stage.dataset.mode = 'error';
  lane.refs.stage.dataset.hasSource = lane.raw.length > 0 ? 'true' : 'false';
  showNotice(lane, 'error', 'Stream failed', message);
  announce(`${lane.config.label} failed: ${message}`);
}

function stopLane(lane) {
  if (TERMINAL_STATUSES.has(lane.status)) return;

  flushSource(lane);
  setStatus(lane, 'stopped');
  setGauge(lane, { rate: null, state: 'unavailable' });
  lane.refs.preview.hidden = true;
  lane.refs.tabs.hidden = true;

  if (lane.raw.length > 0) {
    lane.refs.placeholder.hidden = true;
    lane.refs.source.hidden = false;
    lane.refs.stageLabel.textContent = 'Stopped';
    lane.refs.stage.dataset.mode = 'stopped';
    lane.refs.stage.dataset.hasSource = 'true';
    showNotice(
      lane,
      'warning',
      'Stream stopped',
      'The run was cancelled before the document was complete. No preview was mounted.',
    );
  } else {
    lane.refs.placeholder.hidden = false;
    lane.refs.source.hidden = true;
    lane.refs.notice.hidden = true;
    lane.refs.stageLabel.textContent = 'Stopped';
    lane.refs.stage.dataset.mode = 'placeholder';
    lane.refs.stage.dataset.hasSource = 'false';
  }
}

function handleEvent(lane, event) {
  if (!event || typeof event !== 'object') return;
  if (TERMINAL_STATUSES.has(lane.status)) return;

  switch (event.type) {
    case 'first':
      markFirstByte(lane);
      break;

    case 'delta':
      if (typeof event.text !== 'string' || event.text.length === 0) break;
      markFirstByte(lane);
      revealSource(lane);
      queueSourceText(lane, event.text);
      break;

    case 'usage': {
      if (!event.usage || typeof event.usage.outputTokens !== 'number') break;
      lane.usage = event.usage;
      lane.refs.tokens.textContent = formatCount(event.usage.outputTokens);
      if (lane.firstByteAt !== null && lane.doneAt === null) {
        const rate = tokensPerSecond(
          event.usage.outputTokens,
          performance.now() - lane.firstByteAt,
        );
        setGauge(lane, { rate, state: rate === null ? 'unavailable' : 'measuring' });
      }
      break;
    }

    case 'done':
      finalizeLane(lane, event);
      break;

    case 'error':
      failLane(
        lane,
        typeof event.message === 'string' && event.message
          ? event.message
          : 'The stream failed.',
      );
      break;

    default:
      break;
  }
}

async function readNDJSON(body, onEvent) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) onEvent(JSON.parse(line));
      }
    }
    buffer += decoder.decode();
    const tail = buffer.trim();
    if (tail) onEvent(JSON.parse(tail));
  } finally {
    reader.releaseLock();
  }
}

async function runLane(lane, prompt, runId) {
  resetLane(lane);
  const controller = new AbortController();
  lane.controller = controller;
  setStatus(lane, 'connecting');
  lane.refs.stageLabel.textContent = 'Connecting…';
  setGauge(lane, { rate: null, state: 'waiting' });
  lane.requestAt = performance.now();

  try {
    const response = await fetch(`/api/lanes/${encodeURIComponent(lane.config.id)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/x-ndjson',
      },
      body: JSON.stringify({ prompt }),
      signal: controller.signal,
    });

    if (!response.ok) {
      let message = `The server responded with ${response.status}.`;
      try {
        const payload = await response.json();
        if (typeof payload?.error === 'string' && payload.error) message = payload.error;
      } catch {
        // Keep the status-based fallback.
      }
      throw new Error(message);
    }
    if (!response.body) throw new Error('The server returned an empty stream.');

    await readNDJSON(response.body, (event) => {
      if (state.runSeq !== runId) return;
      handleEvent(lane, event);
    });

    if (state.runSeq === runId && !TERMINAL_STATUSES.has(lane.status)) {
      failLane(lane, 'The server closed the stream before the lane finished.');
    }
  } catch (error) {
    if (state.runSeq !== runId) return;
    if (error?.name === 'AbortError') {
      stopLane(lane);
      return;
    }
    failLane(lane, error?.message || 'Something went wrong while streaming.');
  }
}

function syncControls() {
  if (!runButton) return;
  runButton.disabled = state.running || !state.ready;
  runLabel.textContent = state.running ? 'Running…' : 'Run both lanes';
  stopButton.hidden = !state.running;
  stopButton.disabled = !state.running;
  runButton.classList.toggle('is-running', state.running);
}

async function checkStatus() {
  let ready = false;

  try {
    const response = await fetch('/api/status', { cache: 'no-store' });
    if (!response.ok) throw new Error('Status request failed.');
    const payload = await response.json();
    ready = Boolean(payload?.ready);

    if (ready && payload?.mode === 'replay') {
      state.mode = 'replay';
      serverPill.dataset.state = 'replay';
      serverText.textContent = 'Replay · recorded run';
      if (typeof payload.replay?.prompt === 'string') promptInput.value = payload.replay.prompt;
      promptInput.readOnly = true;
      const when = payload.replay?.recordedAt
        ? ` recorded ${new Date(payload.replay.recordedAt).toUTCString()}`
        : '';
      composerNote.textContent =
        `Replay mode: no API key in use. Both lanes replay a real Fireworks run${when} with its original timing and provider-reported token usage. The prompt is fixed to the recorded one.`;
      composerNote.hidden = false;
    } else if (ready) {
      serverPill.dataset.state = 'ready';
      serverText.textContent = 'Server key ready';
      composerNote.hidden = true;
    } else {
      serverPill.dataset.state = 'missing';
      serverText.textContent = 'API key missing';
      composerNote.textContent =
        'Set FIREWORKS_API_KEY in the server environment, then restart Cadence.';
      composerNote.hidden = false;
    }
  } catch {
    serverPill.dataset.state = 'offline';
    serverText.textContent = 'Server unreachable';
    composerNote.textContent =
      'Cadence could not reach its server. Check that the server is running and reload.';
    composerNote.hidden = false;
  }

  state.ready = ready;
  syncControls();
}

async function run() {
  if (state.running || !state.ready) return;

  const prompt = promptInput.value.trim();
  if (!prompt) {
    composerError.textContent = 'Enter a prompt to run both lanes.';
    composerError.hidden = false;
    promptInput.focus();
    return;
  }

  composerError.hidden = true;
  state.runSeq += 1;
  const runId = state.runSeq;
  state.running = true;
  syncControls();
  announce('Running both lanes.');

  const jobs = LANES.map((config) =>
    runLane(state.lanes.get(config.id), prompt, runId),
  );
  await Promise.allSettled(jobs);

  if (state.runSeq !== runId) return;
  state.running = false;
  for (const lane of state.lanes.values()) lane.controller = null;
  syncControls();
  announce('Both lanes finished.');
}

function stopAll() {
  if (!state.running) return;

  state.runSeq += 1;
  for (const lane of state.lanes.values()) {
    if (lane.controller) {
      lane.controller.abort();
      lane.controller = null;
    }
    stopLane(lane);
  }
  state.running = false;
  syncControls();
  announce('Stopped.');
}

function wireLane(lane) {
  lane.refs.tabPreview.addEventListener('click', () => selectTab(lane, 'preview'));
  lane.refs.tabSource.addEventListener('click', () => selectTab(lane, 'source'));

  lane.refs.source.addEventListener('scroll', () => {
    const { scrollTop, scrollHeight, clientHeight } = lane.refs.source;
    lane.autoScroll = scrollHeight - (scrollTop + clientHeight) < 48;
  });

  const copy = lane.refs.copy;
  const resetCopy = () => {
    copy.classList.remove('is-copied');
    copy.setAttribute('aria-label', 'Copy model ID');
    copy.title = 'Copy model ID';
  };

  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(lane.config.model);
      copy.classList.add('is-copied');
      copy.setAttribute('aria-label', 'Model ID copied');
      copy.title = 'Copied';
    } catch {
      announce('Could not copy the model ID.');
    }
  });
  copy.addEventListener('blur', resetCopy);
  copy.addEventListener('mouseleave', resetCopy);
}

function buildLane(config, template, lanesRoot) {
  const root = template.content.firstElementChild.cloneNode(true);
  root.dataset.lane = config.id;
  root.classList.add(`lane--${config.id}`);

  const variant = root.querySelector('[data-variant]');
  variant.id = `lane-title-${config.id}`;
  variant.textContent = config.variant;
  root.setAttribute('aria-labelledby', variant.id);
  root.querySelector('[data-kicker]').textContent = config.label;

  const refs = collectRefs(root);
  refs.model.textContent = config.model;

  const lane = {
    config,
    root,
    refs,
    controller: null,
    raw: '',
    pendingText: '',
    renderQueued: false,
    firstByteAt: null,
    usage: null,
    doneAt: null,
    gaugeRate: null,
    autoScroll: true,
    activeTab: 'preview',
    status: 'idle',
    iframeMounted: false,
  };

  resetLane(lane);
  wireLane(lane);
  lanesRoot.append(root);
  state.lanes.set(config.id, lane);
}

function init() {
  promptInput = document.querySelector('[data-prompt]');
  runButton = document.querySelector('[data-run]');
  runLabel = document.querySelector('[data-run-label]');
  stopButton = document.querySelector('[data-stop]');
  composer = document.querySelector('[data-composer]');
  composerError = document.querySelector('[data-composer-error]');
  composerNote = document.querySelector('[data-composer-note]');
  serverPill = document.querySelector('[data-server-pill]');
  serverText = document.querySelector('[data-server-text]');
  liveRegion = document.querySelector('[data-live]');

  const lanesRoot = document.querySelector('[data-lanes]');
  const template = document.getElementById('lane-template');
  for (const config of LANES) buildLane(config, template, lanesRoot);

  promptInput.value = FIRST_PROMPT;
  promptInput.addEventListener('input', () => {
    composerError.hidden = true;
  });
  promptInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      run();
    }
  });

  composer.addEventListener('submit', (event) => {
    event.preventDefault();
    run();
  });
  stopButton.addEventListener('click', stopAll);

  syncControls();
  checkStatus();
}

init();
