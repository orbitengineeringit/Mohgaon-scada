// Engineering conversion and tag mapping used by the SCADA collector and health monitor.

export type Section = "intake" | "wtp" | "oht";
export type Sensor = {
  id: string;
  mqttKey: string;
  label: string;
  unit: string;
  min: number;
  max: number;
  section: Section;
  subsection?: string;
  instrumentType: "pt" | "lt" | "flow" | "totalizer" | "kw" | "ph" | "turbidity" | "chlorine" | "pump" | "combined_pt" | "fcv" | "temperature";
};

export type ParsedMessage = {
  topic: string;
  payload: Record<string, unknown>;
  section: Section | "unknown";
  subsection?: string;
  timestamp: Date;
};

export function normalizeSensorValue(sensor: Sensor, value: number, onRejected?: (value: number) => void): number | null {
  if (!Number.isFinite(value)) return null;

  // Clean up floating point near-zero noise (e.g. -2.8e-17, 1.49e-5) from PLC Modbus
  if (Math.abs(value) < 1e-4) {
    value = 0;
  }

  // If flow transmitter publishes Litres/hr (e.g., ~71000 L/hr, ~61622 L/hr), convert to m³/hr (~71.0 m³/hr)
  if ((sensor.instrumentType === "flow" || sensor.id.includes("Flow")) && value > 1000 && value <= 200000) {
    value = value / 1000;
  }
  if (value >= sensor.min && value <= sensor.max) return value;

  const isPercentagePosition = sensor.unit === "%" &&
    (sensor.instrumentType === "lt" || sensor.instrumentType === "fcv");
  if (isPercentagePosition && value >= sensor.min - 2 && value <= sensor.max + 2) {
    return Math.min(sensor.max, Math.max(sensor.min, value));
  }

  onRejected?.(value);
  return null;
}

export const DEFAULT_TOPICS = {
  INTAKE: "mohgaon/intake",
  WTP: "mohgaon/wtp",
  OHT1: "mohgaon/oht-1",
  OHT2: "mohgaon/oht-2",
  OHT3: "mohgaon/oht-3",
  OHT4: "mohgaon/oht-4",
};

const ohtSensors = (n: number): Sensor[] => {
  const prefix = `OHT${n}`;
  const subsection = `OHT-${n}`;
  return [
    { id: `${prefix}-PT`, mqttKey: "PT", label: "Pressure (PT)", unit: "Bar", min: 0, max: 16, section: "oht", subsection, instrumentType: "pt" },
    { id: `${prefix}-LT`, mqttKey: "LT", label: "Level (LT)", unit: "%", min: 0, max: 100, section: "oht", subsection, instrumentType: "lt" },
    { id: `${prefix}-Flow-IN`, mqttKey: "EFM_FLOW", label: "Flow Meter (Inlet)", unit: "m³/hr", min: 0, max: 150, section: "oht", subsection, instrumentType: "flow" },
    { id: `${prefix}-Totalizer`, mqttKey: "EFM_1_2", label: "Totalizer", unit: "m³", min: -999999, max: 999999, section: "oht", subsection, instrumentType: "totalizer" },
  ];
};

