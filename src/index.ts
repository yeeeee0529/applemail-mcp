import { loadConfig } from "./config.ts";
import { createHttpHandler, MCP_PATH } from "./http.ts";
import { SmtpMailSender } from "./mail/compose.ts";
import { ImapMailBackend } from "./mail/imap.ts";
import { createOAuthProvider, type OAuthProvider } from "./oauth/provider.ts";
import { createServerFactory } from "./server.ts";

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const factory = createServerFactory(
  config,
  new ImapMailBackend(config),
  new SmtpMailSender(config),
);

let oauth: OAuthProvider | undefined;
if (config.oauth) {
  try {
    oauth = await createOAuthProvider(config.oauth, {
      allowSend: config.allowSend,
    });
  } catch (error) {
    // 最常見的原因是資料庫路徑不存在或沒有寫入權限
    console.error(
      `Cannot open the OAuth database at ${config.oauth.dbPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
  if (config.oauth.dbPath === ":memory:") {
    console.warn(
      "[oauth] OAUTH_DB_PATH is not set: clients must sign in again after every restart",
    );
  }
}
const handler = createHttpHandler(factory, config.authTokens, oauth);

const server = Bun.serve({
  hostname: config.server.host,
  port: config.server.port,
  // 寄信審批要等人按按鈕，SSE 串流可能維持數分鐘；關閉 Bun 預設 10 秒的閒置逾時
  idleTimeout: 0,
  fetch: (request) => handler.fetch(request),
  error(error) {
    console.error(`[http] unhandled error: ${error.message}`);
    return new Response("Internal Server Error", { status: 500 });
  },
});

console.log(
  `apple-mail-mcp listening on http://${server.hostname}:${server.port}${MCP_PATH} ` +
    `(clients: ${config.authTokens.map((t) => t.name).join(", ")}; send ${config.allowSend ? "enabled with approval" : "disabled"}; oauth ${config.oauth ? "enabled" : "disabled"})`,
);

const shutdown = async (signal: string) => {
  console.log(`received ${signal}, shutting down`);
  await server.stop();
  await handler.close();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
