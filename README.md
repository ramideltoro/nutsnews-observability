# NutsNews Observability

Private production dashboard at [observability.nutsnews.com](https://observability.nutsnews.com/). The collector monitors NutsNews continuously, sends a daily status report at **8:00 a.m. America/New_York**, and sends incident and recovery emails when check severity changes.

The daily email leads with active issues and publishing totals. It includes a seven-day chart based on public publication timestamps in New York time, RSS and server resource bars, and component details. Charts are built into the email markup so Gmail can display them with images disabled. A readable plain-text version accompanies the HTML. If publication history cannot be retrieved, the report still sends with the chart marked unavailable.

## Production checks

| Signal | How it is checked | When it alerts |
| --- | --- | --- |
| Homepage and article API | Public HTTPS, expected HTML, valid article JSON | On a failing 30-second poll |
| Publishing | Latest actual publish timestamp in production PostgreSQL | Degraded at 6 hours and critical at 12 hours |
| Database snapshot and public feed delivery | Compare the newest publishable article, materialized snapshot, and public API separately | Degraded after 5 minutes and critical after 15 minutes |
| Edge feed | Compare the published Cloudflare snapshot with the materialized database snapshot | Lag warns at 3 hours and becomes critical at 6 hours, confirmed over three probes. Probe failures retain their own checks |
| Translated edge feeds | Check French, Japanese, Swiss German, German, and Greek against the database snapshot | Lag warns at 3 hours and becomes critical at 6 hours. Sampled every 5 minutes |
| VPS origin and DNS failover controller | Check primary origin readiness directly and the controller heartbeat | When readiness or the controller heartbeat fails |
| Vercel failover origin | Validate the standby origin's public readiness response | On failed readiness, including disabled deployments. Sampled every 5 minutes |
| Netlify production standby | Validate readiness and record the deployment commit at `nutsnews-standby.netlify.app/readyz` | On failed production readiness. Sampled every 5 minutes |
| Database and scheduler | Authenticated read through the production API, newest scheduled run, and recent shard activity | DB read failure, scheduled-run failure, degraded at 12 minutes with no run, critical at 20 minutes |
| RSS sources | Latest status and age for active sources | Degraded below 85% healthy and critical below 25%. Sampled every 5 minutes |
| Primary AI and OpenAI fallback | Verify the primary endpoint and installed Qwen model, and check recorded fallback production decisions | Primary unavailable, fallback technical error, including an HTTP 429 |
| Backup and restore | Latest successful backend backup and Grafana metrics for verification and restore drill | Unhealthy verification or restore, missing telemetry, or overdue backup. Sampled every 5 minutes |
| VPS and email | Disk, available memory, CPU load, and last mail handoff | Resource exhaustion or mail delivery failure |
| VPS out-of-memory events | Use the operations collector's kernel evidence to count processes killed in the past 24 hours | Warning on one kill, critical on repeated kills. Sampled every 5 minutes |
| External heartbeat | Grafana Cloud Synthetics calls the monitor's health endpoint | Dashboard web process or collector unavailable, independent of this VPS |

The fallback check observes real Worker reviews and creates no billable LLM requests. Healthy editorial rejections count as successful AI responses, while technical failures open incidents. A quiet interval appears as unknown when there is no recent evidence. The public heartbeat exposes only HTTP 200 or 503 with a generic body.

The primary AI reviewer runs on the VPS in a dedicated tunnel. Deployment files for the reviewer and Ollama are in `deploy/reviewer`. Deploy the matching `local-ai-service/server.mjs` from the NutsNews Worker repository to `/opt/nutsnews-article-ai/server.mjs`. The Qwen model and Ollama listener remain on loopback. Configure the reviewer and tunnel credentials in root-owned files under `/etc/nutsnews-article-ai`.

## Google access

Use a Google OAuth **Web application** client with the following authorized redirect URI.

```
https://observability.nutsnews.com/api/auth/callback/google
```

The dashboard requests OpenID and email scopes through authorization code and PKCE. It verifies Google token signature, audience, issuer, expiry, nonce, and the verified email address. The exact configured email is the only allowed identity. Session cookies are HTTPS-only, HttpOnly, and host-only, and the private dashboard signals no-store to browsers and CDNs.

## Deployment

The production host is the NutsNews VPS. The dashboard binds to loopback port 4727 behind a dedicated, remotely managed Cloudflare Tunnel. No public origin port or existing Caddy change is required. Node.js 22+ is required. The Cloudflare connector binary is installed at `/usr/local/bin/nutsnews-observability-cloudflared`.

1. Run `npm test`.
2. On the VPS, install a checked-out release using `sudo ./deploy/install.sh "$(pwd)"`.
3. Provision root-owned files with mode 0600 under `/etc/nutsnews-observability/`. See `.env.example` for the environment files. Put the dedicated Cloudflare Tunnel token in `tunnel-token`.
4. Enable and start `nutsnews-observability-monitor.service`, `nutsnews-observability-web.service`, and `nutsnews-observability-tunnel.service`.
5. Route the tunnel ingress for `observability.nutsnews.com` to `http://127.0.0.1:4727`, publish the proxied DNS record, and verify HTTPS. Configure Grafana Cloud Synthetics to expect the `ok` response body on `/healthz`.
6. Confirm the phone or desktop Google flow, deny an unlisted account, and confirm the daily report and incident emails.

The monitor owns the persistent state and outbox at `/var/lib/nutsnews-observability/state.json`. The web user can read the snapshot through the service group. It has no access to the backend and email credentials. Unsent reports and notifications remain queued across service restarts.

### Cloudflare email

The monitor sends reports, incident alerts, and recoveries to a dedicated Worker with a Cloudflare Email Service binding. Verify the destination in Cloudflare Email Service before deploying. The binding restricts the sender and destination, and the Worker accepts submissions authenticated with `MAIL_GATEWAY_TOKEN`. Durable Object receipts deduplicate retries of accepted messages for 24 hours.

Deploy the email Worker with `node deploy/provision-mail-worker.mjs`. Provide `CLOUDFLARE_ACCOUNT_ID`, a Cloudflare API token with Workers deployment access, `MAIL_FROM_ADDRESS`, `MAIL_TO_ADDRESS`, and a random URL-safe `MAIL_GATEWAY_TOKEN` of at least 43 characters. Put the Worker URL and the same gateway token in the monitor's root-owned `monitor.env`. Run `--send-preview` with the monitor environment to verify acceptance before restarting the collector.

To send the configured recipient a fresh layout preview, run the collector entry point with `--send-preview` and the monitor service's environment. The preview does not advance the daily schedule or write collector state.

For deployment and incident procedures, see the [NutsNews documentation repository](https://github.com/ramideltoro/nutsnews-docs).
