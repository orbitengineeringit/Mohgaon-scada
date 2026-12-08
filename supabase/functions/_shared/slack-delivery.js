const MAX_EVENT_BYTES = 8 * 1024;
const MAX_MESSAGE_LENGTH = 3500;
const POST_INTERVAL_MS = 2000;
const POST_TIMEOUT_MS = 5000;

function report(log, message) {
  try {
    log(message);
  } catch {
    // Logging must not interrupt either alert delivery or persistence.
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSlackWebhook(value) {
  try {
    const url = new URL(value);
    return url.origin === 'https://hooks.slack.com' && !url.username && !url.password &&
      !url.search && !url.hash && /^\/services\/[\w-]+\/[\w-]+\/[\w-]+$/.test(url.pathname);
  } catch {
    return false;
  }
}

function eventCopy(event) {
  if (!isObject(event) || typeof event.id !== 'string' || !event.id ||
      typeof event.siteName !== 'string' || typeof event.title !== 'string' ||
      !Array.isArray(event.lines) || event.lines.some(line => typeof line !== 'string')) {
    return null;
  }
  const json = JSON.stringify(event);
  return new TextEncoder().encode(json).byteLength <= MAX_EVENT_BYTES ? JSON.parse(json) : null;
}

function retryDeadline(response, at, fallback) {
  const header = response?.headers?.get?.('Retry-After')?.trim();
  if (!header) return fallback;
  if (/^\d+(?:\.\d+)?$/.test(header)) {
    const deadline = at + Math.ceil(Number(header) * 1000);
    return Number.isSafeInteger(deadline) ? deadline : fallback;
  }
  const deadline = Date.parse(header);
  return Number.isFinite(deadline) ? Math.max(at, deadline) : fallback;
}

function formatEvent(event) {
  const emoji = event.title.match(/^(\p{Extended_Pictographic}\uFE0F?)\s+/u);
  const title = emoji ? event.title.slice(emoji[0].length) : event.title;
  const station = event.stationName ?? event.stationId;
  const scope = event.kind === 'digest' ? `${event.siteName} ${title}` : [event.siteName, station].filter(Boolean).join(' | ');
  const heading = `${emoji ? `${emoji[1]} ` : ''}[${scope}]${event.kind === 'digest' ? '' : ` ${title}`}`;
  const text = [heading, ...event.lines].join('\n');
  if (text.length <= MAX_MESSAGE_LENGTH) return text;
  return `${text.slice(0, MAX_MESSAGE_LENGTH - 1).replace(/[\uD800-\uDBFF]$/, '')}…`;
}

function formatBatch(entries) {
  const stations = new Map();
  for (const { event } of entries) {
    const station = event.stationId ?? '';
    const lines = stations.get(station) ?? [];
    lines.push(formatEvent(event));
    stations.set(station, lines);
  }
  return [...stations.values()].flat().join('\n\n');
}

export function createAlertDelivery({
  webhook, dryRun = true, fetchImpl = globalThis.fetch, now = Date.now, state,
  onChanged = () => {}, onDelivered = () => {}, onDropped = () => {},
  beforePost = () => {}, requireCheckpoint = false, log = console.info, batchMs = 60_000,
  timeoutMs = POST_TIMEOUT_MS, maxQueue = 100, maxAttempts = 5,
  minPostIntervalMs = POST_INTERVAL_MS, restartDelay = true, batchPending = false,
} = {}) {
  const queue = [];
  const enabled = dryRun || isSlackWebhook(webhook);
  const interval = Math.max(POST_INTERVAL_MS, minPostIntervalMs);
  let active = null;
  let busy = null;
  let overflowLogged = false;
  let retryAt = 0;
  let postAgainAt = 0;

  if (!enabled) report(log, 'Slack delivery disabled. Configure a valid incoming webhook.');
  if (isObject(state)) {
    const ids = new Set();
    if (Array.isArray(state.queue)) {
      for (const entry of state.queue.slice(0, maxQueue)) {
        if (!isObject(entry) || !Number.isFinite(entry.enqueuedAt)) continue;
        const event = eventCopy(entry.event);
        if (!event || ids.has(event.id)) continue;
        ids.add(event.id);
        queue.push({ event, enqueuedAt: entry.enqueuedAt });
      }
    }
    const { active: pending, retryAt: storedRetryAt, postAgainAt: storedPostAt } = state;
    if (isObject(pending) && Array.isArray(pending.ids) && pending.ids.length &&
        pending.ids.length <= queue.length && pending.ids.every(id => ids.has(id)) &&
        Number.isInteger(pending.attempts) && pending.attempts >= 0) {
      active = { ids: pending.ids, attempts: pending.attempts };
    }
    if (Number.isFinite(storedRetryAt)) retryAt = storedRetryAt;
    if (Number.isFinite(storedPostAt)) postAgainAt = restartDelay ? Math.max(storedPostAt, now() + interval) : storedPostAt;
  }

  function notify(callback, event) {
    try {
      callback(event);
    } catch {
      report(log, 'Alert delivery callback failed.');
    }
  }

  function enqueue(event) {
    try {
      if (!enabled) return false;
      const copy = eventCopy(event);
      if (!copy) {
        report(log, 'Alert queue rejected an invalid or oversized event.');
        return false;
      }
      if (queue.some(entry => entry.event.id === copy.id)) return true;
      if (queue.length >= maxQueue) {
        if (!overflowLogged) report(log, 'Alert queue is full. New alerts are temporarily deferred.');
        overflowLogged = true;
        return false;
      }
      queue.push({ event: copy, enqueuedAt: now() });
      notify(onChanged);
      return true;
    } catch {
      report(log, 'Alert queue could not admit an event.');
      return false;
    }
  }

  function nextDueAt() {
    if (!enabled || !queue.length) return null;
    return Math.max(retryAt, postAgainAt, active ? 0 : queue[0].enqueuedAt + batchMs);
  }

  function snapshot() {
    return structuredClone({ queue, active, retryAt, postAgainAt });
  }

  function selectBatch() {
    const first = queue[0];
    const ids = [];
    let length = 0;
    for (const entry of queue) {
      if (entry.event.siteName !== first.event.siteName || (!batchPending && entry.enqueuedAt > first.enqueuedAt + batchMs)) continue;
      length += formatEvent(entry.event).length + (ids.length ? 2 : 0);
      if (length > MAX_MESSAGE_LENGTH) break;
      ids.push(entry.event.id);
    }
    return { ids, attempts: 0 };
  }

  function finish(entries, callback) {
    const ids = new Set(active.ids);
    for (let i = queue.length - 1; i >= 0; i--) {
      if (ids.has(queue[i].event.id)) queue.splice(i, 1);
    }
    active = null;
    overflowLogged = false;
    for (const { event } of entries) notify(callback, event);
    notify(onChanged);
  }

  async function attempt(at) {
    const dueAt = nextDueAt();
    if (dueAt === null || at < dueAt) return { status: 'idle', nextDueAt: dueAt };
    active ??= selectBatch();
    const ids = new Set(active.ids);
    const entries = queue.filter(entry => ids.has(entry.event.id));
    const text = formatBatch(entries);

    if (dryRun) {
      report(log, `[alert dry run]\n${text}`);
      postAgainAt = at + interval;
      finish(entries, onDelivered);
      return { status: 'sent', nextDueAt: nextDueAt() };
    }
    if (active.attempts >= maxAttempts) {
      report(log, 'Slack alert batch dropped after exhausting its persisted retry budget.');
      finish(entries, onDropped);
      return { status: 'dropped', nextDueAt: nextDueAt() };
    }
    const started = now();
    active.attempts++;
    postAgainAt = at + interval;
    notify(onChanged);
    let checkpoint;
    try {
      checkpoint = await beforePost();
    } catch {
      report(log, 'Alert state could not be saved before sending.');
    }
    if (requireCheckpoint && checkpoint !== true) {
      active.attempts--;
      retryAt = Math.max(retryAt, at + interval);
      return { status: 'retry', nextDueAt: nextDueAt() };
    }

    const remainingDeadline = Math.min(POST_TIMEOUT_MS, Math.max(1, timeoutMs));
    const abort = new AbortController();
    let timer;
    let response;
    try {
      const expired = new Promise((_, reject) => {
        timer = setTimeout(() => {
          abort.abort();
          reject(new Error('Slack request timed out'));
        }, remainingDeadline);
      });
      postAgainAt = at + Math.max(0, now() - started) + interval;
      response = await Promise.race([expired, fetchImpl(webhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, mrkdwn: false, link_names: false, unfurl_links: false, unfurl_media: false }),
        signal: abort.signal,
        redirect: 'error',
      })]);
    } catch {
      // A timeout or network error may leave the remote result unknown.
    } finally {
      clearTimeout(timer);
    }

    const completedAt = at + Math.max(0, now() - started);
    const status = response?.status;
    const retry = !response || status === 429 || status === 408 || status >= 500;
    if (retry) {
      const fallback = completedAt + Math.min(60_000, interval * 2 ** (active.attempts - 1));
      retryAt = status === 429 ? retryDeadline(response, completedAt, fallback) : fallback;
    }
    try {
      void response?.body?.cancel()?.catch(() => {});
    } catch {
      // Headers are sufficient to determine whether Slack accepted the request.
    }

    if (status >= 200 && status < 300) {
      finish(entries, onDelivered);
      return { status: 'sent', nextDueAt: nextDueAt() };
    }
    if (retry && active.attempts < maxAttempts) {
      notify(onChanged);
      return { status: 'retry', nextDueAt: nextDueAt() };
    }
    report(log, status ? `Slack alert batch dropped after HTTP ${status}.` : 'Slack alert batch dropped after request failure.');
    finish(entries, onDropped);
    return { status: 'dropped', nextDueAt: nextDueAt() };
  }

  function step(at = now()) {
    busy ??= Promise.resolve().then(() => attempt(at)).catch(() => {
      report(log, 'Slack alert delivery could not process the queue.');
      retryAt = Math.max(retryAt, at + interval);
      notify(onChanged);
      return { status: 'retry', nextDueAt: nextDueAt() };
    }).finally(() => { busy = null; });
    return busy;
  }

  return { enqueue, step, snapshot, nextDueAt };
}
