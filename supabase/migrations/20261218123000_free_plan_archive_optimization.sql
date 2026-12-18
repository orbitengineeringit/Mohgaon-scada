-- =============================================================================
-- Migration: Mohgaon SCADA Free-Plan Storage & Archive-Before-Delete Pipeline
-- =============================================================================
-- 1. Drop redundant/bloated indexes on historian_logs, historian_aggregates, alarms
--    and create compact composite index (timestamp DESC, tag_id) on historian_logs.
-- 2. Extend public.data_exports with archive metadata & ensure data-exports bucket.
-- 3. Backfill hourly historian_aggregates from existing historian_logs before pruning.
-- 4. Add SQL-guarded cleanup functions (never delete raw logs without verified .csv.gz)
--    and update pg_cron schedules (60d raw, 36m aggregates/alarms, 7d gis_sync_logs, 3d cron/net).
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. Index Optimization
-- ---------------------------------------------------------------------------
DROP INDEX IF EXISTS public.idx_historian_logs_tag_time;
DROP INDEX IF EXISTS public.idx_historian_logs_tag_timestamp_desc;
DROP INDEX IF EXISTS public.idx_historian_tag_time;
DROP INDEX IF EXISTS public.idx_historian_logs_section_time;
DROP INDEX IF EXISTS public.idx_historian_section_time;
DROP INDEX IF EXISTS public.idx_historian_logs_timestamp_section;
DROP INDEX IF EXISTS public.idx_historian_logs_timestamp;
DROP INDEX IF EXISTS public.idx_historian_logs_config;
DROP INDEX IF EXISTS public.idx_historian_logs_tag_section;

CREATE INDEX IF NOT EXISTS idx_historian_logs_timestamp_tag
  ON public.historian_logs (timestamp DESC, tag_id);

-- Drop exact duplicate indexes on historian_aggregates and alarms
DROP INDEX IF EXISTS public.idx_historian_aggregates_unique;
DROP INDEX IF EXISTS public.idx_historian_agg_section_bucket;
DROP INDEX IF EXISTS public.idx_alarms_created_at;

-- ---------------------------------------------------------------------------
-- 2. Extend data_exports & ensure data-exports Storage bucket + read RLS
-- ---------------------------------------------------------------------------
ALTER TABLE public.data_exports
  ADD COLUMN IF NOT EXISTS export_type text NOT NULL DEFAULT 'quarterly_summary',
  ADD COLUMN IF NOT EXISTS compression text NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS compressed_bytes bigint,
  ADD COLUMN IF NOT EXISTS raw_bytes bigint,
  ADD COLUMN IF NOT EXISTS month_key text,
  ADD COLUMN IF NOT EXISTS verified_at timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS uidx_data_exports_raw_monthly_key
  ON public.data_exports (month_key, export_type)
  WHERE export_type = 'raw_monthly' AND month_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_data_exports_type_period
  ON public.data_exports (export_type, period_start, period_end);

INSERT INTO storage.buckets (id, name, public)
VALUES ('data-exports', 'data-exports', false)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "Authenticated read data-exports" ON storage.objects;
CREATE POLICY "Authenticated read data-exports"
  ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'data-exports');

