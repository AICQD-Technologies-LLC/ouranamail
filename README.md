# OuranaMail

> **Open-source, self-hostable AI-native email client & universal MCP gateway** — plug in Antigravity, Claude, Cursor, or any MCP-compatible agent with server-side **Schedule Send** and a **Human-in-the-Loop Approval Outbox**.

Homepage: https://mail.aicqd.com

---

## Why OuranaMail?

Most AI email apps lock you into a single vendor's AI model, lack server-side scheduled sending for standard IMAP/SMTP mailboxes, or force risky all-or-nothing permissions.

**OuranaMail** gives you:
- **Any IMAP/SMTP Mailbox, Day 1:** Connect custom-domain mailboxes, Heartland Web Hosting, Fastmail, iCloud, Gmail (App Passwords), or any host that allows IMAP/SMTP password sign-in, with **AES-256-GCM encrypted credentials** at rest. *(Microsoft 365 / Exchange Online requires OAuth for IMAP and SMTP and is not supported yet.)*
- **Universal AI Plug-In Layer (MCP + REST):** Built-in **Model Context Protocol (MCP)** server (`Streamable HTTP /mcp` and `stdio`) for Antigravity, Claude, Cursor, or any MCP-compatible agent with granular scoped Bearer tokens (`mail.read`, `mail.draft`, `mail.schedule`, `mail.send`).
- **Human-in-the-Loop Safety Gate:** AI agents can read threads, draft replies, and queue timezone-aware scheduled sends—landing in your **AI Approval Queue** by default until you click **Approve**.
- **True Server-Side Schedule Send:** Reliable background scheduler with IANA timezone conversion, stuck-send recovery, and transient SMTP retries (1m / 5m / 15m backoff) even when your browser or AI tool is closed.
- **Zero-Compile Setup:** Powered by Node.js's built-in `node:sqlite` (`22.13+` / `24 LTS`)—no C++ build tools required on Windows, macOS, or Linux.

---

## Quick Start (Windows, macOS & Linux)

