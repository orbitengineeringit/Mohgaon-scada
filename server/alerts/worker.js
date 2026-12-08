import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import mqtt from 'mqtt';
import { createAlertDelivery, createStateStore } from './delivery.js';
import { createHealthMonitor, formatIst, validateAlertConfig } from '../../supabase/functions/_shared/health.js';
import { decodeTelemetry, topicsForStations } from '../../supabase/functions/_shared/mqtt-telemetry.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PERSIST_MS = 5 * 60_000;
const SWEEP_MS = 2 * 60_000;
const MAX_JITTER_MS = 45_000;
const IST_OFFSET_MS = 330 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

function logging(log) {
  return (message) => log.info(`[SCADA alerts] ${message}`);
}

function isDryRun(env) {
  if (env.ALERT_DRY_RUN && !['true', 'false'].includes(env.ALERT_DRY_RUN)) {
    throw new Error('ALERT_DRY_RUN must be true or false');
  }
  return env.ALERT_DRY_RUN !== 'false';
}

async function readConfig(env) {
  const path = env.ALERT_CONFIG_FILE || resolve(ROOT, 'config/alertConfig.json');
  let config;
  try {
    config = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new Error('The alert configuration file could not be read as JSON');
  }
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('The alert configuration must be a JSON object');
  }
  config.siteName = env.ALERT_SITE_NAME || config.siteName;
  if (env.ALERT_DAILY_DIGEST_MINUTE_OFFSET !== undefined) {
    if (!/^\d{1,2}$/.test(env.ALERT_DAILY_DIGEST_MINUTE_OFFSET)) {
      throw new Error('ALERT_DAILY_DIGEST_MINUTE_OFFSET must be an integer between 0 and 59');
    }
    config.digestMinuteOffset = Number(env.ALERT_DAILY_DIGEST_MINUTE_OFFSET);
  }
  return validateAlertConfig(config);
}

