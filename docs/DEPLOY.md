# Self-Hosting & Deploying OuranaMail (`https://<your-domain>`)

OuranaMail ships as a single non-root Docker container serving both the compiled React Web UI and the Express + MCP + Scheduler backend on port `4545`.

> **Subdomain Rule:** Do not host the app on the same domain as a static site; use a separate subdomain (for example, `app.<your-domain>` for the OuranaMail server if `mail.<your-domain>` serves a static landing page).

## 1. DNS & HTTPS Setup
Point `<your-domain>` (`A` or `CNAME`) to your host (e.g. Azure Container Apps, Azure App Service Linux, Fly.io, or a Linux VPS behind Caddy/Nginx TLS). Always terminate HTTPS in front of OuranaMail on public networks.

## 2. Required Production Environment Variables
In `NODE_ENV=production`, OuranaMail refuses to start unless both `OURANAMAIL_MASTER_KEY` (64 hex chars) and `OURANAMAIL_ADMIN_TOKEN` are set:

```env
NODE_ENV=production
PORT=4545
OURANAMAIL_HOST=0.0.0.0
OURANAMAIL_DB_PATH=/data/ouranamail.db
OURANAMAIL_MASTER_KEY=<64-hex-char-random-key>
OURANAMAIL_ADMIN_TOKEN=<strong-random-admin-password>
OURANAMAIL_PUBLIC_URL=https://<your-domain>
OURANAMAIL_SCHEDULER_INTERVAL_MS=15000
```

## 3. Launch with Docker Compose
```bash
docker compose up -d --build
```
Mount a persistent volume to `/data` so your encrypted SQLite database and scheduled email queue survive restarts.
