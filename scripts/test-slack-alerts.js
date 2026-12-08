import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAlertDelivery, createStateStore } from '../server/alerts/delivery.js';
import { createHealthMonitor, validateAlertConfig } from '../supabase/functions/_shared/health.js';
import { decodeTelemetry } from '../supabase/functions/_shared/mqtt-telemetry.js';

const configFile = new URL('../config/alertConfig.json', import.meta.url);
const siteConfig = JSON.parse(await readFile(configFile, 'utf8'));
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = Date.parse('2026-12-08T06:30:00.000Z');
const MOCK_WEBHOOK = new URL('/services/test/test/test', 'https://hooks.slack.com').href;

const good = value => ({ value, quality: 'good' });
const rejected = () => ({ value: null, quality: 'fault' });
const messages = events => events.flatMap(event => [event.title, ...event.lines]).join('\n');

function configFor(...stationIds) {
  const config = structuredClone(siteConfig);
  if (stationIds.length) {
    config.stations = Object.fromEntries(stationIds.map(id => [id, config.stations[id]]));
  }
  return config;
}

function createFixture({ config = configFor(), state, initial = START - 10 * MINUTE, captureDigests = false } = {}) {
  let current = initial;
  const events = [];
  const monitor = createHealthMonitor({
    config, state, now: () => current, changed: () => {},
    emit(event) {
      if (captureDigests || event.kind !== 'digest') events.push(event);
      return true;
    },
  });

  function move(at) {
    assert.ok(at >= current, 'the simulated clock cannot run backwards');
    current = at;
  }

  function sample(stationId, at, readings = {}, extra = {}) {
    move(at);
    const defaults = Object.fromEntries(Object.entries(config.stations[stationId].tags)
      .filter(([, tag]) => tag.monitoringMode !== 'intentionally_off')
      .map(([id, tag]) => [id, good(tag.monitoringMode === 'intermittent_or_standby'
        ? 0 : (tag.minValid + tag.maxValid) / 2)]));
    monitor.ingest({ stationId, at, readings: { ...defaults, ...readings }, ...extra });
  }

  return {
    config, monitor, events, sample,
    kinds: () => events.map(event => event.kind),
    at: move,
    broker(connected, at) { move(at); monitor.setBroker(connected, at); },
    sweep(at) { move(at); monitor.sweep(at); },
    seed(at = current) { for (const stationId of Object.keys(config.stations)) sample(stationId, at); },
    sendExcept(offline, at) {
      for (const stationId of Object.keys(config.stations)) {
        if (stationId !== offline) sample(stationId, at);
      }
    },
    accept(kind) {
      const event = events.findLast(candidate => candidate.kind === kind);
      assert.ok(event, `expected an enqueued ${kind} event`);
      monitor.delivered(event);
    },
  };
}

function start(fixture) {
  fixture.broker(true, START - 10 * MINUTE);
  fixture.seed(START);
  return fixture;
}

function stationFrame(config, stationId, payload, at, retain = false) {
  const station = config.stations[stationId];
  return decodeTelemetry({ ...station, stationId }, station.topic, Buffer.from(payload), { at, retain });
}

function digitalTag(label, options = {}) {
  return { label, monitoringMode: 'intermittent_or_standby', minValid: 0, maxValid: 1, unit: '', ...options };
}

const fixtureWithControls = () => {
  const config = configFor('INTAKE', 'OHT3');
  config.stations.OHT3.tags.RUN = digitalTag('Pump RUN_FB', { feedbackKey: 'RUN_FB' });
  config.stations.OHT3.tags.TRIP = digitalTag('Pump TRIP_FB', {
    feedbackKey: 'TRIP_FB', tripWhenOn: true, conflictsWithTag: 'RUN',
  });
  return config;
};

