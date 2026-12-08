-- Six fixed rows. The intake row also carries site-level delivery and leases.
CREATE TABLE public.scada_alert_state (
  station_id text PRIMARY KEY CHECK (station_id IN ('INTAKE', 'WTP', 'OHT1', 'OHT2', 'OHT3', 'OHT4')),
  frames jsonb NOT NULL DEFAULT '[]',
  transport jsonb NOT NULL DEFAULT '[]',
  collector_owner uuid,
  collector_until timestamptz,
  collector_through bigint,
  sweep_owner uuid,
  sweep_until timestamptz,
  monitor jsonb,
  CHECK (station_id = 'INTAKE' OR (transport = '[]' AND collector_owner IS NULL AND
    collector_until IS NULL AND collector_through IS NULL AND sweep_owner IS NULL AND sweep_until IS NULL AND monitor IS NULL))
);

ALTER TABLE public.scada_alert_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.scada_alert_state FROM PUBLIC, anon, authenticated;

INSERT INTO public.scada_alert_state (station_id)
VALUES ('INTAKE'), ('WTP'), ('OHT1'), ('OHT2'), ('OHT3'), ('OHT4');

-- Serialize the overlapping MQTT listeners' alert batches. The same listener
-- owns capture until it finishes or misses renewals. The cutoff prevents the
-- replacement listener from counting packets already observed in the overlap.
CREATE FUNCTION public.scada_alert_capture(
  p_owner uuid, p_at bigint, p_ready boolean, p_frames jsonb, p_finish boolean
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  site public.scada_alert_state%ROWTYPE;
  cutoff bigint;
  now_ms bigint := floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint;
  packet_batch record;
BEGIN
  IF p_owner IS NULL OR p_at IS NULL OR p_ready IS NULL OR p_finish IS NULL OR
     p_at < now_ms - 120000 OR p_at > now_ms + 10000 OR jsonb_typeof(p_frames) IS DISTINCT FROM 'array' OR
     jsonb_array_length(p_frames) > 240 THEN
    RETURN false;
  END IF;

  SELECT * INTO site FROM public.scada_alert_state WHERE station_id = 'INTAKE' FOR UPDATE;
  IF (site.collector_owner IS DISTINCT FROM p_owner AND site.collector_until > clock_timestamp()) OR
     p_at <= COALESCE(site.collector_through, 0) THEN
    RETURN false;
  END IF;
  cutoff := COALESCE(site.collector_through, p_at - 120000);

  FOR packet_batch IN
    SELECT packet->>'stationId' AS station_id, jsonb_agg(packet ORDER BY (packet->>'at')::bigint) AS frames
    FROM jsonb_array_elements(p_frames) AS batch(packet)
    WHERE packet->>'stationId' IN ('INTAKE', 'WTP', 'OHT1', 'OHT2', 'OHT3', 'OHT4')
      AND (packet->>'at')::bigint > cutoff AND (packet->>'at')::bigint <= p_at
      AND octet_length(packet::text) <= 10000
    GROUP BY packet->>'stationId'
  LOOP
    UPDATE public.scada_alert_state AS s
    SET frames = COALESCE((
      SELECT jsonb_agg(packet ORDER BY (packet->>'at')::bigint)
      FROM (
        SELECT packet FROM jsonb_array_elements(s.frames || packet_batch.frames) AS entries(packet)
        WHERE (packet->>'at')::bigint >= p_at - 2100000
        ORDER BY (packet->>'at')::bigint DESC LIMIT 128
      ) AS recent
    ), '[]')
    WHERE s.station_id = packet_batch.station_id;
  END LOOP;

  UPDATE public.scada_alert_state AS s SET
    transport = (SELECT jsonb_agg(pulse ORDER BY (pulse->>'at')::bigint) FROM (
      SELECT pulse FROM jsonb_array_elements(s.transport || jsonb_build_array(jsonb_build_object('at', p_at, 'ready', p_ready))) AS entries(pulse)
      WHERE (pulse->>'at')::bigint >= p_at - 2100000
      ORDER BY (pulse->>'at')::bigint DESC LIMIT 128
    ) AS recent),
    collector_owner = p_owner,
    collector_until = clock_timestamp() + CASE WHEN p_finish THEN interval '0 seconds' ELSE interval '22 seconds' END,
    collector_through = p_at
  WHERE station_id = 'INTAKE';
  RETURN true;
END $$;

CREATE FUNCTION public.scada_alert_claim(p_owner uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE state jsonb;
BEGIN
  UPDATE public.scada_alert_state SET sweep_owner = p_owner, sweep_until = clock_timestamp() + interval '60 seconds'
  WHERE station_id = 'INTAKE' AND (sweep_until IS NULL OR sweep_until <= clock_timestamp())
  RETURNING monitor INTO state;
  IF NOT FOUND THEN RETURN NULL; END IF;

  RETURN (SELECT jsonb_build_object('state', state,
    'stations', jsonb_object_agg(station_id, frames),
    'transport', jsonb_agg(transport) FILTER (WHERE station_id = 'INTAKE')->0)
    FROM public.scada_alert_state);
END $$;

CREATE FUNCTION public.scada_alert_commit(p_owner uuid, p_monitor jsonb, p_release boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF jsonb_typeof(p_monitor) IS DISTINCT FROM 'object' OR octet_length(p_monitor::text) > 524288 THEN
    RAISE EXCEPTION 'Invalid alert monitor checkpoint';
  END IF;
  UPDATE public.scada_alert_state SET
    monitor = p_monitor,
    sweep_owner = CASE WHEN p_release THEN NULL ELSE sweep_owner END,
    sweep_until = CASE WHEN p_release THEN NULL ELSE sweep_until END
  WHERE station_id = 'INTAKE' AND sweep_owner = p_owner AND sweep_until > clock_timestamp();
  RETURN FOUND;
END $$;

-- Provision the same narrowly scoped cron credential from Edge secrets into
-- Vault once deployment is verified. Slack credentials never enter Postgres.
CREATE FUNCTION public.scada_alert_configure_cron(p_secret text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE secret_id uuid;
BEGIN
  IF p_secret IS NULL OR length(p_secret) < 32 THEN RAISE EXCEPTION 'Invalid alert cron credential'; END IF;
  SELECT id INTO secret_id FROM vault.secrets WHERE name = 'mohgaon_alert_cron_secret';
  IF secret_id IS NULL THEN
    PERFORM vault.create_secret(p_secret, 'mohgaon_alert_cron_secret', 'Mohgaon alert monitor cron credential');
  ELSE
    PERFORM vault.update_secret(secret_id, p_secret);
  END IF;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION public.scada_alert_capture(uuid,bigint,boolean,jsonb,boolean),
  public.scada_alert_claim(uuid), public.scada_alert_commit(uuid,jsonb,boolean), public.scada_alert_configure_cron(text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.scada_alert_capture(uuid,bigint,boolean,jsonb,boolean),
  public.scada_alert_claim(uuid), public.scada_alert_commit(uuid,jsonb,boolean), public.scada_alert_configure_cron(text)
  TO service_role;

-- Mohgaon runs on minutes ending in 4 or 9. 03:34 UTC is 09:04 IST.
-- Before the explicit configure call populates Vault this job sends nothing.
SELECT cron.schedule('mohgaon-scada-alert-monitor', '4-59/5 * * * *', $job$
  SELECT net.http_post(
    url := 'https://tzuppdqvefvzgyrqstsy.supabase.co/functions/v1/scada-alert-monitor',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-alert-cron-secret', decrypted_secret),
    body := '{"mode":"sweep"}'::jsonb,
    timeout_milliseconds := 20000
  )
  FROM vault.decrypted_secrets
  WHERE name = 'mohgaon_alert_cron_secret';
$job$);
