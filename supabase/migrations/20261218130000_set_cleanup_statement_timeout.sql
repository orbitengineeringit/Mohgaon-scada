-- Ensure cleanup_verified_archived_raw_logs has a 60s statement_timeout
-- even when invoked via PostgREST RPC (whose default role timeout is ~8s).
CREATE OR REPLACE FUNCTION public.cleanup_verified_archived_raw_logs(
  p_retention_days integer DEFAULT 60
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '60s'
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
