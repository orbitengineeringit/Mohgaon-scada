import { supabase } from '@/integrations/supabase/client';
import { logError } from '@/lib/errorLogger';

export interface DataExportRecord {
  id: string;
  period_start: string;
  period_end: string;
  file_path: string | null;
  record_count: number | null;
  export_type: string;
  compression: string;
  compressed_bytes: number | null;
  raw_bytes: number | null;
  month_key: string | null;
  status: string | null;
  verified_at: string | null;
  email_sent: boolean | null;
  downloaded: boolean | null;
  cleanup_done: boolean | null;
  created_at: string;
}

export interface ColdArchiveRawRow {
  id: string;
  tag_id: string;
  section: string;
  value: number;
  timestamp: string;
  received_at: string | null;
  source: string | null;
}

export interface ColdArchiveAggregateRow {
  tag_id: string;
  section: string;
  bucket_start: string;
  min_value: number;
  max_value: number;
  avg_value: number;
  sample_count: number;
}

export interface ParsedColdArchive {
  filePath: string;
  monthKey: string | null;
  rawLogs: ColdArchiveRawRow[];
  aggregates: ColdArchiveAggregateRow[];
}

export interface ColdArchiveQueryOptions {
  startIso: string;
  endIso: string;
  sectionFilters?: ('intake' | 'oht' | 'wtp')[];
  ohtPrefixes?: string[];
  tagId?: string;
  excludeTagIds?: Set<string>;
  only5MinOrNullSource?: boolean;
  abortSignal?: AbortSignal;
}

const parsedArchiveCache = new Map<string, ParsedColdArchive>();
const inFlightArchiveCache = new Map<string, Promise<ParsedColdArchive>>();

type WindowWithScheduler = Window & {
  scheduler?: {
    yield?: () => Promise<void>;
  };
};