export const SENSORS: Sensor[] = [
  // === INTAKE sensors (logged first) — Mohgaon plant: RTU Device ID: 02500225110500008735 ===
  // mqttKey values match exact PLC r_data tag names from mohgaon/intake topic
  { id: "INT-PT1", mqttKey: "PT_1", label: "Pressure 1 (PT)", unit: "Bar", min: 0, max: 10, section: "intake", instrumentType: "pt" },
  { id: "INT-PT2", mqttKey: "PT_2", label: "Pressure 2 (PT)", unit: "Bar", min: 0, max: 10, section: "intake", instrumentType: "pt" },
  { id: "INT-CombinedPT", mqttKey: "PT_3", label: "Main Header Pressure", unit: "Bar", min: 0, max: 10, section: "intake", instrumentType: "combined_pt" },
  { id: "INT-LT", mqttKey: "RLT", label: "Level (LT)", unit: "%", min: 0, max: 100, section: "intake", instrumentType: "lt" },
  { id: "INT-Flow", mqttKey: "EFM_FLOW", label: "Flow Meter", unit: "m³/hr", min: 0, max: 200, section: "intake", instrumentType: "flow" },
  { id: "INT-Totalizer", mqttKey: "EFM", label: "Totalizer", unit: "m³", min: 0, max: 999999, section: "intake", instrumentType: "totalizer" },
  { id: "INT-Pump1", mqttKey: "", label: "VT Pump 1", unit: "", min: 0, max: 1, section: "intake", instrumentType: "pump" },
  { id: "INT-Pump2", mqttKey: "", label: "VT Pump 2", unit: "", min: 0, max: 1, section: "intake", instrumentType: "pump" },
  // === WTP sensors (logged second) — Mohgaon plant: 2 HT Pumps, RTU Device ID: 02500225110500007666 ===
  // mqttKey values match exact PLC r_data tag names from mohgaon/wtp topic
  { id: "WTP-LT-BW", mqttKey: "BW_LT", label: "Backwash Level", unit: "%", min: 0, max: 100, section: "wtp", instrumentType: "lt" },
  { id: "WTP-LT-CW", mqttKey: "CWR_LT", label: "Clear Water Level", unit: "%", min: 0, max: 100, section: "wtp", instrumentType: "lt" },
  // HT Pump pressures: PT_1=Pump1, PT_2=Pump2 (NOT VT pumps)
  { id: "WTP-PT1", mqttKey: "PT_1", label: "HT Pump 1 Pressure", unit: "Bar", min: 0, max: 10, section: "wtp", instrumentType: "pt" },
  { id: "WTP-PT2", mqttKey: "PT_2", label: "HT Pump 2 Pressure", unit: "Bar", min: 0, max: 10, section: "wtp", instrumentType: "pt" },
  // Combined Header Pressure — PLC tag PT_3 (direct field reading, NOT a VT pump)
  { id: "WTP-HeaderPT", mqttKey: "PT_3", label: "Combined Header Pressure", unit: "Bar", min: 0, max: 10, section: "wtp", instrumentType: "combined_pt" },
  // Inlet flow/totalizer: RAW_EFM_FLOW = Inlet Flow Meter, RAW_EFM = Inlet Totalizer
  { id: "WTP-Flow-IN", mqttKey: "RAW_EFM_FLOW", label: "Inlet Flow Meter", unit: "m³/hr", min: 0, max: 200, section: "wtp", instrumentType: "flow" },
  { id: "WTP-Totalizer-IN", mqttKey: "RAW_EFM", label: "Inlet Totalizer", unit: "m³", min: 0, max: 999999, section: "wtp", instrumentType: "totalizer" },
  // Outlet flow/totalizer: CLR_EFM_FLOW = Outlet Flow Meter, CLR_EFM = Outlet Totalizer
  { id: "WTP-Flow-OUT", mqttKey: "CLR_EFM_FLOW", label: "Outlet Flow Meter", unit: "m³/hr", min: 0, max: 200, section: "wtp", instrumentType: "flow" },
  { id: "WTP-Totalizer-OUT", mqttKey: "CLR_EFM", label: "Outlet Totalizer", unit: "m³", min: 0, max: 999999, section: "wtp", instrumentType: "totalizer" },
  // Inlet analyzers: RW_PH = Inlet pH, RW_TB = Inlet Turbidity
  { id: "WTP-PH-IN", mqttKey: "RW_PH", label: "Inlet pH", unit: "pH", min: 0, max: 14, section: "wtp", instrumentType: "ph" },
  { id: "WTP-TA-IN", mqttKey: "RW_TB", label: "Inlet Turbidity", unit: "NTU", min: 0, max: 100, section: "wtp", instrumentType: "turbidity" },
  // Outlet analyzers: CWR_TB = Outlet Turbidity
  { id: "WTP-PH", mqttKey: "CWR_PH", label: "Outlet pH", unit: "pH", min: 0, max: 14, section: "wtp", instrumentType: "ph" },
  { id: "WTP-CL", mqttKey: "CWR_CL", label: "Outlet Chlorine", unit: "PPM", min: 0, max: 20, section: "wtp", instrumentType: "chlorine" },
  { id: "WTP-TA", mqttKey: "CWR_TB", label: "Outlet Turbidity", unit: "NTU", min: 0, max: 100, section: "wtp", instrumentType: "turbidity" },
  // Temperature — CWR_TEM = Outlet Temperature
  { id: "WTP-TEM", mqttKey: "CWR_TEM", label: "Outlet Temperature", unit: "°C", min: 0, max: 60, section: "wtp", instrumentType: "temperature" },
  { id: "WTP-Pump1", mqttKey: "", label: "HT Pump 1", unit: "", min: 0, max: 1, section: "wtp", instrumentType: "pump" },
  { id: "WTP-Pump2", mqttKey: "", label: "HT Pump 2", unit: "", min: 0, max: 1, section: "wtp", instrumentType: "pump" },
  // === OHT sensors (logged last, OHT1 → OHT2 → OHT3 → OHT4) ===
  ...ohtSensors(1), ...ohtSensors(2), ...ohtSensors(3), ...ohtSensors(4),
];

const PT_TO_PUMP: Record<string, string> = {
  "INT-PT1": "INT-Pump1", "INT-PT2": "INT-Pump2",
  "WTP-PT1": "WTP-Pump1", "WTP-PT2": "WTP-Pump2",
};