test('Cold start with no live packets reports offline in the digest and escalates once per tier', () => {
  const digestAt = Date.parse('2026-12-08T03:34:00.000Z');
  const startup = digestAt - siteConfig.thresholds.startupWarmupMs;
  const fixture = createFixture({ initial: startup, captureDigests: true });
  fixture.broker(true, startup);
  assert.equal(stationFrame(fixture.config, 'OHT1', '{"PT":3}', startup, true), null);

  fixture.sweep(digestAt - 1);
  assert.deepEqual(fixture.kinds(), []);
  assert.equal(fixture.monitor.snapshot().stations.OHT1.outage, undefined);

  fixture.sweep(digestAt);
  assert.deepEqual(fixture.kinds(), ['digest']);
  assert.match(messages(fixture.events), /09:04 AM IST \| Online: 0\/6 \| Offline: 6 \| Unconfirmed: 0/);
  assert.equal(fixture.monitor.snapshot().stations.OHT1.lastPacketAt, undefined);
  assert.ok(fixture.monitor.snapshot().stations.OHT1.outage);

  const warnAt = digestAt + siteConfig.thresholds.warningMs;
  const criticalAt = digestAt + siteConfig.thresholds.criticalMs;
  fixture.sweep(warnAt - 1);
  assert.deepEqual(fixture.kinds(), ['digest']);
  fixture.sweep(warnAt);
  fixture.sweep(criticalAt - 1);
  assert.deepEqual(fixture.kinds(), ['digest', 'site_warning']);
  fixture.sweep(criticalAt);
  fixture.sweep(criticalAt + MINUTE);
  assert.deepEqual(fixture.kinds(), ['digest', 'site_warning', 'site_critical']);
  assert.equal(fixture.events.at(-1).incidents.length, 6);

  const laterSubscription = createFixture({ initial: startup, captureDigests: true });
  laterSubscription.broker(true, digestAt - MINUTE);
  laterSubscription.sweep(digestAt);
  assert.deepEqual(laterSubscription.kinds(), []);
  laterSubscription.sweep(digestAt - MINUTE + siteConfig.thresholds.brokerWarmupMs);
  assert.match(messages(laterSubscription.events), /Offline: 6 \| Unconfirmed: 0/);
});

test('Mohgaon accepts PT zero and slight drift while rejecting sensor faults; flow dependency is opt-in', () => {
  const config = configFor('INTAKE');
  const fixture = start(createFixture({ config }));
  const tags = Object.values(siteConfig.stations).flatMap(station => Object.values(station.tags));
  assert.ok(tags.filter(tag => tag.unit === 'Bar').every(tag => tag.minValid === -0.05));
  assert.ok(tags.filter(tag => tag.unit === 'm³/hr').every(tag => tag.dependsOnTag === undefined));

  function intakeFrame(pressure, minute) {
    const at = START + minute * MINUTE;
    const payload = JSON.stringify({ PT_1: pressure, PT_2: 1.51, PT_3: 0, RLT: 60, EFM_FLOW: 0, EFM: 100 });
    return stationFrame(config, 'INTAKE', payload, at);
  }

  for (let minute = 1; minute <= 12; minute++) {
    const pressure = minute % 2 === 0 ? -0.05 : 0;
    const frame = intakeFrame(pressure, minute);
    assert.deepEqual(frame.readings['INT-PT1'], good(pressure));
    assert.deepEqual(frame.readings['INT-Pump1'], good(0));
    assert.deepEqual(frame.readings['INT-Pump2'], good(1));
    fixture.at(frame.at);
    fixture.monitor.ingest(frame);
    fixture.sweep(frame.at);
  }
  assert.deepEqual(fixture.kinds(), []);
  assert.deepEqual(intakeFrame(1.5, 13).readings['INT-Pump1'], good(0));
  assert.deepEqual(intakeFrame(10.01, 13).readings['INT-PT1'], { ...rejected(), rejectedValue: 10.01 });
  assert.deepEqual(intakeFrame('NaN', 13).readings['INT-PT1'], rejected());
  assert.deepEqual(intakeFrame({ value: 0, err: 1 }, 13).readings['INT-PT1'], rejected());
  for (const minute of [13, 14, 15]) {
    const frame = intakeFrame(-0.051, minute);
    fixture.at(frame.at);
    fixture.monitor.ingest(frame);
  }
  assert.deepEqual(fixture.kinds(), ['field_fault']);
  assert.match(messages(fixture.events), /Pressure 1 \(PT\).*\(rejected\).*wire-break/);

  const enabled = configFor('INTAKE');
  Object.assign(enabled.stations.INTAKE.tags['INT-Flow'], { dependsOnTag: 'INT-PT1', dependsOnAbove: 1.5 });
  const dependent = start(createFixture({ config: enabled }));
  for (let minute = 1; minute <= 23; minute++) {
    dependent.sample('INTAKE', START + minute * MINUTE, { 'INT-PT1': good(minute <= 12 ? 1.5 : 1.51), 'INT-Flow': good(0) });
    if (minute < 23) assert.deepEqual(dependent.kinds(), []);
  }
  assert.deepEqual(dependent.kinds(), ['field_fault']);
  assert.match(messages(dependent.events), /Zero while INT-PT1 is above 1\.5/);
});

