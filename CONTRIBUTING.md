# Contributing to OuranaMail

Thank you for contributing to **OuranaMail**!

## Development Workflow
1. Fork the repo and create a feature branch (`git checkout -b feat/my-feature`).
2. Install dependencies: `npm install`.
3. Run tests and typechecks before opening a PR:
   ```bash
   npm run typecheck
   npm test
   npm run build
   ```
4. Never commit `.env`, SQLite `.db` files, or real IMAP/SMTP credentials.

## Roadmap Ideas (PRs Welcome!)
- PostgreSQL storage adapter for multi-tenant deployments (`mail.aicqd.com`)
- Native OAuth 2.0 providers (Google Workspace & Microsoft Graph)
- Attachment upload & download support in Composer and MCP tools
- Webhook triggers on incoming emails (e.g., auto-detect OOO replies or meeting requests)
- Thread view & keyboard shortcuts (`J`/`K`, `C`, `E`)