// MQTT key aliases: maps legacy/alternative key names to canonical PLC tags
// Primary keys are the real RTU-published tag names; aliases are for backward compat
const MQTT_KEY_ALIASES: Record<string, string[]> = {
  // Intake tags — canonical: PT_1, PT_2, PT_3, RLT, EFM, EFM_FLOW
  "RLT": ["RLT", "INTAKE_LT", "LEVEL", "Level"],
  "EFM": ["EFM", "INTAKE_TOT", "TOTALIZER", "INT_TOT"],
  // WTP levels
  "BW_LT": ["BW_LEVEL", "BW_LT"],
  "CWR_LT": ["CWR_LEVEL", "CWR_LT"],
  // Pressures — canonical RTU tags: PT_1, PT_2, PT_3
  "PT_1": ["PT_1", "CWR_PT1", "PT_01", "INTAKE_PT1"],
  "PT_2": ["PT_2", "CWR_PT2", "PT_02", "INTAKE_PT2"],
  "PT_3": ["PT_3", "PT_03", "INTAKE_PT3", "PT_COM"],
  // Inlet flow/totalizer — canonical: RAW_EFM_FLOW, RAW_EFM
  "RAW_EFM_FLOW": ["RAW_EFM_FLOW", "FLOWMETER", "FLOW", "FLOW_IN"],
  "RAW_EFM": ["RAW_EFM", "TOTALIZER", "TOTALIZER_IN"],
  // Outlet flow/totalizer — canonical: CLR_EFM_FLOW, CLR_EFM
  "CLR_EFM_FLOW": ["CLR_EFM_FLOW", "CWR_FLOW", "FLOW_OUT"],
  "CLR_EFM": ["CLR_EFM", "CWR_TOT", "TOTALIZER_OUT"],
  // Inlet analyzers — canonical: RW_PH, RW_TB
  "RW_PH": ["RW_PH", "RAW_PH"],
  "RW_TB": ["RW_TB", "RAW_TR", "RW_TR"],
  // Outlet analyzers — canonical: CWR_PH, CWR_CL, CWR_TB, CWR_TEM
  "CWR_PH": ["CWR_PH", "PH", "CW_PH"],
  "CWR_CL": ["CWR_CL", "CL"],
  "CWR_TB": ["CWR_TB", "CWR_TR", "TR", "CW_TR"],
  "CWR_TEM": ["CWR_TEM"],
  // OHT keys with canonical PLC tag names and aliases
  "PT": ["PT", "PT_01", "OHT_PT"],
  "LT": ["LT", "LEVEL", "Level", "OHT_LT"],
  "EFM_FLOW": ["EFM_FLOW", "FLOW", "Flow", "FLOW_IN", "OHT_FLOW"],
  "EFM_1_2": ["EFM_1_2", "TOTALIZER", "OHT_TOT"],
  "PT_01": ["PT_01", "PT"],
  "LEVEL": ["LEVEL", "Level", "LT"],
  "FLOW": ["FLOW", "Flow", "FLOW_IN"],
};

/** Check if an MQTT key matches a sensor's expected key, including aliases */
function mqttKeyMatches(sensorMqttKey: string, incomingKey: string): boolean {
  if (!sensorMqttKey) return false;
  // Exact match (case-insensitive)
  if (sensorMqttKey.toUpperCase() === incomingKey.toUpperCase()) return true;
  // Check aliases
  const aliases = MQTT_KEY_ALIASES[sensorMqttKey];
  if (aliases) {
    return aliases.some(a => a.toUpperCase() === incomingKey.toUpperCase());
  }
  return false;
}

export function getSensorForKey(section: ParsedMessage["section"], subsection: string | undefined, key: string): Sensor | undefined {
  return SENSORS.find(sensor => sensor.section === section &&
    (!sensor.subsection || sensor.subsection === subsection) && mqttKeyMatches(sensor.mqttKey, key));
}

