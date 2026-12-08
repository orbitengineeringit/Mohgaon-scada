# Mohgaon alert deployment from Windows CMD

Run these commands in an interactive `cmd.exe` from the repository root. Use Node.js 22.18 or newer, Git, `curl.exe`, and a current Supabase CLI. Run each block in order and check its result before continuing. The first rollout keeps the cron job dormant until the final authenticated `configure` request provisions its token in Vault.

## 1. Local preflight and Edge secrets

```bat
copy /Y config\alertConfig.json supabase\functions\_shared\alertConfig.json
npm run test:alerts
node --test "tests/*.test.cjs"
npm run build
git status --short
git check-ignore --no-index .env data\alert-state.json supabase\.temp\project-ref
```

```bat
set "ALERT_PROJECT_REF=tzuppdqvefvzgyrqstsy"
set "ALERT_FUNCTION_URL=https://%ALERT_PROJECT_REF%.supabase.co/functions/v1/scada-alert-monitor"
for /f %I in ('node -p "require('node:crypto').randomBytes(32).toString('hex')"') do set "ALERT_CRON_SECRET=%I"
supabase login
supabase link --project-ref %ALERT_PROJECT_REF%
powershell -NoProfile -Command "$s=Read-Host 'Paste the Slack incoming webhook for alerts-all-sites' -AsSecureString; $w=[Net.NetworkCredential]::new('', $s).Password; supabase secrets set ('SLACK_ALERT_WEBHOOK_URL='+$w) ('ALERT_CRON_SECRET='+$env:ALERT_CRON_SECRET) 'ALERT_SITE_NAME=Mohgaon' 'ALERT_DRY_RUN=true' 'ALERT_DAILY_DIGEST_MINUTE_OFFSET=4' --project-ref $env:ALERT_PROJECT_REF; exit $LASTEXITCODE"
```

The Slack prompt is masked. Keep this CMD window open until the endpoint tests and cron configuration are complete. Set production alert configuration in Supabase Edge secrets. If the ignored local `.env` still contains the old worker's alert entries, remove those entries after the Edge values are configured.

## 2. Review and apply the migration

```bat
supabase db push --dry-run
```

Confirm the pending list contains the expected `20261208120000_scada_alert_monitor.sql` migration. Review any other pending migration before applying it. The alert migration creates six state rows, restricted RPCs and one dormant cron job.

```bat
supabase db push
```

## 3. Deploy the monitor and updated collector

```bat
supabase functions deploy scada-alert-monitor --project-ref %ALERT_PROJECT_REF% --no-verify-jwt --use-api
supabase functions deploy scada-ingest --project-ref %ALERT_PROJECT_REF% --no-verify-jwt --use-api
```

Both functions use server-only headers for their cron routes. The existing collector still uses its existing `x-cron-key`. The new monitor uses `x-alert-cron-secret`. Deploying `scada-ingest` is required for the six station rows to receive packet and collector status evidence.

## 4. Test delivery and activate the schedule

```bat
curl.exe --fail-with-body --silent --show-error -X POST "%ALERT_FUNCTION_URL%" -H "x-alert-cron-secret: %ALERT_CRON_SECRET%" -H "Content-Type: application/json" --data "{\"mode\":\"test\"}"
```

Expect `dryRun:true` and `delivery:"sent"` from the simulation. Confirm no Slack message appears. Then enable live delivery and issue a single test request.

```bat
supabase secrets set ALERT_DRY_RUN=false --project-ref %ALERT_PROJECT_REF%
curl.exe --fail-with-body --silent --show-error -X POST "%ALERT_FUNCTION_URL%" -H "x-alert-cron-secret: %ALERT_CRON_SECRET%" -H "Content-Type: application/json" --data "{\"mode\":\"test\"}"
```

Expect `dryRun:false` and `delivery:"sent"`. Confirm that the one message appears in `#alerts-all-sites`. If the POST outcome is uncertain, inspect Slack before sending another test. Once verified, enable the five-minute schedule by provisioning the cron token.

```bat
curl.exe --fail-with-body --silent --show-error -X POST "%ALERT_FUNCTION_URL%" -H "x-alert-cron-secret: %ALERT_CRON_SECRET%" -H "Content-Type: application/json" --data "{\"mode\":\"configure\"}"
set "ALERT_CRON_SECRET="
```

Expect `configured:true`. In Supabase Cron, check the next run of `mohgaon-scada-alert-monitor`, then check the Edge logs for its response. Cron evaluates at minutes ending in 4 or 9, with the daily digest due at 09:04 IST. A successful manual Slack test verifies the webhook. The scheduled sweep verifies the collector and station evidence.

## 5. Review the commit and push to Vercel

The existing `supabase/.temp` entries are local CLI metadata. `git rm --cached` removes them from the next commit while preserving the local linked-project files.

```bat
git rm -r --cached --ignore-unmatch -- supabase/.temp
git add -- .gitignore README.md package.json config/alertConfig.json documentation/mohgaon-alert-deploy.md scripts/test-slack-alerts.js server/alerts supabase/config.toml supabase/functions/_shared supabase/functions/scada-alert-monitor supabase/functions/scada-ingest supabase/migrations/20261208120000_scada_alert_monitor.sql tests/scada-alert-monitor.test.js tests/telemetry.test.cjs
git diff --cached --check
git diff --cached --stat
git status --short
git ls-files -- .env ".env.*" "data/*" "supabase/.temp/*"
```

Check the staged file list before committing. Use the production branch connected to Vercel. This repository is on `main`.

```bat
git commit -m "Run Mohgaon SCADA alerts on Supabase Cron"
git push origin main
```

Verify the Vercel production build and the sign-in page. GitHub pushes trigger the Vercel frontend deployment. Supabase migrations and Edge functions follow the explicit steps above.
