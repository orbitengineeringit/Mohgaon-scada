import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import config from '../supabase/functions/_shared/alertConfig.json' with { type: 'json' };
import { decodeTelemetry } from '../supabase/functions/_shared/mqtt-telemetry.js';
import { createMonitorHandler } from '../supabase/functions/scada-alert-monitor/monitor.js';

const MINUTE = 60_000;
const START = Date.parse('2026-12-08T03:24:00.000Z');
const IDS = Object.keys(config.stations);
const SECRET = 'test-cron-key-for-local-tests-only-012345';

function setup({ dryRun = false } = {}) {
  let current = START;
  let checkpoint;
  let lease;
  let refuseCheckpoint = false;
  const responses = [];
  const posts = [];
  const logs = [];
  const transport = [];
  const stations = Object.fromEntries(IDS.map(id => [id, []]));
  const handler = createMonitorHandler({
    env: name => ({ ALERT_DRY_RUN: String(dryRun), ALERT_CRON_SECRET: SECRET,
      ALERT_DAILY_DIGEST_MINUTE_OFFSET: '4', SLACK_ALERT_WEBHOOK_URL: new URL('/services/a/b/c', 'https://hooks.slack.com').href })[name],
    fetchImpl: async (_url, options) => {
      posts.push(JSON.parse(options.body).text);
      return responses.shift() ?? new Response('ok');
    },
    now: () => current,
    log: event => logs.push(event),
    async rpc(name, args) {
      if (name === 'scada_alert_configure_cron') return args.p_secret === SECRET;
      if (name === 'scada_alert_claim') {
        if (lease) return null;
        lease = args.p_owner;
        return structuredClone({ state: checkpoint, transport, stations });
      }
      assert.equal(name, 'scada_alert_commit');
      assert.equal(lease, args.p_owner);
      if (refuseCheckpoint && !args.p_release) return false;
      checkpoint = structuredClone(args.p_monitor);
      if (args.p_release) lease = null;
      return true;
    },
  });

  function frame(id, at, failing = {}) {
    const station = config.stations[id];
    const source = Object.fromEntries(Object.entries(station.tags)
      .filter(([, tag]) => tag.mqttKey && tag.monitoringMode !== 'intentionally_off')
      .map(([tagId, tag]) => [tag.mqttKey, failing[tagId] ?? (tag.minValid + tag.maxValid) / 2]));
    stations[id].push(decodeTelemetry({ ...station, stationId: id }, station.topic, JSON.stringify(source), { at }));
  }

  return {
    posts, logs, responses, frame, failCheckpoint: value => { refuseCheckpoint = value; },
    saved: () => checkpoint?.[dryRun ? 'dryRun' : 'live'],
    pulse(at, ready = true) { transport.push({ at, ready }); },
    async request(mode, secret = SECRET) {
      return handler(new Request('https://example.test/scada-alert-monitor', {
        method: 'POST', headers: { 'x-alert-cron-secret': secret }, body: JSON.stringify({ mode }),
      }));
    },
    async sweep(minutes, options = {}) {
      current = START + minutes * MINUTE;
      if (options.pulses !== false) {
        const interval = options.interval ?? 5;
        for (let index = interval; index > 0; index--) transport.push({ at: current - index * MINUTE + 10_000, ready: true });
      }
      for (const key of IDS) stations[key] = stations[key].filter(packet => packet.at >= current - 35 * MINUTE);
      while (transport.length && transport[0].at < current - 35 * MINUTE) transport.shift();
      const response = await this.request('sweep');
      assert.equal(response.status, 200);
      return response.json();
    },
  };
}

test('Edge deployment config matches the local Mohgaon config', async () => {
  assert.deepEqual(config, JSON.parse(await readFile(new URL('../config/alertConfig.json', import.meta.url), 'utf8')));
});

test('cron requires its shared key and manual dry-run sends nothing to Slack', async () => {
  const fixture = setup({ dryRun: true });
  assert.equal((await fixture.request('sweep', 'wrong')).status, 401);
  assert.equal((await fixture.request('configure')).status, 200);
  const result = await fixture.request('test');
  assert.deepEqual(await result.json(), { mode: 'test', dryRun: true, delivery: 'sent' });
  assert.equal(fixture.posts.length, 0);
  assert.ok(fixture.logs.some(log => log.includes('[Mohgaon] SCADA alert delivery test')));
});

