import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client,
  type OAuthClientInformationMixed,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type OAuthTokens,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import { loadConfig } from "../src/config.ts";
import { createHttpHandler, type HttpHandler } from "../src/http.ts";
import {
  CLAUDE_CALLBACK,
  encodeClientId,
  isAllowedRedirectUri,
  matchesRegisteredUri,
} from "../src/oauth/clients.ts";
import { createOAuthProvider } from "../src/oauth/provider.ts";
import {
  ACCESS_TTL_SECONDS,
  CODE_TTL_SECONDS,
  REFRESH_TTL_SECONDS,
} from "../src/oauth/store.ts";
import { createServerFactory } from "../src/server.ts";
import {
  FakeBackend,
  FakeSender,
  OTHER_TOKEN,
  TEST_TOKEN,
  testConfig,
} from "./fakes.ts";

const PUBLIC_URL = "https://mail.example.com/mcp";
const ORIGIN = "https://mail.example.com";
const PASSWORD = "correct horse battery staple";
const VERIFIER = "v".repeat(64);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

let clock = 0;
let dir: string;
let handler: HttpHandler;
let sender: FakeSender;
const opened: HttpHandler[] = [];

async function open(env: Record<string, string> = {}): Promise<HttpHandler> {
  const config = testConfig({
    OAUTH_PUBLIC_URL: PUBLIC_URL,
    OAUTH_OWNER_PASSWORD: PASSWORD,
    OAUTH_DB_PATH: join(dir, "oauth.sqlite"),
    ...env,
  });
  sender = new FakeSender();
  const oauth = config.oauth
    ? await createOAuthProvider(config.oauth, {
        allowSend: config.allowSend,
        now: () => clock,
      })
    : undefined;
  const created = createHttpHandler(
    createServerFactory(config, new FakeBackend(), sender),
    config.authTokens,
    oauth,
  );
  opened.push(created);
  return created;
}

beforeEach(async () => {
  clock = Date.now();
  dir = mkdtempSync(join(tmpdir(), "oauth-test-"));
  handler = await open();
});

afterEach(async () => {
  for (const item of opened.splice(0)) await item.close();
  rmSync(dir, { recursive: true, force: true });
});

// 刻意用內部位址發送請求，確認對外網址只取自設定
function send(path: string, init?: RequestInit): Promise<Response> {
  return handler.fetch(new Request(`http://10.0.0.5:3000${path}`, init));
}

function post(
  path: string,
  form: Record<string, string> | URLSearchParams,
): Promise<Response> {
  return send(path, { method: "POST", body: new URLSearchParams(form) });
}

async function register(
  redirectUris: unknown = [CLAUDE_CALLBACK],
  name = "Claude",
): Promise<Response> {
  return send("/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: name, redirect_uris: redirectUris }),
  });
}

async function registeredId(redirectUris?: string[]): Promise<string> {
  const response = await register(redirectUris);
  expect(response.status).toBe(201);
  return ((await response.json()) as { client_id: string }).client_id;
}

function authorizeParams(
  clientId: string,
  overrides: Record<string, string> = {},
): Record<string, string> {
  return {
    response_type: "code",
    client_id: clientId,
    redirect_uri: CLAUDE_CALLBACK,
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    resource: PUBLIC_URL,
    state: "state-123",
    ...overrides,
  };
}

function location(response: Response): URL {
  return new URL(response.headers.get("location") ?? "");
}

async function approve(
  clientId: string,
  overrides: Record<string, string> = {},
): Promise<string> {
  const response = await post("/oauth/authorize", {
    ...authorizeParams(clientId, overrides),
    decision: "allow",
    password: PASSWORD,
  });
  expect(response.status).toBe(303);
  return location(response).searchParams.get("code") ?? "";
}

function redeem(
  clientId: string,
  code: string,
  overrides: Record<string, string> = {},
): Promise<Response> {
  return post("/oauth/token", {
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    redirect_uri: CLAUDE_CALLBACK,
    code_verifier: VERIFIER,
    resource: PUBLIC_URL,
    ...overrides,
  });
}

function refresh(clientId: string, token: string): Promise<Response> {
  return post("/oauth/token", {
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: token,
  });
}

