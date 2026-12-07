# NutsNews Observability

Private production dashboard at [observability.nutsnews.com](https://observability.nutsnews.com/). The collector monitors NutsNews continuously, sends a daily status report at **8:00 a.m. America/New_York**, and sends incident and recovery emails when check severity changes.

The daily email leads with active issues and publishing totals. It includes a seven-day chart based on public publication timestamps in New York time, RSS and server resource bars, and component details. Charts are built into the email markup so Gmail can display them with images disabled. A readable plain-text version accompanies the HTML. If publication history cannot be retrieved, the report still sends with the chart marked unavailable.

## Production checks

| Signal | How it is checked | When it alerts |
| --- | --- | --- |
| Homepage and article API | Public HTTPS, expected HTML, valid article JSON | On a failing 30-second poll |
| Publishing | Latest actual publish timestamp in production PostgreSQL and agreement with the public API | Degraded at 6 hours, critical at 12 hours, or when a newer backend publication remains missing from the API |
| Edge feed | Snapshot exists, is populated, and is fresh | Degraded at 6 hours, critical at 12 hours or when missing |
| Database and scheduler | Authenticated read through the production API, newest scheduled run, and recent shard activity | DB read failure, scheduled-run failure, degraded at 12 minutes with no run, critical at 20 minutes |
| RSS sources | Latest status and age for active sources | Degraded below 60% healthy and critical below 25%. Sampled every 5 minutes |
| Home AI and OpenAI fallback | Primary endpoint health and recorded fallback production decisions | Primary unavailable, fallback technical error, including an HTTP 429 |
| Backup and restore | Latest successful backend backup and Grafana metrics for verification and restore drill | Unhealthy verification or restore, missing telemetry, or overdue backup. Sampled every 5 minutes |
| VPS and email | Disk, available memory, CPU load, and last mail handoff | Resource exhaustion or mail delivery failure |
| External heartbeat | Grafana Cloud Synthetics calls the monitor's health endpoint | Dashboard web process or collector unavailable, independent of this VPS |

The fallback check observes real Worker reviews and creates no billable LLM requests. Healthy editorial rejections count as successful AI responses, while technical failures open incidents. A quiet interval appears as unknown when there is no recent evidence. The public heartbeat exposes only HTTP 200 or 503 with a generic body.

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

The monitor owns the persistent state and outbox at `/var/lib/nutsnews-observability/state.json`. The web user can read the snapshot through the service group. It has no access to the backend and email credentials. Resend uses a dedicated domain-scoped sending key and idempotency keys. Unsent reports and notifications remain queued across service restarts.

To send the configured recipient a fresh layout preview, run the collector entry point with `--send-preview` and the monitor service's environment. The preview does not advance the daily schedule or write collector state.

For deployment and incident procedures, see the [NutsNews documentation repository](https://github.com/ramideltoro/nutsnews-docs).
