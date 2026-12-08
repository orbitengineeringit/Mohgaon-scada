# Mohgaon SCADA - Water Treatment Plant Monitoring System

Built with React + Vite + Supabase + Vercel

## Stack
- Frontend: React + TypeScript + Vite
- UI: shadcn/ui + TailwindCSS
- Backend: Supabase (PostgreSQL + Edge Functions)
- Hosting: Vercel
- MQTT: Orbit SCADA broker
- GIS: MP Urban GIS Portal (MPGARUD)

## Mohgaon health alerts

Production uses Supabase Cron and `scada-alert-monitor`. The Vercel frontend serves the SPA. The existing `scada-ingest` task captures MQTT in overlapping 75-second runs and stores the latest scaled readings in `telemetry_latest`. It also writes bounded packet evidence into the six alert-state rows so the separate monitor can evaluate continuity and distinguish collector failure from silent field stations. See the [Windows CMD deployment checklist](documentation/mohgaon-alert-deploy.md).

The alert capture and core collector share the engineering-unit mapper in `supabase/functions/scada-ingest/telemetry.ts`. Alert capture uses its configured PT minimum to accept zero drift down to −0.05 bar. Direct browser MQTT adds rounding, deadband, and rate-of-change clamping. Its gauges, inferred pump status, and some local alarms use those filtered readings.

### Station and tag inventory

| Station | Default topic | Commissioned MQTT process tags |
| --- | --- | --- |
| Intake Well | `mohgaon/intake` | `PT_1`, `PT_2`, `PT_3`, `RLT`, `EFM_FLOW`, `EFM` |
| Water Treatment Plant (WTP) | `mohgaon/wtp` | `BW_LT`, `CWR_LT`, `PT_1`, `PT_2`, `PT_3`, `RAW_EFM_FLOW`, `RAW_EFM`, `CLR_EFM_FLOW`, `CLR_EFM`, `RW_PH`, `RW_TB`, `CWR_PH`, `CWR_CL`, `CWR_TB`, `CWR_TEM` |
| OHT-1 (Ward No. 04, 300 kL) | `mohgaon/oht-1` | `PT`, `LT`, `EFM_FLOW` with `EFM_FLOW_2` fallback, `EFM_1_2` |
| OHT-2 (Ward No. 06, 500 kL) | `mohgaon/oht-2` | `PT`, `LT`, `EFM_FLOW` with `EFM_FLOW_2` fallback, `EFM_1_2` |
| OHT-3 (Ward No. 06, 200 kL) | `mohgaon/oht-3` | `PT`, `LT`, `EFM_FLOW` with `EFM_FLOW_2` fallback, `EFM_1_2` |
| OHT-4 (Ward No. 10, 200 kL) | `mohgaon/oht-4` | `PT`, `LT`, `EFM_FLOW` with `EFM_FLOW_2` fallback, `EFM_1_2` |

The repository defines no ESR, IPS, or booster station. Intake VT pumps 1–2 and WTP HT pumps 1–2 derive their state from pressure and are set to standby monitoring. The uninstalled energy meters, WTP HT pumps 3–4 and associated pressure tags are intentionally excluded. OHT valve graphics are inferred. PLC register `err` supplies quality information. Physical `RUN_FB`, `TRIP_FB`, valve feedback, and modem diagnostics have no verified register mappings in this repository.

### Configuration and operation

Edit [config/alertConfig.json](config/alertConfig.json) to set expected tags, engineering ranges and maintenance status. `mutedUntil` accepts a timestamp such as `2026-12-08T18:30:00+05:30` on a station or instrument. `intentionally_off` excludes a station or instrument from alerts. Use `expected: false` for a tag that may be absent from complete frames. The monitor treats legacy `TAG`/`VALUE` messages as individual samples.

The Intake and WTP pump displays infer ON from pressure strictly above 1.5 bar. Mohgaon’s PT-to-flow alert dependency is disabled pending site confirmation. To enable it after confirmation, set `dependsOnTag` to the relevant PT tag and `dependsOnAbove` to the confirmed pressure threshold on the flow tag. `activeWhenTag` gates flatline or identical-payload checks, and `maxDeltaPerMin` enables jump detection. The zero-collapse check requires a recent nonzero level and another positive process reading, followed by a complete zero frame that persists through debounce.

Set these production values through Supabase Edge Function Secrets. The existing collector keeps using its configured MQTT broker credentials and topics.

| Variable | Value |
| --- | --- |
| `SLACK_ALERT_WEBHOOK_URL` | Incoming webhook configured for `#alerts-all-sites` |
| `ALERT_SITE_NAME` | `Mohgaon` |
| `ALERT_DRY_RUN` | `true` during verification |
| `ALERT_DAILY_DIGEST_MINUTE_OFFSET` | `4` for 09:04 IST. Allocate a distinct minute for each site. |
| `ALERT_CRON_SECRET` | Generated credential used to authenticate the monitor endpoint. The deployment checklist provisions a copy in Supabase Vault for `pg_cron`. |

A station that has received no live packet counts as offline after broker subscriptions and warmup. Its warning and critical thresholds are 20 minutes and six hours of monitored silence after warmup. If the 09:04 IST digest falls during warmup, the worker reports the station counts on the first eligible sweep. A disconnected broker leaves station counts unconfirmed.

Each Edge sweep reads the six indexed rows, checkpoints state and attempts at most one bundled Slack POST. The queue persists `Retry-After` across cold invocations. A network timeout after Slack accepted a request can cause a duplicate on retry. Warning and critical delivery also allow for a 30-second collection buffer and the next five-minute sweep.

Run `npm run test:alerts` for the deterministic suite. `npm run alerts:monitor` remains available as a local diagnostic runner. Production scheduling and webhook verification use the Edge endpoint in the deployment checklist.

