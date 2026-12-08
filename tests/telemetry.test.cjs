const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {EventEmitter} = require('node:events');
const vm = require('node:vm');
const ts = require('typescript');

function load(file, stubs = {}, extra = {}) {
  const code = ts.transpileModule(fs.readFileSync(file,'utf8'), {
    compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.React},
  }).outputText;
  const exports = {};
  const context = vm.createContext({exports,require:name=>name in stubs ? stubs[name] : require(name),
    console,Date,Map,Set,Number,JSON,Promise,setTimeout,clearTimeout,...extra});
  vm.runInContext(code,context,{filename:file});
  return {exports,context};
}
const quality = load('src/lib/telemetryQuality.ts').exports;
const cloud = load('src/hooks/useCloudTelemetrySync.ts',{
  '@/lib/telemetryQuality':quality,'@/integrations/supabase/client':{},'@/contexts/ScadaContext':{},'@/lib/errorLogger':{},
}).exports;
const telemetry = load('supabase/functions/scada-ingest/telemetry.ts').exports;
const backend = load('supabase/functions/scada-ingest/index.ts',{
  './telemetry.ts':telemetry,
  '../_shared/collector-alert-capture.js':{},
  '../_shared/alertConfig.json':require('../config/alertConfig.json'),
  'npm:@supabase/supabase-js@2.45.0':{},'npm:mqtt@5.10.4':{},
},{Deno:{env:{get:()=>undefined},serve:()=>{}}}).context;
const {mapReadings,parsePayload,SENSORS} = telemetry;
const topicSetup = vm.runInContext('topicSetup',backend);
const map = (section,payload,subsection) => mapReadings({section,subsection,payload,topic:'test',timestamp:new Date()});
const tag={id:'WTP-LT-BW',value:40,min:0,max:100,unit:'%',instrumentType:'lt',status:'connected',lastDataTime:new Date('2026-09-19T12:00:00Z')};

test('collector continues scaled ingestion when the alert checkpoint RPC fails', async () => {
  const capture = await import('../supabase/functions/_shared/collector-alert-capture.js');
  let handler;
  let job;
  const readings = [];
  const captured = [];
  const db = {
    from(table) {
      return {
        select() { return this; }, order() { return this; }, limit() { return this; },
        async maybeSingle() { return {data:table === 'gis_config' ? {cron_secret:'collector-test'} : null}; },
        async insert() { return {error:null}; }, async upsert() { return {error:null}; },
        update() { return {eq:async () => ({error:null})}; },
      };
    },
    rpc(name, arg) {
      if (name === 'scada_alert_capture') {
        captured.push(...arg.p_frames);
        return {abortSignal:async () => ({error:new Error('checkpoint unavailable')})};
      }
      assert.equal(name, 'ingest_telemetry');
      readings.push(...arg.readings);
      return Promise.resolve({data:arg.readings.length,error:null});
    },
  };
  const mqtt = {default:{connect() {
    const client = new EventEmitter();
    client.end = () => {};
    client.subscribe = (topics, _options, added) => {
      added(null, topics.map(topic => ({topic,qos:0})));
      setImmediate(() => {
        client.emit('message','mohgaon/wtp',Buffer.from('{"BW_LT":10}'),{retain:true});
        client.emit('message','mohgaon/wtp',Buffer.from('{"BW_LT":100.9,"RAW_EFM_FLOW":71000}'),{retain:false});
      });
    };
    setImmediate(() => client.emit('connect'));
    return client;
  }}};
  load('supabase/functions/scada-ingest/index.ts',{
    './telemetry.ts':telemetry,
    '../_shared/collector-alert-capture.js':capture,
    '../_shared/alertConfig.json':{default:require('../config/alertConfig.json')},
    'npm:@supabase/supabase-js@2.45.0':{createClient:() => db},
    'npm:mqtt@5.10.4':mqtt,
  },{crypto,Request,Response,AbortSignal,
    console:{log() {},warn() {},error() {}},
    setTimeout:(callback,ms) => setTimeout(callback,ms === 75000 ? 30 : ms),
    EdgeRuntime:{waitUntil:promise => {job = promise;}},
    Deno:{env:{get:name => name === 'ALERT_CRON_SECRET' ? 'capture-enabled' : undefined},serve:value => {handler = value;}},
  });
  const response = await handler(new Request('https://example.test/scada-ingest',{
    method:'POST',headers:{'x-cron-key':'collector-test'},body:'{"mode":"collect"}',
  }));
  assert.equal(response.status,202);
  await job;
  assert.equal(readings.length,2);
  assert.equal(readings.find(row => row.tag_id === 'WTP-LT-BW').value,100);
  assert.equal(readings.find(row => row.tag_id === 'WTP-Flow-IN').value,71);
  assert.equal(captured.length,1);
  assert.equal(captured[0].readings['WTP-Flow-IN'].value,71);
});