test('01 Brief 5-minute drop stays silent, including recovery', () => {
  const fixture = start(createFixture());
  fixture.sendExcept('OHT3', START + 5 * MINUTE);
  fixture.sweep(START + 5 * MINUTE);
  for (const minute of [5, 6, 8, 10]) fixture.sample('OHT3', START + minute * MINUTE);
  fixture.sendExcept('OHT3', START + 21 * MINUTE);
  fixture.sweep(START + 21 * MINUTE);
  assert.deepEqual(fixture.events, []);
});

test('02 A 20-minute outage warns once and recovers only after delivery and stable telemetry', () => {
  const fixture = start(createFixture());
  fixture.sample('OHT3', START, {}, { diagnostics: { RSSI: -89, BATTERY: 12.4 } });
  fixture.sendExcept('OHT3', START + 19 * MINUTE);
  fixture.sweep(START + 20 * MINUTE - 1);
  assert.deepEqual(fixture.events, []);
  fixture.sweep(START + 20 * MINUTE);
  assert.deepEqual(fixture.kinds(), ['warning']);
  assert.match(messages(fixture.events), /OFFLINE WARNING/);
  assert.equal(fixture.events[0].siteName, 'Mohgaon');
  assert.match(fixture.events[0].stationName, /OHT-3/);
  assert.match(messages(fixture.events), /power|signal/i);
  assert.match(messages(fixture.events), /08-Dec-2026 12:00 PM IST/i);
  assert.match(messages(fixture.events), /RSSI.*-89/);
  assert.match(messages(fixture.events), /BATTERY.*12\.4/i);

  fixture.sweep(START + 21 * MINUTE);
  fixture.sample('OHT3', START + 22 * MINUTE);
  fixture.sample('OHT3', START + 23 * MINUTE);
  fixture.sweep(START + 23 * MINUTE);
  assert.deepEqual(fixture.kinds(), ['warning']);
  fixture.accept('warning');
  for (const minute of [25, 27]) fixture.sample('OHT3', START + minute * MINUTE);
  fixture.sweep(START + 27 * MINUTE);
  assert.deepEqual(fixture.kinds(), ['warning', 'recovery']);
  assert.match(messages(fixture.events.slice(1)), /BACK ONLINE/i);
  assert.match(messages(fixture.events.slice(1)), /22m|22 minutes/i);

  const unsent = start(createFixture());
  unsent.sendExcept('OHT3', START + 20 * MINUTE);
  unsent.sweep(START + 20 * MINUTE);
  for (const minute of [22, 24, 27, 28]) unsent.sample('OHT3', START + minute * MINUTE);
  unsent.sweep(START + 28 * MINUTE);
  assert.deepEqual(unsent.kinds(), ['warning']);
  unsent.accept('warning');
  unsent.sweep(START + 29 * MINUTE);
  assert.deepEqual(unsent.kinds(), ['warning', 'recovery']);
});

