# Deploying OuranaMail to `mail.aicqd.com`

OuranaMail ships as a single Docker container serving both the compiled React Web UI and the Express + MCP + Scheduler backend on port `4545`.

## 1. DNS Setup
Point `mail.aicqd.com` (`A` or `CNAME`) to your host (e.g., Azure App Service Linux, Azure Container Apps, Fly.io, or a Linux VPS with Caddy/Nginx TLS).

> **Deployment Isolation Note:** Host `mail.aicqd.com` independently from your primary marketing website (`www.aicqd.com`) and other web apps so mail data and credentials stay strictly isolated.

## 2. Required Production Environment Variables
```env
NODE_ENV=production
PORT=4545
OURANAMAIL_DB_PATH=/data/ouranamail.db
OURANAMAIL_MASTER_KEY=<64-hex-char-random-key>
OURANAMAIL_ADMIN_TOKEN=<strong-random-admin-password>
OURANAMAIL_PUBLIC_URL=https://mail.aicqd.com
OURANAMAIL_SCHEDULER_INTERVAL_MS=15000
```

## 3. Launch with Docker Compose
```bash
docker compose up -d --build
```
Mount a persistent volume to `/data` so your encrypted SQLite database and scheduled email queue survive restarts.
