import { getSensorForKey, mapReadings } from '../scada-ingest/telemetry.ts';

const MAX_PACKET_BYTES = 64 * 1024;
const DIAGNOSTIC_KEYS = ['RSSI', 'MAINS', 'POWER', 'BATTERY', 'SIGNAL'];
const BAD_PACKET = 'Malformed telemetry JSON or unsupported packet structure';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// JSON.parse keeps only the last value for duplicate keys. Validate the original
// object keys before a duplicate can overwrite an industrial reading.
function objectKeyIssue(text) {
  const scopes = [];
  for (const [token, quoted, colon] of text.matchAll(/("(?:[^"\\]|\\[\s\S])*")(\s*:)?|[{}\[\]]/g)) {
    if (token === '{' || token === '[') scopes.push(new Set());
    else if (token === '}' || token === ']') scopes.pop();
    else if (colon) {
      const key = JSON.parse(quoted).trim().toUpperCase();
      if (!key) return 'Blank key in telemetry JSON';
      const scope = scopes.at(-1);
      if (scope.has(key)) return 'Duplicate key in telemetry JSON';
      scope.add(key);
    }
  }
  return null;
}

function register(item) {
  if (!isObject(item)) return null;
  const key = item.name ?? item.tag ?? item.key;
  if (typeof key !== 'string') return null;
  const hasValue = Object.hasOwn(item, 'value') || Object.hasOwn(item, 'val');
  if (!hasValue) return null;
  const value = Object.hasOwn(item, 'value') ? item.value : item.val;
  return [key, item.err !== undefined && String(item.err) !== '0' ? null : value];
}

function readEntries(body) {
  if (!isObject(body) && !Array.isArray(body)) return null;
  const list = Array.isArray(body) ? body : body.params?.r_data ?? body.r_data;
  if (list !== undefined) {
    if (!Array.isArray(list) || !list.length) return null;
    const entries = [];
    for (const item of list) {
      const entry = register(item);
      if (entry) entries.push(entry);
      else if (Array.isArray(body) && isObject(item) && !['name', 'tag', 'key'].some(key => Object.hasOwn(item, key))) {
        entries.push(...Object.entries(item));
      } else return null;
    }
    return { entries, partial: false };
  }

  const fields = Object.entries(body);
  const tag = fields.find(([key]) => key.toUpperCase() === 'TAG');
  const val = fields.find(([key]) => key.toUpperCase() === 'VALUE');
  if (tag && val && fields.length <= 3) {
    return typeof tag[1] === 'string' ? { entries: [[tag[1], val[1]]], partial: true } : null;
  }
  return {
    entries: fields.filter(([key]) => key !== 'params' && key !== 'r_data').map(([key, value]) => [
      key, isObject(value) && Object.hasOwn(value, 'value')
        ? (value.err !== undefined && String(value.err) !== '0' ? null : value.value)
        : value,
    ]),
    partial: false,
  };
}

function digitalValue(value) {
  if (value === 1 || value === '1' || value === true) return 1;
  if (value === 0 || value === '0' || value === false) return 0;
  return null;
}

export function topicsForStations(stations, env) {
  const topics = new Map();
  for (const [stationId, station] of Object.entries(stations)) {
    const paths = [station.topic, env[`MQTT_TOPIC_${stationId}`] || env[`VITE_MQTT_TOPIC_${stationId}`]];
    for (const topic of paths.filter(Boolean)) {
      if (typeof topic !== 'string' || /[#+\x00]/u.test(topic) || !topic.trim()) {
        throw new Error('Alert MQTT topics must be literal topic names');
      }
      const existing = topics.get(topic);
      if (existing && existing.stationId !== stationId) throw new Error('An MQTT topic is assigned to multiple alert stations');
      topics.set(topic, { ...station, stationId });
    }
  }
  return topics;
}

export function decodeTelemetry(station, topic, bytes, { retain = false, at = Date.now() } = {}) {
  if (retain) return null;
  const { stationId } = station;
  const issue = (message) => ({ stationId, at, issue: message });
  const input = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
  if (input.byteLength > MAX_PACKET_BYTES) return issue('Telemetry packet exceeds the alert monitor size limit');

  let packet;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(input);
    const document = JSON.parse(text);
    const invalidKey = objectKeyIssue(text);
    if (invalidKey) return issue(invalidKey);
    packet = readEntries(document);
  } catch {
    return issue(BAD_PACKET);
  }
  if (!packet || !packet.entries.length) return issue(BAD_PACKET);

  const defaultSection = stationId === 'INTAKE' ? 'intake' : stationId === 'WTP' ? 'wtp' : 'oht';
  const section = station.section ?? defaultSection;
  const subsection = station.subsection ?? (section === 'oht' ? `OHT-${stationId.slice(3)}` : undefined);
  const feedback = new Map(Object.entries(station.tags)
    .filter(([, tag]) => tag.feedbackKey)
    .map(([id, tag]) => [tag.feedbackKey.trim().toUpperCase(), id]));
  const payload = Object.create(null);
  const diagnostics = Object.create(null);
  const readings = Object.create(null);
  const seen = new Set();
  const seenSensors = new Set();

  for (const [name, value] of packet.entries) {
    const key = name.trim().toUpperCase();
    if (!key) return issue('Blank register name in telemetry packet');
    if (seen.has(key)) return issue('Duplicate register in telemetry packet');
    seen.add(key);

    if (DIAGNOSTIC_KEYS.includes(key)) {
      if (typeof value === 'number' && Number.isFinite(value)) diagnostics[key] = value;
      else if (typeof value === 'boolean') diagnostics[key] = value ? 'ON' : 'OFF';
      else if (typeof value === 'string' && value.trim()) diagnostics[key] = value.trim().slice(0, 32);
      continue;
    }
    const feedbackId = feedback.get(key);
    if (feedbackId) {
      const binary = digitalValue(value);
      readings[feedbackId] = { value: binary, quality: binary === null ? 'fault' : 'good' };
      continue;
    }

    const sensor = getSensorForKey(section, subsection, key);
    if (sensor) {
      if (seenSensors.has(sensor.id)) return issue('Multiple registers map to the same SCADA instrument');
      seenSensors.add(sensor.id);
    } else if (section !== 'oht' || key !== 'EFM_FLOW_2') continue;

    // Only allow scalar input. A null or blank PLC signal must become fault
    // quality, including on the OHT auxiliary flow register (Number(null) is 0).
    const numeric = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '');
    payload[key] = numeric ? value : NaN;
  }

  const rejectedValues = new Map();
  const rows = mapReadings({ topic, payload, section, subsection, timestamp: new Date(at) }, {
    onRejected: (id, value) => rejectedValues.set(id, value),
    pressureMinimum: id => station.tags[id]?.minValid,
  });
  for (const { tag_id: id, value, quality } of rows) {
    readings[id] = { value, quality, ...(rejectedValues.has(id) && { rejectedValue: rejectedValues.get(id) }) };
  }
  if (!Object.keys(readings).length) {
    return { ...issue('Packet contains no configured SCADA instrument readings'), diagnostics };
  }
  return { stationId, at, readings, diagnostics, partial: packet.partial };
}
