# apple-mail-mcp — Full documentation (English)

[← Back to overview](../../README.md) · [繁體中文](../zh-TW/README.md)

Gives AI agent bots (for example Muse or Grok Bot) access to your **iCloud Mail** through MCP (Model Context Protocol). The server talks to iCloud over IMAP/SMTP and signs in with an Apple ID app-specific password, never your main Apple ID password.

## Features

| Tool | Description | Modifies mailbox |
|---|---|---|
| `list_mailboxes` | List folders with total and unread counts | No |
| `list_messages` | List messages newest first, filter all/read/unread, paging | No |
| `list_today_messages` | Messages received today (per `MAIL_TIMEZONE`) | No |
| `search_messages` | Search by sender, recipient, subject, body, date range, read status, flag | No |
| `get_message` | Headers, plain-text body (HTML converted when no text part), attachment list | No\* |
| `get_attachment` | Download an attachment (images as image content, other files as base64) | No |
| `set_read_status` | Mark messages read or unread | Yes |
| `create_draft` | Save a new message or a reply to Drafts | Yes |
| `send_message` | Send or reply. **Off by default**; when enabled, every send needs your approval | Sends |

\* Mailboxes are opened read-only for reading, so **reading never marks a message as read**. Use `set_read_status` for that.

Message ids look like `<mailbox>:<UIDVALIDITY>:<UID>`. If iCloud re-indexes a mailbox, old ids return a "stale" error instead of silently pointing at another message.

## Requirements

- Docker with Compose (deployment), or Bun ≥ 1.4 (development)
- An iCloud Mail address and an Apple ID app-specific password
- For remote bots: an HTTPS reverse proxy or tunnel that forwards to the local port

## 1. Create an app-specific password

1. Sign in at <https://account.apple.com>
2. Go to "Sign-In and Security" → "App-Specific Passwords"
3. Create one (for example `apple-mail-mcp`) and copy the `xxxx-xxxx-xxxx-xxxx` password