test('03 An isolated six-hour OHT outage escalates and gives one daily reminder', () => {
  const fixture = start(createFixture());
  fixture.sendExcept('OHT3', START + 20 * MINUTE);
  fixture.sweep(START + 20 * MINUTE);
  fixture.accept('warning');
  fixture.sendExcept('OHT3', START + 6 * HOUR);
  fixture.sweep(START + 6 * HOUR);
  fixture.accept('critical');
  const critical = fixture.events.find(event => event.kind === 'critical');
  assert.equal(critical.stationId, 'OHT3');
  assert.match(messages([critical]), /CRITICAL OFFLINE/);
  assert.match(messages([critical]), /isolated station issue/i);
  assert.match(messages([critical]), /SIM recharge/i);

  fixture.sendExcept('OHT3', START + 6 * HOUR + DAY);
  fixture.sweep(START + 6 * HOUR + DAY);
  fixture.sweep(START + 6 * HOUR + DAY + MINUTE);
  const kinds = fixture.kinds().filter(kind => kind !== 'digest');
  assert.deepEqual(kinds, ['warning', 'critical', 'offline_reminder']);
});

test('04 A narrow all-station outage sends one site-wide alert per tier', () => {
  const fixture = start(createFixture());
  fixture.sample('OHT3', START + MINUTE);
  fixture.sample('INTAKE', START + 2 * MINUTE);
  fixture.sweep(START + 20 * MINUTE);
  assert.deepEqual(fixture.events, []);
  fixture.sweep(START + 22 * MINUTE);
  assert.deepEqual(fixture.kinds(), ['site_warning']);
  fixture.accept('site_warning');
  fixture.sweep(START + 6 * HOUR + 2 * MINUTE);
  assert.deepEqual(fixture.kinds(), ['site_warning', 'site_critical']);
  const body = messages(fixture.events);
  assert.match(body, /site-wide|all stations/i);
  assert.match(body, /broker|server/i);
  assert.match(body, /Ward No\. 06.*200 kL/i);
  assert.match(body, /Intake Well/);
});

test('05 Retained MQTT is ignored and live timestamps and scaled readings come from the collector', () => {
  const fixture = start(createFixture());
  const data = JSON.stringify({ LT: 100.886, PT: 4, EFM_FLOW: 71000, EFM_1_2: 543, timestamp: '1970-01-01T00:00:00Z' });
  const at = START + 19 * MINUTE;
  assert.equal(stationFrame(fixture.config, 'OHT3', data, at, true), null);
  const live = stationFrame(fixture.config, 'OHT3', data, at);
  assert.equal(live.at, at);
  assert.deepEqual(live.readings['OHT3-LT'], good(100));
  assert.deepEqual(live.readings['OHT3-Flow-IN'], good(71));
  fixture.sendExcept('OHT3', at);
  fixture.monitor.ingest({ ...live, retained: true });
  fixture.sweep(START + 20 * MINUTE);
  assert.deepEqual(fixture.kinds(), ['warning']);
});

test('06 An online RTU with collapsed or frozen process tags reports a PLC/RS485 fault', () => {
  const fixture = start(createFixture({ config: configFor('INTAKE', 'OHT3') }));
  const zeros = { 'OHT3-LT': good(0), 'OHT3-PT': good(0), 'OHT3-Flow-IN': good(0), 'OHT3-Totalizer': good(0) };
  fixture.sample('OHT3', START + 5 * MINUTE);
  for (const minute of [6, 7, 8, 9]) {
    fixture.sample('OHT3', START + minute * MINUTE, zeros);
    fixture.sweep(START + minute * MINUTE);
  }
  assert.deepEqual(fixture.kinds(), ['plc_frozen']);
  assert.match(messages(fixture.events), /PLC\s*\/\s*RS485 LINK FROZEN/);
  assert.match(messages(fixture.events), /RTU.*SIM online/i);

  const alreadyEmpty = createFixture({ config: configFor('INTAKE', 'OHT3') });
  alreadyEmpty.broker(true, START - 10 * MINUTE);
  for (const minute of [0, 2, 4, 6]) {
    const at = START + minute * MINUTE;
    alreadyEmpty.sample('INTAKE', at);
    alreadyEmpty.sample('OHT3', at, zeros);
    alreadyEmpty.sweep(at);
  }
  assert.deepEqual(alreadyEmpty.events, []);

  const config = fixtureWithControls();
  config.stations.OHT3.activeWhenTag = 'RUN';
  const frozen = start(createFixture({ config }));
  for (let step = 0; step <= 240; step += 2) {
    const at = START + (6 + step) * MINUTE;
    frozen.sample('INTAKE', at);
    frozen.sample('OHT3', at, { RUN: good(1) }, { diagnostics: { RSSI: -65 - step / 2 } });
    frozen.sweep(at);
  }
  assert.deepEqual(frozen.kinds(), ['plc_frozen']);

  const idleThenActive = fixtureWithControls();
  const level = idleThenActive.stations.OHT3.tags['OHT3-LT'];
  level.activeWhenTag = 'RUN';
  level.flatlineMs = 6 * HOUR;
  const flatline = start(createFixture({ config: idleThenActive }));
  for (let step = 1; step <= 362; step += 3) {
    const at = START + step * MINUTE;
    flatline.sample('INTAKE', at);
    flatline.sample('OHT3', at, { RUN: good(0) });
    flatline.sweep(at);
  }
  assert.deepEqual(flatline.events, []);
  for (let step = 363; step <= 729; step += 3) {
    const at = START + step * MINUTE;
    flatline.sample('INTAKE', at);
    flatline.sample('OHT3', at, { RUN: good(1) });
    flatline.sweep(at);
  }
  assert.deepEqual(flatline.kinds(), ['field_fault']);
  assert.match(messages(flatline.events), /Level \(LT\).*flatlined/i);
});