async function login(): Promise<{ clientId: string; tokens: OAuthTokens }> {
  const clientId = await registeredId();
  const response = await redeem(clientId, await approve(clientId));
  expect(response.status).toBe(200);
  return { clientId, tokens: (await response.json()) as OAuthTokens };
}

const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

function initialize(token?: string): Promise<Response> {
  return send("/mcp", {
    method: "POST",
    headers: {
      ...MCP_HEADERS,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    }),
  });
}

async function expectError(
  response: Response,
  status: number,
  error: string,
): Promise<void> {
  expect(response.status).toBe(status);
  expect(((await response.json()) as { error: string }).error).toBe(error);
}

describe("OAuth configuration", () => {
  const base = {
    ICLOUD_EMAIL: "me@icloud.com",
    ICLOUD_APP_PASSWORD: "abcd-efgh-ijkl-mnop",
    MCP_AUTH_TOKENS: `muse:${TEST_TOKEN}`,
  };
  const load = (env: Record<string, string>) => () =>
    loadConfig({ ...base, ...env });

  test("is off unless configured, also with blank values", () => {
    expect(load({})().oauth).toBeUndefined();
    expect(
      load({ OAUTH_PUBLIC_URL: "", OAUTH_OWNER_PASSWORD: "" })().oauth,
    ).toBeUndefined();
    // compose.yaml 一律會設定資料庫路徑，不應該因此啟用
    expect(load({ OAUTH_DB_PATH: "/data/x" })().oauth).toBeUndefined();
  });

  test("rejects incomplete or unsafe settings without echoing the password", () => {
    expect(load({ OAUTH_PUBLIC_URL: PUBLIC_URL })).toThrow("set together");
    expect(load({ OAUTH_OWNER_PASSWORD: PASSWORD })).toThrow("set together");
    const short = load({
      OAUTH_PUBLIC_URL: PUBLIC_URL,
      OAUTH_OWNER_PASSWORD: "hunter2",
    });
    expect(short).toThrow("at least 20 characters");
    expect(short).not.toThrow("hunter2");
    expect(
      load({ OAUTH_PUBLIC_URL: PUBLIC_URL, OAUTH_OWNER_PASSWORD: TEST_TOKEN }),
    ).toThrow("must differ");
    for (const url of [
      "http://mail.example.com/mcp",
      "https://mail.example.com",
      "https://mail.example.com/mcp/",
      "https://mail.example.com/mcp?x=1",
      "https://user@mail.example.com/mcp",
      "mail.example.com/mcp",
    ]) {
      expect(
        load({ OAUTH_PUBLIC_URL: url, OAUTH_OWNER_PASSWORD: PASSWORD }),
      ).toThrow("OAUTH_PUBLIC_URL");
    }
    expect(load({ OAUTH_REDIRECT_URIS: "http://evil.example/cb" })).toThrow(
      "OAUTH_REDIRECT_URIS",
    );
  });
});

describe("redirect URIs", () => {
  test("only the allowlist and loopback are accepted", () => {
    const allowed = [CLAUDE_CALLBACK];
    for (const good of [
      CLAUDE_CALLBACK,
      "http://localhost:3118/callback",
      "http://127.0.0.1/callback",
      "http://[::1]:9/cb",
    ]) {
      expect(isAllowedRedirectUri(good, allowed)).toBe(true);
    }
    for (const bad of [
      `${CLAUDE_CALLBACK}/`,
      `${CLAUDE_CALLBACK}?x=1`,
      "https://claude.ai.evil.example/api/mcp/auth_callback",
      "https://evil.example/cb",
      "https://localhost/cb",
      "http://localhost.evil.example/cb",
      "http://localhost@evil.example/cb",
      "http://user@localhost/cb",
      "http://localhost/cb#x",
      "javascript:alert(1)",
      "claude://callback",
      "",
    ]) {
      expect(isAllowedRedirectUri(bad, allowed)).toBe(false);
    }
  });

  test("loopback matching ignores only the port", () => {
    const registered = ["http://localhost/callback"];
    expect(
      matchesRegisteredUri("http://localhost:5555/callback", registered),
    ).toBe(true);
    for (const bad of [
      "http://127.0.0.1:5555/callback",
      "http://localhost:5555/other",
      "http://localhost:5555/callback?x=1",
      CLAUDE_CALLBACK,
    ]) {
      expect(matchesRegisteredUri(bad, registered)).toBe(false);
    }
  });
});

