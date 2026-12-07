# OuranaMail

> **Open-source, self-hostable AI-native email client & universal MCP gateway** — plug in *any* AI tool (Antigravity, Claude, ChatGPT, Cursor, or custom agents) with server-side **Schedule Send** and a **Human-in-the-Loop Approval Outbox**.

---

## Why OuranaMail?

Most AI email apps lock you into a single vendor's AI model, lack server-side scheduled sending for standard IMAP/SMTP mailboxes, or force risky all-or-nothing permissions.

**OuranaMail** gives you:
- **Any Mailbox, Day 1:** Connect any IMAP/SMTP account (custom domains, Microsoft 365, Fastmail, iCloud, Heartland, Gmail App Passwords) with **AES-256-GCM encrypted credentials** at rest.
- **Universal AI Plug-In Layer (MCP + REST):** Built-in **Model Context Protocol (MCP)** server (`Streamable HTTP /mcp` and `stdio`) with granular scoped Bearer tokens (`mail.read`, `mail.draft`, `mail.schedule`, `mail.send`).
- **Human-in-the-Loop Safety Gate:** AI agents can read threads, draft replies, and queue timezone-aware scheduled sends—landing in your **AI Approval Queue** by default until you click **Approve**.
- **True Server-Side Schedule Send:** Reliable background scheduler dispatches due messages over TLS SMTP even when your browser or AI tool is closed.
- **Zero-Compile Setup:** Powered by Node.js 24's built-in `node:sqlite`—no C++ build tools required on Windows, macOS, or Linux.

---

## Quick Start (Under 2 Minutes)

### Prerequisites
- **Node.js `>= 22.12`** (recommended: Node 24 LTS)

### Local Development
```bash
git clone https://github.com/AICQD-Technologies-LLC/ouranamail.git
cd ouranamail
cp .env.example .env
npm install
npm run dev
```
- Web UI: `http://localhost:5175`
- API + MCP Server: `http://localhost:4545` (`/api/*` and `/mcp`)

### Self-Host with Docker (or Deploy to `mail.aicqd.com`)
```bash
cp .env.example .env
# Generate a strong 32-byte hex key for OURANAMAIL_MASTER_KEY
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
docker compose up -d --build
```

---

## Plugging In Any AI Tool (MCP)

1. Open **AI / MCP Tokens** in the OuranaMail sidebar.
2. Create a scoped token (for safe agent workflows, choose `mail.read`, `mail.draft`, `mail.schedule` without `mail.send`).
3. Add OuranaMail to Antigravity, Claude Desktop, Cursor, or any MCP client. See [docs/MCP_SETUP.md](./docs/MCP_SETUP.md) for copy-paste configs.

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
| `ouranamail_approve_email` | `mail.send` | Approve a queued email for immediate or scheduled delivery |

---

## Security Architecture
- **Credentials at Rest:** IMAP/SMTP passwords are encrypted with **AES-256-GCM** using a random 96-bit IV per record.
- **Hashed API Tokens:** Bearer tokens (`om_live_...`) are stored as SHA-256 hashes and shown only once upon creation.
- **Sanitized Mail Reader:** Incoming HTML emails are sanitized with DOMPurify and rendered inside a sandboxed `<iframe>`.
- **Full Audit Log:** Every AI tool call and human approval is logged with actor, scope, action, and timestamp.

---

## License
MIT License — see [LICENSE](./LICENSE).
