-- Add nullable diagnostics column to gis_sync_logs so operators can see why
-- individual tags were omitted from a Garud sync (no_data, stale, fault, out_of_range).
ALTER TABLE public.gis_sync_logs
  ADD COLUMN IF NOT EXISTS invalid_readings jsonb;
