import { createHash } from "node:crypto";
import {
  type AuthInfo,
  bearerAuthChallengeResponse,
  getOAuthProtectedResourceMetadataUrl,
  OAuthError,
  OAuthErrorCode,
  type OAuthMetadata,
  oauthMetadataResponse,
  verifyBearerToken,
} from "@modelcontextprotocol/server";
import { secretsEqual } from "../auth.ts";
import type { OAuthConfig } from "../config.ts";
import {
  cleanClientName,
  decodeClientId,
  encodeClientId,
  isAllowedRedirectUri,
  isLoopbackHost,
  matchesRegisteredUri,
  type OAuthClient,
} from "./clients.ts";
import { consentPage, errorPage } from "./page.ts";
import { ACCESS_TTL_SECONDS, OAuthStore, type TokenPair } from "./store.ts";
import { LoginThrottle } from "./throttle.ts";

const SCOPE = "mail";
const MAX_BODY_BYTES = 16 * 1024;

const AUTHORIZE_PARAMS = [
  "response_type",
  "client_id",
  "redirect_uri",
  "code_challenge",
  "code_challenge_method",
  "resource",
  "scope",
  "state",
];

export interface OAuthProvider {
  // 處理 discovery 和 /oauth/* 端點；不是 OAuth 路徑時回傳 undefined
  handle(request: Request): Promise<Response | undefined>;
  // 驗證 access token；失敗時回傳帶有 resource_metadata 的 401
  authenticate(header: string | null): Promise<AuthInfo | Response>;
  close(): void;
}

export interface OAuthProviderOptions {
  allowSend: boolean;
  now?: () => number;
}

interface AuthorizeRequest {
  client: OAuthClient;
  redirect: URL;
  redirectUri: string;
  codeChallenge: string;
  state: string | undefined;
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", Pragma: "no-cache" },
  });
}

function oauthError(code: string, description: string, status = 400): Response {
  return json({ error: code, error_description: description }, status);
}

function methodNotAllowed(allow: string): Response {
  return new Response("Method Not Allowed", {
    status: 405,
    headers: { Allow: allow },
  });
}

function mediaType(request: Request): string {
  const header = request.headers.get("content-type") ?? "";
  return (header.split(";")[0] ?? "").trim().toLowerCase();
}