test('07 Three cellular drops in two hours become one flapping alert', () => {
  const fixture = start(createFixture());
  let lastOnlineMinute = 0;
  for (let drop = 1; drop <= 3; drop++) {
    const warningMinute = lastOnlineMinute + 20;
    for (let minute = lastOnlineMinute + 3; minute < warningMinute; minute += 3) {
      fixture.sendExcept('OHT3', START + minute * MINUTE);
    }
    fixture.sendExcept('OHT3', START + warningMinute * MINUTE);
    fixture.sweep(START + warningMinute * MINUTE);
    if (drop < 3) fixture.accept('warning');
    for (const minute of [warningMinute + 1, warningMinute + 3, warningMinute + 6]) {
      fixture.sendExcept('OHT3', START + minute * MINUTE);
      fixture.sample('OHT3', START + minute * MINUTE);
      fixture.sweep(START + minute * MINUTE);
    }
    lastOnlineMinute = warningMinute + 6;
  }
  assert.deepEqual(fixture.kinds(), ['warning', 'recovery', 'warning', 'recovery', 'flapping']);
  assert.match(messages(fixture.events.slice(-1)), /UNSTABLE POWER\s*\/\s*WEAK (4G )?SIGNAL/i);
  assert.match(messages(fixture.events.slice(-1)), /3 drops in 2h/i);
});

test('08 Broker disconnect freezes field timers and reconnect imposes a warmup', () => {
  const fixture = start(createFixture());
  fixture.broker(false, START + 10 * MINUTE);
  fixture.broker(false, START + 2 * HOUR);
  fixture.sweep(START + 6 * HOUR);
  assert.deepEqual(fixture.events, []);
  const reconnected = START + 7 * HOUR;
  fixture.broker(true, reconnected);
  fixture.sendExcept('OHT3', reconnected + 4 * MINUTE);
  fixture.sweep(reconnected + 5 * MINUTE - 1);
  assert.deepEqual(fixture.events, []);
  fixture.sendExcept('OHT3', reconnected + 9 * MINUTE);
  fixture.sweep(reconnected + 9 * MINUTE);
  assert.deepEqual(fixture.events, []);
  fixture.sweep(reconnected + 15 * MINUTE);
  assert.deepEqual(fixture.kinds(), ['warning']);
});

