import { decodeTelemetry } from './mqtt-telemetry.js';

const MAX_PENDING = 240;
const MAX_BYTES = 64 * 1024;

export function createCollectorAlertCapture({ config, write, log, now = Date.now }) {
  const stations = new Map(Object.entries(config.stations).map(([stationId, station]) => [
    station.subsection ?? station.section, { ...station, stationId },
  ]));
  const pending = [];
  let ready = false;
  let sending;
  let logged = false;

  async function flush(finish = false) {
    if (sending) {
      if (!finish) return;
      await sending;
    }
    const at = now();
    const observations = pending.slice();
    const subscriptionReady = ready;
    sending = Promise.resolve().then(async () => {
      const frames = observations.map(({ station, topic, bytes, receivedAt }) =>
        decodeTelemetry(station, topic, bytes, { at: receivedAt })).filter(Boolean);
      if (await write({ at, ready: subscriptionReady, frames, finish })) {
        const last = pending.indexOf(observations.at(-1));
        if (last >= 0) pending.splice(0, last + 1);
      }
    }).catch(() => {
      if (!logged) log('Could not checkpoint alert observations. SCADA telemetry collection continues.');
      logged = true;
    });
    try {
      await sending;
    } finally {
      sending = undefined;
    }
  }

  const timer = setInterval(() => void flush(), 12_000);
  return {
    setReady(value) {
      if (value === ready) return;
      ready = value;
      void flush();
    },
    // This is a bounded, in-memory tap. Map readings off the primary SCADA path.
    packet(topic, bytes, mapped, receivedAt) {
      const station = stations.get(mapped.subsection ?? mapped.section);
      if (!ready || !station) return;
      pending.push({ station, topic, bytes: bytes.subarray(0, MAX_BYTES + 1), receivedAt });
      if (pending.length > MAX_PENDING) pending.shift();
    },
    async finish() {
      clearInterval(timer);
      await flush(true);
    },
  };
}
