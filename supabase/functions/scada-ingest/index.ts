import { createClient } from "npm:@supabase/supabase-js@2.45.0";
import mqtt from "npm:mqtt@5.10.4";
import type { Buffer } from "node:buffer";
import { DEFAULT_TOPICS, mapReadings, parsePayload, SENSORS } from "./telemetry.ts";
import type { ParsedMessage, Section, Sensor } from "./telemetry.ts";
import { createCollectorAlertCapture } from "../_shared/collector-alert-capture.js";
import alertConfig from "../_shared/alertConfig.json" with { type: "json" };

declare const EdgeRuntime: { waitUntil: (job: Promise<unknown>) => void };

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-key",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

type MqttConfig = {
  broker_url: string | null;
  client_id: string | null;
  intake_topic: string | null;
  wtp_topic: string | null;
  oht_topic: string | null;
  oht_topic_2: string | null;
  oht_topic_3: string | null;
  oht_topic_4: string | null;
};
// Section ordering for INTAKE → WTP → OHT1 → OHT2 → OHT3 → OHT4
function getSectionSortKey(section: Section, sensorId: string): number {
  if (section === "intake") return 0;
  if (section === "wtp") return 1;
  if (section === "oht") {
    const m = sensorId.match(/OHT(\d+)/i);
    return m ? 1 + parseInt(m[1], 10) : 99;
  }
  return 99;
}

function getDefaultSetpoints(sensor: Sensor): { high: number | null; low: number | null } {
  switch (sensor.instrumentType) {
    case 'pt': // Pressure: high at 80% of max, low at 10% of max
      return { high: sensor.max * 0.8, low: sensor.max * 0.1 };
    case 'lt': // Level: high at 90%, low at 15%
      return { high: sensor.max * 0.9, low: sensor.max * 0.15 };
    case 'flow': // Flow: high at 90% of max, low at 0 (no low alarm)
      return { high: sensor.max * 0.9, low: null };
    case 'ph': // pH: normal range 6.5-8.5
      return { high: 8.5, low: 6.5 };
    case 'turbidity': // Turbidity: high alarm only
      return { high: sensor.section === 'wtp' && (sensor.id.includes('TA-IN') || sensor.id.includes('RAW')) ? 50 : 5, low: null };
    case 'chlorine': // Chlorine: 0.2-1.0 mg/L safe range
      return { high: 1.0, low: 0.2 };
    case 'temperature': // Temperature: water treatment normal range
      return { high: 35, low: 5 };
    case 'combined_pt': // Combined pressure
      return { high: sensor.max * 0.8, low: sensor.max * 0.1 };
    default:
      return { high: null, low: null };
  }
}

function topicSetup(cfg: MqttConfig | null) {
  const topics = {
    INTAKE: Deno.env.get("MQTT_TOPIC_INTAKE") || cfg?.intake_topic || DEFAULT_TOPICS.INTAKE,
    WTP: Deno.env.get("MQTT_TOPIC_WTP") || cfg?.wtp_topic || DEFAULT_TOPICS.WTP,
    OHT1: Deno.env.get("MQTT_TOPIC_OHT1") || cfg?.oht_topic || DEFAULT_TOPICS.OHT1,
    OHT2: Deno.env.get("MQTT_TOPIC_OHT2") || cfg?.oht_topic_2 || DEFAULT_TOPICS.OHT2,
    OHT3: Deno.env.get("MQTT_TOPIC_OHT3") || cfg?.oht_topic_3 || DEFAULT_TOPICS.OHT3,
    OHT4: Deno.env.get("MQTT_TOPIC_OHT4") || cfg?.oht_topic_4 || DEFAULT_TOPICS.OHT4,
  };
  const topicToSection = new Map<string, { section: Section; subsection?: string }>([
    [topics.INTAKE, { section: "intake" }],
    [topics.WTP, { section: "wtp" }],
    [topics.OHT1, { section: "oht", subsection: "OHT-1" }],
    [topics.OHT2, { section: "oht", subsection: "OHT-2" }],
    [topics.OHT3, { section: "oht", subsection: "OHT-3" }],
    [topics.OHT4, { section: "oht", subsection: "OHT-4" }],
  ]);
  // Subscribe to the commissioned paths as well as configured legacy aliases.
  for (const [key, path] of Object.entries(DEFAULT_TOPICS)) {
    topicToSection.set(path, key === 'INTAKE' ? { section: 'intake' } : key === 'WTP'
      ? { section: 'wtp' } : { section: 'oht', subsection: `OHT-${key.slice(3)}` });
  }
  return { topics: [...new Set([...topicToSection.keys(), 'mohgaon/#'])].filter(Boolean), topicToSection };
}