test('09 Cold-start grace restores durable outage and delivery state without duplicates', async () => {
  const fixture = start(createFixture());
  fixture.sendExcept('OHT3', START + 20 * MINUTE);
  fixture.sweep(START + 20 * MINUTE);
  fixture.accept('warning');

  const directory = await mkdtemp(join(tmpdir(), 'mohgaon-alert-test-'));
  const path = join(directory, 'alert-state.json');
  try {
    const store = createStateStore(path, () => {});
    const recent = { health: fixture.monitor.snapshot(), delivery: { queue: [] } };
    assert.equal(await store.save({ ...recent, earlier: true }), true);
    assert.equal(await store.save(recent), true);
    const saved = await store.load();
    assert.deepEqual(saved, JSON.parse(await readFile(path, 'utf8')));
    assert.equal(saved.earlier, undefined);

    const restartedAt = START + 7 * HOUR;
    const restarted = createFixture({ state: saved.health, initial: restartedAt });
    restarted.broker(true, restartedAt);
    restarted.sweep(restartedAt + 5 * MINUTE - 1);
    assert.deepEqual(restarted.events, []);
    restarted.sendExcept('OHT3', restartedAt + 5 * MINUTE);
    restarted.sweep(restartedAt + 5 * MINUTE);
    assert.ok(!restarted.events.some(event => event.kind === 'warning'));

    const resume = START + 20 * MINUTE;
    const recovery = createFixture({ state: saved.health, initial: resume });
    recovery.broker(true, resume);
    for (const minute of [21, 23, 26, 28]) recovery.seed(START + minute * MINUTE);
    recovery.sweep(START + 28 * MINUTE);
    assert.deepEqual(recovery.kinds(), ['recovery']);
  } finally {
    await rm(path, { force: true });
    await rmdir(directory);
  }
});

test('10 Signal noise is ignored; persistent scaled faults, feedback conflicts and impossible jumps alert', () => {
  const config = fixtureWithControls();
  config.stations.OHT3.tags['OHT3-LT'].maxDeltaPerMin = 15;
  const fixture = start(createFixture({ config }));
  const payload = JSON.stringify({ LT: -4.01, PT: 8, EFM_FLOW: 75, EFM_1_2: 100, RUN_FB: 0, TRIP_FB: 0 });
  const at = START + 6 * MINUTE;
  const invalid = stationFrame(config, 'OHT3', payload, at);
  assert.deepEqual(invalid.readings['OHT3-LT'], { ...rejected(), rejectedValue: -4.01 });
  fixture.at(at);
  fixture.monitor.ingest(invalid);
  fixture.sample('OHT3', START + 7 * MINUTE);
  fixture.sweep(START + 7 * MINUTE);
  assert.deepEqual(fixture.events, []);
  for (const minute of [8, 9, 10]) {
    fixture.sample('OHT3', START + minute * MINUTE, { 'OHT3-LT': invalid.readings['OHT3-LT'], RUN: good(1), TRIP: good(1) });
    fixture.sweep(START + minute * MINUTE);
  }
  const faults = fixture.events.filter(event => event.kind === 'field_fault');
  assert.ok(faults.length > 0);
  const body = messages(faults);
  assert.match(body, /FIELD\s*\/\s*SENSOR FAULT/);
  assert.match(body, /Level \(LT\).*\b4\.01 % \(rejected\).*0 to 100/);
  assert.match(body, /TRIP_FB.*RUN|RUN.*TRIP_FB/i);
  assert.match(body, /IST/);

  const jump = start(createFixture({ config }));
  jump.sample('OHT3', START + 6 * MINUTE);
  for (const offset of [20_000, 40_000, 60_000]) {
    jump.sample('OHT3', START + 6 * MINUTE + offset, { 'OHT3-LT': good(0) });
    jump.sweep(START + 6 * MINUTE + offset);
  }
  assert.deepEqual(jump.kinds(), ['field_fault']);
  assert.match(messages(jump.events), /wire.break|sudden scaling fault/i);

  const durationConfig = fixtureWithControls();
  durationConfig.thresholds.badPackets = 5;
  const duration = start(createFixture({ config: durationConfig }));
  duration.sample('OHT3', START + 6 * MINUTE, { 'OHT3-LT': rejected() });
  duration.sweep(START + 6 * MINUTE);
  assert.deepEqual(duration.events, []);
  duration.sample('OHT3', START + 9 * MINUTE, { 'OHT3-LT': rejected() });
  duration.sweep(START + 9 * MINUTE);
  assert.deepEqual(duration.kinds(), ['field_fault']);
});