function brokerUrl(env) {
  const url = env.MQTT_BACKEND_URL || env.MQTT_BROKER_URL || 'mqtt://mqtt.orbitengineerings.com:1883';
  if (!/^(mqtts?|wss?):\/\//i.test(url)) throw new Error('The alert MQTT broker URL must use mqtt, mqtts, ws or wss');
  return url;
}

export async function startAlertWorker({
  env = process.env, now = Date.now, connect = mqtt.connect, fetchImpl = fetch, log = console,
} = {}) {
  const report = logging(log);
  const dryRun = isDryRun(env);
  const config = await readConfig(env);
  const topics = topicsForStations(config.stations, env);
  if (!topics.size) throw new Error('The alert worker has no configured MQTT topics');
  const url = brokerUrl(env);
  const statePath = env.ALERT_STATE_FILE || resolve(ROOT, dryRun ? 'data/alert-state.dry-run.json' : 'data/alert-state.json');
  const store = createStateStore(statePath, report);
  const restored = await store.load();
  const saved = restored?.version === 1 && restored.siteName === config.siteName && restored.dryRun === dryRun ? restored : null;
  let persistHandle;
  let deliveryHandle;
  let sweepHandle;
  let digestHandle;
  let subscribeHandle;
  let persistenceInterval;
  let deliveryInProgress;
  let closing = false;
  let subscribed = false;
  let subscriptionGeneration = 0;
  let closePromise;

  const monitor = createHealthMonitor({
    config, state: saved?.health, now,
    emit: event => delivery.enqueue(event),
    changed: schedulePersist,
  });
  const delivery = createAlertDelivery({
    webhook: env.SLACK_ALERT_WEBHOOK_URL, dryRun, fetchImpl, now, state: saved?.delivery, log: report,
    onDelivered: event => monitor.delivered(event),
    onDropped: event => monitor.dropped(event),
    onChanged: () => {
      schedulePersist();
      scheduleDelivery();
    },
    beforePost: persist,
  });

  async function persist() {
    try {
      return await store.save({ version: 1, siteName: config.siteName, dryRun, health: monitor.snapshot(), delivery: delivery.snapshot() });
    } catch {
      report('Could not capture alert state for persistence');
      return false;
    }
  }

  function schedulePersist() {
    if (persistHandle || closing) return;
    persistHandle = setImmediate(() => {
      persistHandle = undefined;
      void persist();
    });
  }

  function scheduleDelivery() {
    if (closing || deliveryInProgress) return;
    clearTimeout(deliveryHandle);
    const due = delivery.nextDueAt();
    if (due === null || due === undefined) return;
    const delay = Math.min(2 ** 31 - 1, Math.max(0, due - now()));
    deliveryHandle = setTimeout(() => {
      deliveryInProgress = Promise.resolve().then(() => delivery.step()).catch(() => {
        report('Slack queue step failed');
      }).finally(() => {
        deliveryInProgress = undefined;
        scheduleDelivery();
      });
    }, delay);
  }

  function guard(message, action) {
    try {
      action();
    } catch {
      report(message);
    }
  }

  function sweep() {
    guard('Health sweep failed', () => monitor.sweep(now()));
  }

  function scheduleSweep() {
    sweepHandle = setTimeout(() => {
      sweep();
      scheduleSweep();
    }, SWEEP_MS + Math.floor(Math.random() * (MAX_JITTER_MS + 1)));
  }

  function scheduleDigest() {
    const localNow = now() + IST_OFFSET_MS;
    const midnight = Math.floor(localNow / DAY_MS) * DAY_MS;
    const digest = midnight + (9 * 60 + config.digestMinuteOffset) * 60_000;
    const delay = digest > localNow ? digest - localNow : digest + DAY_MS - localNow;
    digestHandle = setTimeout(() => {
      sweep();
      scheduleDigest();
    }, delay);
  }

  function disconnect() {
    ++subscriptionGeneration;
    clearTimeout(subscribeHandle);
    subscribed = false;
    guard('Could not mark MQTT disconnected', () => monitor.setBroker(false, now()));
  }

  let client;
  try {
    client = connect(url, {
      clientId: `scada-alerts-${randomUUID().slice(0, 12)}`,
      username: env.MQTT_USERNAME || env.VITE_MQTT_USERNAME,
      password: env.MQTT_PASSWORD || env.VITE_MQTT_PASSWORD,
      protocolVersion: 4,
      clean: true,
      connectTimeout: 10_000,
      reconnectPeriod: 2000,
      keepalive: 15,
      resubscribe: false,
    });
  } catch {
    throw new Error('The alert MQTT client could not start. Check the broker configuration.');
  }

  const topicNames = [...topics.keys()];
  const stationCount = new Set([...topics.values()].map(station => station.stationId)).size;
  function subscribe() {
    if (closing) return;
    const generation = ++subscriptionGeneration;
    guard('Could not request MQTT subscriptions', () => client.subscribe(topicNames, { qos: 0 }, (error, granted) => {
      if (closing || generation !== subscriptionGeneration) return;
      const grantedStations = new Set((granted || []).filter(entry => entry.qos === 0)
        .map(entry => topics.get(entry.topic)?.stationId).filter(Boolean));
      if (error || grantedStations.size !== stationCount) {
        disconnect();
        report('MQTT subscriptions do not cover every station. Check the monitor topic permissions.');
        subscribeHandle = setTimeout(subscribe, 30_000);
        return;
      }
      subscribed = true;
      guard('Could not mark MQTT connected', () => monitor.setBroker(true, now()));
      report(`MQTT subscriptions cover ${stationCount} station(s)`);
    }));
  }
  client.on('connect', subscribe);
  client.on('offline', disconnect);
  client.on('close', disconnect);
  client.on('reconnect', disconnect);

  let nextErrorLogAt = -Infinity;
  client.on('error', () => {
    if (!client.connected) disconnect();
    if (now() < nextErrorLogAt) return;
    nextErrorLogAt = now() + 60_000;
    report('MQTT connection error. Check connectivity and monitor credentials.');
  });

  client.on('message', (topic, payload, packet) => {
    if (!subscribed || closing || packet?.retain) return;
    const station = topics.get(topic);
    if (!station) return;
    const at = now();
    guard('Could not process a telemetry packet for alerts', () => {
      const frame = decodeTelemetry(station, topic, payload, { at });
      if (frame) monitor.ingest(frame);
    });
  });

  scheduleSweep();
  scheduleDigest();
  scheduleDelivery();
  persistenceInterval = setInterval(() => void persist(), PERSIST_MS);
  report(`${config.siteName} monitor started (${dryRun ? 'dry run' : 'Slack delivery enabled'})`);

  return {
    close() {
      if (closePromise) return closePromise;
      closing = true;
      clearImmediate(persistHandle);
      clearTimeout(deliveryHandle);
      clearTimeout(sweepHandle);
      clearTimeout(digestHandle);
      clearTimeout(subscribeHandle);
      clearInterval(persistenceInterval);
      guard('Could not close the MQTT client', () => client.end(true));
      closePromise = Promise.resolve(deliveryInProgress).then(persist);
      return closePromise;
    },
  };
}

async function sendLiveTest(env) {
  if (isDryRun(env)) throw new Error('Set ALERT_DRY_RUN=false to send the single live test');
  const config = await readConfig(env);
  const at = Date.now();
  const delivery = createAlertDelivery({
    webhook: env.SLACK_ALERT_WEBHOOK_URL, dryRun: false, batchMs: 0, maxAttempts: 1, log: logging(console),
  });
  const admitted = delivery.enqueue({
    id: `test-${randomUUID()}`, kind: 'test', at, siteName: config.siteName,
    title: '🧪 SCADA alert delivery test',
    lines: [`Sent ${formatIst(at)}. This is a manual verification message.`],
  });
  if (!admitted || (await delivery.step()).status !== 'sent') throw new Error('Slack did not confirm the test message');
  console.info('Slack accepted the test message. Confirm it appears in #alerts-all-sites.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv[2] === '--test-live') await sendLiveTest(process.env);
    else {
      const worker = await startAlertWorker();
      process.once('SIGINT', () => void worker.close());
      process.once('SIGTERM', () => void worker.close());
    }
  } catch (error) {
    console.error(`[SCADA alerts] ${error instanceof Error ? error.message : 'Worker startup failed'}`);
    process.exitCode = 1;
  }
}