test('all four OHTs expose exactly four commissioned instruments',()=>{
  for(let i=1;i<=4;i++)assert.equal(SENSORS.filter(s=>s.subsection===`OHT-${i}`).length,4);
  const readings=map('oht',{LT:'59.8292',PT:'10.0625',EFM_FLOW:'0',EFM_1_1:'-420.537',EFM_1_2:'1542.12',EFM_2_1:'0',EFM_2_2:'0',EFM_FLOW_2:'0'},'OHT-3');
  assert.equal(readings.length,4);
  assert.equal(readings.find(r=>r.tag_id==='OHT3-Flow-IN').value,0);
  assert.equal(readings.find(r=>r.tag_id==='OHT3-Totalizer').value,1542.12);
});
test('WTP saturation, m3/hr flow and zero survive mapping',()=>{
  const readings=map('wtp',{BW_LT:'100.886',RAW_EFM_FLOW:'0.0999606',CLR_EFM_FLOW:'0'});
  assert.equal(readings.find(r=>r.tag_id==='WTP-LT-BW').value,100);
  assert.equal(readings.find(r=>r.tag_id==='WTP-Flow-IN').value,0.0999606);
  assert.equal(readings.find(r=>r.tag_id==='WTP-Flow-OUT').quality,'good');
});
test('invalid values and PLC error flags become fault, never fake zero',()=>{
  const payload=Object.assign({},...parsePayload(JSON.stringify({params:{r_data:[{name:'BW_LT',value:'50',err:'1'},{name:'CWR_LT',value:'9999',err:'0'}]}})));
  for(const row of map('wtp',payload)){assert.equal(row.quality,'fault');assert.equal(row.value,null);}
  assert.equal(map('wtp',{}).length,0);
});
test('configured legacy topic does not remove commissioned intake path',()=>{
  assert.equal(topicSetup({intake_topic:'legacy/intake'}).topicToSection.get('mohgaon/intake').section,'intake');
});
test('cloud response cannot roll values or timestamps backwards',()=>{
  assert.equal(cloud.applyCloudReading(tag,{value:12,quality:'good',received_at:'2026-09-19T11:59:00Z'},Date.parse('2026-09-19T12:00:10Z')),tag);
});
test('missing and future timestamps do not invent freshness',()=>{
  for(const at of ['', 'invalid', '2026-09-20T12:00:00Z'])assert.equal(cloud.applyCloudReading(tag,{value:12,quality:'good',received_at:at},Date.parse('2026-09-19T12:00:10Z')),tag);
});
test('new same-valued packet advances receive time; duplicate packet does not',()=>{
  const now=Date.parse('2026-09-19T12:00:10Z');
  const row={value:40,quality:'good',received_at:'2026-09-19T12:00:09Z'};
  const next=cloud.applyCloudReading(tag,row,now);
  assert.equal(next.value,40);assert.equal(next.lastDataTime.toISOString(),row.received_at.replace('Z','.000Z'));
  assert.equal(cloud.applyCloudReading(next,row,now),next);
});
test('fault preserves last known display value but never says connected',()=>{
  const next=cloud.applyCloudReading(tag,{value:null,quality:'fault',received_at:'2026-09-19T12:00:09Z'},Date.parse('2026-09-19T12:00:10Z'));
  assert.equal(next.status,'fault');assert.equal(next.value,40);assert.equal(next.isActive,false);
});
test('shared status thresholds tolerate cellular delays and expire honestly',()=>{
  const connection=load('src/hooks/useTagConnection.ts',{'@/lib/telemetryQuality':quality}).exports.getTagConnection;
  const reading={...tag,value:0,lastDataTime:new Date(Date.now()-60000)};
  assert.equal(connection(reading),'inactive');
  assert.equal(connection({...reading,lastDataTime:new Date(Date.now()-6*60000)}),'stale');
  assert.equal(connection({...reading,lastDataTime:new Date(Date.now()-16*60000)}),'no-data');
});
test('stale cloud readings (>15m) never expose cached values as current',()=>{
  const now=Date.parse('2026-12-03T11:00:00Z');
  const staleRow={value:65.7265,quality:'good',received_at:'2026-11-15T18:26:19.572Z'};
  const baseTag={...tag,id:'INT-LT',value:0,status:'unknown',lastDataTime:undefined};
  const next=cloud.applyCloudReading(baseTag,staleRow,now);
  assert.equal(next.status,'disconnected');
  assert.equal(next.isActive,false);
  assert.equal(next.value,0);
  assert.equal(next.lastDataTime.toISOString(),'2026-11-15T18:26:19.572Z');
  assert.equal(quality.isTagOffline(next,now),true);
  assert.equal(quality.getLiveTagValue(next,0,now),0);
});
test('live values expire automatically once telemetry crosses offline window',()=>{
  const now=Date.parse('2026-12-03T11:00:00Z');
  const freshTag={...tag,value:73.3,status:'connected',lastDataTime:new Date(now-2*60*1000)};
  assert.equal(quality.isTagOffline(freshTag,now),false);
  assert.equal(quality.getLiveTagValue(freshTag,0,now),73.3);
  const expiredTag={...freshTag,lastDataTime:new Date(now-16*60*1000)};
  assert.equal(quality.isTagOffline(expiredTag,now),true);
  assert.equal(quality.getLiveTagValue(expiredTag,0,now),0);
});