test('cold cron start digests six silent stations at 09:04 IST and bundles warning and critical', async () => {
  const fixture = setup();
  for (let minute = 0; minute <= 375; minute += 5) await fixture.sweep(minute);
  assert.match(fixture.posts[0], /09:04 AM IST \| Online: 0\/6 \| Offline: 6/);
  assert.equal(fixture.posts.filter(post => /OFFLINE WARNING — SITE-WIDE/.test(post)).length, 1);
  assert.equal(fixture.posts.filter(post => /CRITICAL OFFLINE — SITE-WIDE/.test(post)).length, 1);
  assert.equal(fixture.saved().health.stations.OHT4.outage.critical, true);
  assert.equal(fixture.saved().health.stations.OHT4.lastPacketAt, undefined);
});

test('collector loss freezes field timers and reports a site transport failure', async () => {
  const fixture = setup();
  await fixture.sweep(0);
  await fixture.sweep(5);
  for (let minute = 10; minute <= 35; minute += 5) await fixture.sweep(minute, { pulses: false });
  assert.ok(fixture.posts.some(post => post.includes('SCADA COLLECTOR OR MQTT CONNECTION UNAVAILABLE')));
  assert.ok(fixture.posts.every(post => !post.includes('Expired') && !post.includes('OFFLINE WARNING — SITE-WIDE')));
});

test('checkpointed field samples preserve PT tolerance and debounce between Edge sweeps', async () => {
  const fixture = setup();
  await fixture.sweep(0);
  await fixture.sweep(5);
  for (const id of IDS) fixture.frame(id, START + 7 * MINUTE, id === 'INTAKE' ? { 'INT-PT1': -0.05 } : {});
  fixture.frame('INTAKE', START + 9 * MINUTE, { 'INT-PT1': { value: 0, err: 1 } });
  await fixture.sweep(10);
  assert.equal(fixture.saved().health.stations.INTAKE.tags['INT-PT1'].lastGoodValue, -0.05);
  assert.ok(fixture.posts.every(post => !post.includes('FIELD / SENSOR FAULT')));
  fixture.frame('INTAKE', START + 10 * MINUTE, { 'INT-PT1': -0.051 });
  fixture.frame('INTAKE', START + 11 * MINUTE, { 'INT-PT1': -0.051 });
  await fixture.sweep(15);
  assert.ok(fixture.posts.some(post => /FIELD \/ SENSOR FAULT/.test(post) && post.includes('-0.051 Bar (rejected)')));
});

test('station recovery waits for sustained packets after a delivered site warning', async () => {
  const fixture = setup();
  for (let minute = 0; minute <= 30; minute += 5) await fixture.sweep(minute);
  assert.ok(fixture.posts.some(post => post.includes('OFFLINE WARNING — SITE-WIDE')));
  for (const minute of [31, 32, 34]) fixture.frame('OHT3', START + minute * MINUTE);
  await fixture.sweep(35);
  assert.ok(fixture.posts.every(post => !post.includes('BACK ONLINE')));
  for (const minute of [36, 37]) fixture.frame('OHT3', START + minute * MINUTE);
  await fixture.sweep(40);
  assert.ok(fixture.posts.some(post => post.includes('OHT-3 (Ward No. 06, 200 kL)] BACK ONLINE') && post.includes('Down for')));
});

test('one POST per sweep, with durable Retry-After and pre-send checkpoint protection', async () => {
  const fixture = setup();
  fixture.failCheckpoint(true);
  await fixture.sweep(0);
  await fixture.sweep(5);
  const digest = await fixture.sweep(10);
  assert.equal(digest.delivery, 'retry');
  assert.equal(fixture.posts.length, 0);
  fixture.failCheckpoint(false);
  fixture.responses.push(new Response('', { status: 429, headers: { 'Retry-After': '400' } }));
  await fixture.sweep(15);
  assert.equal(fixture.posts.length, 1);
  await fixture.sweep(20);
  assert.equal(fixture.posts.length, 1);
  await fixture.sweep(25);
  assert.equal(fixture.posts.length, 2);
});