describe("discovery", () => {
  test("a 401 points at metadata built from the configured address", async () => {
    for (const token of [undefined, "x".repeat(43)]) {
      const response = await initialize(token);
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toContain(
        `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
      );
    }
    const resource = await send("/.well-known/oauth-protected-resource/mcp", {
      headers: { host: "evil.example", "x-forwarded-host": "evil.example" },
    });
    expect(await resource.json()).toMatchObject({
      resource: PUBLIC_URL,
      authorization_servers: [ORIGIN],
    });
    const server = await send("/.well-known/oauth-authorization-server");
    expect(await server.json()).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
      registration_endpoint: `${ORIGIN}/oauth/register`,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
  });

  test("nothing is exposed when OAuth is off", async () => {
    handler = await open({ OAUTH_PUBLIC_URL: "", OAUTH_OWNER_PASSWORD: "" });
    for (const path of [
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-authorization-server",
      "/oauth/authorize",
      "/oauth/token",
      "/oauth/register",
    ]) {
      expect((await send(path)).status).toBe(404);
    }
    const response = await initialize();
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(
      'Bearer realm="apple-mail-mcp"',
    );
  });
});

describe("registration", () => {
  test("registers public clients", async () => {
    const response = await register();
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      token_endpoint_auth_method: "none",
      redirect_uris: [CLAUDE_CALLBACK],
    });
  });

  test("refuses other redirect URIs and malformed requests", async () => {
    for (const uris of [
      ["https://evil.example/cb"],
      [CLAUDE_CALLBACK, "https://evil.example/cb"],
      [],
      "x",
      [1],
    ]) {
      await expectError(await register(uris), 400, "invalid_redirect_uri");
    }
    await expectError(
      await register(Array(6).fill("http://localhost/cb")),
      400,
      "invalid_client_metadata",
    );
    for (const body of ["{", "null", "[]"]) {
      const response = await send("/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      expect(response.status).toBe(400);
    }
    expect((await register([CLAUDE_CALLBACK], "x".repeat(20_000))).status).toBe(
      413,
    );
  });

  test("extra redirect URIs can be allowed", async () => {
    handler = await open({ OAUTH_REDIRECT_URIS: "https://bot.example/cb" });
    expect((await register(["https://bot.example/cb"])).status).toBe(201);
    expect((await register(["https://bot.example/cb2"])).status).toBe(400);
  });
});

describe("consent page", () => {
  test("shows who asks, escapes the name and forbids framing", async () => {
    const id = encodeClientId("<script>alert(1)</script>", [CLAUDE_CALLBACK]);
    const response = await send(
      `/oauth/authorize?${new URLSearchParams(
        authorizeParams(id, { state: '"><img src=x>' }),
      )}`,
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("claude.ai");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("me@icloud.com");
    expect(response.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  test("never redirects to an address that is not registered", async () => {
    const id = await registeredId();
    const forged = encodeClientId("Claude", ["https://evil.example/cb"]);
    for (const params of [
      authorizeParams(id, { redirect_uri: "https://evil.example/cb" }),
      authorizeParams(id, { redirect_uri: "http://localhost/callback" }),
      authorizeParams("unknown"),
      authorizeParams(forged, { redirect_uri: "https://evil.example/cb" }),
    ]) {
      for (const response of [
        await send(`/oauth/authorize?${new URLSearchParams(params)}`),
        await post("/oauth/authorize", {
          ...params,
          decision: "allow",
          password: PASSWORD,
        }),
      ]) {
        expect(response.status).toBe(400);
        expect(response.headers.get("location")).toBeNull();
      }
    }
    const repeated = new URLSearchParams(authorizeParams(id));
    repeated.append("redirect_uri", "https://evil.example/cb");
    expect((await send(`/oauth/authorize?${repeated}`)).status).toBe(400);
  });

  test("reports other errors to the client", async () => {
    const id = await registeredId();
    for (const [overrides, error] of [
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge: "" }, "invalid_request"],
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ resource: "https://other.example/mcp" }, "invalid_target"],
    ] as [Record<string, string>, string][]) {
      const response = await send(
        `/oauth/authorize?${new URLSearchParams(authorizeParams(id, overrides))}`,
      );
      const params = location(response).searchParams;
      expect(params.get("error")).toBe(error);
      expect(params.get("state")).toBe("state-123");
      expect(params.get("iss")).toBe(ORIGIN);
    }
  });

  test("denying returns access_denied and no code", async () => {
    const id = await registeredId();
    const target = location(
      await post("/oauth/authorize", {
        ...authorizeParams(id),
        decision: "deny",
        password: "",
      }),
    );
    expect(target.searchParams.get("error")).toBe("access_denied");
    expect(target.searchParams.has("code")).toBe(false);
  });

  test("a wrong password gives no code, and guessing gets locked", async () => {
    const id = await registeredId();
    const attempt = (password: string) =>
      post("/oauth/authorize", {
        ...authorizeParams(id),
        decision: "allow",
        password,
      });
    // MCP_AUTH_TOKENS 的 token 不能拿來登入
    for (const guess of ["", "wrong", TEST_TOKEN, `${PASSWORD} `, "x"]) {
      const response = await attempt(guess);
      expect(response.status).toBe(403);
      expect(response.headers.get("location")).toBeNull();
    }
    // 鎖定期間正確密碼也不接受
    const locked = await attempt(PASSWORD);
    expect(locked.status).toBe(429);
    expect(locked.headers.get("retry-after")).toBe("60");
    clock += 61_000;
    expect((await attempt("wrong")).status).toBe(403);
    clock += 61_000;
    // 第二次鎖定時間加倍
    expect((await attempt(PASSWORD)).status).toBe(429);
    clock += 60_000;
    expect((await attempt(PASSWORD)).status).toBe(303);
    expect((await attempt("wrong")).status).toBe(403);
    expect((await attempt(PASSWORD)).status).toBe(303);
  });
});

describe("tokens", () => {
  test("a login gives access; bearer tokens keep working", async () => {
    const { tokens } = await login();
    expect(tokens.expires_in).toBe(ACCESS_TTL_SECONDS);
    expect((await initialize(tokens.access_token)).status).toBe(200);
    expect((await initialize(TEST_TOKEN)).status).toBe(200);
    // refresh token 不能當 access token 用
    expect((await initialize(tokens.refresh_token)).status).toBe(401);
  });

  test("access tokens expire", async () => {
    const { tokens } = await login();
    clock += ACCESS_TTL_SECONDS * 1000;
    expect((await initialize(tokens.access_token)).status).toBe(401);
  });

  test("a code is refused with the wrong verifier, redirect or client, and is then spent", async () => {
    const id = await registeredId();
    const other = await registeredId(["http://localhost/callback"]);
    for (const overrides of [
      { code_verifier: "w".repeat(64) },
      { code_verifier: "" },
      { redirect_uri: "http://localhost/callback" },
      { redirect_uri: "" },
      { client_id: other },
    ] as Record<string, string>[]) {
      const code = await approve(id);
      await expectError(
        await redeem(id, code, overrides),
        400,
        "invalid_grant",
      );
      await expectError(await redeem(id, code), 400, "invalid_grant");
    }
    const code = await approve(id);
    await expectError(
      await redeem(id, code, { resource: "https://other.example/mcp" }),
      400,
      "invalid_target",
    );
    await expectError(await redeem("unknown", code), 401, "invalid_client");
    await expectError(
      await redeem(id, code, { grant_type: "password" }),
      400,
      "unsupported_grant_type",
    );
  });

  test("a code expires", async () => {
    const id = await registeredId();
    const code = await approve(id);
    clock += CODE_TTL_SECONDS * 1000;
    await expectError(await redeem(id, code), 400, "invalid_grant");
  });

  test("replaying a code revokes the tokens it produced", async () => {
    const id = await registeredId();
    const code = await approve(id);
    const tokens = (await (await redeem(id, code)).json()) as OAuthTokens;
    expect((await initialize(tokens.access_token)).status).toBe(200);
    clock += 10 * 60 * 1000;
    await expectError(await redeem(id, code), 400, "invalid_grant");
    expect((await initialize(tokens.access_token)).status).toBe(401);
  });

  test("refresh tokens rotate, and late reuse revokes the grant", async () => {
    const { clientId, tokens } = await login();
    const first = tokens.refresh_token ?? "";
    const next = (await (await refresh(clientId, first)).json()) as OAuthTokens;
    expect(next.refresh_token).not.toBe(first);
    expect((await initialize(next.access_token)).status).toBe(200);
    // 馬上重送：拒絕，但不影響新的 token
    await expectError(await refresh(clientId, first), 400, "invalid_grant");
    expect((await initialize(next.access_token)).status).toBe(200);
    clock += 31_000;
    await expectError(await refresh(clientId, first), 400, "invalid_grant");
    expect((await initialize(next.access_token)).status).toBe(401);
    await expectError(
      await refresh(clientId, next.refresh_token ?? ""),
      400,
      "invalid_grant",
    );
  });

  test("refresh tokens are bound to the client and expire", async () => {
    const { clientId, tokens } = await login();
    const token = tokens.refresh_token ?? "";
    const other = await registeredId(["http://localhost/callback"]);
    await expectError(await refresh(other, token), 400, "invalid_grant");
    clock += REFRESH_TTL_SECONDS * 1000;
    await expectError(await refresh(clientId, token), 400, "invalid_grant");
  });

  test("the token endpoint only takes small, unambiguous form bodies", async () => {
    const asJson = await send("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    await expectError(asJson, 400, "invalid_request");
    expect((await send("/oauth/token")).status).toBe(405);
    expect((await post("/oauth/token", { x: "x".repeat(20_000) })).status).toBe(
      413,
    );
    await expectError(
      await post("/oauth/token", new URLSearchParams("a=1&a=2")),
      400,
      "invalid_request",
    );
  });

  test("revocation ends the grant, only for its own client", async () => {
    const { clientId, tokens } = await login();
    const other = await registeredId(["http://localhost/callback"]);
    const token = tokens.refresh_token ?? "";
    await post("/oauth/revoke", { token, client_id: other });
    expect((await initialize(tokens.access_token)).status).toBe(200);
    const revoked = await post("/oauth/revoke", { token, client_id: clientId });
    expect(revoked.status).toBe(200);
    expect((await initialize(tokens.access_token)).status).toBe(401);
  });
});

describe("persistence", () => {
  test("logins survive a restart; the file is private and holds no secrets", async () => {
    const { clientId, tokens } = await login();
    await handler.close();
    opened.length = 0;
    const file = join(dir, "oauth.sqlite");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    for (const name of readdirSync(dir)) {
      const raw = readFileSync(join(dir, name)).toString("latin1");
      for (const secret of [
        tokens.access_token,
        tokens.refresh_token ?? "",
        PASSWORD,
      ]) {
        expect(raw.includes(secret)).toBe(false);
      }
    }
    handler = await open();
    expect((await initialize(tokens.access_token)).status).toBe(200);
    expect((await refresh(clientId, tokens.refresh_token ?? "")).status).toBe(
      200,
    );
  });

  test("changing the owner password signs everyone out", async () => {
    const { clientId, tokens } = await login();
    await handler.close();
    opened.length = 0;
    handler = await open({ OAUTH_OWNER_PASSWORD: "another password entirely" });
    expect((await initialize(tokens.access_token)).status).toBe(401);
    await expectError(
      await refresh(clientId, tokens.refresh_token ?? ""),
      400,
      "invalid_grant",
    );
  });

  test("a token issued for another address is refused", async () => {
    const { tokens } = await login();
    await handler.close();
    opened.length = 0;
    handler = await open({ OAUTH_PUBLIC_URL: "https://new.example.com/mcp" });
    expect((await initialize(tokens.access_token)).status).toBe(401);
  });
});

describe("session isolation", () => {
  test("a session belongs to one login and survives a token refresh", async () => {
    const a = await login();
    const b = await login();
    const started = await initialize(a.tokens.access_token);
    const sessionId = started.headers.get("mcp-session-id") ?? "";
    expect(sessionId).not.toBe("");
    const ping = (token: string) =>
      send("/mcp", {
        method: "POST",
        headers: {
          ...MCP_HEADERS,
          authorization: `Bearer ${token}`,
          "mcp-session-id": sessionId,
          "mcp-protocol-version": "2025-11-25",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
      });
    expect((await ping(b.tokens.access_token)).status).toBe(404);
    expect((await ping(OTHER_TOKEN)).status).toBe(404);
    const renewed = (await (
      await refresh(a.clientId, a.tokens.refresh_token ?? "")
    ).json()) as OAuthTokens;
    expect((await ping(renewed.access_token)).status).toBe(200);
  });
});

// 以官方 SDK client 走完整流程：401 → discovery → 註冊 → 同意 → 換 token → 呼叫 tool
for (const era of ["modern", "legacy"] as const) {
  test(`the SDK client signs in and sends with approval (${era} era)`, async () => {
    let target: HttpHandler | undefined;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: (request) =>
        target?.fetch(request) ?? new Response(null, { status: 503 }),
    });
    const url = new URL(`http://127.0.0.1:${server.port}/mcp`);
    target = await open({ OAUTH_PUBLIC_URL: url.href });

    let info: OAuthClientInformationMixed | undefined;
    let tokens: OAuthTokens | undefined;
    let verifier = "";
    let consentUrl: URL | undefined;
    let discovery: OAuthDiscoveryState | undefined;
    const provider: OAuthClientProvider = {
      redirectUrl: "http://localhost:3118/callback",
      clientMetadata: {
        client_name: "SDK client",
        redirect_uris: ["http://localhost:3118/callback"],
      },
      state: () => "sdk-state",
      clientInformation: () => info,
      saveClientInformation: (value) => {
        info = value;
      },
      tokens: () => tokens,
      saveTokens: (value) => {
        tokens = value;
      },
      redirectToAuthorization: (value) => {
        consentUrl = value;
      },
      saveCodeVerifier: (value) => {
        verifier = value;
      },
      codeVerifier: () => verifier,
      saveDiscoveryState: (value) => {
        discovery = value;
      },
      discoveryState: () => discovery,
    };
    const newClient = () => {
      const client = new Client(
        { name: "oauth-bot", version: "1.0.0" },
        {
          capabilities: { elicitation: { form: {} } },
          versionNegotiation: {
            mode: era === "modern" ? { pin: "2026-07-28" } : "legacy",
          },
        },
      );
      client.setRequestHandler("elicitation/create", async () => ({
        action: "accept" as const,
        content: { confirm: true },
      }));
      return client;
    };

    const first = new StreamableHTTPClientTransport(url, {
      authProvider: provider,
    });
    await expect(newClient().connect(first)).rejects.toThrow(UnauthorizedError);

    // 扮演瀏覽器：讀同意頁裡的隱藏欄位，填密碼送出
    const page = await (await fetch(consentUrl ?? "")).text();
    const form = new URLSearchParams({ decision: "allow", password: PASSWORD });
    new HTMLRewriter()
      .on('input[type="hidden"]', {
        element(input) {
          form.set(
            input.getAttribute("name") ?? "",
            (input.getAttribute("value") ?? "").replaceAll("&amp;", "&"),
          );
        },
      })
      .transform(page);
    const approved = await fetch(new URL("/oauth/authorize", url), {
      method: "POST",
      body: form,
      redirect: "manual",
    });
    const callback = location(approved).searchParams;
    expect(callback.get("state")).toBe("sdk-state");
    await first.finishAuth(callback);

    // 讓 access token 過期，client 應該自動更新
    const before = tokens?.access_token;
    clock += ACCESS_TTL_SECONDS * 1000;
    const client = newClient();
    await client.connect(
      new StreamableHTTPClientTransport(url, { authProvider: provider }),
    );
    expect(tokens?.access_token).not.toBe(before);
    const result = await client.callTool({
      name: "send_message",
      arguments: { to: ["bob@example.com"], subject: "Hi", body: "Hello" },
    });
    expect(result.isError).toBeFalsy();
    expect(sender.sent).toHaveLength(1);
    await client.close();
    await server.stop(true);
  });
}