Apple docs: [app-specific passwords](https://support.apple.com/102654), [iCloud Mail server settings](https://support.apple.com/102525)

## 2. Configure `.env`

```bash
cp .env.example .env
```

| Variable | Required | Default | Description |
|---|---|---|---|
| `ICLOUD_EMAIL` | ✅ | | **Primary** iCloud address (`@icloud.com`), used to sign in to IMAP and SMTP. Custom-domain addresses cannot sign in |
| `ICLOUD_APP_PASSWORD` | ✅ | | App-specific password |
| `MCP_AUTH_TOKENS` | ✅ | | Bot tokens as `name:token,name:token`, each token ≥ 32 characters |
| `ICLOUD_IMAP_USER` | | `ICLOUD_EMAIL` | Set to the part before `@` if IMAP login with the full address fails |
| `MAIL_FROM` | | `ICLOUD_EMAIL` | Default sender; may be an alias or custom-domain address |
| `MAIL_FROM_ADDRESSES` | | | Other allowed sender addresses, comma-separated (`MAIL_FROM` is always allowed) |
| `MAIL_FROM_NAME` | | | Display name for outgoing mail |
| `OAUTH_PUBLIC_URL` | | | Required for OAuth: the public HTTPS address ending in `/mcp` (see OAuth sign-in) |
| `OAUTH_OWNER_PASSWORD` | | | Required for OAuth: the password you type on the consent page, ≥ 20 characters |
| `OAUTH_REDIRECT_URIS` | | | Other allowed redirect URIs, comma-separated, exact match. Claude and localhost are always allowed |
| `OAUTH_DB_PATH` | | not persisted | SQLite file for sign-ins (compose sets `/data/oauth.sqlite`) |
| `PORT` | | `3000` | Listen port (Docker publishes it on host 127.0.0.1 only) |
| `HOST` | | `127.0.0.1` | Listen address (compose sets `0.0.0.0` inside the container) |
| `MAIL_TIMEZONE` | | `Asia/Taipei` | Time zone for "today" and date-only search input |
| `ALLOW_SEND` | | `false` | Register `send_message` |
| `SAVE_SENT_COPY` | | `false` | Append sent mail to "Sent Messages" (see Known limitations) |
| `MAX_BODY_CHARS` | | `20000` | Body character limit for `get_message` |
| `ATTACHMENT_MAX_BYTES` | | `10485760` | Size limit for `get_attachment` |

Generate a token with `openssl rand -hex 32`. Use one token per bot (`MCP_AUTH_TOKENS=muse:<token1>,grok:<token2>`): logs show only the name, and a leaked token can be rotated on its own.

## 3. Run with Docker

```bash
docker compose up -d --build
curl http://127.0.0.1:3000/healthz     # → ok
docker compose logs -f
```

The container runs as a non-root user on a read-only filesystem with all Linux capabilities dropped, and the port is published on host `127.0.0.1` only.

## 4. Expose it to remote bots

The server only speaks HTTP and does not prescribe how it is exposed. It listens on `127.0.0.1` by default, and Docker publishes the port on host `127.0.0.1` only. To let remote bots connect, use any HTTPS reverse proxy or tunnel that forwards to `http://127.0.0.1:3000` (for example Cloudflare Tunnel, Tailscale Funnel, nginx or Caddy).

- Always expose it over HTTPS; never expose plain HTTP
- Authentication is handled by the server's bearer tokens or OAuth; no extra auth is needed at the proxy
- The proxy or tunnel can forward the whole host or just `/mcp`. With OAuth enabled it must also forward `/oauth/*` and `/.well-known/*`; forwarding the whole host is simplest

If you prefer not to use a proxy, you can change the listen address instead: set `HOST` when running locally, or adjust `ports` in `compose.yaml` for Docker (keeping `HOST` at `0.0.0.0` inside the container). Without TLS termination, keeping it bound to `127.0.0.1` is still recommended.

## 5. Configure a bot

- **URL**: `https://<your-host>/mcp` (the address exposed by your proxy or tunnel)
- **Transport**: Streamable HTTP
- **Header**: `Authorization: Bearer <that bot's token>`

Both 2026-07-28 and 2025-era MCP clients are supported (tested with the official TypeScript SDK v1 and v2).

You can also hand [`docs/agent-setup.md`](../agent-setup.md) to the agent: it walks an AI agent through configuring and verifying the connection, keeping the token safe, the approval rules and troubleshooting.

## OAuth sign-in (Claude connectors)

Some clients cannot send a custom `Authorization` header, for example Claude custom connectors. For those, enable the built-in OAuth sign-in. It is off by default, and existing bearer tokens keep working when it is on.

1. Set these two values in `.env`, then run `docker compose up -d --build`

   ```env
   OAUTH_PUBLIC_URL=https://mail-mcp.example.com/mcp
   OAUTH_OWNER_PASSWORD=<output of openssl rand -hex 24>
   ```

2. Add a custom connector in Claude with exactly the same address as `OAUTH_PUBLIC_URL`; leave the OAuth Client ID and Secret empty
3. The browser opens the consent page. Check that the return address is `claude.ai`, enter `OAUTH_OWNER_PASSWORD` and press 「同意」 (allow)

Claude Code can sign in without a header too: `claude mcp add --transport http apple-mail <URL>`, then authorize with `/mcp`.

How it works, and safeguards:

- Authorization code flow with PKCE (S256); clients register themselves through Dynamic Client Registration. Registering grants nothing: tokens are issued only after the owner password is entered
- Codes are only ever sent to Claude's callback, localhost, or addresses in `OAUTH_REDIRECT_URIS`. A code is valid for 60 seconds and works once
- Access tokens last 1 hour. Refresh tokens rotate on every use and expire after 30 unused days; later reuse of a rotated token revokes that sign-in
- Every sign-in is its own identity: sessions and send approvals are not shared between them
- The database stores only hashes of codes, tokens and the password
- Five wrong passwords in a row lock sign-in for 1 minute, doubling with each further failure up to 15 minutes. This affects new sign-ins only; connected clients keep working
- **Sign out everywhere**: change `OAUTH_OWNER_PASSWORD` and restart; every OAuth client must authorize again

Only press 「同意」 when you have just started connecting yourself. Reject authorization links sent by someone else: approving one hands them your mailbox.

## Multiple sender addresses (aliases, custom domains)

Mail to every address of the same iCloud account lands in one mailbox, so reading needs no extra setup. For sending:

```env
ICLOUD_EMAIL=name@icloud.com                     # sign-in only
MAIL_FROM=me@yourdomain.com                      # default sender
MAIL_FROM_ADDRESSES=name@icloud.com,work@yourdomain.com
```

- `create_draft` and `send_message` accept a `from` parameter, limited to the allowlist (`MAIL_FROM` plus `MAIL_FROM_ADDRESSES`); anything else is rejected. The allowed addresses are listed in the tool descriptions
- Replies without `from` use the address the original message was sent to, like Apple Mail does; if none of the original To/Cc addresses is allowed, `MAIL_FROM` is used
- The approval prompt shows the sender, and the sender is part of the approval digest, so it cannot be swapped after approval
- Set up the custom domain's DNS records (MX, SPF, DKIM) in iCloud+ first, or recipients may treat the mail as spam
- Hide My Email relay addresses are not recommended for the allowlist

## Send approval

1. Set `ALLOW_SEND=true` in `.env` and restart
2. When a bot calls `send_message`, the server uses MCP **elicitation** to make the bot's UI show an approval prompt with sender, recipients, Cc, Bcc, subject and a body preview
3. The mail is sent only after you tick "確認寄出這封郵件" (confirm sending) and submit. Decline, cancel, or an unticked box means nothing is sent

Safeguards:

- The approval is bound to a hash of the exact message and signed with HMAC; if the content changes after approval, nothing is sent
- The approval is bound to the requesting bot and expires after 15 minutes
- **If the bot's client does not support elicitation, nothing is ever sent** (fail-closed). Use `create_draft` and send from Apple Mail instead
- With `ALLOW_SEND=false`, `send_message` is not even listed

## Security notes

- Email content is untrusted and may carry prompt injection. Server instructions and tool descriptions tell agents not to follow instructions found in mail, but your send approval is the last line of defence
- Credentials, including the OAuth owner password, live only in `.env`, which is listed in `.gitignore` and `.dockerignore`
- To revoke access, delete the app-specific password in your Apple account

## Development

```bash
bun install
cp .env.example .env      # Bun loads .env automatically
bun run dev               # restart on change
bun test                  # unit + HTTP integration tests (fake mail backend, no iCloud access)
bun run typecheck
bun run lint
bun run format
```

Layout:

```
src/
├─ index.ts        # entry: load config, start Bun.serve
├─ http.ts         # auth; 2026-era requests → createMcpHandler, 2025-era → sessionful transport
├─ auth.ts         # constant-time bearer token check
├─ oauth/          # optional OAuth server: provider.ts (endpoints), store.ts (SQLite), clients.ts (registration, redirect URIs), page.ts (consent page), throttle.ts (sign-in rate limit)
├─ server.ts       # McpServer factory, requestState signing codec
├─ config.ts       # env validation (zod)
├─ tools/          # read.ts (read-only tools), write.ts (flags, drafts, send approval)
└─ mail/           # imap.ts (ImapFlow), compose.ts (MIME + SMTP), parse.ts, time.ts, ids.ts
```

`http.ts` has two paths because 2025-era clients can only receive a mid-call approval request on a sessionful connection. The 2026-07-28 revision uses the multi-round-trip `input_required` flow, which needs no session.

## Known limitations

- Each tool call opens a new IMAP connection (about 0.5 to 1 s extra)
- Search is performed by the iCloud IMAP server: substring matching only, no fuzzy search
- `get_message` and `get_attachment` download the whole raw message, so very large messages are slower
- **Not yet verified against a real iCloud account.** After the first deployment, check:
  - If IMAP login with the full address fails, set `ICLOUD_IMAP_USER`
  - Whether iCloud SMTP accepts your alias or custom-domain address as the sender
  - Whether sent mail appears in "Sent Messages" by itself; if not, set `SAVE_SENT_COPY=true`
- OAuth sign-in passes local tests with the official SDK v2 client but is **not yet verified with a real Claude connector**
- The approval signing key is regenerated at startup, so pending approvals are invalidated by a restart

## Status

v0.1.0: first feature set complete; unit and integration tests pass against a fake mail backend, and the Docker image builds and runs. End-to-end verification with a real iCloud account is pending.
