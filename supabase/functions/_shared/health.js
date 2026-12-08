const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const IST_OFFSET = 330 * MINUTE;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MODES = new Set(['always_active', 'intermittent_or_standby', 'intentionally_off']);
const DEFAULT_THRESHOLDS = {
  graceMs: 15 * MINUTE, warningMs: 20 * MINUTE, criticalMs: 6 * HOUR,
  offlineReminderMs: 24 * HOUR, recoveryMs: 5 * MINUTE, recoveryPackets: 3,
  flappingWindowMs: 2 * HOUR, flappingDrops: 3, siteCorrelationMs: 3 * MINUTE,
  brokerWarmupMs: 5 * MINUTE, startupWarmupMs: 5 * MINUTE,
  badPackets: 3, faultDebounceMs: 3 * MINUTE, faultReminderMs: 12 * HOUR,
  dependencyMs: 10 * MINUTE, freezeMs: 4 * HOUR, payloadReminderMs: 12 * HOUR,
  sampleGapMs: 5 * MINUTE,
};

const formatter = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hour12: true,
});

export function formatIst(at) {
  if (!Number.isFinite(at)) return 'Unavailable';
  const parts = Object.fromEntries(formatter.formatToParts(at).map(({ type, value }) => [type, value]));
  return `${parts.day}-${MONTHS[Number(parts.month) - 1]}-${parts.year} ${parts.hour}:${parts.minute} ${parts.dayPeriod.toUpperCase()} IST`;
}

