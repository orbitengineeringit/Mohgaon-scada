import siteConfig from '../_shared/alertConfig.json' with { type: 'json' };
import { createHealthMonitor, formatIst, validateAlertConfig } from '../_shared/health.js';
import { createAlertDelivery } from '../_shared/slack-delivery.js';

const MINUTE = 60_000;
const REPLAY_DELAY = 30_000;
const COLLECTOR_STALE = 3 * MINUTE;
const SWEEP_GAP = 4 * MINUTE;

function response(body, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

async function authorized(provided, required) {
  if (!provided || !required || required.length < 32 || provided.length > 256) return false;
  const encode = new TextEncoder();
  const expected = new Uint8Array(await crypto.subtle.digest('SHA-256', encode.encode(required)));
  const actual = new Uint8Array(await crypto.subtle.digest('SHA-256', encode.encode(provided)));
  let difference = 0;
  for (let index = 0; index < expected.length; index++) difference |= expected[index] ^ actual[index];
  return difference === 0;
}

function sweepObservations({ config, result, previous, delivery, now }) {
  const through = now - REPLAY_DELAY;
  const from = previous.through ?? through - MINUTE;
  const observations = [];
  for (const pulse of result.transport ?? []) {
    if (pulse.at > from && pulse.at <= through) observations.push({ ...pulse, kind: 'transport' });
  }
  for (const [stationId, frames] of Object.entries(result.stations ?? {})) {
    if (!Object.hasOwn(config.stations, stationId)) continue;
    for (const frame of frames) {
      if (frame.at > from && frame.at <= through) observations.push({ ...frame, stationId, kind: 'packet' });
    }
  }
  observations.sort((a, b) => a.at - b.at || Number(b.kind === 'transport') - Number(a.kind === 'transport'));

  const health = createHealthMonitor({
    config, state: previous.health, continuous: true, now: () => from, emit: delivery.enqueue,
  });
  let transport = previous.transport ?? { ready: false, since: from };

  function expire(at) {
    const deadline = transport.lastAt + COLLECTOR_STALE;
    if (transport.ready && at >= deadline) {
      health.setBroker(false, Math.max(from, deadline));
      transport = { ready: false, since: transport.lastAt, lastAt: transport.lastAt };
    }
  }

  for (const observation of observations) {
    const { at } = observation;
    expire(at);
    if (observation.kind === 'packet') {
      if (transport.ready) health.ingest(observation);
      continue;
    }
    if (observation.ready !== transport.ready) {
      health.setBroker(observation.ready, at);
      transport = { ready: observation.ready, since: at };
    }
    transport.lastAt = at;
  }
  expire(through);

  if (!transport.ready) {
    const elapsed = through - transport.since;
    const critical = elapsed >= config.thresholds.criticalMs;
    const warning = elapsed >= config.thresholds.warningMs;
    const tier = critical ? 'critical' : warning ? 'warning' : null;
    const remind = critical && through - transport.noticeAt >= config.thresholds.offlineReminderMs;
    if (tier && (tier !== transport.tier || remind) && delivery.enqueue({
      id: `collector:${config.siteName}:${transport.since}:${tier}:${remind ? transport.noticeAt : 'first'}`,
      kind: 'collector', siteName: config.siteName, at: now,
      title: `${critical ? '🔴' : '⚠️'} SCADA COLLECTOR OR MQTT CONNECTION UNAVAILABLE`,
      lines: [
        `Last collector status: ${formatIst(transport.lastAt)}. RTU status is unconfirmed.`,
        'Action: Check scada-collector-cron, scada-ingest logs, MQTT subscriptions and broker connectivity.',
      ],
    })) {
      transport.tier = tier;
      transport.noticeAt = through;
    }
  }
  health.sweep(through, now);
  return { health, transport, through };
}

export function createMonitorHandler({ env, rpc, fetchImpl = fetch, now = Date.now, log = console.info }) {
  return async request => {
    if (request.method !== 'POST') return response({ error: 'Method not allowed' }, 405);
    const secret = env('ALERT_CRON_SECRET');
    if (!(await authorized(request.headers.get('x-alert-cron-secret'), secret))) {
      return response({ error: 'Unauthorized' }, 401);
    }

    let mode;
    try { ({ mode } = await request.json()); } catch { return response({ error: 'Expected a JSON request' }, 400); }
    if (!['sweep', 'test', 'configure'].includes(mode)) return response({ error: 'Unknown mode' }, 400);

    try {
      const dryRun = env('ALERT_DRY_RUN') !== 'false';
      const offset = env('ALERT_DAILY_DIGEST_MINUTE_OFFSET');
      const config = validateAlertConfig({
        ...siteConfig,
        siteName: env('ALERT_SITE_NAME') || siteConfig.siteName,
        digestMinuteOffset: offset === undefined ? siteConfig.digestMinuteOffset : Number(offset),
      });
      const webhook = env('SLACK_ALERT_WEBHOOK_URL');
      const deliveryOptions = { webhook, dryRun, fetchImpl, now, log, batchMs: 0 };
      if (mode === 'configure') {
        const configured = await rpc('scada_alert_configure_cron', { p_secret: secret });
        if (configured !== true) throw new Error('Cron configuration failed');
        return response({ configured: true, dryRun });
      }
      if (mode === 'test') {
        const delivery = createAlertDelivery({ ...deliveryOptions, maxAttempts: 1 });
        const at = now();
        const queued = delivery.enqueue({
          id: crypto.randomUUID(), kind: 'test', at, siteName: config.siteName,
          title: '🧪 SCADA alert delivery test', lines: [`Sent ${formatIst(at)}. Manual deployment verification.`],
        });
        const status = queued ? (await delivery.step()).status : 'disabled';
        return response({ mode, dryRun, delivery: status }, status === 'sent' ? 200 : 502);
      }

      const owner = crypto.randomUUID();
      const result = await rpc('scada_alert_claim', { p_owner: owner });
      if (!result) return response({ mode, skipped: 'sweep lease held' });
      const at = now();
      const saved = result.state ?? {};
      const stateKey = dryRun ? 'dryRun' : 'live';
      const previous = saved[stateKey] ?? {};
      const commit = (current, release) => rpc('scada_alert_commit', {
        p_owner: owner, p_monitor: { ...saved, [stateKey]: current }, p_release: release,
      });
      if (at - previous.lastSweepAt < SWEEP_GAP) {
        await commit(previous, true);
        return response({ mode, skipped: 'recent sweep' });
      }

      let evaluated;
      const delivery = createAlertDelivery({
        ...deliveryOptions, state: previous.delivery, maxQueue: 24, requireCheckpoint: true,
        restartDelay: false, batchPending: true,
        onDelivered: event => evaluated.health.delivered(event),
        onDropped: event => evaluated.health.dropped(event),
        beforePost: () => commit(checkpoint(), false),
      });
      evaluated = sweepObservations({ config, result, previous, delivery, now: at });
      const checkpoint = () => ({
        through: evaluated.through, transport: evaluated.transport, health: evaluated.health.snapshot(),
        lastSweepAt: at, delivery: delivery.snapshot(),
      });
      const sent = await delivery.step();
      if (await commit(checkpoint(), true) !== true) throw new Error('Lost alert sweep lease');
      return response({ mode, dryRun, delivery: sent.status, collectorReady: evaluated.transport.ready });
    } catch {
      log('Mohgaon alert monitor operation failed. Check database access, migrations and Edge secrets.');
      return response({ error: 'Alert monitor operation failed' }, 500);
    }
  };
}
