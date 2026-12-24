import {
  type AuthInfo,
  createMcpHandler,
  isInitializeRequest,
  isLegacyRequest,
  type McpServer,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { authenticate } from "./auth.ts";
import type { AuthToken } from "./config.ts";
import type { OAuthProvider } from "./oauth/provider.ts";
import type { McpServerFactory } from "./server.ts";

export const MCP_PATH = "/mcp";

const SESSION_IDLE_MS = 30 * 60 * 1000;
const SESSION_SWEEP_MS = 5 * 60 * 1000;
const MAX_SESSIONS = 100;

interface LegacySession {
  transport: WebStandardStreamableHTTPServerTransport;
  server: McpServer;
  clientId: string;
  lastSeen: number;
}

export interface HttpHandler {
  fetch(request: Request): Promise<Response>;
  close(): Promise<void>;
  sessionCount(): number;
}

function jsonRpcError(status: number, code: number, message: string): Response {
  return Response.json(
    { jsonrpc: "2.0", error: { code, message }, id: null },
    { status },
  );
}

function unauthorized(): Response {
  return Response.json(
    {
      error: "unauthorized",
      error_description: "Missing or invalid bearer token",
    },
    {
      status: 401,
      headers: { "WWW-Authenticate": 'Bearer realm="apple-mail-mcp"' },
    },
  );
}

// 路由：2026-07-28 版請求走無狀態的 createMcpHandler；2025 版（legacy）走有 session 的 transport。
// legacy 一定要有 session，server 才能在 tool 執行中途對 client 發出 elicitation（寄信審批）。
export function createHttpHandler(
  factory: McpServerFactory,
  tokens: AuthToken[],
  oauth?: OAuthProvider,
): HttpHandler {
  const modern = createMcpHandler(() => factory(), { legacy: "reject" });
  const sessions = new Map<string, LegacySession>();

  const closeSession = async (id: string) => {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    await session.transport.close().catch(() => {});
    await session.server.close().catch(() => {});
  };

  const sweep = setInterval(() => {
    const cutoff = Date.now() - SESSION_IDLE_MS;
    for (const [id, session] of sessions) {
      if (session.lastSeen < cutoff) void closeSession(id);
    }
  }, SESSION_SWEEP_MS);
  sweep.unref?.();

  // 先比對 MCP_AUTH_TOKENS；沒有符合且啟用 OAuth 時，才當成 OAuth access token 驗證
  async function resolveAuth(request: Request): Promise<AuthInfo | Response> {
    const header = request.headers.get("authorization");
    const client = authenticate(header, tokens);
    if (client) {
      return { token: client.token, clientId: client.name, scopes: [] };
    }
    return oauth ? oauth.authenticate(header) : unauthorized();
  }

  async function handleLegacy(
    request: Request,
    authInfo: AuthInfo,
  ): Promise<Response> {
    const sessionId = request.headers.get("mcp-session-id");
    if (sessionId) {
      const session = sessions.get(sessionId);
      // session 只屬於建立它的 Bot，別的 token 拿到 session id 也用不了
      if (!session || session.clientId !== authInfo.clientId) {
        return jsonRpcError(404, -32001, "Session not found");
      }
      session.lastSeen = Date.now();
      const response = await session.transport.handleRequest(request, {
        authInfo,
      });
      if (request.method === "DELETE") sessions.delete(sessionId);
      return response;
    }

    if (request.method !== "POST") {
      return jsonRpcError(
        400,
        -32000,
        "Bad Request: missing Mcp-Session-Id header",
      );
    }
    const body: unknown = await request
      .clone()
      .json()
      .catch(() => undefined);
    if (!isInitializeRequest(body)) {
      return jsonRpcError(
        400,
        -32000,
        "Bad Request: no valid session; send initialize first",
      );
    }

    // session 數量上限：超過時淘汰最久未使用的
    if (sessions.size >= MAX_SESSIONS) {
      const oldest = [...sessions.entries()].sort(
        (a, b) => a[1].lastSeen - b[1].lastSeen,
      )[0];
      if (oldest) await closeSession(oldest[0]);
    }

    const server = factory();
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, {
          transport,
          server,
          clientId: authInfo.clientId,
          lastSeen: Date.now(),
        });
      },
      onsessionclosed: (id) => {
        sessions.delete(id);
      },
    });
    await server.connect(transport);
    return transport.handleRequest(request, { authInfo, parsedBody: body });
  }

  return {
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/healthz" && request.method === "GET") {
        return new Response("ok");
      }
      if (url.pathname !== MCP_PATH) {
        const response = await oauth?.handle(request);
        if (response) return response;
        return new Response("Not Found", { status: 404 });
      }

      const authInfo = await resolveAuth(request);
      if (authInfo instanceof Response) return authInfo;

      if (await isLegacyRequest(request)) {
        return handleLegacy(request, authInfo);
      }
      return modern.fetch(request, { authInfo });
    },

    async close() {
      clearInterval(sweep);
      await Promise.all([...sessions.keys()].map(closeSession));
      await modern.close();
      oauth?.close();
    },

    sessionCount: () => sessions.size,
  };
}