test('11 Pump-off zeros, standby, maintenance and intentionally inactive tags stay quiet', () => {
  const config = fixtureWithControls();
  const tags = config.stations.OHT3.tags;
  tags['OHT3-Flow-IN'].dependsOnTag = 'RUN';
  tags['OHT3-PT'].mutedUntil = '2026-12-08T14:00:00+05:30';
  tags.SPARE = { ...digitalTag('Uncommissioned spare'), monitoringMode: 'intentionally_off' };
  const fixture = start(createFixture({ config }));
  const zero = { 'OHT3-Flow-IN': good(0), 'OHT3-PT': rejected(), RUN: good(0), TRIP: good(0), SPARE: rejected() };
  for (let minute = 6; minute <= 20; minute++) {
    fixture.sample('INTAKE', START + minute * MINUTE);
    fixture.sample('OHT3', START + minute * MINUTE, zero);
    fixture.sweep(START + minute * MINUTE);
  }
  assert.deepEqual(fixture.events, []);
  for (let minute = 21; minute <= 36; minute++) {
    fixture.sample('INTAKE', START + minute * MINUTE);
    fixture.sample('OHT3', START + minute * MINUTE, { ...zero, RUN: good(1) });
    fixture.sweep(START + minute * MINUTE);
    if (minute < 31) assert.deepEqual(fixture.events, []);
  }
  assert.deepEqual(fixture.kinds(), ['field_fault']);
  assert.match(messages(fixture.events), /Flow Meter \(Inlet\).*0/);
  assert.match(messages(fixture.events), /zero while .*RUN.*running/i);
});

test('12 Corrupt, duplicate, blank and incomplete frames warn without replacing readings with zero', () => {
  const fixture = start(createFixture());
  const before = START + 6 * MINUTE;
  fixture.sample('OHT3', before, { 'OHT3-LT': good(42) });
  const corruptPayloads = [
    '{"LT":', '{"LT":0," ":0}', '{"LT":1,"\\u004cT":0}',
    '{"r_data":[{"name":"LT","value":42},{"name":"lt","value":0}]}',
    '{"LT":42,"LEVEL":0}',
  ];
  for (const [index, payload] of corruptPayloads.entries()) {
    const at = before + (index + 1) * 20_000;
    const frame = stationFrame(fixture.config, 'OHT3', payload, at);
    assert.ok(frame.issue, payload);
    assert.equal(frame.readings, undefined);
    fixture.at(at);
    fixture.monitor.ingest(frame);
    fixture.sweep(at);
  }
  const splitAt = before + 2 * MINUTE;
  const splitFrame = stationFrame(fixture.config, 'OHT3', '{"TAG":"LT","VALUE":42}', splitAt);
  assert.equal(splitFrame.partial, true);
  fixture.at(splitAt);
  fixture.monitor.ingest(splitFrame);
  for (const minute of [9, 10, 11]) {
    const at = START + minute * MINUTE;
    const incomplete = stationFrame(fixture.config, 'OHT3', '{"PT":8,"EFM_FLOW":75,"EFM_1_2":543}', at);
    assert.equal(incomplete.readings['OHT3-LT'], undefined);
    fixture.at(at);
    fixture.monitor.ingest(incomplete);
    fixture.sweep(at);
  }
  assert.deepEqual(fixture.kinds(), ['payload']);
  assert.match(messages(fixture.events), /payload/i);
  fixture.sendExcept('OHT3', START + 31 * MINUTE);
  fixture.sweep(START + 31 * MINUTE);
  assert.match(messages(fixture.events.filter(event => event.kind === 'warning')), /42\s*%/);

  const clean = start(createFixture());
  const invalid = stationFrame(clean.config, 'OHT3', '{"LT":', before);
  clean.at(before);
  clean.monitor.ingest(invalid);
  clean.sweep(before);
  assert.deepEqual(clean.kinds(), ['payload']);
  const goodFrame = '{"LT":42,"PT":8,"EFM_FLOW":75,"EFM_1_2":543}';
  for (const at of [before + MINUTE, before + 12 * HOUR + MINUTE]) {
    clean.sendExcept('OHT3', at);
    clean.monitor.ingest(stationFrame(clean.config, 'OHT3', goodFrame, at));
    clean.sweep(at);
  }
  assert.equal(clean.kinds().filter(kind => kind === 'payload').length, 1);

  const liveCorruption = start(createFixture());
  for (const minute of [6, 9, 12, 15, 18, 21, 24, 27]) {
    const at = START + minute * MINUTE;
    liveCorruption.sendExcept('OHT3', at);
    liveCorruption.monitor.ingest(stationFrame(liveCorruption.config, 'OHT3', '{"LT":', at));
    liveCorruption.sweep(at);
  }
  assert.deepEqual(liveCorruption.kinds(), ['payload']);
});