function normalizeBrokerUrl(url: string | null | undefined): string {
  let raw = Deno.env.get("MQTT_BACKEND_URL") || url || "mqtt://mqtt.orbitengineerings.com:1883";
  if (raw.includes("mqtt.orbitengineerings.com") && /^wss?:/.test(raw)) {
    return "mqtt://mqtt.orbitengineerings.com:1883";
  }
  if (raw.includes("broker.hivemq.com")) {
    raw = "mqtt://mqtt.orbitengineerings.com:1883";
  }
  return raw;
}

async function collectSnapshot(
  cfg: MqttConfig | null, captureWindowMs: number,
  onMessage?: (message: ParsedMessage) => Promise<void>,
  onConnected?: () => Promise<void>,
  alerts?: ReturnType<typeof createCollectorAlertCapture>,
): Promise<ParsedMessage[]> {
  const brokerUrl = normalizeBrokerUrl(cfg?.broker_url);
  const { topics, topicToSection } = topicSetup(cfg);
  const messages: ParsedMessage[] = [];

  return await new Promise((resolve, reject) => {
    const client = mqtt.connect(brokerUrl, {
      clientId: `${cfg?.client_id || "mohgaon-backend"}-${crypto.randomUUID().slice(0, 8)}`,
      username: Deno.env.get("MQTT_USERNAME") || "",
      password: Deno.env.get("MQTT_PASSWORD") || "",
      protocolVersion: 4,
      clean: true,
      connectTimeout: 10_000,
      reconnectPeriod: onMessage ? 2000 : 0,
      keepalive: 15,
    });
    let settled = false;
    let writes = Promise.resolve();
    let writeError: Error | undefined;

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { client.end(true); } catch { /* ignore */ }
      writes.then(() => {
        if (writeError) reject(writeError);
        else if (err && messages.length === 0) reject(err);
        else resolve(messages);
      });
    };
    const timer = setTimeout(() => finish(), captureWindowMs);

    client.on("connect", () => {
      console.log(`Connected to MQTT broker at ${brokerUrl}, subscribing to: ${topics.join(", ")}`);
      client.subscribe(topics, { qos: 0 }, (err, granted) => {
        if (err) { finish(err); return; }
        if (!settled && alerts) {
          const observed = new Set();
          for (const { topic, qos } of granted ?? []) {
            const station = topicToSection.get(topic);
            if (qos === 0 && station) observed.add(station.subsection ?? station.section);
          }
          alerts.setReady(observed.size === Object.keys(DEFAULT_TOPICS).length);
        }
      });
      if (onConnected) writes = writes.then(onConnected).catch(err => { writeError = err; });
    });
    client.on("message", (topic: string, payload: Buffer, packet: { retain?: boolean }) => {
      // Retained packets have no trustworthy acquisition timestamp in these RTUs.
      if (settled || packet.retain) return;
      let mapped: Pick<ParsedMessage, 'section' | 'subsection'> | undefined = topicToSection.get(topic);
      if (!mapped) {
        const lower = topic.toLowerCase();
        for (const [t, sec] of topicToSection.entries()) {
          if (t.toLowerCase() === lower) { mapped = sec; break; }
        }
      }
      const payloadStr = payload.toString();
      if (!mapped) {
        const lower = topic.toLowerCase();
        if (lower.includes('oht-1') || lower.includes('oht1')) mapped = { section: 'oht', subsection: 'OHT-1' };
        else if (lower.includes('oht-2') || lower.includes('oht2')) mapped = { section: 'oht', subsection: 'OHT-2' };
        else if (lower.includes('oht-3') || lower.includes('oht3')) mapped = { section: 'oht', subsection: 'OHT-3' };
        else if (lower.includes('oht-4') || lower.includes('oht4')) mapped = { section: 'oht', subsection: 'OHT-4' };
        else if (lower.includes('intake')) mapped = { section: 'intake' };
        else if (lower.includes('wtp')) mapped = { section: 'wtp' };
        else if (payloadStr.includes('02500225110500009028')) mapped = { section: 'oht', subsection: 'OHT-1' };
        else if (payloadStr.includes('02500225110500007237')) mapped = { section: 'oht', subsection: 'OHT-2' };
        else if (payloadStr.includes('02500225110500009295')) mapped = { section: 'oht', subsection: 'OHT-3' };
        else if (payloadStr.includes('02500225110500007301')) mapped = { section: 'oht', subsection: 'OHT-4' };
        else mapped = { section: "unknown" as const };
      }
      const timestamp = new Date();
      try { alerts?.packet(topic, payload, mapped, timestamp.getTime()); } catch { /* alert capture is optional */ }
      const combined: ParsedMessage['payload'] = {};
      parsePayload(payloadStr).forEach(part => Object.assign(combined, part));
      if (Object.keys(combined).length > 0) {
        const message = { topic, payload: combined, timestamp, ...mapped };
        messages.push(message);
        if (onMessage) writes = writes.then(() => onMessage(message)).catch(err => { writeError = err; });
      }
    });
    client.on("error", (err: Error) => {
      console.error('MQTT transport:', err.message);
      if (!onMessage) finish(err);
    });
    const disconnected = () => { if (!settled) alerts?.setReady(false); };
    client.on("offline", disconnected);
    client.on("reconnect", disconnected);
    client.on("close", () => {
      disconnected();
      if (!onMessage && !settled && messages.length > 0) finish();
    });
  });
}