-- ---------------------------------------------------------------------------
-- 3. Backfill hourly historian_aggregates from existing historian_logs
-- ---------------------------------------------------------------------------
INSERT INTO public.historian_aggregates (
  tag_config_id,
  tag_id,
  section,
  bucket_start,
  bucket_size,
  avg_value,
  min_value,
  max_value,
  sample_count
)
SELECT
  h.tag_config_id,
  h.tag_id,
  h.section::text,
  date_trunc('hour', h.timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS bucket_start,
  '1h' AS bucket_size,
  ROUND(AVG(h.value)::numeric, 4) AS avg_value,
  ROUND(MIN(h.value)::numeric, 4) AS min_value,
  ROUND(MAX(h.value)::numeric, 4) AS max_value,
  COUNT(*)::integer AS sample_count
FROM public.historian_logs h
GROUP BY
  h.tag_config_id,
  h.tag_id,
  h.section::text,
  date_trunc('hour', h.timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
ON CONFLICT (tag_config_id, bucket_start, bucket_size) DO UPDATE SET
  avg_value    = EXCLUDED.avg_value,
  min_value    = EXCLUDED.min_value,
  max_value    = EXCLUDED.max_value,
  sample_count = EXCLUDED.sample_count;

-- ---------------------------------------------------------------------------
-- 4. SQL-guarded archive cleanup & operational bloat pruning functions
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cleanup_verified_archived_raw_logs(
  p_retention_days integer DEFAULT 60
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_retention_days integer := GREATEST(COALESCE(p_retention_days, 60), 30);
  v_deleted integer := 0;
BEGIN
  DELETE FROM public.historian_logs h
  WHERE (date_trunc('month', h.timestamp AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC'
        <= now() - make_interval(days => v_retention_days)
    AND EXISTS (
      SELECT 1
      FROM public.data_exports de
      WHERE de.export_type = 'raw_monthly'
        AND de.month_key = to_char(h.timestamp AT TIME ZONE 'UTC', 'YYYY-MM')
        AND de.compression = 'gzip'
        AND COALESCE(de.compressed_bytes, 0) > 0
        AND de.file_path IS NOT NULL
        AND de.verified_at IS NOT NULL
        AND de.status IN ('exported', 'archived', 'cleaned')
    );

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_verified_archived_raw_logs(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_verified_archived_raw_logs(integer) TO service_role;

CREATE OR REPLACE FUNCTION public.cleanup_gis_sync_logs()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_nulled integer := 0;
  v_deleted integer := 0;
BEGIN
  -- Payload diet: strip request_payload on successful syncs older than 24h
  UPDATE public.gis_sync_logs
  SET request_payload = NULL
  WHERE success = true
    AND request_payload IS NOT NULL
    AND triggered_at < now() - interval '24 hours';
  GET DIAGNOSTICS v_nulled = ROW_COUNT;

  -- Retention: keep 7 days of sync logs
  DELETE FROM public.gis_sync_logs
  WHERE triggered_at < now() - interval '7 days';
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  RETURN jsonb_build_object('nulled_payloads', v_nulled, 'deleted_rows', v_deleted);
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_gis_sync_logs() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_gis_sync_logs() TO service_role;

CREATE OR REPLACE FUNCTION public.cleanup_cron_and_net_logs()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, cron, net
AS $$
DECLARE
  v_cron_deleted integer := 0;
  v_net_deleted integer := 0;
BEGIN
  DELETE FROM cron.job_run_details
  WHERE start_time < now() - interval '3 days';
  GET DIAGNOSTICS v_cron_deleted = ROW_COUNT;

  DELETE FROM net._http_response
  WHERE created < now() - interval '3 days';
  GET DIAGNOSTICS v_net_deleted = ROW_COUNT;

  RETURN jsonb_build_object('cron_deleted', v_cron_deleted, 'net_deleted', v_net_deleted);
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_cron_and_net_logs() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_cron_and_net_logs() TO service_role;

-- ---------------------------------------------------------------------------
-- 5. Update pg_cron jobs (URLs, retention windows, SQL guard, log pruning)
-- ---------------------------------------------------------------------------
SELECT cron.unschedule(jobid)
FROM cron.job
WHERE jobname IN (
  'retention-cleanup-export-cron',
  'historian-logs-cleanup-cron',
  'alarm-cleanup-cron',
  'gis-sync-logs-cleanup-cron',
  'cron-logs-cleanup-cron'
);

-- Daily Archive-Before-Delete & 36-month rolling cleanup via Edge Function
SELECT cron.schedule(
  'retention-cleanup-export-cron',
  '0 2 * * *',
  $$
  SELECT net.http_post(
    url       := 'https://tzuppdqvefvzgyrqstsy.supabase.co/functions/v1/export-historian-data',
    headers   := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-key', (SELECT cron_secret FROM public.gis_config ORDER BY created_at DESC LIMIT 1)
    ),
    body      := '{"action": "daily_check"}'::jsonb,
    timeout_milliseconds := 60000
  );
  $$
);

-- SQL-guarded raw log cleanup: only deletes closed months >60d with verified raw_monthly archive
SELECT cron.schedule(
  'historian-logs-cleanup-cron',
  '0 4 * * *',
  $$SELECT public.cleanup_verified_archived_raw_logs(60);$$
);

-- Alarms retained for 36 months (3 years)
SELECT cron.schedule(
  'alarm-cleanup-cron',
  '0 3 * * *',
  $$DELETE FROM public.alarms WHERE created_at < NOW() - INTERVAL '36 months';$$
);

-- GIS sync logs: >24h successful payloads stripped, >7d deleted
SELECT cron.schedule(
  'gis-sync-logs-cleanup-cron',
  '30 3 * * *',
  $$SELECT public.cleanup_gis_sync_logs();$$
);

-- pg_cron & pg_net internal logs pruned after 3 days
SELECT cron.schedule(
  'cron-logs-cleanup-cron',
  '30 4 * * *',
  $$SELECT public.cleanup_cron_and_net_logs();$$
);
