import * as z from "zod/v4";

// Claude 網頁版、桌面版、手機版和 Cowork 共用的 callback（見 Anthropic connector 文件）
export const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";

const MAX_CLIENT_ID_LENGTH = 4096;
const MAX_NAME_LENGTH = 80;

export interface OAuthClient {
  id: string;
  name: string;
  redirectUris: string[];
}

const clientSchema = z.object({
  n: z.string().max(MAX_NAME_LENGTH),
  r: z.array(z.string().max(512)).min(1).max(5),
});

export function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]"
  );
}

function parseLoopback(uri: string): URL | undefined {
  const url = URL.canParse(uri) ? new URL(uri) : undefined;
  if (
    url?.protocol !== "http:" ||
    !isLoopbackHost(url.hostname) ||
    url.username !== "" ||
    url.password !== "" ||
    uri.includes("#")
  ) {
    return undefined;
  }
  return url;
}

// 只接受白名單中一字不差的網址，或 loopback（Claude Code 這類本機程式，授權碼只會回到使用者自己的電腦）
export function isAllowedRedirectUri(uri: string, allowed: string[]): boolean {
  return allowed.includes(uri) || parseLoopback(uri) !== undefined;
}

// 和註冊時的網址比對：一般網址必須完全相同；loopback 依 RFC 8252 7.3 忽略 port
export function matchesRegisteredUri(
  uri: string,
  registered: string[],
): boolean {
  if (registered.includes(uri)) return true;
  const presented = parseLoopback(uri);
  if (!presented) return false;
  return registered.some((item) => {
    const candidate = parseLoopback(item);
    return (
      candidate !== undefined &&
      candidate.hostname === presented.hostname &&
      candidate.pathname === presented.pathname &&
      candidate.search === presented.search
    );
  });
}

// 名稱由 client 自己填寫，會顯示在同意頁和日誌：去掉控制字元與會改變文字方向的字元
export function cleanClientName(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ")
    .trim()
    .slice(0, MAX_NAME_LENGTH)
    .toWellFormed();
}

// client_id 本身就是註冊內容的編碼，伺服器不必儲存任何註冊資料：
// 重新啟動後仍然有效，匿名註冊也無法塞滿硬碟。
// 刻意不簽章：任何人本來就能註冊，client_id 不是秘密也不代表信任，安全性來自每次都重新檢查 redirect URI 白名單。
export function encodeClientId(name: string, redirectUris: string[]): string {
  return Buffer.from(JSON.stringify({ n: name, r: redirectUris })).toString(
    "base64url",
  );
}

export function decodeClientId(
  id: string,
  allowed: string[],
): OAuthClient | undefined {
  if (id.length > MAX_CLIENT_ID_LENGTH || !/^[\w-]+$/.test(id)) {
    return undefined;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(id, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  const parsed = clientSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  if (!parsed.data.r.every((uri) => isAllowedRedirectUri(uri, allowed))) {
    return undefined;
  }
  return {
    id,
    name: cleanClientName(parsed.data.n),
    redirectUris: parsed.data.r,
  };
}
