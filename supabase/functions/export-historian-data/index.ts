import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import nodemailer from "npm:nodemailer@6.9.13";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version, x-cron-key',
};

const EXPORT_INTERVAL_DAYS = 90;
const RAW_RETENTION_DAYS = 60;
const AGGREGATE_RETENTION_MONTHS = 36;
const PAGE_SIZE = 1000;
const BUCKET_NAME = 'data-exports';

function csvEscape(val: unknown): string {
  if (val === null || val === undefined) return '';
  const s = String(val);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

async function gzipText(text: string): Promise<Uint8Array> {
  const stream = new Blob([text], { type: 'text/csv;charset=utf-8' })
    .stream()
    .pipeThrough(new CompressionStream('gzip'));
  const buffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(buffer);
}

async function ensureBucketExists(supabase: any): Promise<void> {
  const { data: buckets } = await supabase.storage.listBuckets();
  if (!buckets?.find((b: any) => b.id === BUCKET_NAME)) {
    await supabase.storage.createBucket(BUCKET_NAME, { public: false });
  }
}

async function fetchAllPaginated(
  supabase: any,
  table: string,
  select: string,
  filters: (q: any) => any,
  orderCol: string,
  secondaryOrderCol?: string
): Promise<any[]> {
  const results: any[] = [];
  let page = 0;
  let hasMore = true;

  while (hasMore) {
    const from = page * PAGE_SIZE;
    const to = from + PAGE_SIZE - 1;
    let query = supabase.from(table).select(select).order(orderCol, { ascending: true });
    if (secondaryOrderCol) {
      query = query.order(secondaryOrderCol, { ascending: true });
    }
    query = query.range(from, to);
    query = filters(query);
    const { data, error } = await query;

    if (error) throw new Error(`Paginated fetch error on ${table}: ${error.message}`);
    if (data && data.length > 0) {
      results.push(...data);
      page++;
      hasMore = data.length === PAGE_SIZE;
    } else {
      hasMore = false;
    }
  }

  return results;
}

function getMonthBoundsUtc(monthKey: string): { startIso: string; endIso: string; startDateStr: string; endDateStr: string } {
  const [yearStr, monthStr] = monthKey.split('-');
  const year = Number(yearStr);
  const monthIdx = Number(monthStr) - 1;
  const start = new Date(Date.UTC(year, monthIdx, 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(year, monthIdx + 1, 1, 0, 0, 0, 0));
  return {
    startIso: start.toISOString(),
    endIso: end.toISOString(),
    startDateStr: start.toISOString().split('T')[0],
    endDateStr: end.toISOString().split('T')[0],
  };
}

function listClosedMonthsBeforeCutoff(earliestIso: string, cutoffMs: number): string[] {
  const earliest = new Date(earliestIso);
  let y = earliest.getUTCFullYear();
  let m = earliest.getUTCMonth();
  const months: string[] = [];

  while (true) {
    const monthEnd = Date.UTC(y, m + 1, 1, 0, 0, 0, 0);
    if (monthEnd > cutoffMs) break;
    months.push(`${y}-${String(m + 1).padStart(2, '0')}`);
    m++;
    if (m > 11) {
      m = 0;
      y++;
    }
  }
  return months;
}

async function archiveClosedMonth(
  supabase: any,
  monthKey: string
): Promise<{
  monthKey: string;
  skipped?: boolean;
  reason?: string;
  filePath?: string;
  recordCount?: number;
  rawBytes?: number;
  compressedBytes?: number;
  verified?: boolean;
}> {
  const { startIso, endIso, startDateStr, endDateStr } = getMonthBoundsUtc(monthKey);

  // Check if already verified for this month
  const { data: existingArchive } = await supabase
    .from('data_exports')
    .select('id, file_path, compressed_bytes, verified_at, status')
    .eq('export_type', 'raw_monthly')
    .eq('month_key', monthKey)
    .maybeSingle();

  // Count raw rows in this month
  const { count: rawCount, error: rawCountErr } = await supabase
    .from('historian_logs')
    .select('*', { count: 'exact', head: true })
    .gte('timestamp', startIso)
    .lt('timestamp', endIso);

  if (rawCountErr) throw new Error(`Count error for ${monthKey}: ${rawCountErr.message}`);

  if (
    existingArchive?.verified_at &&
    Number(existingArchive.compressed_bytes || 0) > 0 &&
    existingArchive.file_path &&
    (rawCount ?? 0) === 0
  ) {
    return {
      monthKey,
      skipped: true,
      reason: 'Already archived & cleaned',
      filePath: existingArchive.file_path,
      compressedBytes: Number(existingArchive.compressed_bytes),
      verified: true,
    };
  }

  const csvChunks: string[] = [
    'Type,Timestamp/Date,Section,Tag/Pump ID,Value,Min,Max,Avg,Samples,Runtime(s),Starts,Consumption,ReceivedAt,Source\n',
  ];
  let totalRecords = 0;
  let rawLogCount = 0;

  // Stream paginated 5-min / raw historian_logs straight to CSV lines to keep RAM low
  let page = 0;
  let hasMore = true;
  while (hasMore) {
    const from = page * PAGE_SIZE;
    const to = from + PAGE_SIZE - 1;
    const { data: rawRows, error: rawErr } = await supabase
      .from('historian_logs')
      .select('id, tag_id, section, value, timestamp, received_at, source')
      .gte('timestamp', startIso)
      .lt('timestamp', endIso)
      .order('timestamp', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to);

    if (rawErr) throw new Error(`Raw log fetch error for ${monthKey}: ${rawErr.message}`);
    if (!rawRows || rawRows.length === 0) {
      hasMore = false;
      break;
    }

    const lines: string[] = [];
    for (const row of rawRows) {
      lines.push(
        `RawLog,${row.timestamp},${csvEscape(row.section)},${csvEscape(row.tag_id)},${row.value},,,,,,,,${row.received_at || ''},${csvEscape(row.source || '')}\n`
      );
    }
    csvChunks.push(lines.join(''));
    rawLogCount += rawRows.length;
    totalRecords += rawRows.length;
    page++;
    hasMore = rawRows.length === PAGE_SIZE;
  }

  // Fetch hourly aggregates, pump analytics, consumption, alarms for this month
  const [allAggregates, allPumpAnalytics, allConsumption, allAlarms] = await Promise.all([
    fetchAllPaginated(
      supabase,
      'historian_aggregates',
      'tag_id, section, bucket_start, avg_value, min_value, max_value, sample_count',
      (q: any) => q.gte('bucket_start', startIso).lt('bucket_start', endIso),
      'bucket_start',
      'id'
    ),
    fetchAllPaginated(
      supabase,
      'pump_analytics',
      'pump_id, section, date, runtime_seconds, start_count',
      (q: any) => q.gte('date', startDateStr).lt('date', endDateStr),
      'date',
      'id'
    ),
    fetchAllPaginated(
      supabase,
      'consumption_data',
      'section, date, hour, daily_consumption, hourly_consumption',
      (q: any) => q.gte('date', startDateStr).lt('date', endDateStr),
      'date',
      'id'
    ),
    fetchAllPaginated(
      supabase,
      'alarms',
      'tag_id, section, alarm_type, value, created_at, acknowledged_at',
      (q: any) => q.gte('created_at', startIso).lt('created_at', endIso),
      'created_at',
      'id'
    ),
  ]);

  if (allAggregates.length > 0) {
    const lines = allAggregates.map(
      (r) =>
        `Aggregate,${r.bucket_start},${csvEscape(r.section)},${csvEscape(r.tag_id)},,${Number(r.min_value).toFixed(4)},${Number(r.max_value).toFixed(4)},${Number(r.avg_value).toFixed(4)},${r.sample_count},,,,,\n`
    );
    csvChunks.push(lines.join(''));
    totalRecords += allAggregates.length;
  }

  if (allPumpAnalytics.length > 0) {
    const lines = allPumpAnalytics.map(
      (r) =>
        `PumpDaily,${r.date},${csvEscape(r.section)},${csvEscape(r.pump_id)},,,,,,${r.runtime_seconds},${r.start_count},,,\n`
    );
    csvChunks.push(lines.join(''));
    totalRecords += allPumpAnalytics.length;
  }

  if (allConsumption.length > 0) {
    const lines = allConsumption.map((r) => {
      const ts = r.hour !== null ? `${r.date} ${String(r.hour).padStart(2, '0')}:00` : r.date;
      return `Consumption,${ts},${csvEscape(r.section)},,,,,,,,,${Number(r.hourly_consumption || r.daily_consumption || 0).toFixed(2)},,\n`;
    });
    csvChunks.push(lines.join(''));
    totalRecords += allConsumption.length;
  }

  if (allAlarms.length > 0) {
    const lines = allAlarms.map(
      (r) =>
        `Alarm,${r.created_at},${csvEscape(r.section)},${csvEscape(r.tag_id)},${r.value ?? ''},,,,,,,,${r.acknowledged_at || ''},${csvEscape(r.alarm_type || '')}\n`
    );
    csvChunks.push(lines.join(''));
    totalRecords += allAlarms.length;
  }

  if (totalRecords === 0) {
    return { monthKey, skipped: true, reason: 'No records in month' };
  }

  const csvText = csvChunks.join('');
  const rawBytes = new TextEncoder().encode(csvText).length;
  const compressedBytes = await gzipText(csvText);

  if (compressedBytes.length === 0) {
    throw new Error(`Gzip compression produced 0 bytes for ${monthKey}`);
  }

  await ensureBucketExists(supabase);

  const fileName = `mohgaon_scada_${monthKey}.csv.gz`;
  const filePath = `archives/${fileName}`;

  const { error: uploadError } = await supabase.storage
    .from(BUCKET_NAME)
    .upload(filePath, compressedBytes, {
      contentType: 'application/gzip',
      upsert: true,
    });

  if (uploadError) {
    throw new Error(`Storage upload failed for ${filePath}: ${uploadError.message}`);
  }

  // Verify uploaded object exists in Storage with matching non-zero size
  const { data: listed, error: listErr } = await supabase.storage
    .from(BUCKET_NAME)
    .list('archives', { limit: 100, search: fileName });

  if (listErr) {
    throw new Error(`Storage verification list failed for ${filePath}: ${listErr.message}`);
  }

  const uploadedObj = (listed || []).find((obj: any) => obj.name === fileName);
  const storedSize = Number(uploadedObj?.metadata?.size || 0);
  if (!uploadedObj || storedSize !== compressedBytes.length) {
    throw new Error(
      `Storage verification mismatch for ${filePath}: expected ${compressedBytes.length} bytes, found ${storedSize}`
    );
  }

  const verifiedAt = new Date().toISOString();
  const payload = {
    period_start: startIso,
    period_end: endIso,
    file_path: filePath,
    record_count: totalRecords,
    export_type: 'raw_monthly',
    compression: 'gzip',
    compressed_bytes: compressedBytes.length,
    raw_bytes: rawBytes,
    month_key: monthKey,
    status: 'exported',
    verified_at: verifiedAt,
  };

  if (existingArchive?.id) {
    const { error: updErr } = await supabase
      .from('data_exports')
      .update(payload)
      .eq('id', existingArchive.id);
    if (updErr) throw new Error(`data_exports update failed for ${monthKey}: ${updErr.message}`);
  } else {
    const { error: insErr } = await supabase.from('data_exports').insert(payload);
    if (insErr) throw new Error(`data_exports insert failed for ${monthKey}: ${insErr.message}`);
  }

  console.log(
    `[archive] Verified ${filePath}: raw=${rawLogCount} total=${totalRecords} rawBytes=${rawBytes} gzBytes=${compressedBytes.length}`
  );

  return {
    monthKey,
    filePath,
    recordCount: totalRecords,
    rawBytes,
    compressedBytes: compressedBytes.length,
    verified: true,
  };
}

async function getCronSecret(client: any): Promise<string | null> {
  const { data, error } = await client
    .from("gis_config")
    .select("cron_secret")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error || !data?.cron_secret) {
    console.error("getCronSecret failed:", error?.message);
    return null;
  }
  return data.cron_secret as string;
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    let body: any = {};
    try { body = await req.json(); } catch {}
    const action = body.action || 'daily_check';

    // --- Authentication & Authorization ---
    const cronKey = req.headers.get("x-cron-key");
    const expectedCronKey = await getCronSecret(supabase);
    const isCron = !!cronKey && !!expectedCronKey && cronKey === expectedCronKey;

    if (!isCron) {
      const authHeader = req.headers.get('Authorization');
      if (!authHeader?.startsWith('Bearer ')) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
      const userClient = createClient(supabaseUrl, supabaseAnonKey, {
        global: { headers: { Authorization: authHeader } },
      });

      const { data: { user }, error: userError } = await userClient.auth.getUser();
      if (userError || !user) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      // Read-only signed URL lookup is allowed for any authenticated SCADA user
      const isReadAction = action === 'get_download_url';
      if (!isReadAction) {
        const { data: isAdmin } = await userClient.rpc('has_role', { _user_id: user.id, _role: 'admin' });
        if (!isAdmin) {
          return new Response(JSON.stringify({ error: 'Forbidden' }), {
            status: 403,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
      }
    }

    const results: any = { action, steps: [] };

    // ===== STEP 1: Archive-Before-Delete for closed months (>60d, or explicit retentionDays >= 30) =====
    if (action === 'daily_check' || action === 'archive_closed_months' || action === 'cleanup_raw') {
      const requestedDays = Number(body.retentionDays);
      const retentionDays = Number.isFinite(requestedDays) && requestedDays >= 30
        ? Math.floor(requestedDays)
        : RAW_RETENTION_DAYS;
      const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;

      const { data: earliestRow } = await supabase
        .from('historian_logs')
        .select('timestamp')
        .order('timestamp', { ascending: true })
        .limit(1)
        .maybeSingle();

      const archivedMonths: any[] = [];
      if (earliestRow?.timestamp) {
        const months = body.monthKey
          ? [String(body.monthKey)]
          : listClosedMonthsBeforeCutoff(earliestRow.timestamp, cutoffMs);

        for (const mKey of months) {
          const res = await archiveClosedMonth(supabase, mKey);
          archivedMonths.push(res);
        }
      }

      results.steps.push({
        step: 'archive_closed_months',
        retentionDays,
        archivedMonths,
      });

      // Only delete raw logs via SQL-guarded RPC AFTER verified archive + data_exports insert
      const { data: deletedCount, error: cleanupErr } = await supabase.rpc(
        'cleanup_verified_archived_raw_logs',
        { p_retention_days: retentionDays }
      );
      if (cleanupErr) throw new Error(`cleanup_verified_archived_raw_logs failed: ${cleanupErr.message}`);

      results.steps.push({
        step: 'cleanup_raw',
        retentionDays,
        deleted: deletedCount ?? 0,
      });
    }

    // ===== STEP 2: Quarterly summary CSV export (every 90 days) =====
    if (action === 'daily_check' || action === 'export') {
      const { data: lastExport } = await supabase
        .from('data_exports')
        .select('period_end')
        .eq('export_type', 'quarterly_summary')
        .order('period_end', { ascending: false })
        .limit(1)
        .maybeSingle();

      const now = new Date();
      const lastExportEnd = lastExport ? new Date(lastExport.period_end) : null;
      const shouldExport = !lastExportEnd ||
        (now.getTime() - lastExportEnd.getTime()) >= EXPORT_INTERVAL_DAYS * 24 * 60 * 60 * 1000;

      if (shouldExport || action === 'export') {
        const periodStart = lastExportEnd || new Date('2026-07-01T00:00:00.000Z');
        const periodEnd = new Date(now.getTime() - RAW_RETENTION_DAYS * 24 * 60 * 60 * 1000);

        if (periodEnd > periodStart) {
          const pStart = periodStart.toISOString();
          const pEnd = periodEnd.toISOString();

          const [allAggregates, allPumpAnalytics, allConsumption] = await Promise.all([
            fetchAllPaginated(
              supabase,
              'historian_aggregates',
              'tag_id, section, bucket_start, avg_value, min_value, max_value, sample_count',
              (q: any) => q.gte('bucket_start', pStart).lt('bucket_start', pEnd),
              'bucket_start',
              'id'
            ),
            fetchAllPaginated(
              supabase,
              'pump_analytics',
              'pump_id, section, date, runtime_seconds, start_count',
              (q: any) => q.gte('date', pStart.split('T')[0]).lt('date', pEnd.split('T')[0]),
              'date',
              'id'
            ),
            fetchAllPaginated(
              supabase,
              'consumption_data',
              'section, date, hour, daily_consumption, hourly_consumption',
              (q: any) => q.gte('date', pStart.split('T')[0]).lt('date', pEnd.split('T')[0]),
              'date',
              'id'
            ),
          ]);

          const totalRecords = allAggregates.length + allPumpAnalytics.length + allConsumption.length;

          if (totalRecords > 0) {
            const csvParts: string[] = [
              'Type,Timestamp/Date,Section,Tag/Pump ID,Value,Min,Max,Avg,Samples,Runtime(s),Starts,Consumption\n',
            ];

            for (const row of allAggregates) {
              csvParts.push(`Aggregate,${row.bucket_start},${csvEscape(row.section)},${csvEscape(row.tag_id)},,${Number(row.min_value).toFixed(4)},${Number(row.max_value).toFixed(4)},${Number(row.avg_value).toFixed(4)},${row.sample_count},,,\n`);
            }
            for (const row of allPumpAnalytics) {
              csvParts.push(`PumpDaily,${row.date},${csvEscape(row.section)},${csvEscape(row.pump_id)},,,,,,${row.runtime_seconds},${row.start_count},\n`);
            }
            for (const row of allConsumption) {
              const ts = row.hour !== null ? `${row.date} ${String(row.hour).padStart(2, '0')}:00` : row.date;
              csvParts.push(`Consumption,${ts},${csvEscape(row.section)},,,,,,,,,${Number(row.hourly_consumption || row.daily_consumption || 0).toFixed(2)}\n`);
            }

            const csv = csvParts.join('');
            const rawBytes = new TextEncoder().encode(csv).length;
            const gzBytes = await gzipText(csv);

            const startStr = periodStart.toISOString().split('T')[0];
            const endStr = periodEnd.toISOString().split('T')[0];
            const fileName = `mohgaon_scada_export_${startStr}_to_${endStr}.csv.gz`;

            await ensureBucketExists(supabase);

            const { error: uploadError } = await supabase.storage
              .from(BUCKET_NAME)
              .upload(fileName, gzBytes, { contentType: 'application/gzip', upsert: true });

            if (uploadError) throw uploadError;

            const { data: signedUrlData } = await supabase.storage
              .from(BUCKET_NAME)
              .createSignedUrl(fileName, 30 * 24 * 60 * 60);

            const downloadUrl = signedUrlData?.signedUrl || '';

            const { data: exportRecord } = await supabase
              .from('data_exports')
              .insert({
                period_start: pStart,
                period_end: pEnd,
                file_path: fileName,
                record_count: totalRecords,
                export_type: 'quarterly_summary',
                compression: 'gzip',
                compressed_bytes: gzBytes.length,
                raw_bytes: rawBytes,
                status: 'exported',
                verified_at: new Date().toISOString(),
              })
              .select('id')
              .single();

            const { data: plantConfig } = await supabase.from('plant_config').select('plant_name').limit(1).maybeSingle();
            const { data: recipientRows } = await supabase
              .from('notification_recipients')
              .select('email')
              .eq('scope', 'export');
            const emails: string[] = (recipientRows || []).map((r: any) => r.email);
            const plantName = (plantConfig as any)?.plant_name || 'Mohgaon SCADA';

            const smtpUser = Deno.env.get('SMTP_USER');
            const smtpPass = Deno.env.get('SMTP_PASSWORD');
            let emailSent = false;

            if (smtpUser && smtpPass && emails.length > 0 && downloadUrl) {
              const transporter = nodemailer.createTransport({
                host: 'smtp.gmail.com',
                port: 465,
                secure: true,
                auth: { user: smtpUser, pass: smtpPass },
              });

              const mailOptions = {
                from: `"${plantName}" <${smtpUser}>`,
                to: emails.slice(0, 10).join(', '),
                subject: `📊 ${plantName} - Data Export (${startStr} to ${endStr})`,
                html: `<!DOCTYPE html><html><head><meta charset="utf-8"></head>
                  <body style="margin:0;padding:0;font-family:'Segoe UI',sans-serif;background:#f3f4f6;">
                    <div style="max-width:600px;margin:0 auto;background:#fff;box-shadow:0 4px 6px rgba(0,0,0,0.1);border-radius:8px;overflow:hidden;margin-top:20px;">
                      <div style="background:linear-gradient(135deg,#1e40af,#3b82f6);color:white;padding:35px 25px;text-align:center;">
                        <h1 style="margin:0 0 10px;font-size:24px;font-weight:700;">📊 Data Export Report</h1>
                        <p style="margin:0;font-size:16px;opacity:0.9;">${plantName}</p>
                      </div>
                      <div style="padding:25px;color:#374151;">
                        <h3 style="margin-top:0;color:#1e40af;font-size:18px;">Export Details</h3>
                        <table style="width:100%;border-collapse:collapse;margin-bottom:20px;">
                          <tr>
                            <td style="padding:8px 0;border-bottom:1px solid #e5e7eb;font-weight:600;color:#4b5563;">Period</td>
                            <td style="padding:8px 0;border-bottom:1px solid #e5e7eb;text-align:right;">${startStr} to ${endStr}</td>
                          </tr>
                          <tr>
                            <td style="padding:8px 0;border-bottom:1px solid #e5e7eb;font-weight:600;color:#4b5563;">Total Records</td>
                            <td style="padding:8px 0;border-bottom:1px solid #e5e7eb;text-align:right;font-weight:700;">${totalRecords.toLocaleString()}</td>
                          </tr>
                        </table>
                        <ul style="margin:10px 0 25px;padding-left:20px;font-size:14px;color:#6b7280;line-height:1.6;">
                          <li>Sensor Aggregates: ${allAggregates.length.toLocaleString()}</li>
                          <li>Pump Analytics: ${allPumpAnalytics.length.toLocaleString()}</li>
                          <li>Consumption Data: ${allConsumption.length.toLocaleString()}</li>
                        </ul>
                        <div style="margin:30px 0;text-align:center;">
                          <a href="${downloadUrl}" style="display:inline-block;padding:14px 30px;background:linear-gradient(135deg,#1e40af,#3b82f6);color:white;text-decoration:none;border-radius:8px;font-weight:600;box-shadow:0 2px 4px rgba(59,130,246,0.3);">⬇️ Download Report (.csv.gz)</a>
                        </div>
                        <p style="font-size:12px;color:#9ca3af;text-align:center;">This download link is valid for 30 days.</p>
                      </div>
                      <div style="background:#1f2937;color:#9ca3af;padding:20px 25px;text-align:center;font-size:12px;">
                        <p style="margin:0 0 5px;color:#ffffff;font-weight:600;">${plantName}</p>
                        <p style="margin:0;">Powered by Orbit Engineering Solutions</p>
                      </div>
                    </div>
                  </body></html>`,
              };

              try {
                await transporter.sendMail(mailOptions);
                emailSent = true;
                if (exportRecord?.id) {
                  await supabase.from('data_exports').update({ email_sent: true }).eq('id', exportRecord.id);
                }
              } catch (mailErr) {
                console.error('[export] SMTP send failed:', mailErr);
              }
            }

            results.steps.push({
              step: 'export',
              records: totalRecords,
              aggregates: allAggregates.length,
              pumpAnalytics: allPumpAnalytics.length,
              consumption: allConsumption.length,
              fileName,
              compressedBytes: gzBytes.length,
              emailSent,
            });
          } else {
            results.steps.push({ step: 'export', message: 'No data to export in this period' });
          }
        } else {
          results.steps.push({ step: 'export', message: 'Period end before start — skipping' });
        }
      } else {
        results.steps.push({ step: 'export', message: 'Not due yet' });
      }
    }

    // ===== STEP 3: Monthly rolling block cleanup (36-month / 3-year retention) =====
    if (action === 'daily_check' || action === 'cleanup_expired') {
      try {
        const now = new Date();
        const startOfCurrentMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
        const cutoffDate = new Date(startOfCurrentMonth);
        cutoffDate.setUTCMonth(cutoffDate.getUTCMonth() - AGGREGATE_RETENTION_MONTHS);
        const cutoffStr = cutoffDate.toISOString();
        const cutoffDateOnly = cutoffStr.split('T')[0];

        console.log(`[cleanup] Running 36-month rolling cleanup. Cutoff: ${cutoffStr}`);

        const { error: aggErr } = await supabase
          .from('historian_aggregates')
          .delete()
          .lt('bucket_start', cutoffStr);
        if (aggErr) throw aggErr;

        const { error: alarmErr } = await supabase
          .from('alarms')
          .delete()
          .lt('created_at', cutoffStr);
        if (alarmErr) throw alarmErr;

        const { error: pumpErr } = await supabase
          .from('pump_analytics')
          .delete()
          .lt('date', cutoffDateOnly);
        if (pumpErr) throw pumpErr;

        const { error: consErr } = await supabase
          .from('consumption_data')
          .delete()
          .lt('date', cutoffDateOnly);
        if (consErr) throw consErr;

        results.steps.push({
          step: 'cleanup_expired',
          cutoff: cutoffStr,
          retentionMonths: AGGREGATE_RETENTION_MONTHS,
          status: 'success',
          message: 'Data older than 36 months deleted successfully',
        });
      } catch (err: any) {
        console.error('[cleanup] 36-month rolling cleanup failed:', err.message);
        results.steps.push({
          step: 'cleanup_expired',
          status: 'failed',
          error: err.message,
        });
      }
    }

    // ===== Action: mark_downloaded =====
    if (action === 'mark_downloaded' && body.exportId) {
      const { data: exportRecord } = await supabase
        .from('data_exports')
        .select('id')
        .eq('id', body.exportId)
        .maybeSingle();
      if (!exportRecord) {
        return new Response(JSON.stringify({ error: 'Export not found' }), {
          status: 404,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
      await supabase.from('data_exports').update({ downloaded: true }).eq('id', body.exportId);
      results.steps.push({ step: 'mark_downloaded', exportId: body.exportId });
    }

    // ===== Action: get_download_url =====
    if (action === 'get_download_url' && body.filePath) {
      const { data: exportRecord } = await supabase
        .from('data_exports')
        .select('file_path')
        .eq('file_path', body.filePath)
        .maybeSingle();
      if (!exportRecord) {
        return new Response(JSON.stringify({ error: 'File not found' }), {
          status: 404,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
      const { data: signedUrlData } = await supabase.storage
        .from(BUCKET_NAME)
        .createSignedUrl(body.filePath, 24 * 60 * 60);
      results.downloadUrl = signedUrlData?.signedUrl || null;
    }

    return new Response(JSON.stringify({ success: true, ...results }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error('[export-historian-data] Internal error:', message);
    return new Response(JSON.stringify({ error: 'Internal server error', detail: message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
