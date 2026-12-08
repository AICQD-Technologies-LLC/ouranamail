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
Mount a persistent volume to `/data` so your encrypted SQLite database, scheduled email queue, and stored email attachments (`data/attachments/`) survive restarts. **Include `/data` in your regular backups** so pending scheduled emails and their attachment snapshots are preserved.

## 4. Attachment Security on Self-Hosted Servers
- Local filesystem `path` attachments are **disabled by default (`403`)** whenever `NODE_ENV=production` or `OURANAMAIL_HOST` is not a loopback address (`127.0.0.1`, `::1`, `localhost`), preventing plain reverse proxies (`nginx proxy_pass` without forwarding headers) from making remote HTTP requests look local.
- To allow server-side `path` attachments in production, explicitly configure `OURANAMAIL_ATTACHMENT_ROOTS` (colon-separated on Linux/macOS, semicolon-separated on Windows); only files whose real path (after following symlinks) resolves inside those roots—and does not match the sensitive-file block list—are allowed.
- Browser uploads and remote MCP `content_base64` attachments continue to work regardless of `OURANAMAIL_ATTACHMENT_ROOTS`.
