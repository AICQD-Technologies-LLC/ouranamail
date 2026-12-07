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