test('13 Slack batches messages, honors 429 and timeouts, and sends one compact IST digest', async () => {
  validateAlertConfig(siteConfig);
  const digestAt = Date.parse('2026-12-08T03:34:00.000Z');
  const fixture = createFixture({ initial: digestAt - 10 * MINUTE, captureDigests: true });
  fixture.broker(true, digestAt - 10 * MINUTE);
  fixture.seed(digestAt - 1);
  fixture.sweep(digestAt - 1);
  assert.deepEqual(fixture.events, []);
  fixture.sweep(digestAt);
  assert.deepEqual(fixture.kinds(), ['digest']);
  fixture.sweep(digestAt + MINUTE);
  assert.deepEqual(fixture.kinds(), ['digest']);
  const [digest] = fixture.events;
  assert.equal(digest.siteName, 'Mohgaon');
  assert.match(messages([digest]), /Daily Health\s+08-Dec-2026 09:04 AM IST/);
  assert.match(messages([digest]), /Online: 6\/6/);
  assert.match(messages([digest]), /Active sensor (?:and PLC )?faults: 0/i);
  assert.ok(digest.lines.length <= 3);

  let current = digestAt;
  const sent = [];
  const accepted = [];
  const transport = async (_url, request) => {
    assert.equal(request.method, 'POST');
    sent.push({ at: current, body: JSON.parse(request.body) });
    if (sent.length === 1) return new Response('rate limit', { status: 429, headers: { 'Retry-After': '7' } });
    if (sent.length === 2) {
      return new Promise((resolve, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
      });
    }
    return new Response('ok', { status: 200 });
  };
  const options = {
    webhook: MOCK_WEBHOOK, dryRun: false, fetchImpl: transport, now: () => current,
    timeoutMs: 5, batchMs: MINUTE, maxQueue: 2, log: () => {},
    onDelivered: event => accepted.push(event.id),
  };
  const delivery = createAlertDelivery(options);
  const second = { ...digest, id: `${digest.id}-test`, kind: 'warning', title: 'Simulated second event' };
  const third = { ...digest, id: `${digest.id}-overflow` };
  assert.equal(delivery.enqueue(digest), true);
  assert.equal(delivery.enqueue(second), true);
  assert.equal(delivery.enqueue(third), false);
  assert.equal((await delivery.step(current)).status, 'idle');
  current += MINUTE;
  const limited = await delivery.step(current);
  assert.deepEqual(limited, { status: 'retry', nextDueAt: current + 7_000 });
  assert.deepEqual(accepted, []);
  assert.match(sent[0].body.text, /\[Mohgaon Daily Health\]\s+08-Dec-2026 09:04 AM IST/);
  assert.match(sent[0].body.text, /Simulated second event/);

  const restarted = createAlertDelivery({ ...options, state: delivery.snapshot() });
  current = limited.nextDueAt - 1;
  assert.equal((await restarted.step(current)).status, 'idle');
  current = limited.nextDueAt;
  const timeout = await restarted.step(current);
  assert.equal(timeout.status, 'retry');
  assert.ok(timeout.nextDueAt >= current + 2_000);
  current = timeout.nextDueAt;
  const success = await restarted.step(current);
  assert.equal(success.status, 'sent');
  assert.deepEqual(accepted, [digest.id, second.id]);
  assert.equal(sent.length, 3);
  assert.ok(sent.every(({ body }) => body.text === sent[0].body.text));

  const capped = createAlertDelivery({ ...options, batchMs: 0, maxAttempts: 1,
    fetchImpl: async () => new Response('network unavailable', { status: 503 }) });
  assert.equal(capped.enqueue(digest), true);
  assert.equal((await capped.step(current)).status, 'dropped');
  assert.equal(capped.nextDueAt(), null);
});