async function runCollector(supabase: ReturnType<typeof makeClient>, cfg: MqttConfig | null, runId: string) {
  let messages = 0, saved = 0;
  const alerts = Deno.env.get("ALERT_CRON_SECRET") ? createCollectorAlertCapture({
    config: alertConfig,
    log: console.warn,
    write: async ({ at, ready, frames, finish }: { at: number; ready: boolean; frames: unknown[]; finish: boolean }) => {
      const { data, error } = await supabase.rpc('scada_alert_capture', {
        p_owner: runId, p_at: at, p_ready: ready, p_frames: frames, p_finish: finish,
      }).abortSignal(AbortSignal.timeout(3000));
      if (error) throw error;
      return data === true;
    },
  }) : undefined;
  try {
    // Only insert missing definitions; preserve operator alarm configuration.
    const { error: configError } = await supabase.from('tag_config').upsert(SENSORS.map(s => ({
      tag_id:s.id,section:s.section,label:s.label,unit:s.unit,is_active:true,alarm_enabled:true,
    })), {onConflict:'section,tag_id',ignoreDuplicates:true});
    if (configError) throw configError;
    await collectSnapshot(cfg, 75000, async message => {
      const readings = mapReadings(message);
      if (!readings.length) return;
      let lastError;
      for (let attempt = 0; attempt < 3; attempt++) {
        const {data,error} = await supabase.rpc('ingest_telemetry',{readings});
        if (!error) { saved += Number(data || 0); lastError = undefined; break; }
        lastError = error;
        await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
      }
      if (lastError) throw lastError;
      messages++;
      const {error} = await supabase.from('telemetry_ingest_runs').update({
        status:'receiving',last_message_at:message.timestamp.toISOString(),message_count:messages,saved_count:saved,
      }).eq('id',runId);
      if (error) throw error;
    }, async () => {
      const {error} = await supabase.from('telemetry_ingest_runs').update({status:'connected',connected_at:new Date().toISOString()}).eq('id',runId);
      if (error) throw error;
    }, alerts);
    const {error} = await supabase.from('telemetry_ingest_runs').update({
      status:messages ? 'completed' : 'no_data',finished_at:new Date().toISOString(),message_count:messages,saved_count:saved,
    }).eq('id',runId);
    if (error) throw error;
  } catch (err) {
    alerts?.setReady(false);
    const message = err instanceof Error ? err.message : JSON.stringify(err);
    console.error('Collector failed:', message);
    await supabase.from('telemetry_ingest_runs').update({status:'failed',finished_at:new Date().toISOString(),error_message:message}).eq('id',runId);
  } finally {
    await alerts?.finish();
  }
}

