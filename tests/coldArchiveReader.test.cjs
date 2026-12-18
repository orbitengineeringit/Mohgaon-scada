const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const zlib = require('node:zlib');
const ts = require('typescript');

function loadColdArchiveReader(supabaseStub) {
  const code = ts.transpileModule(fs.readFileSync('src/lib/coldArchiveReader.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  const context = vm.createContext({
    exports,
    require: (name) => {
      if (name === '@/integrations/supabase/client') return { supabase: supabaseStub };
      if (name === '@/lib/errorLogger') return { logError: () => {} };
      return require(name);
    },
    console,
    Date,
    Map,
    Set,
    Array,
    Math,
    Number,
    String,
    JSON,
    Promise,
    TextDecoder,
    TextEncoder,
    DecompressionStream: globalThis.DecompressionStream,
    Blob: globalThis.Blob,
    Response: globalThis.Response,
    fetch: globalThis.fetch,
    AbortSignal: globalThis.AbortSignal,
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(code, context, { filename: 'src/lib/coldArchiveReader.ts' });
  return exports;
}

test('parseCsvLine: handles quoted fields and escaped quotes', () => {
  const reader = loadColdArchiveReader({});
  assert.deepEqual(
    Array.from(reader.parseCsvLine('RawLog,2026-09-01T00:00:00Z,wtp,"WTP-PH",7.2,,,,,,,,2026-09-01T00:00:02Z,backend:5min')),
    ['RawLog', '2026-09-01T00:00:00Z', 'wtp', 'WTP-PH', '7.2', '', '', '', '', '', '', '', '2026-09-01T00:00:02Z', 'backend:5min']
  );
  assert.deepEqual(
    Array.from(reader.parseCsvLine('"a,b","c""d",123')),
    ['a,b', 'c"d', '123']
  );
});

test('parseArchiveCsvText: extracts RawLog and Aggregate rows cleanly', async () => {
  const reader = loadColdArchiveReader({});
  const csv = [
    'Type,Timestamp/Date,Section,Tag/Pump ID,Value,Min,Max,Avg,Samples,Runtime(s),Starts,Consumption,ReceivedAt,Source',
    'RawLog,2026-09-15T10:00:00Z,intake,INT-PT1,2.45,,,,,,,,2026-09-15T10:00:04Z,backend:5min',
    'RawLog,2026-09-15T10:05:00Z,oht,OHT1-LT,78.5,,,,,,,,2026-09-15T10:05:04Z,backend:5min',
    'Aggregate,2026-09-15T10:00:00Z,intake,INT-PT1,,2.40,2.50,2.45,12,,,,,',
  ].join('\n');

  const parsed = await reader.parseArchiveCsvText(csv, 'archives/mohgaon_scada_2026-09.csv.gz', '2026-09');
  assert.equal(parsed.rawLogs.length, 2);
  assert.equal(parsed.rawLogs[0].tag_id, 'INT-PT1');
  assert.equal(parsed.rawLogs[0].value, 2.45);
  assert.equal(parsed.rawLogs[1].tag_id, 'OHT1-LT');
  assert.equal(parsed.aggregates.length, 1);
  assert.equal(parsed.aggregates[0].avg_value, 2.45);
});

test('loadColdArchiveRawLogs: decompresses gzip payload via DecompressionStream and filters by date/section/tag', async () => {
  const csv = [
    'Type,Timestamp/Date,Section,Tag/Pump ID,Value,Min,Max,Avg,Samples,Runtime(s),Starts,Consumption,ReceivedAt,Source',
    'RawLog,2026-09-15T10:00:00Z,intake,INT-PT1,2.45,,,,,,,,2026-09-15T10:00:04Z,backend:5min',
    'RawLog,2026-09-15T10:05:00Z,oht,OHT1-LT,78.5,,,,,,,,2026-09-15T10:05:04Z,backend:5min',
    'RawLog,2026-09-15T10:05:00Z,oht,OHT2-LT,61.0,,,,,,,,2026-09-15T10:05:04Z,backend:5min',
    'RawLog,2026-09-15T10:05:00Z,oht,OHT1-FCV,10.0,,,,,,,,2026-09-15T10:05:04Z,backend:5min',
  ].join('\n');
  const gzBytes = zlib.gzipSync(Buffer.from(csv, 'utf8'));

  const mockSupabase = {
    from: () => ({
      select: () => ({
        eq: () => ({
          lt: () => ({
            gt: () => ({
              not: () => ({
                order: async () => ({
                  data: [
                    {
                      id: 'exp-1',
                      period_start: '2026-09-01T00:00:00Z',
                      period_end: '2026-10-01T00:00:00Z',
                      file_path: 'archives/mohgaon_scada_2026-09.csv.gz',
                      compression: 'gzip',
                      export_type: 'raw_monthly',
                      month_key: '2026-09',
                    },
                  ],
                  error: null,
                }),
              }),
            }),
          }),
        }),
      }),
    }),
    functions: {
      invoke: async () => ({ data: { downloadUrl: 'https://example.test/archive.csv.gz' }, error: null }),
    },
  };

  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(gzBytes, { status: 200 });

  try {
    const reader = loadColdArchiveReader(mockSupabase);
    const res = await reader.loadColdArchiveRawLogs({
      startIso: '2026-09-15T00:00:00Z',
      endIso: '2026-09-15T23:59:59Z',
      sectionFilters: ['oht'],
      ohtPrefixes: ['OHT1-'],
      excludeTagIds: new Set(['OHT1-FCV']),
      only5MinOrNullSource: true,
    });

    assert.equal(res.archivesUsed.length, 1);
    assert.equal(res.rows.length, 1);
    assert.equal(res.rows[0].tag_id, 'OHT1-LT');
    assert.equal(res.rows[0].value, 78.5);
  } finally {
    globalThis.fetch = origFetch;
  }
});