export function parsePayload(payload: string): unknown[] {
  const results: unknown[] = [];
  try {
    const body: unknown = JSON.parse(payload);
    if (typeof body === "object" && body !== null && !Array.isArray(body)) {
      const parsed = body as Record<string, unknown>;
      // Handle params.r_data or direct r_data array
      const rData = (parsed.params as { r_data?: unknown } | null | undefined)?.r_data || parsed.r_data;
      if (Array.isArray(rData)) {
        rData.forEach((entry: unknown) => {
          if (entry && typeof entry === "object") {
            const item = entry as Record<string, unknown>;
            // PLC/RTU explicitly reports sensor quality in `err`. Never turn a
            // known bad instrument reading into live or historical data.
            const keyName = item.name ?? item.tag ?? item.key;
            const val = item.value ?? item.val;
            if (keyName !== undefined && val !== undefined) {
              results.push({ [String(keyName)]: item.err !== undefined && String(item.err) !== '0' ? NaN : val });
            }
          }
        });
        if (results.length > 0) return results;
      }

      // Handle legacy single TAG / VALUE pair format
      const keys = Object.keys(parsed);
      const tagKey = keys.find(k => k.toUpperCase() === "TAG");
      const valKey = keys.find(k => k.toUpperCase() === "VALUE");
      if (tagKey && valKey && keys.length <= 3) {
        results.push({ [String(parsed[tagKey])]: parsed[valKey] });
        return results;
      }

      // Handle direct key-value object map
      Object.entries(parsed).forEach(([key, value]) => {
        if (key === "params" || key === "r_data") return;
        results.push({
          [key]: typeof value === "object" && value !== null && "value" in value ? value.value : value
        });
      });
    } else if (Array.isArray(body)) {
      body.forEach((entry: unknown) => {
        if (entry && typeof entry === "object") {
          const item = entry as Record<string, unknown>;
          const keyName = item.name ?? item.tag ?? item.key;
          const val = item.value ?? item.val;
          if (keyName !== undefined && val !== undefined) {
            results.push({ [String(keyName)]: item.err !== undefined && String(item.err) !== '0' ? NaN : val });
          } else {
            results.push(item);
          }
        } else {
          results.push(entry);
        }
      });
    }
  } catch {
    const matches = payload.match(/\{[^}]+\}/g);
    matches?.forEach(match => {
      try {
        results.push(JSON.parse(match));
      } catch {
        /* ignore */
      }
    });
  }
  return results;
}

export function mapReadings(msg: ParsedMessage, {
  onRejected,
  pressureMinimum,
}: { onRejected?: (tagId: string, value: number) => void; pressureMinimum?: (tagId: string) => number | undefined } = {}) {
  if (msg.section === 'unknown') return [];
  const sensors = SENSORS.filter(s => s.section === msg.section && (!s.subsection || s.subsection === msg.subsection) && s.mqttKey);
  const rows = new Map<string, {tag_id: string; section: Section; value: number | null; quality: string; received_at: string; mqtt_topic: string}>();

  // For OHT payloads, resolve active flow tag between EFM_FLOW and EFM_FLOW_2
  const currentPayload = { ...msg.payload };
  if (msg.section === 'oht') {
    const efmFlowNum = Number(currentPayload.EFM_FLOW);
    const efmFlow2Num = Number(currentPayload.EFM_FLOW_2);
    if (!isNaN(efmFlow2Num)) {
      if (efmFlow2Num > 0) {
        if (isNaN(efmFlowNum) || efmFlowNum <= 0.05 || efmFlowNum > 1000 || efmFlowNum < 0) {
          currentPayload.EFM_FLOW = efmFlow2Num > 100 ? efmFlow2Num / 1000 : efmFlow2Num;
        }
      } else if (efmFlow2Num === 0 && (isNaN(efmFlowNum) || efmFlowNum < 0 || efmFlowNum > 1000 || Math.abs(efmFlowNum) < 1e-4)) {
        currentPayload.EFM_FLOW = 0;
      }
    }
    // Delete auxiliary channel registers so they don't overwrite primary instruments
    delete currentPayload.EFM_FLOW_2;
    delete currentPayload.EFM_2_1;
    delete currentPayload.EFM_2_2;
    delete currentPayload.EFM_1_1;
  }

  for (const [key, raw] of Object.entries(currentPayload)) {
    const sensor = sensors.find(s => mqttKeyMatches(s.mqttKey, key));
    if (!sensor) continue;
    const value = raw === '' || raw === null || typeof raw === 'boolean' ? NaN : Number(raw);
    const min = sensor.instrumentType === 'pt' || sensor.instrumentType === 'combined_pt' ? pressureMinimum?.(sensor.id) : undefined;
    const range = min === undefined ? sensor : { ...sensor, min };
    const normalized = normalizeSensorValue(range, value, onRejected && (rejected => onRejected(sensor.id, rejected)));
    rows.set(sensor.id, {tag_id:sensor.id, section:sensor.section, value:normalized,
      quality:normalized === null ? 'fault' : 'good', received_at:msg.timestamp.toISOString(), mqtt_topic:msg.topic});
    const pump = PT_TO_PUMP[sensor.id];
    if (pump) rows.set(pump, {tag_id:pump,section:sensor.section,value:normalized === null ? null : normalized > 1.5 ? 1 : 0,
      quality:normalized === null ? 'fault' : 'good',received_at:msg.timestamp.toISOString(),mqtt_topic:msg.topic});
  }
  return [...rows.values()];
}