// Keep the inferred client type consistent with the concrete instance used by the handler.
const makeClient = (url: string, key: string) => createClient(url, key);

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  const started = Date.now();
  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const supabase = makeClient(supabaseUrl, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;

  try {
    let mode: "snapshot" | "live" | "collect" = "snapshot";
    if (req.method === "POST") {
      try {
        const body = await req.json();
        if (body?.mode === "live") mode = "live";
        if (body?.mode === "collect") mode = "collect";
      } catch {
        // pg_cron sends an empty body; that is the normal persistent snapshot.
      }
    }

    const { data: cfgRow } = await supabase.from("gis_config").select("cron_secret").order("created_at", { ascending: false }).limit(1).maybeSingle();
    const apiKey = req.headers.get("apikey");
    const authHeader = req.headers.get("Authorization");
    const cronKey = req.headers.get("x-cron-key");
    const isCron = !!cronKey && cronKey === cfgRow?.cron_secret;
    const token = authHeader?.replace(/^Bearer\s+/i, '') || '';
    const {data: authData} = !isCron && token ? await supabase.auth.getUser(token) : {data:{user:null}};
    const isAuthorized = isCron || (mode === 'live' && !!authData.user);

    if (!isAuthorized) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    const { data: mqttCfg } = await supabase.from("mqtt_config").select("*").limit(1).maybeSingle();
    if (mode === 'collect') {
      const runId = crypto.randomUUID();
      const {error} = await supabase.from('telemetry_ingest_runs').insert({id:runId});
      if (error) throw error;
      // Respond before pg_net's deadline. The worker explicitly owns the job.
      EdgeRuntime.waitUntil(runCollector(supabase, mqttCfg as MqttConfig | null, runId));
      return new Response(JSON.stringify({accepted:true,run_id:runId}), {status:202,headers:{...corsHeaders,'Content-Type':'application/json'}});
    }
    if (mode === 'live') {
      const {data,error} = await supabase.from('telemetry_latest').select('*');
      if (error) throw error;
      const telemetry = Object.fromEntries((data || []).map(row => [row.tag_id,{
        value:row.value,timestamp:row.received_at,quality:row.quality,section:row.section,
      }]));
      return new Response(JSON.stringify({success:true,mode,saved_count:0,telemetry}), {headers:{...corsHeaders,'Content-Type':'application/json'}});
    }
    // Scheduled alarm/consumption processing reads the durable collector cache.
    // It never opens a second sampling window or writes a cached value as new history.
    const { data: latestRows, error: latestError } = await supabase.from('telemetry_latest')
      .select('*').eq('quality','good').gte('received_at',new Date(Date.now()-5*60*1000).toISOString());
    if (latestError) throw latestError;
    const byTag = new Map<string, {sensor:Sensor;value:number;topic:string;at:string;receivedAt:string}>();
    for (const row of latestRows || []) {
      const sensor = SENSORS.find(s => s.id === row.tag_id);
      if (sensor && row.value !== null) byTag.set(sensor.id,{
        sensor,value:row.value,topic:row.mqtt_topic,at:row.received_at,receivedAt:row.received_at,
      });
    }
    if (!byTag.size) return new Response(JSON.stringify({success:true,saved_count:0,message:'No recent telemetry'}),
      {headers:{...corsHeaders,'Content-Type':'application/json'}});

    const tagRows = Array.from(byTag.values()).map(({ sensor }) => ({
      section: sensor.section, tag_id: sensor.id, label: sensor.label, unit: sensor.unit,
      is_active: true, activated_at: new Date().toISOString(), alarm_enabled: true,
    }));
    const uniqueTagRows = Array.from(new Map(tagRows.map(r => [`${r.section}-${r.tag_id}`, r])).values());
    if (uniqueTagRows.length > 0) {
      // FIX 1a: ignoreDuplicates:true → safely inserts NEW tags without overwriting
      // user-configured alarm_enabled / setpoints on existing tags.
      await supabase.from("tag_config").upsert(uniqueTagRows, { onConflict: "section,tag_id", ignoreDuplicates: true });

      // FIX 1b: Separately patch label + unit so stale DB values (e.g. "METER" → "%")
      // are always corrected to match the current sensor definition, without touching
      // alarm_enabled, high_setpoint, low_setpoint, or other user-controlled columns.
      await Promise.all(uniqueTagRows.map(row =>
        supabase.from("tag_config")
          .update({ label: row.label, unit: row.unit })
          .eq("section", row.section)
          .eq("tag_id", row.tag_id)
      ));
    }

    const { data: configs, error: cfgErr } = await supabase
      .from("tag_config")
      .select("id,section,tag_id,high_setpoint,low_setpoint,alarm_enabled")
      .in("tag_id", uniqueTagRows.map(r => r.tag_id));
    if (cfgErr) throw new Error(`tag_config lookup failed: ${cfgErr.message}`);
    // Backend Alarm Detection & Debounce (bulk query)
    const alarmsToInsert: any[] = [];
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();

    // Single bulk query: fetch all recent alarms to deduplicate in-memory
    const { data: recentAlarms } = await supabase
      .from("alarms")
      .select("tag_id, alarm_type")
      .gte("created_at", tenMinutesAgo);
    const recentAlarmSet = new Set(
      (recentAlarms || []).map((a: any) => `${a.tag_id}-${a.alarm_type}`)
    );

    for (const entry of Array.from(byTag.values())) {
      const { sensor, value, topic, at } = entry;
      if (sensor.instrumentType === "pump" || sensor.instrumentType === "totalizer") continue;

      const cfg = configs?.find((c: any) => c.tag_id === sensor.id && c.section === sensor.section);
      const dbId = cfg?.id;
      const alarmEnabled = cfg ? cfg.alarm_enabled !== false : true;

      if (!alarmEnabled) continue;

      const defaults = getDefaultSetpoints(sensor);
      const highThreshold = cfg?.high_setpoint != null ? Number(cfg.high_setpoint) : (defaults.high ?? null);
      const lowThreshold = cfg?.low_setpoint != null ? Number(cfg.low_setpoint) : (defaults.low ?? null);

      let alarmType: "High" | "Low" | null = null;
      if (highThreshold !== null && value > highThreshold) {
        alarmType = "High";
      } else if (lowThreshold !== null && value < lowThreshold) {
        alarmType = "Low";
      }

      if (alarmType && !recentAlarmSet.has(`${sensor.id}-${alarmType}`)) {
        const thresholdVal = alarmType === "High" ? highThreshold : lowThreshold;
        alarmsToInsert.push({
          tag_id: sensor.id,
          tag_config_id: dbId || null,
          label: sensor.label,
          value,
          unit: sensor.unit,
          alarm_type: alarmType,
          message: `Alarm: ${sensor.label} ${alarmType} (${value.toFixed(2)} ${sensor.unit}) - Threshold: ${thresholdVal}`,
          section: sensor.section,
          source: "backend:5min",
          acknowledged: false,
          email_sent: false,
        });
      }
    }

    if (alarmsToInsert.length > 0) {
      const { error: alarmErr } = await supabase.from("alarms").insert(alarmsToInsert);
      if (alarmErr) console.error("Failed to insert backend alarms:", alarmErr.message);
    }

    const { error: rpcErr } = await supabase.rpc("refresh_consumption_from_historian", {
      _from: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      _to: new Date().toISOString(),
    });
    if (rpcErr) console.warn("Consumption refresh failed:", rpcErr.message);

    return new Response(JSON.stringify({
      success: true,
      mode,
      saved_count: 0,
      checked_tags: byTag.size,
      duration_ms: Date.now() - started,
    }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  } catch (err) {
    console.error("scada-ingest failed", err);
    return new Response(JSON.stringify({ success: false, error: err instanceof Error ? err.message : String(err), duration_ms: Date.now() - started }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
