# apple-mail-mcp

An MCP server for **iCloud Mail**: it lets AI agent bots read, search, mark, draft and (with your approval) send email over IMAP/SMTP, using an Apple ID app-specific password.

一個存取 **iCloud Mail** 的 MCP Server：讓 AI Agent Bot 透過 IMAP/SMTP 讀取、搜尋、標記、建立草稿，並在你審批後寄信，登入使用 Apple ID 專用密碼。

📖 Full documentation / 完整說明：[繁體中文](docs/zh-TW/README.md) · [English](docs/en/README.md)

🤖 Agent setup guide / 給 Agent 的設定指南：[docs/agent-setup.md](docs/agent-setup.md)

## Tools

`list_mailboxes` · `list_messages` · `list_today_messages` · `search_messages` · `get_message` · `get_attachment` · `set_read_status` · `create_draft` · `send_message` (opt-in, every send needs approval)

Drafts and sent mail can use any allowlisted alias or custom-domain address of the account (`MAIL_FROM`, `MAIL_FROM_ADDRESSES`); replies use the address the original was sent to.

Clients authenticate with a bearer token, or by OAuth sign-in when enabled (`OAUTH_PUBLIC_URL`, `OAUTH_OWNER_PASSWORD`), which Claude custom connectors need.

## Requirements

- Docker (with Compose), or Bun ≥ 1.4 for local development
- An iCloud Mail address and an [app-specific password](https://support.apple.com/102654)
- Optional: a reverse proxy or tunnel to expose the server to remote bots

## Quick start

```bash
cp .env.example .env        # fill in ICLOUD_EMAIL, ICLOUD_APP_PASSWORD, MCP_AUTH_TOKENS
docker compose up -d --build
curl http://127.0.0.1:3000/healthz   # → ok
```

The MCP endpoint is `http://127.0.0.1:${PORT}/mcp` (Streamable HTTP, `Authorization: Bearer <token>`). It listens on 127.0.0.1 by default; expose it to remote bots with any HTTPS reverse proxy or tunnel (see the full documentation).

## Development

```bash
bun install
bun run start        # reads .env automatically
bun test
bun run typecheck && bun run lint && bun run format:check
```

## Status

v0.1.0. Docker deployment is verified with tests against fake mail backends. A live check against a real iCloud account is still pending (see the full documentation).