async function yieldToMain(): Promise<void> {
  if (typeof window !== 'undefined') {
    const win = window as WindowWithScheduler;
    if (typeof win.scheduler?.yield === 'function') {
      await win.scheduler.yield();
      return;
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function buildAbortSignal(userSignal?: AbortSignal, timeoutMs = 60_000): AbortSignal | undefined {
  if (typeof AbortSignal === 'undefined') return userSignal;
  const hasTimeout = typeof AbortSignal.timeout === 'function';
  const hasAny = typeof AbortSignal.any === 'function';
  if (userSignal && hasTimeout && hasAny) {
    return AbortSignal.any([userSignal, AbortSignal.timeout(timeoutMs)]);
  }
  if (userSignal) return userSignal;
  if (hasTimeout) return AbortSignal.timeout(timeoutMs);
  return undefined;
}

/** Parse one CSV line supporting RFC-4180 quoted fields and escaped quotes. */
export function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let cur = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

export async function getArchiveDownloadUrl(filePath: string): Promise<string | null> {
  try {
    const { data, error } = await supabase.functions.invoke('export-historian-data', {
      body: { action: 'get_download_url', filePath },
    });
    if (!error && data?.downloadUrl) {
      return data.downloadUrl as string;
    }
  } catch (err) {
    logError('coldArchive.getArchiveDownloadUrl.invoke', err);
  }

  // Fallback to direct Storage signed URL via authenticated storage SELECT policy
  const { data: signedData, error: signedErr } = await supabase.storage
    .from('data-exports')
    .createSignedUrl(filePath, 3600);
  if (signedErr) {
    logError('coldArchive.getArchiveDownloadUrl.storage', signedErr);
    return null;
  }
  return signedData?.signedUrl ?? null;
}

export async function fetchAndDecompressArchiveText(
  url: string,
  compression: string = 'gzip',
  abortSignal?: AbortSignal
): Promise<string> {
  const signal = buildAbortSignal(abortSignal, 60_000);
  const resp = await fetch(url, { signal });
  if (!resp.ok) {
    throw new Error(`Archive download failed (HTTP ${resp.status})`);
  }

  const shouldDecompress = compression === 'gzip' || url.toLowerCase().includes('.csv.gz');
  if (!shouldDecompress) {
    return await resp.text();
  }

  if (typeof DecompressionStream !== 'undefined' && resp.body) {
    const decompressedStream = resp.body.pipeThrough(new DecompressionStream('gzip'));
    const reader = decompressedStream.getReader();
    const decoder = new TextDecoder('utf-8');
    const chunks: string[] = [];

    while (true) {
      if (abortSignal?.aborted) {
        await reader.cancel();
        throw new Error('Archive read aborted');
      }
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(decoder.decode(value, { stream: true }));
      }
    }
    chunks.push(decoder.decode());
    return chunks.join('');
  }

  throw new Error('Browser does not support DecompressionStream("gzip")');
}

export async function parseArchiveCsvText(
  csvText: string,
  filePath: string,
  monthKey: string | null = null,
  abortSignal?: AbortSignal
): Promise<ParsedColdArchive> {
  const rawLogs: ColdArchiveRawRow[] = [];
  const aggregates: ColdArchiveAggregateRow[] = [];

  const len = csvText.length;
  let pos = 0;
  let lineNum = 0;
  let deadline = typeof performance !== 'undefined' ? performance.now() + 50 : Date.now() + 50;

  while (pos < len) {
    if (abortSignal?.aborted) throw new Error('Archive parse aborted');

    let nextNl = csvText.indexOf('\n', pos);
    if (nextNl === -1) nextNl = len;

    let line = csvText.slice(pos, nextNl);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    pos = nextNl + 1;
    lineNum++;

    if (!line || lineNum === 1) continue; // skip header & blank lines

    const cols = parseCsvLine(line);
    const rowType = cols[0];

    if (rowType === 'RawLog') {
      const ts = cols[1];
      const section = cols[2];
      const tagId = cols[3];
      const val = Number(cols[4]);
      if (!ts || !tagId || !Number.isFinite(val)) continue;
      rawLogs.push({
        id: `archive:${filePath}:${lineNum}`,
        timestamp: ts,
        section,
        tag_id: tagId,
        value: val,
        received_at: cols[12] || null,
        source: cols[13] || null,
      });
    } else if (rowType === 'Aggregate') {
      const bucketStart = cols[1];
      const section = cols[2];
      const tagId = cols[3];
      const minVal = Number(cols[5]);
      const maxVal = Number(cols[6]);
      const avgVal = Number(cols[7]);
      const sampleCount = Number(cols[8] || 1);
      if (!bucketStart || !tagId || !Number.isFinite(avgVal)) continue;
      aggregates.push({
        bucket_start: bucketStart,
        section,
        tag_id: tagId,
        min_value: Number.isFinite(minVal) ? minVal : avgVal,
        max_value: Number.isFinite(maxVal) ? maxVal : avgVal,
        avg_value: avgVal,
        sample_count: Number.isFinite(sampleCount) ? sampleCount : 1,
      });
    }

    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now >= deadline) {
      await yieldToMain();
      deadline = (typeof performance !== 'undefined' ? performance.now() : Date.now()) + 50;
    }
  }

  return { filePath, monthKey, rawLogs, aggregates };
}

export async function findOverlappingRawArchives(
  startIso: string,
  endIso: string
): Promise<DataExportRecord[]> {
  const { data, error } = await supabase
    .from('data_exports')
    .select('*')
    .eq('export_type', 'raw_monthly')
    .lt('period_start', endIso)
    .gt('period_end', startIso)
    .not('file_path', 'is', null)
    .order('period_start', { ascending: false });

  if (error) {
    logError('coldArchive.findOverlappingRawArchives', error);
    return [];
  }
  return (data || []) as unknown as DataExportRecord[];
}

export async function loadParsedArchive(
  record: DataExportRecord,
  abortSignal?: AbortSignal
): Promise<ParsedColdArchive> {
  const filePath = record.file_path!;
  const cached = parsedArchiveCache.get(filePath);
  if (cached) return cached;

  const inFlight = inFlightArchiveCache.get(filePath);
  if (inFlight) return inFlight;

  const promise = (async () => {
    const url = await getArchiveDownloadUrl(filePath);
    if (!url) throw new Error(`Could not obtain signed URL for ${filePath}`);
    const csvText = await fetchAndDecompressArchiveText(url, record.compression || 'gzip', abortSignal);
    const parsed = await parseArchiveCsvText(csvText, filePath, record.month_key, abortSignal);
    parsedArchiveCache.set(filePath, parsed);
    return parsed;
  })();

  inFlightArchiveCache.set(filePath, promise);
  try {
    return await promise;
  } finally {
    inFlightArchiveCache.delete(filePath);
  }
}

export async function loadColdArchiveRawLogs(
  options: ColdArchiveQueryOptions
): Promise<{ rows: ColdArchiveRawRow[]; archivesUsed: DataExportRecord[] }> {
  const {
    startIso,
    endIso,
    sectionFilters = [],
    ohtPrefixes = [],
    tagId,
    excludeTagIds,
    only5MinOrNullSource = true,
    abortSignal,
  } = options;

  const archives = await findOverlappingRawArchives(startIso, endIso);
  if (archives.length === 0) return { rows: [], archivesUsed: [] };

  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  const sectionSet = sectionFilters.length > 0 ? new Set<string>(sectionFilters) : null;
  const filterOhtPrefix =
    ohtPrefixes.length > 0 &&
    sectionFilters.includes('oht') &&
    !sectionFilters.includes('intake') &&
    !sectionFilters.includes('wtp');

  const parsedList = await Promise.all(archives.map((rec) => loadParsedArchive(rec, abortSignal)));
  const rows: ColdArchiveRawRow[] = [];

  for (const parsed of parsedList) {
    for (const row of parsed.rawLogs) {
      if (tagId && row.tag_id !== tagId) continue;
      if (excludeTagIds && excludeTagIds.has(row.tag_id)) continue;
      if (sectionSet && !sectionSet.has(row.section)) continue;
      if (filterOhtPrefix && !ohtPrefixes.some((p) => row.tag_id.startsWith(p))) continue;
      if (only5MinOrNullSource && row.source && !row.source.includes('5min')) continue;

      const t = Date.parse(row.timestamp);
      if (!Number.isFinite(t) || t < startMs || t > endMs) continue;
      rows.push(row);
    }
  }

  return { rows, archivesUsed: archives };
}

export async function loadColdArchiveAggregates(options: {
  startIso: string;
  endIso: string;
  tagId: string;
  section?: string;
  abortSignal?: AbortSignal;
}): Promise<ColdArchiveAggregateRow[]> {
  const { startIso, endIso, tagId, section, abortSignal } = options;
  const archives = await findOverlappingRawArchives(startIso, endIso);
  if (archives.length === 0) return [];

  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  const parsedList = await Promise.all(archives.map((rec) => loadParsedArchive(rec, abortSignal)));
  const rows: ColdArchiveAggregateRow[] = [];

  for (const parsed of parsedList) {
    for (const agg of parsed.aggregates) {
      if (agg.tag_id !== tagId) continue;
      if (section && agg.section !== section) continue;
      const t = Date.parse(agg.bucket_start);
      if (!Number.isFinite(t) || t < startMs || t > endMs) continue;
      rows.push(agg);
    }
  }

  return rows;
}

export async function downloadDecompressedExportCsv(
  filePath: string,
  compression: string = 'gzip',
  downloadName?: string
): Promise<void> {
  const url = await getArchiveDownloadUrl(filePath);
  if (!url) throw new Error('Download link not available');

  const csvText = await fetchAndDecompressArchiveText(url, compression);
  const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
  const objectUrl = URL.createObjectURL(blob);
  const baseName = filePath.split('/').pop()?.replace(/\.csv\.gz$/i, '.csv') || 'scada_export.csv';

  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = downloadName || baseName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
}