function duration(ms) {
  const minutes = Math.floor(ms / MINUTE);
  if (minutes < 1) return `${Math.max(0, Math.floor(ms / 1000))}s`;
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validateAlertConfig(config) {
  if (!isRecord(config) || typeof config.siteName !== 'string' || !config.siteName.trim() ||
      !isRecord(config.stations) || !Object.keys(config.stations).length) {
    throw new Error('Alert config requires a siteName and stations');
  }
  const digestMinuteOffset = config.digestMinuteOffset ?? 0;
  if (!Number.isInteger(digestMinuteOffset) || digestMinuteOffset < 0 || digestMinuteOffset > 59) {
    throw new Error('digestMinuteOffset must be an integer between 0 and 59');
  }
  const thresholds = { ...DEFAULT_THRESHOLDS, ...config.thresholds };
  for (const [key, value] of Object.entries(thresholds)) {
    if (!Object.hasOwn(DEFAULT_THRESHOLDS, key) || !Number.isSafeInteger(value) || value < 0 ||
        ((key.endsWith('Packets') || key.endsWith('Drops') || key.endsWith('ReminderMs') ||
          key === 'sampleGapMs' || key === 'flappingWindowMs') && value === 0)) {
      throw new Error(`Invalid alert threshold ${key}`);
    }
  }
  if (thresholds.warningMs < thresholds.graceMs || thresholds.criticalMs <= thresholds.warningMs) {
    throw new Error('Offline thresholds must satisfy graceMs <= warningMs < criticalMs');
  }
  const validateMute = (item, label) => {
    if (item.mutedUntil != null && (typeof item.mutedUntil !== 'string' ||
        !/(Z|[+-]\d\d:\d\d)$/.test(item.mutedUntil) || !Number.isFinite(Date.parse(item.mutedUntil)))) {
      throw new Error(`Invalid mutedUntil for ${label}`);
    }
  };
  for (const [stationId, station] of Object.entries(config.stations)) {
    if (!isRecord(station) || typeof station.stationName !== 'string' || !station.stationName.trim() ||
        !isRecord(station.tags) || (station.monitoringMode && !MODES.has(station.monitoringMode))) {
      throw new Error(`Invalid station config for ${stationId}`);
    }
    const reference = (tag, label) => {
      if (tag != null && (typeof tag !== 'string' || !Object.hasOwn(station.tags, tag))) {
        throw new Error(`Unknown referenced tag ${tag} for ${label}`);
      }
    };
    validateMute(station, stationId);
    reference(station.activeWhenTag, stationId);
    if (station.activeAbove != null && !Number.isFinite(station.activeAbove)) {
      throw new Error(`Invalid activeAbove for ${stationId}`);
    }
    const feedbackKeys = new Set();
    for (const [tagId, tag] of Object.entries(station.tags)) {
      if (!isRecord(tag) || !MODES.has(tag.monitoringMode) || !Number.isFinite(tag.minValid) ||
          !Number.isFinite(tag.maxValid) || tag.minValid > tag.maxValid ||
          (tag.maxDeltaPerMin != null && (!Number.isFinite(tag.maxDeltaPerMin) || tag.maxDeltaPerMin <= 0)) ||
          (tag.flatlineMs != null && (!Number.isSafeInteger(tag.flatlineMs) || tag.flatlineMs <= 0 ||
            (!tag.activeWhenTag && !station.activeWhenTag))) ||
          (tag.dependsOnAbove != null && (!tag.dependsOnTag || !Number.isFinite(tag.dependsOnAbove))) ||
          (tag.activeAbove != null && !Number.isFinite(tag.activeAbove))) {
        throw new Error(`Invalid health range or rule for ${stationId}/${tagId}`);
      }
      validateMute(tag, `${stationId}/${tagId}`);
      reference(tag.dependsOnTag, tagId);
      reference(tag.activeWhenTag, tagId);
      reference(tag.conflictsWithTag, tagId);
      if (tag.feedbackKey != null) {
        if (typeof tag.feedbackKey !== 'string' || !tag.feedbackKey.trim() ||
            tag.minValid !== 0 || tag.maxValid !== 1 || feedbackKeys.has(tag.feedbackKey.trim().toUpperCase())) {
          throw new Error(`Invalid or duplicate feedbackKey for ${stationId}/${tagId}`);
        }
        feedbackKeys.add(tag.feedbackKey.trim().toUpperCase());
      }
    }
  }
  return { ...config, thresholds, digestMinuteOffset };
}

function monitored(item, at) {
  return item.monitoringMode !== 'intentionally_off' && !(Date.parse(item.mutedUntil) > at);
}

function dataGood(reading, tag) {
  return reading?.quality === 'good' && Number.isFinite(reading.value) &&
    reading.value >= tag.minValid && reading.value <= tag.maxValid;
}

function readingLabel(value, tag) {
  if (!Number.isFinite(value)) return 'invalid / unavailable';
  return `${value}${tag.unit ? ` ${tag.unit}` : ''}`;
}

function initialStation(tags, previous, continuous) {
  return {
    ...previous,
    recovery: continuous ? previous?.recovery : null,
    drops: Array.isArray(previous?.drops) ? previous.drops : [],
    completed: Array.isArray(previous?.completed) ? previous.completed.slice(-1) : [],
    tags: Object.fromEntries(tags.map(([id]) => {
      const old = previous?.tags?.[id];
      return [id, {
        ...(continuous && old),
        value: old?.value ?? null, quality: old?.quality, rejectedValue: old?.rejectedValue, lastActiveAt: old?.lastActiveAt,
        lastHealthyAt: old?.lastHealthyAt, fault: old?.fault, lastGoodValue: old?.lastGoodValue,
      }];
    })),
    freeze: previous?.freeze ? (continuous ? previous.freeze : { fault: previous.freeze.fault }) : {},
  };
}

export function createHealthMonitor({ config: unvalidated, state, emit, changed = () => {}, now = Date.now, continuous = false }) {
  const config = validateAlertConfig(unvalidated);
  const settings = config.thresholds;
  const saved = state?.version === 1 && state.siteName === config.siteName ? state : {};
  const runtime = continuous ? saved.runtime : undefined;
  const bootAt = runtime?.bootAt ?? now();
  const stations = new Map(Object.entries(config.stations).map(([id, definition]) => {
    const tags = Object.entries(definition.tags);
    return [id, { id, definition, tags, data: initialStation(tags, saved.stations?.[id], continuous) }];
  }));
  let connected = runtime?.connected ?? false;
  let readyAt = runtime?.readyAt ?? Infinity;
  let clockAt = runtime?.clockAt ?? bootAt;
  let stationClock = Number.isFinite(saved.stationClock) ? saved.stationClock : 0;
  let digestDate = saved.digestDate;

  function advance(at) {
    if (at < clockAt) return false;
    if (connected) stationClock += Math.max(0, at - Math.max(readyAt, clockAt));
    clockAt = at;
    return connected && at >= readyAt;
  }

  function emitAlert(kind, id, at, title, lines, station, incidents) {
    return emit({
      id: `${config.siteName}:${id}`, kind, at, title, lines, siteName: config.siteName,
      ...(station && { stationId: station.id, stationName: station.definition.stationName }),
      ...(incidents && { incidents }),
    }) === true;
  }

  function setBroker(isConnected, at = now()) {
    advance(at);
    if (connected === isConnected) return;
    connected = isConnected;
    readyAt = connected ? Math.max(at + settings.brokerWarmupMs, bootAt + settings.startupWarmupMs) : Infinity;
    if (!connected) {
      for (const { data } of stations.values()) {
        data.recovery = null;
        data.freeze = { fault: data.freeze.fault };
        for (const tag of Object.values(data.tags)) {
          delete tag.candidate;
          delete tag.baseline;
          delete tag.zeroSince;
          delete tag.unchangedSince;
        }
      }
    }
    changed();
  }

  const age = station => stationClock - (station.data.lastPacketClock ?? 0);
  function isOffline(station) {
    if (station.data.lastPacketAt == null) return connected && clockAt >= readyAt;
    const elapsed = age(station);
    return elapsed > 0 && elapsed >= settings.graceMs;
  }

  function observeOutage(station) {
    const { data } = station;
    if (data.outage) return;
    // A previous delayed notice cannot establish that the station is back online for this outage.
    data.completed = [];
    data.outage = {
      id: `${station.id}:${data.lastPacketAt ?? bootAt}`,
      lastPacketAt: data.lastPacketAt,
      sinceClock: data.lastPacketClock ?? 0,
    };
    changed();
  }

  function updateFlapping(station, at, recordDrop) {
    const { data } = station;
    data.drops = data.drops.filter(time => at - time <= settings.flappingWindowMs);
    if (recordDrop) {
      data.drops.push(at);
      data.drops = data.drops.slice(-Math.max(20, settings.flappingDrops));
      changed();
    }
    const unstable = data.drops.length >= settings.flappingDrops;
    if (!unstable && data.flappingAlert) {
      delete data.flappingAlert;
      changed();
    }
    if (unstable && !data.flappingAlert && monitored(station.definition, at) && connected && at >= readyAt &&
        emitAlert('flapping', `flapping:${station.id}:${data.drops[0]}`, at,
          '⚡ UNSTABLE POWER / WEAK 4G SIGNAL', [
            `Flapping: ${data.drops.length} drops in ${duration(settings.flappingWindowMs)}. Telemetry has resumed between drops.`,
            `Last active: ${formatIst(data.lastPacketAt)}`,
            'Action: Check RTU supply, battery, antenna and signal quality.',
          ], station)) {
      data.flappingAlert = true;
      changed();
    }
    return unstable;
  }

  function startRecovery(station, at, gap) {
    const { data } = station;
    if (gap) data.recovery = null;
    if (!data.outage) return;
    if (!data.recovery || at - data.recovery.lastAt > settings.sampleGapMs) {
      data.recovery = {
        at, lastAt: at, count: 1, downtimeMs: stationClock - data.outage.sinceClock,
      };
    } else if (at > data.recovery.lastAt) {
      data.recovery.count++;
      data.recovery.lastAt = at;
    }
  }

  function completeRecovery(station, at, unstable) {
    const { data } = station;
    const recovery = data.recovery;
    if (recovery && at - recovery.lastAt <= settings.sampleGapMs &&
        recovery.lastAt - recovery.at >= settings.recoveryMs && recovery.count >= settings.recoveryPackets) {
      const outage = data.outage;
      if (outage.delivered || outage.pendingIds?.length) {
        data.completed = [{ ...outage, recoveredAt: recovery.at, downtimeMs: recovery.downtimeMs }];
      }
      delete data.outage;
      data.recovery = null;
      changed();
    }
    const before = data.completed.length;
    data.completed = data.completed.filter(incident => {
      if (at - incident.recoveredAt > settings.offlineReminderMs) return false;
      if (!incident.delivered || unstable || !monitored(station.definition, at)) return true;
      const current = healthCount(station, at);
      return !emitAlert('recovery', `recovery:${incident.id}`, at, '✅ BACK ONLINE', [
        `Down for ${duration(incident.downtimeMs)} before telemetry resumed at ${formatIst(incident.recoveredAt)}.`,
        `Last active: ${formatIst(data.lastPacketAt)} | Last healthy: ${formatIst(data.lastHealthyAt)}`,
        `Post-recovery health: ${data.payloadIssue ? 'telemetry content is degraded' : current ? `${current} active instrument or PLC faults` : 'no active instrument or PLC faults'}.`,
        'Action: Verify normal readings and investigate if the drop repeats.',
      ], station);
    });
    if (data.completed.length !== before) changed();
  }

  function dependOn(station, tagId, readings, at, positive = 0) {
    if (!tagId) return false;
    const tag = station.definition.tags[tagId];
    const reading = readings[tagId];
    return monitored(tag, at) && dataGood(reading, tag) && reading.value > positive;
  }

  function sampleTag(station, id, def, row, readings, at) {
    const sample = station.data.tags[id];
    if ((at - sample.lastActiveAt) > settings.sampleGapMs) {
      delete sample.candidate;
      delete sample.baseline;
      delete sample.zeroSince;
      delete sample.unchangedSince;
    }
    const previous = sample.value;
    sample.lastActiveAt = at;
    sample.value = Number.isFinite(row?.value) ? row.value : null;
    sample.quality = row?.quality;
    sample.rejectedValue = row?.quality === 'fault' && Number.isFinite(row.rejectedValue) ? row.rejectedValue : undefined;
    if (!monitored(def, at)) {
      delete sample.candidate;
      if (sample.fault) {
        delete sample.fault;
        changed();
      }
      return;
    }

    const value = sample.value;
    const good = dataGood(row, def);
    const positive = good && value !== 0;
    let fault;
    if (!good) fault = 'Invalid, wire-break, or outside engineering range';
    else if (positive && dependOn(station, def.conflictsWithTag, readings, at)) fault = 'Contradictory RUN and TRIP feedback';
    else if (positive && def.tripWhenOn) fault = 'Active trip or hardware fault feedback';

    const isAlwaysActive = def.monitoringMode === 'always_active';
    if (isAlwaysActive && good && value === 0 && dependOn(station, def.dependsOnTag, readings, at, def.dependsOnAbove ?? 0)) {
      sample.zeroSince ??= at;
      if (at - sample.zeroSince >= settings.dependencyMs) {
        const condition = def.dependsOnAbove == null ? 'is running' : `is above ${def.dependsOnAbove}`;
        updateFault(sample, `Zero while ${def.dependsOnTag} ${condition}`, at, { since: sample.zeroSince });
        return;
      }
    } else {
      delete sample.zeroSince;
    }

    if (!fault && isAlwaysActive && def.maxDeltaPerMin && sample.baseline && at > sample.baseline.at) {
      const pending = sample.candidate?.cause === 'Sensor Wire-Break / Sudden Scaling Fault' ? sample.candidate : null;
      const deltaLimit = pending?.deltaLimit ?? def.maxDeltaPerMin * (at - sample.baseline.at) / MINUTE;
      if (Math.abs(value - sample.baseline.value) > deltaLimit) {
        fault = 'Sensor Wire-Break / Sudden Scaling Fault';
        updateFault(sample, fault, at, { deltaLimit });
        return;
      }
    }

    if (isAlwaysActive && def.flatlineMs && good && dependOn(station,
      def.activeWhenTag ?? station.definition.activeWhenTag, readings, at,
      def.activeAbove ?? station.definition.activeAbove ?? 0)) {
      if (value !== previous || sample.unchangedSince == null) sample.unchangedSince = at;
      if (!fault && at - sample.unchangedSince >= def.flatlineMs) fault = 'Instrument flatlined during active operation';
    } else {
      delete sample.unchangedSince;
    }
    if (fault) {
      updateFault(sample, fault, at);
    } else {
      sample.lastHealthyAt = at;
      sample.lastGoodValue = value;
      sample.baseline = { at, value };
      delete sample.candidate;
      if (sample.fault) {
        delete sample.fault;
        changed();
      }
    }
  }

  function updateFault(sample, cause, at, { since = at, deltaLimit } = {}) {
    if (sample.candidate?.cause !== cause) sample.candidate = { cause, at: since, count: 0, deltaLimit };
    const candidate = sample.candidate;
    if (candidate.lastAt !== at) candidate.count++;
    candidate.lastAt = at;
    if (candidate.count >= settings.badPackets || at - candidate.at >= settings.faultDebounceMs) {
      if (sample.fault?.cause !== cause) {
        sample.fault = { cause, since: candidate.at };
        changed();
      }
    }
  }

  function samplePlc(station, readings, at, incomplete) {
    const { data, definition, tags } = station;
    const freeze = data.freeze;
    const continuous = at - freeze.lastAt <= settings.sampleGapMs;
    if (incomplete || !continuous) {
      delete freeze.fingerprint;
      delete freeze.zeroSince;
      delete freeze.recentPositiveAt;
      if (incomplete) return;
    }
    freeze.lastAt = at;
    const process = tags.filter(([, tag]) => monitored(tag, at) && tag.expected !== false);
    const analog = process.filter(([, tag]) => tag.collapseTag ?? (tag.monitoringMode === 'always_active'));
    const analogComplete = analog.length >= 2 && analog.every(([id, tag]) => dataGood(readings[id], tag));
    const allZero = analogComplete && analog.every(([id]) => readings[id].value === 0);
    const fingerprint = process.length >= 2 && process.every(([id, tag]) => dataGood(readings[id], tag))
      ? JSON.stringify(process.map(([id]) => readings[id].value)) : null;
    let cause;
    let since;
    let type;
    if (allZero && freeze.fault?.type === 'zero') return;
    if (allZero &&
        (definition.zeroCollapseFromRecent === false || freeze.zeroSince != null ||
          at - freeze.recentPositiveAt <= settings.sampleGapMs)) {
      if (freeze.zeroSince == null) {
        freeze.zeroSince = at;
        freeze.zeroCount = 0;
      }
      freeze.zeroCount++;
      if (freeze.zeroCount >= settings.badPackets || at - freeze.zeroSince >= settings.faultDebounceMs) {
        cause = 'All process analog values collapsed to zero together';
        since = freeze.zeroSince;
        type = 'zero';
      }
    } else {
      delete freeze.zeroSince;
      if (analogComplete) {
        const positive = analog.filter(([id]) => readings[id].value > 0);
        const hasEvidenceTag = analog.some(([, def]) => def.collapseEvidence);
        if (positive.length >= 2 && (!hasEvidenceTag || positive.some(([, def]) => def.collapseEvidence))) {
          freeze.recentPositiveAt = at;
        }
      }
    }
    if (fingerprint && dependOn(station, definition.activeWhenTag, readings, at, definition.activeAbove ?? 0)) {
      if (!cause && freeze.fault?.type === 'same' && freeze.fault.fingerprint === fingerprint) return;
      if (fingerprint !== freeze.fingerprint) {
        freeze.fingerprint = fingerprint;
        freeze.sameSince = at;
      } else if (!cause && at - freeze.sameSince >= settings.freezeMs) {
        cause = 'Entire process payload stopped changing during active operation';
        since = freeze.sameSince;
        type = 'same';
      }
    } else {
      delete freeze.fingerprint;
    }
    if (cause && cause !== freeze.fault?.cause) {
      freeze.fault = { cause, since, type, ...(type === 'same' && { fingerprint }) };
      changed();
    } else if (!cause && freeze.fault &&
        (freeze.fault.type === 'zero' ? analogComplete && !allZero : fingerprint && fingerprint !== freeze.fault.fingerprint)) {
      delete freeze.fault;
      changed();
    }
  }

  function reportPayload(station, at) {
    const { data } = station;
    const issue = data.payloadIssue;
    if (!issue || !monitored(station.definition, at)) return;
    if (data.lastPayloadAlertAt != null && at - data.lastPayloadAlertAt < settings.payloadReminderMs) return;
    if (emitAlert('payload', `payload:${station.id}:${issue.since}:${data.lastPayloadAlertAt ?? 'first'}`, at,
      '🟠 TELEMETRY PAYLOAD CORRUPTION', [
        issue.description, `Last active: ${formatIst(data.lastPacketAt)} | Last healthy: ${formatIst(data.lastHealthyAt)}`,
        `First observed: ${formatIst(issue.since)} | Duration: ${duration(at - issue.since)}`,
        'Action: Inspect RTU publishing and PLC register mapping.',
      ], station)) {
      data.lastPayloadAlertAt = at;
      changed();
    }
  }

  function setPayloadIssue(station, description, at, ready, partial) {
    const { data } = station;
    if (description) {
      data.payloadIssue = { description, since: data.payloadIssue?.since ?? at, lastAt: at };
      if (ready) reportPayload(station, at);
    } else if (!partial && data.payloadIssue) {
      delete data.payloadIssue;
      changed();
    }
  }

  function ingest({ stationId, at = now(), readings, diagnostics, issue, retained = false, partial = false }) {
    const station = stations.get(stationId);
    if (!station || retained || !connected || !Number.isFinite(at) || at < clockAt ||
        station.definition.monitoringMode === 'intentionally_off') return;
    const ready = advance(at);
    const { data, tags } = station;
    const keys = readings ? Object.keys(readings) : [];
    const hasReadings = keys.some(id => Object.hasOwn(station.definition.tags, id));
    const gap = data.lastPacketAt != null && isOffline(station);
    if (gap) observeOutage(station);
    startRecovery(station, at, gap);
    data.lastPacketAt = at;
    data.lastPacketClock = stationClock;
    if (diagnostics) data.diagnostics = { ...data.diagnostics, ...diagnostics };
    if (!hasReadings) {
      for (const sample of Object.values(data.tags)) {
        delete sample.candidate;
        delete sample.baseline;
        delete sample.zeroSince;
        delete sample.unchangedSince;
      }
      samplePlc(station, {}, at, true);
      setPayloadIssue(station, issue ?? 'No configured process readings in telemetry packet', at, ready, partial);
      const unstable = updateFlapping(station, at, gap);
      if (ready && !gap) completeRecovery(station, at, unstable);
      return;
    }
    const missing = [];
    for (const [id, def] of tags) {
      if (Object.hasOwn(readings, id) && def.monitoringMode !== 'intentionally_off') {
        sampleTag(station, id, def, readings[id], readings, at);
      } else if (!partial && monitored(def, at) && def.expected !== false) {
        missing.push(def.label ? `${def.label} (${id})` : id);
        delete data.tags[id].candidate;
        delete data.tags[id].baseline;
        delete data.tags[id].zeroSince;
        delete data.tags[id].unchangedSince;
      }
    }
    const missingIssue = missing.length ? `Expected instruments missing: ${missing.join(', ')}` : undefined;
    setPayloadIssue(station, issue ?? missingIssue, at, ready, partial);
    samplePlc(station, readings, at, partial || !!issue || !!missing.length);
    if (!partial && !issue && !missingIssue && !healthCount(station, at) && tags.every(([id, def]) =>
      !monitored(def, at) || !Object.hasOwn(readings, id) || dataGood(readings[id], def))) data.lastHealthyAt = at;
    const unstable = updateFlapping(station, at, gap);
    if (ready && !gap) completeRecovery(station, at, unstable);
    if (ready && monitored(station.definition, at)) reportField(station, at);
  }

  function healthCount(station, at) {
    return Number(Boolean(station.data.freeze.fault)) + station.tags.filter(([id, tag]) =>
      monitored(tag, at) && station.data.tags[id].fault).length;
  }

  function reportField(station, at) {
    const { data, tags } = station;
    const freeze = data.freeze.fault;
    if (freeze && freeze.sentAt == null && emitAlert('plc_frozen', `plc:${station.id}:${freeze.since}`, at,
      '🟠 PLC / RS485 LINK FROZEN (RTU & SIM Online — Data Not Updating)', [
        freeze.cause, `Affected: ${tags.filter(([, tag]) => monitored(tag, at) && tag.expected !== false).map(([id]) => id).join(', ')}`,
        `Last active: ${formatIst(data.lastPacketAt)} | Last healthy: ${formatIst(data.lastHealthyAt)} | Duration: ${duration(at - freeze.since)}`,
        'Action: Check PLC operation, serial link, and RTU register polling.',
      ], station)) {
      freeze.sentAt = at;
      data.lastFieldReportAt = at;
      changed();
    }
    const affected = tags.filter(([id, tag]) => monitored(tag, at) && data.tags[id].fault);
    const unsent = affected.filter(([id]) => data.tags[id].fault.sentAt == null);
    if ((!affected.length && !freeze) || (freeze && freeze.sentAt == null)) return;
    const repeat = !unsent.length && at - (data.lastFieldReportAt ?? at) >= settings.faultReminderMs;
    if ((!unsent.length && !repeat) || (freeze && !repeat)) {
      if (freeze && data.lastFieldReportAt == null) {
        data.lastFieldReportAt = at;
        changed();
      }
      return;
    }
    const group = repeat ? affected : unsent;
    const lines = group.map(([id, tag]) => {
      const sample = data.tags[id];
      const rejected = sample.rejectedValue !== undefined;
      const reading = `${readingLabel(sample.rejectedValue ?? sample.value, tag)}${rejected ? ' (rejected)' : ''}`;
      return `${tag.label ?? id} (${id}): ${reading} | Valid: ${tag.minValid} to ${tag.maxValid}${tag.unit ? ` ${tag.unit}` : ''} | ${sample.fault.cause} | Last active: ${formatIst(sample.lastActiveAt)} | Last healthy: ${formatIst(sample.lastHealthyAt)} | Fault for ${duration(at - sample.fault.since)}`;
    });
    if (freeze) lines.unshift(`${freeze.cause} | PLC fault for ${duration(at - freeze.since)}`);
    const key = repeat ? `field-summary:${data.lastFieldReportAt}` : group.map(([id]) => `${id}:${data.tags[id].fault.since}`).join(',');
    if (emitAlert(repeat ? 'field_summary' : 'field_fault', `field:${station.id}:${key}`, at,
      '🟠 FIELD / SENSOR FAULT (RTU & SIM Online — Data Receiving)', [...lines,
        `Station last active: ${formatIst(data.lastPacketAt)} | Last healthy: ${formatIst(data.lastHealthyAt)}`,
        'Action: Check instrumentation, signal wiring, and configured spans or feedback.',
      ], station)) {
      for (const [id] of group) data.tags[id].fault.sentAt = at;
      data.lastFieldReportAt = at;
      changed();
    }
  }

  function offlineDetails(station, at, compact = false) {
    const { data, tags } = station;
    const available = tags.filter(([id, tag]) => monitored(tag, at) && data.tags[id].lastGoodValue != null);
    const selected = compact ? [available.find(([, tag]) => tag.collapseEvidence) ?? available[0]].filter(Boolean) : available;
    const readings = selected
      .map(([id, tag]) => `${tag.label ?? id} ${readingLabel(data.tags[id].lastGoodValue, tag)}`);
    const diagnostics = Object.entries(data.diagnostics ?? {}).filter(([, value]) => value != null)
      .map(([key, value]) => `${key}: ${value}`);
    return [
      `Last active: ${formatIst(data.outage.lastPacketAt)} | Last healthy: ${formatIst(data.lastHealthyAt)} | Offline for ${duration(stationClock - data.outage.sinceClock)}`,
      readings.length ? `Last known scaled readings: ${readings.join(' · ')}` : 'Last known scaled readings: unavailable',
      ...(diagnostics.length ? [`Last RTU diagnostics: ${diagnostics.join(' · ')}`] : []),
    ];
  }

  function reportOutage(group, at, level, bundled, isolated) {
    const incidentKey = group.map(station => station.data.outage.id).join(',');
    const incidents = group.map(station => ({ stationId: station.id, id: station.data.outage.id }));
    const isReminder = level === 'reminder';
    const isWarning = level === 'warning';
    const kind = bundled ? `site_${level}` : isReminder ? 'offline_reminder' : level;
    const status = isWarning ? '⚠️ OFFLINE WARNING' : '🔴 CRITICAL OFFLINE';
    const title = bundled ? `${status} — SITE-WIDE OUTAGE` : status;
    const reason = bundled ? 'Possible MQTT broker / server / site-wide power or network outage.' : isWarning
      ? 'Possible power cut, temporary cellular signal drop, or RTU reboot.'
      : 'Possible expired SIM recharge, dead SIM, prolonged power loss, or RTU hardware failure.';
    const action = bundled ? 'Action: Check broker connectivity, site power, and shared network.' :
      `${isolated ? 'Isolated Station Issue: ' : 'Action: '}Check SIM recharge, RTU power, and signal at ${group[0].definition.stationName}.`;
    const details = bundled ? group.map(station =>
      `${station.definition.stationName} | ${offlineDetails(station, at, true).join(' | ')}`) : offlineDetails(group[0], at);
    const suffix = isReminder ? `:${group.map(station => station.data.outage.lastCriticalClock).join(',')}` : '';
    const id = `offline:${level}:${incidentKey}${suffix}`;
    if (emitAlert(kind, id, at, title,
      [reason, ...details, action], bundled ? undefined : group[0], incidents)) {
      for (const { data } of group) {
        data.outage.pendingIds ??= [];
        data.outage.pendingIds.push(`${config.siteName}:${id}`);
        data.outage.warning = true;
        if (!isWarning) {
          data.outage.critical = true;
          data.outage.lastCriticalClock = stationClock;
        }
      }
      changed();
    }
  }

  function reportOutages(eligible, unstableIds, at) {
    const offline = eligible.filter(isOffline);
    const lastPackets = offline.map(station => station.data.lastPacketAt).filter(at => at != null);
    const observedTogether = !lastPackets.length || (lastPackets.length === offline.length &&
      Math.max(...lastPackets) - Math.min(...lastPackets) <= settings.siteCorrelationMs);
    const correlated = offline.length > 1 && offline.length === eligible.length &&
      observedTogether && Math.max(...offline.map(station => age(station))) - Math.min(...offline.map(station => age(station))) <= settings.siteCorrelationMs;
    const anchorsOnline = ['INTAKE', 'WTP'].every(id => {
      const station = stations.get(id);
      return station?.data.lastPacketAt != null && !isOffline(station);
    });
    const outageAge = station => stationClock - station.data.outage.sinceClock;
    // Once first detected, a staged site's warning can precede its escalation by hours.
    // Keep the correlated group together while its last station crosses each threshold.
    const groups = correlated ? [offline] : offline.filter(station => {
      if (outageAge(station) >= settings.criticalMs) return true;
      if (unstableIds.has(station.id)) return false;
      // Defer another warning while this drop could complete a flapping sequence.
      return station.data.drops.length + 1 < settings.flappingDrops;
    }).map(station => [station]);
    for (const group of groups) {
      const minAge = Math.min(...group.map(outageAge));
      const pendingCritical = group.some(station => !station.data.outage.critical);
      if (minAge >= settings.criticalMs && pendingCritical) {
        reportOutage(group, at, 'critical', correlated, anchorsOnline);
      } else if (minAge >= settings.warningMs && group.some(station => !station.data.outage.warning)) {
        reportOutage(group, at, 'warning', correlated, anchorsOnline);
      } else if (!pendingCritical && group.every(station =>
        stationClock - station.data.outage.lastCriticalClock >= settings.offlineReminderMs)) {
        reportOutage(group, at, 'reminder', correlated, anchorsOnline);
      }
    }
  }

  function digest(at, ready) {
    const istDate = new Date(at + IST_OFFSET);
    const day = istDate.toISOString().slice(0, 10);
    if (digestDate === day || istDate.getUTCHours() * 60 + istDate.getUTCMinutes() < 540 + config.digestMinuteOffset) return;
    const included = [...stations.values()].filter(station => monitored(station.definition, at));
    const offline = ready ? included.filter(isOffline) : [];
    const online = ready ? included.filter(station => !isOffline(station) && station.data.lastPacketAt != null) : [];
    const faults = online.reduce((count, station) => count + healthCount(station, at), 0);
    const details = offline.map(station => `${station.definition.stationName} — ${duration(age(station))}${
      online.length && age(station) >= settings.criticalMs ? ', check SIM / power' : ''}`);
    const unknown = included.length - online.length - offline.length;
    if (emitAlert('digest', `digest:${day}`, at, '📋 Daily Health', [
      `${formatIst(at)} | Online: ${online.length}/${included.length} | Offline: ${offline.length} | Unconfirmed: ${unknown}`,
      `${details.length ? details.join(' · ') + ' | ' : ''}Active sensor and PLC faults: ${faults}`,
      ready ? 'Monitor running. Check the affected RTUs if any are offline.' : 'Monitor running. Broker disconnected or reconnect warmup in progress.',
    ])) {
      digestDate = day;
      changed();
    }
  }

  function sweep(at = now(), digestAt = at) {
    const ready = advance(at);
    if (ready) {
      const eligible = [...stations.values()].filter(station => monitored(station.definition, at));
      const unstableIds = new Set();
      for (const station of eligible) {
        if (isOffline(station)) observeOutage(station);
        const unstable = updateFlapping(station, at, false);
        if (unstable) unstableIds.add(station.id);
        if (!isOffline(station)) completeRecovery(station, at, unstable);
        if (station.data.lastPacketAt != null && !isOffline(station)) {
          reportPayload(station, at);
          reportField(station, at);
        }
      }
      reportOutages(eligible, unstableIds, at);
    }
    if (at >= bootAt + settings.startupWarmupMs && (ready || !connected)) digest(digestAt, ready);
  }

  function settleIncident(event, wasDelivered) {
    if (!Array.isArray(event.incidents)) return;
    for (const incident of event.incidents) {
      const station = stations.get(incident.stationId);
      if (!station) continue;
      const { data } = station;
      const match = data.outage?.id === incident.id ? data.outage : data.completed.find(completed => completed.id === incident.id);
      if (match) {
        if (wasDelivered) match.delivered = true;
        match.pendingIds = match.pendingIds?.filter(id => id !== event.id);
        if (!match.delivered && !match.pendingIds?.length) {
          data.completed = data.completed.filter(completed => completed !== match);
        }
        changed();
      }
    }
  }

  function snapshot() {
    return structuredClone({
      version: 1, siteName: config.siteName, stationClock, digestDate,
      ...(continuous && { runtime: { bootAt, clockAt, connected, readyAt: Number.isFinite(readyAt) ? readyAt : null } }),
      stations: Object.fromEntries([...stations].map(([id, station]) => [id, station.data])),
    });
  }

  return { setBroker, ingest, sweep, delivered: event => settleIncident(event, true),
    dropped: event => settleIncident(event, false), snapshot };
}
