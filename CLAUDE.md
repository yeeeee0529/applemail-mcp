# apple-mail-mcp — agent notes

MCP server (Streamable HTTP) for iCloud Mail over IMAP/SMTP, deployed with Docker; published on host 127.0.0.1 by default.

## Tooling

- Runtime and package manager: Bun (`bun install`, `bun run`, `bun test`). Do not add npm/yarn/pnpm lockfiles.
- Type check: `bun check` (`bun run typecheck`). Format: `bun fmt` (`bun run format`). Lint: Biome (`bun run lint`; Biome's formatter is disabled).
- Bun loads `.env` automatically; never read, print or commit `.env`.

## Architecture

- `src/http.ts` routes by protocol era: 2026-07-28 requests go to `createMcpHandler(..., { legacy: "reject" })`; 2025-era requests go to a sessionful `WebStandardStreamableHTTPServerTransport`. Keep the sessionful legacy path: the SDK's stateless legacy fallback cannot deliver elicitation, which `send_message` depends on.
- `src/mail/types.ts` defines `MailBackend` / `MailSender`. Tools depend only on these interfaces; `tests/fakes.ts` provides in-memory fakes. Add new mail operations to the interface, the IMAP implementation and the fake together.
- `src/oauth/` is an optional built-in authorization server (code flow + PKCE), created only when `OAUTH_PUBLIC_URL` and `OAUTH_OWNER_PASSWORD` are set. `MCP_AUTH_TOKENS` is always checked first and must keep working without OAuth.
- MCP SDK is v2 (`@modelcontextprotocol/server`, spec 2026-07-28). Confirmation uses `inputRequired` + `acceptedContent`, not `ctx.mcpReq.elicitInput` (that throws on 2026-07-28 connections).

## Invariants

- Reading must never set `\Seen`: open mailboxes read-only for reads.
- `send_message` is registered only when `ALLOW_SEND=true`, and must never send without an accepted elicitation whose signed `requestState` digest matches the message being sent. Fail closed.
- The sender of drafts and sent mail must come from `config.senders.allowed` (`resolveSender` in `src/tools/write.ts`), and the sender is part of the approval digest. `ICLOUD_EMAIL` is the sign-in identity only.
- Message ids are `<mailbox>:<uidValidity>:<uid>`; reject ids whose UIDVALIDITY no longer matches.
- OAuth: `client_id` is unsigned public data, so re-check redirect URIs against the allowlist on every request, and never redirect to an unchecked one. Issue codes only after the owner password. Store only hashes of codes and tokens. Build public URLs from `OAUTH_PUBLIC_URL`, never from request headers.
- An OAuth client's identity (`authInfo.clientId`) is `oauth:<grant id>`; legacy sessions and send approvals are bound to it.
- Never log tokens, passwords or message bodies.

## Conventions

- Identifiers and AI-facing text (tool descriptions, server instructions) in English; code comments in Traditional Chinese (zh-TW); runtime errors in English; user-facing UI text (approval prompt) in zh-TW.
- Keep `README.md`, `docs/zh-TW/README.md` and `docs/en/README.md` in sync.
