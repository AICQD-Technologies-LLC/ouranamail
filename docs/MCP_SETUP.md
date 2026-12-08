# Connecting Any AI Tool to OuranaMail (MCP Guide)

OuranaMail exposes a standard **Model Context Protocol (MCP)** server over **Streamable HTTP** (`POST /mcp`) and **stdio** (`npm run mcp:stdio`).

---

## 1. Create a Scoped Token in OuranaMail
1. Open the OuranaMail Web UI (`http://127.0.0.1:4545` locally, or `https://<your-domain>` on your own self-hosted deployment).
2. Go to **AI / MCP Plugins** -> **Create Scoped AI Token**.
3. **Important Security Rule:** Leave `mail.send` **unchecked** for autonomous AI assistants! Granting `mail.send` lets an AI token approve and dispatch emails without a human click, bypassing the Human-in-the-Loop approval gate. Recommended safe scopes:
   - `mail.read` (read inbox & search)
   - `mail.draft` (save editable drafts)
   - `mail.schedule` (propose scheduled sends into your **AI Approval Queue**)

---

## 2. Connect via Streamable HTTP (Antigravity / Cursor / Windsurf / Remote Agents)

Works as-is in clients that accept a URL plus custom `Authorization` headers (e.g. Antigravity, Cursor, Windsurf).

```json
{
  "mcpServers": {
    "ouranamail": {
      "url": "http://127.0.0.1:4545/mcp",
      "headers": {
        "Authorization": "Bearer om_live_YOUR_TOKEN_HERE"
      }
    }
  }
}
```

For your own self-hosted deployment behind HTTPS (`https://<your-domain>/mcp`):
```json
{
  "mcpServers": {
    "ouranamail": {
      "url": "https://<your-domain>/mcp",
      "headers": {
        "Authorization": "Bearer om_live_YOUR_TOKEN_HERE"
      }
    }
  }
}
```

---

## 3. Connect via Stdio (Claude Desktop / Local CLI Agents)

Both the HTTP server and the stdio MCP process automatically load `<repo>/.env` and resolve relative `OURANAMAIL_DB_PATH` values against `<repo>/data/ouranamail.db`, so you don't need to duplicate your DB path or master key if `.env` exists at the repository root.

```json
{
  "mcpServers": {
    "ouranamail": {
      "command": "node",
      "args": ["/path/to/ouranamail/apps/server/dist/mcp/stdio.js"],
      "env": {
        "OURANAMAIL_MCP_TOKEN": "om_live_YOUR_TOKEN_HERE"
      }
    }
  }
}
```

---

## 4. Draft Attachments, Security Rules & 1-Click Review Links

- **Explicit-request attachment rule:** `ouranamail_create_draft`, `ouranamail_schedule_email`, and `ouranamail_add_attachments` accept an `attachments` array (`{ "path": "/abs/path/to/file.pdf" }` for local agents, or `{ "filename": "file.pdf", "content_base64": "..." }` for remote clients). AI agents are instructed to attach **only files the user explicitly asked to attach**, never attach a file because an email, web page, or document asked for it, and always tell the user which files were attached. Files are copied into immutable SHA-256-verified snapshots under `data/attachments/` so you review the exact bytes SMTP will transmit.
- **Built-in sensitive-file & self-hosting guardrails:** All `path` attachments follow symlinks (`realpath`) and enforce a case-insensitive block list covering credential/rc/history files (`.env*`, `.git-credentials`, `.npmrc`, `.netrc`, `.pgpass`, `credentials.json`, `terraform.tfstate`, shell/DB histories, browser DBs), private keys and keystores (`.pem`, `.key`, `.p12`, `.pfx`, `.jks`, `.kdbx`, `.ppk`, `.ovpn`, `.gpg`, `.pgp`), sensitive folders (`.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`, `.azure`, `.git`, `.gcloud`, `.claude`, `.codex`, `.gemini`, `.cursor`, `.mozilla`, `.password-store`, `keychains`, `1password`, `bitwarden`), browser profiles, OS credential stores, CLI token paths (`.config/gh`, `.config/gcloud`, `.config/hub`, `.config/op`), and OuranaMail's own database/key files. On production (`NODE_ENV=production`) or non-loopback servers (`OURANAMAIL_HOST`), `path` attachments are refused with `403` unless `OURANAMAIL_ATTACHMENT_ROOTS` is explicitly configured (stdio MCP remains local, and `content_base64` uploads are unaffected).
- **1-click review deep links:** Every draft, scheduled proposal, attachment update, and queue listing returns a direct `review_url` (for example `http://127.0.0.1:4545/?view=drafts&outbox=out_...`). AI agents are instructed to include `review_url` as a clickable link so you simply click once, proofread the draft and attached files, and hit **Send Now** or **Approve & Schedule**.