### Prerequisites
- **Node.js `>= 22.13.0`** (recommended: [Node.js 24 LTS](https://nodejs.org/)) — or Docker

### Option 1: One-Line Installer (Downloads & Checks SHA-256)
- **Windows (PowerShell):**
  ```powershell
  irm https://mail.aicqd.com/install.ps1 | iex
  ```
- **macOS & Linux (Terminal):**
  ```bash
  curl -fsSL https://mail.aicqd.com/install.sh | bash
  ```

The installer checks the zip against `checksums.txt` from the same server; for stronger assurance, compare the hash with the one published in the GitHub release notes.

### Option 2: Double-Click Launch (After Downloading `.zip` from `mail.aicqd.com`)
Unzip `ouranamail-v0.1.3.zip` anywhere, then:
- **Windows:** Double-click **`start-windows.bat`**
- **macOS:** Double-click **`Start-OuranaMail.command`** *(first time: right-click -> Open)*
- **Linux:** Run **`./start-linux.sh`**

The launcher automatically checks Node.js, creates `.env` on first run, installs dependencies, builds the app, starts OuranaMail **in the background** on `http://127.0.0.1:4545`, and opens your browser. **You can safely close the terminal window** — email sync and scheduled sends keep running in the background (logs are saved to `data/ouranamail.log`).

### Background Mode & Auto-Start on Login
- **Check status:** `npm run status`
- **Stop background server:** `npm run stop` *(or double-click `stop-windows.bat` on Windows)*
- **Restart:** `npm run restart`
- **Run in foreground (live console logs):** `npm run launch:fg` *(or `node scripts/launch.mjs --foreground`)*
- **Auto-start silently when you log in** *(Windows Startup folder, macOS `launchd`, Linux `systemd --user` — no admin rights needed)*:
  ```bash
  npm run service:install     # enable silent background auto-start on login
  npm run service:uninstall   # disable and remove auto-start
  ```

### Option 3: Developer Clone from GitHub
```bash
git clone https://github.com/AICQD-Technologies-LLC/ouranamail.git
cd ouranamail
npm run launch   # or: npm install && npm run dev
```
- Web UI (dev): `http://localhost:5175` | Production / Launcher: `http://127.0.0.1:4545`
- API + MCP Server: `http://127.0.0.1:4545` (`/api/*` and `/mcp`)

By default, OuranaMail binds to **`OURANAMAIL_HOST=127.0.0.1`** (loopback-only). If `OURANAMAIL_ADMIN_TOKEN` is left blank in local development, the server automatically generates a random admin token on first start, stores it at `data/.admin-token` (`mode 0600`), prints a one-click local sign-in URL (`http://127.0.0.1:4545/#token=...`) in the terminal, and `npm run launch` opens it automatically (the Web UI saves the token to `localStorage` and strips `#token` from the address bar). Unauthenticated requests are always rejected—even from `127.0.0.1`.

### Self-Host with Docker
```bash
cp .env.example .env
# Generate a 64-hex-char OURANAMAIL_MASTER_KEY and set OURANAMAIL_ADMIN_TOKEN in .env
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
docker compose up -d --build
```
In `NODE_ENV=production` (or whenever `OURANAMAIL_HOST` is non-loopback), OuranaMail **refuses to start** unless both `OURANAMAIL_ADMIN_TOKEN` and a 64-hex-char `OURANAMAIL_MASTER_KEY` are configured. Docker sets `OURANAMAIL_HOST=0.0.0.0` automatically and runs as the non-root `node` user. See [docs/DEPLOY.md](./docs/DEPLOY.md) for self-hosting instructions.

---

## Plugging In Any AI Tool (MCP)

1. Open **AI / MCP Plugins** in the OuranaMail sidebar.
2. Create a scoped token.
   > **Security Warning:** Do **NOT** grant `mail.send` to AI agent tokens if you want the Human-in-the-Loop approval gate to be meaningful! Granting `mail.send` allows an agent to approve and send emails directly without human confirmation. For safe agent workflows, grant only `mail.read`, `mail.draft`, and `mail.schedule`.
3. Add OuranaMail to Antigravity, Claude Desktop, Cursor, or any MCP-compatible client. See [docs/MCP_SETUP.md](./docs/MCP_SETUP.md) for copy-paste configs.

### Built-In MCP Tools
| Tool | Scope Required | Description |
| :--- | :--- | :--- |
| `ouranamail_list_accounts` | `mail.read` | List configured email accounts (never returns passwords) |
| `ouranamail_list_messages` | `mail.read` | List inbox/folder messages from SQLite cache |
| `ouranamail_search_messages` | `mail.read` | Search messages by sender, subject, or body |
| `ouranamail_read_message` | `mail.read` | Read full message headers & plain-text content |
| `ouranamail_sync_account` | `mail.read` | Trigger live IMAP sync for an account |
| `ouranamail_create_draft` | `mail.draft` | Create an editable draft in OuranaMail |
| `ouranamail_schedule_email` | `mail.schedule` | Queue a scheduled email (enters **AI Approval Queue** by default) |
| `ouranamail_list_queue` | `mail.read` | Inspect pending approvals, scheduled sends, and sent items |
| `ouranamail_approve_email` | `mail.send` | Approve a draft/pending email for immediate or scheduled delivery |

---

## Security Architecture
- **Loopback Binding, Mandatory Auth & DNS-Rebinding / Origin Defense:** Binds to `127.0.0.1` by default (`OURANAMAIL_HOST`), validates the `Host` header, enforces a strict CORS/Origin allow-list (rejecting foreign origins on `/api` and `/mcp` with `403`), requires token authentication on every request (auto-generating `data/.admin-token` locally with zero unauthenticated loopback fallback), and compares admin tokens using `crypto.timingSafeEqual`.
- **Credentials at Rest:** IMAP/SMTP passwords are encrypted with **AES-256-GCM** using a random 96-bit IV per record. In development, an unconfigured key auto-generates a persistent random key at `data/.master-key` (`0600`); production strictly requires a 64-hex-char `OURANAMAIL_MASTER_KEY`.
- **Hashed API Tokens & Guarded Approval Queue:** Bearer tokens (`om_live_...`) are stored as SHA-256 hashes and shown only once. Non-admin tokens cannot edit already-approved (`scheduled`) emails, every recipient (`To`, `CC`, `BCC`) is visible before approval, and optimistic concurrency (`expected_updated_at`) blocks approval races.
- **Privacy-First HTML Mail Reader:** Incoming HTML emails are sanitized with DOMPurify inside a sandboxed `<iframe>`, blocking remote images, CSS `url(...)`, and tracking pixels by default—with an explicit per-message **"Load images"** toggle when you trust the sender.
- **Complete Audit Log:** Every MCP tool call (including read/search tools), approval, recipient edit, delete, and delivery event is logged with actor, action, and timestamp.

---

## License
MIT License — see [LICENSE](./LICENSE).