// 這些端點不需登入就能呼叫，所以邊讀邊限制大小，不相信 Content-Length
async function readBody(request: Request): Promise<string | undefined> {
  if (!request.body) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readForm(request: Request): Promise<URLSearchParams | Response> {
  if (mediaType(request) !== "application/x-www-form-urlencoded") {
    return oauthError(
      "invalid_request",
      "Content-Type must be application/x-www-form-urlencoded",
    );
  }
  const body = await readBody(request);
  if (body === undefined) {
    return oauthError("invalid_request", "Request body is too large", 413);
  }
  const form = new URLSearchParams(body);
  const repeated = repeatedParam(form);
  return repeated
    ? oauthError("invalid_request", `Repeated parameter: ${repeated}`)
    : form;
}

// OAuth 參數不得重複，避免不同元件各取一個值
function repeatedParam(params: URLSearchParams): string | undefined {
  const seen = new Set<string>();
  for (const name of params.keys()) {
    if (seen.has(name)) return JSON.stringify(name);
    seen.add(name);
  }
  return undefined;
}

export async function createOAuthProvider(
  config: OAuthConfig,
  options: OAuthProviderOptions,
): Promise<OAuthProvider> {
  // 對外網址只來自設定，不從 Host 或 X-Forwarded-* 標頭推測
  const resource = config.publicUrl;
  const issuer = new URL(resource).origin;
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(
    new URL(resource),
  );
  const oauthMetadata: OAuthMetadata = {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    revocation_endpoint_auth_methods_supported: ["none"],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: [SCOPE],
    authorization_response_iss_parameter_supported: true,
  };
  const metadataOptions = {
    oauthMetadata,
    resourceServerUrl: new URL(resource),
    scopesSupported: [SCOPE],
    resourceName: "apple-mail-mcp",
  };

  const store = new OAuthStore(config.dbPath, options.now);
  if (await store.bindOwnerPassword(config.ownerPassword)) {
    console.log("[oauth] owner password changed; all OAuth grants revoked");
  }
  const throttle = new LoginThrottle(options.now);

  const isResource = (value: string | null): boolean =>
    value === null ||
    (URL.canParse(value) && new URL(value).href === new URL(resource).href);

  const redirectBack = (
    request: Pick<AuthorizeRequest, "redirect" | "state">,
    result: Record<string, string>,
  ): Response => {
    const target = new URL(request.redirect);
    for (const [name, value] of Object.entries(result)) {
      target.searchParams.set(name, value);
    }
    if (request.state !== undefined) {
      target.searchParams.set("state", request.state);
    }
    target.searchParams.set("iss", issuer);
    return new Response(null, {
      status: 303,
      headers: {
        Location: target.href,
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    });
  };

  // GET 顯示同意頁和 POST 送出時都走同一套驗證
  const parseAuthorize = (
    params: URLSearchParams,
  ): AuthorizeRequest | Response => {
    // client 或 redirect URI 有問題時絕不重新導向，直接顯示錯誤
    if (repeatedParam(params)) return errorPage("授權請求的參數重複。");
    const client = decodeClientId(
      params.get("client_id") ?? "",
      config.redirectUris,
    );
    if (!client) {
      return errorPage("無法識別這個程式。請移除連接器後重新新增。");
    }
    const redirectUri = params.get("redirect_uri") ?? "";
    if (!matchesRegisteredUri(redirectUri, client.redirectUris)) {
      return errorPage("回傳網址和這個程式註冊的不符。");
    }
    const redirect = new URL(redirectUri);
    const state = params.get("state") ?? undefined;
    const fail = (error: string, description: string) =>
      redirectBack(
        { redirect, state },
        { error, error_description: description },
      );

    if (params.get("response_type") !== "code") {
      return fail(
        "unsupported_response_type",
        "Only response_type=code is supported",
      );
    }
    const codeChallenge = params.get("code_challenge") ?? "";
    if (
      params.get("code_challenge_method") !== "S256" ||
      !/^[\w-]{43}$/.test(codeChallenge)
    ) {
      return fail("invalid_request", "PKCE with S256 is required");
    }
    if (!isResource(params.get("resource"))) {
      return fail("invalid_target", "Unknown resource");
    }
    return { client, redirect, redirectUri, codeChallenge, state };
  };

  const showConsent = (
    request: AuthorizeRequest,
    params: URLSearchParams,
    extra: {
      error?: string;
      status?: number;
      headers?: Record<string, string>;
    } = {},
  ): Response =>
    consentPage({
      clientName: request.client.name,
      redirectHost: request.redirect.host,
      loopback: isLoopbackHost(request.redirect.hostname),
      allowSend: options.allowSend,
      params: AUTHORIZE_PARAMS.flatMap((name): [string, string][] => {
        const value = params.get(name);
        return value === null ? [] : [[name, value]];
      }),
      ...extra,
    });

  async function authorize(request: Request): Promise<Response> {
    if (request.method === "GET") {
      const params = new URL(request.url).searchParams;
      const parsed = parseAuthorize(params);
      return parsed instanceof Response ? parsed : showConsent(parsed, params);
    }
    if (request.method !== "POST") return methodNotAllowed("GET, POST");

    const form = await readForm(request);
    if (form instanceof Response) return errorPage("表單內容無效。");
    const parsed = parseAuthorize(form);
    if (parsed instanceof Response) return parsed;
    const label = `${JSON.stringify(parsed.client.name)} -> ${parsed.redirect.host}`;

    if (form.get("decision") !== "allow") {
      return redirectBack(parsed, {
        error: "access_denied",
        error_description: "The owner denied the request",
      });
    }
    // 鎖定期間連正確的密碼也不檢查，否則回應差異會洩漏猜中與否
    const retryAfter = throttle.retryAfterSeconds();
    if (retryAfter > 0) {
      return showConsent(parsed, form, {
        error: `密碼錯誤次數過多，請在 ${Math.ceil(retryAfter / 60)} 分鐘後再試。`,
        status: 429,
        headers: { "Retry-After": String(retryAfter) },
      });
    }
    if (!secretsEqual(form.get("password") ?? "", config.ownerPassword)) {
      throttle.fail();
      console.warn(`[oauth] wrong owner password (${label})`);
      return showConsent(parsed, form, { error: "密碼錯誤。", status: 403 });
    }
    throttle.succeed();
    console.log(`[oauth] access granted (${label})`);
    return redirectBack(parsed, {
      code: store.createCode({
        clientId: parsed.client.id,
        redirectUri: parsed.redirectUri,
        codeChallenge: parsed.codeChallenge,
        resource,
      }),
    });
  }

  // Dynamic Client Registration（RFC 7591）
  async function register(request: Request): Promise<Response> {
    if (request.method !== "POST") return methodNotAllowed("POST");
    if (mediaType(request) !== "application/json") {
      return oauthError(
        "invalid_client_metadata",
        "Content-Type must be application/json",
      );
    }
    const body = await readBody(request);
    if (body === undefined) {
      return oauthError(
        "invalid_client_metadata",
        "Request body is too large",
        413,
      );
    }
    let metadata: { redirect_uris?: unknown; client_name?: unknown } | null;
    try {
      metadata = JSON.parse(body);
    } catch {
      return oauthError("invalid_client_metadata", "Body must be JSON");
    }
    const uris = metadata?.redirect_uris;
    if (
      !Array.isArray(uris) ||
      uris.length === 0 ||
      !uris.every(
        (uri): uri is string =>
          typeof uri === "string" &&
          isAllowedRedirectUri(uri, config.redirectUris),
      )
    ) {
      return oauthError(
        "invalid_redirect_uri",
        "redirect_uris must be loopback URLs or listed in the server's allowlist",
      );
    }
    const name = cleanClientName(metadata?.client_name);
    const clientId = encodeClientId(name, uris);
    // 解得回來才算數，確保長度和數量限制只定義在一個地方
    if (!decodeClientId(clientId, config.redirectUris)) {
      return oauthError(
        "invalid_client_metadata",
        "Client metadata is too large",
      );
    }
    return json(
      {
        client_id: clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: name,
        redirect_uris: uris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: SCOPE,
      },
      201,
    );
  }

  async function token(request: Request): Promise<Response> {
    if (request.method !== "POST") return methodNotAllowed("POST");
    const form = await readForm(request);
    if (form instanceof Response) return form;
    const clientId = form.get("client_id") ?? "";
    if (!decodeClientId(clientId, config.redirectUris)) {
      return oauthError("invalid_client", "Unknown client", 401);
    }
    if (!isResource(form.get("resource"))) {
      return oauthError("invalid_target", "Unknown resource");
    }

    let pair: TokenPair | undefined;
    switch (form.get("grant_type")) {
      case "authorization_code": {
        const verifier = form.get("code_verifier") ?? "";
        // 格式不對的 verifier 雜湊後必然對不上；照樣交給 store，讓授權碼一併作廢
        pair = store.redeemCode(form.get("code") ?? "", {
          clientId,
          redirectUri: form.get("redirect_uri") ?? "",
          codeChallenge: /^[\w.~-]{43,128}$/.test(verifier)
            ? createHash("sha256").update(verifier).digest("base64url")
            : "",
        });
        break;
      }
      case "refresh_token":
        pair = store.refresh(form.get("refresh_token") ?? "", clientId);
        break;
      default:
        return oauthError("unsupported_grant_type", "Unsupported grant_type");
    }
    if (!pair) {
      return oauthError(
        "invalid_grant",
        "The grant is invalid, expired or already used",
      );
    }
    return json({
      access_token: pair.accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TTL_SECONDS,
      refresh_token: pair.refreshToken,
      scope: SCOPE,
    });
  }

  // RFC 7009：不論 token 是否存在都回 200，不透露結果
  async function revoke(request: Request): Promise<Response> {
    if (request.method !== "POST") return methodNotAllowed("POST");
    const form = await readForm(request);
    if (form instanceof Response) return form;
    store.revoke(form.get("token") ?? "", form.get("client_id") ?? "");
    return new Response(null, { headers: { "Cache-Control": "no-store" } });
  }

  const verifier = {
    async verifyAccessToken(value: string): Promise<AuthInfo> {
      const grant = store.findAccessToken(value);
      if (!grant) {
        throw new OAuthError(
          OAuthErrorCode.InvalidToken,
          "Missing or invalid bearer token",
        );
      }
      return {
        token: value,
        // 以授權（而不是 token）當身分：更新 token 後 session 和寄信審批仍屬於同一個 client，
        // 不同次登入彼此隔離。MCP_AUTH_TOKENS 的名稱不可能含冒號，所以不會撞名
        clientId: `oauth:${grant.grantId}`,
        scopes: [SCOPE],
        expiresAt: grant.expiresAt,
        resource: new URL(grant.resource),
      };
    },
  };

  return {
    async handle(request) {
      switch (new URL(request.url).pathname) {
        case "/oauth/authorize":
          return authorize(request);
        case "/oauth/register":
          return register(request);
        case "/oauth/token":
          return token(request);
        case "/oauth/revoke":
          return revoke(request);
        default:
          return oauthMetadataResponse(request, metadataOptions);
      }
    },

    async authenticate(header) {
      try {
        return await verifyBearerToken(header, {
          verifier,
          requiredScopes: [SCOPE],
          resourceMetadataUrl,
          expectedResource: new URL(resource),
        });
      } catch (error) {
        return bearerAuthChallengeResponse(error, {
          requiredScopes: [SCOPE],
          resourceMetadataUrl,
        });
      }
    },

    close: () => store.close(),
  };
}
