import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.3";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-key, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
};

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY')!;

    const supabase = createClient(supabaseUrl, supabaseKey);

    const cronKey = req.headers.get('x-cron-key');
    let calledByCron = false;
    if (cronKey) {
      const { data: cfgRow } = await supabase
        .from('gis_config')
        .select('cron_secret')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (cronKey !== cfgRow?.cron_secret) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
      calledByCron = true;
    } else {
      const authHeader = req.headers.get('Authorization');
      if (!authHeader?.startsWith('Bearer ')) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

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

      const { data: isAdmin } = await userClient.rpc('has_role', { _user_id: user.id, _role: 'admin' });
      if (!isAdmin) {
        return new Response(JSON.stringify({ error: 'Forbidden' }), {
          status: 403,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    const now = new Date();
    const bucketStart = new Date(now);

    if (calledByCron) {
      bucketStart.setUTCHours(now.getUTCHours() - 1, 0, 0, 0);
    } else {
      bucketStart.setUTCMinutes(0, 0, 0);
    }

    const bucketEnd = new Date(bucketStart);
    bucketEnd.setUTCHours(bucketEnd.getUTCHours() + 1);

    console.log(`[aggregate-data] Aggregating bucket: ${bucketStart.toISOString()} -> ${bucketEnd.toISOString()} (calledByCron=${calledByCron})`);

    const { data: tagConfigs, error: tcError } = await supabase
      .from('tag_config')
      .select('id, tag_id, section')
      .eq('is_active', true);

    if (tcError) throw tcError;
    const activeById = new Map<string, { id: string; tag_id: string; section: string }>();
    for (const tc of tagConfigs || []) {
      activeById.set(tc.id, tc);
    }

    // Fetch all logs for this 1-hour bucket in paginated batches using (timestamp DESC, tag_id) index
    const stats = new Map<string, { sum: number; min: number; max: number; count: number }>();
    const PAGE = 1000;
    let page = 0;
    let hasMore = true;

    while (hasMore) {
      const from = page * PAGE;
      const to = from + PAGE - 1;
      const { data: logs, error: logsError } = await supabase
        .from('historian_logs')
        .select('tag_config_id, value')
        .gte('timestamp', bucketStart.toISOString())
        .lt('timestamp', bucketEnd.toISOString())
        .order('timestamp', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to);

      if (logsError) throw logsError;
      if (!logs || logs.length === 0) {
        hasMore = false;
        break;
      }

      for (const row of logs) {
        if (!activeById.has(row.tag_config_id)) continue;
        const val = Number(row.value);
        if (!Number.isFinite(val)) continue;
        const cur = stats.get(row.tag_config_id);
        if (!cur) {
          stats.set(row.tag_config_id, { sum: val, min: val, max: val, count: 1 });
        } else {
          cur.sum += val;
          if (val < cur.min) cur.min = val;
          if (val > cur.max) cur.max = val;
          cur.count += 1;
        }
      }

      page++;
      hasMore = logs.length === PAGE;
    }

    const upserts = [];
    for (const [tagConfigId, agg] of stats.entries()) {
      const tc = activeById.get(tagConfigId)!;
      upserts.push({
        tag_config_id: tc.id,
        tag_id: tc.tag_id,
        section: tc.section,
        bucket_start: bucketStart.toISOString(),
        bucket_size: '1h',
        avg_value: parseFloat((agg.sum / agg.count).toFixed(4)),
        min_value: parseFloat(agg.min.toFixed(4)),
        max_value: parseFloat(agg.max.toFixed(4)),
        sample_count: agg.count,
      });
    }

    if (upserts.length > 0) {
      const { error: upsertError } = await supabase
        .from('historian_aggregates')
        .upsert(upserts, { onConflict: 'tag_config_id,bucket_start,bucket_size', ignoreDuplicates: false });
      if (upsertError) throw upsertError;
    }

    return new Response(
      JSON.stringify({
        success: true,
        aggregated: upserts.length,
        bucket: bucketStart.toISOString(),
        bucket_end: bucketEnd.toISOString(),
      }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error('[aggregate-data] Internal error:', message);
    return new Response(
      JSON.stringify({ error: 'Internal server error', detail: message }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
