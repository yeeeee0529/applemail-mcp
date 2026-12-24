import * as z from "zod/v4";
import { CLAUDE_CALLBACK, isLoopbackHost } from "./oauth/clients.ts";

// 布林環境變數：只接受明確的 true/false 寫法，避免 "0"、"no" 之類的模糊值被誤判
const booleanFromEnv = (defaultValue: boolean) =>
  z
    .enum(["true", "false", "1", "0"])
    .optional()
    .transform((value) =>
      value === undefined ? defaultValue : value === "true" || value === "1",
    );

// MCP_AUTH_TOKENS 格式：name:token,name2:token2（name 用來辨識是哪個 Bot）
const authTokensFromEnv = z
  .string({ error: "MCP_AUTH_TOKENS is required" })
  .min(1, "MCP_AUTH_TOKENS is required")
  .transform((raw, ctx) => {
    const entries: AuthToken[] = [];
    for (const item of raw.split(",")) {
      const trimmed = item.trim();
      if (trimmed === "") continue;
      const separator = trimmed.indexOf(":");
      if (separator <= 0) {
        ctx.addIssue({
          code: "custom",
          message: "MCP_AUTH_TOKENS entries must look like name:token",
        });
        return z.NEVER;
      }
      const name = trimmed.slice(0, separator);
      const token = trimmed.slice(separator + 1);
      if (token.length < 32) {
        ctx.addIssue({
          code: "custom",
          message: `MCP_AUTH_TOKENS token for "${name}" must be at least 32 characters`,
        });
        return z.NEVER;
      }
      entries.push({ name, token });
    }
    if (entries.length === 0) {
      ctx.addIssue({
        code: "custom",
        message: "MCP_AUTH_TOKENS must contain at least one token",
      });
      return z.NEVER;
    }
    return entries;
  });

// MAIL_FROM_ADDRESSES 格式：a@example.com,b@example.com
const emailListFromEnv = z
  .string()
  .optional()
  .transform((raw, ctx) => {
    const list = (raw ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item !== "");
    for (const item of list) {
      if (!z.email().safeParse(item).success) {
        ctx.addIssue({
          code: "custom",
          message: `MAIL_FROM_ADDRESSES contains an invalid address: ${item}`,
        });
        return z.NEVER;
      }
    }
    return list;
  });

const timeZone = z
  .string()
  .default("Asia/Taipei")
  .refine((value) => {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: value });
      return true;
    } catch {
      return false;
    }
  }, "MAIL_TIMEZONE must be a valid IANA time zone");

// 選填設定：.env 裡留空等同沒有設定
const optionalString = z
  .string()
  .optional()
  .transform((value) => value?.trim() || undefined);

// 對外網址必須是 HTTPS；只有本機測試可以用 http://localhost
const oauthPublicUrl = optionalString.transform((value, ctx) => {
  if (value === undefined) return undefined;
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (
    !url ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" && isLoopbackHost(url.hostname))
    ) ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/mcp" ||
    value.includes("?") ||
    value.includes("#")
  ) {
    ctx.addIssue({
      code: "custom",
      message:
        "OAUTH_PUBLIC_URL must be the public HTTPS address ending in /mcp, e.g. https://mail-mcp.example.com/mcp",
    });
    return z.NEVER;
  }
  return url.href;
});

const oauthRedirectUris = optionalString.transform((value, ctx) => {
  const list = (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
  for (const item of list) {
    const url = URL.canParse(item) ? new URL(item) : undefined;
    if (
      url?.protocol !== "https:" ||
      url.username !== "" ||
      url.password !== "" ||
      item.includes("#")
    ) {
      ctx.addIssue({
        code: "custom",
        message: `OAUTH_REDIRECT_URIS entries must be HTTPS URLs: ${item}`,
      });
      return z.NEVER;
    }
  }
  return list;
});

const envSchema = z.object({
  ICLOUD_EMAIL: z.email({
    error: (issue) =>
      issue.input === undefined
        ? "ICLOUD_EMAIL is required"
        : "ICLOUD_EMAIL must be an email address",
  }),
  ICLOUD_APP_PASSWORD: z
    .string({ error: "ICLOUD_APP_PASSWORD is required" })
    .min(1, "ICLOUD_APP_PASSWORD is required"),
  ICLOUD_IMAP_USER: z.string().optional(),
  MAIL_FROM: z.email("MAIL_FROM must be an email address").optional(),
  MAIL_FROM_ADDRESSES: emailListFromEnv,
  MAIL_FROM_NAME: z.string().optional(),
  MCP_AUTH_TOKENS: authTokensFromEnv,
  OAUTH_PUBLIC_URL: oauthPublicUrl,
  OAUTH_OWNER_PASSWORD: optionalString.refine(
    (value) => value === undefined || value.length >= 20,
    "OAUTH_OWNER_PASSWORD must be at least 20 characters",
  ),
  OAUTH_REDIRECT_URIS: oauthRedirectUris,
  OAUTH_DB_PATH: optionalString,
  HOST: z.string().default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  MAIL_TIMEZONE: timeZone,
  ALLOW_SEND: booleanFromEnv(false),
  SAVE_SENT_COPY: booleanFromEnv(false),
  MAX_BODY_CHARS: z.coerce.number().int().min(500).default(20_000),
  ATTACHMENT_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .default(10 * 1024 * 1024),
  IMAP_HOST: z.string().default("imap.mail.me.com"),
  IMAP_PORT: z.coerce.number().int().default(993),
  SMTP_HOST: z.string().default("smtp.mail.me.com"),
  SMTP_PORT: z.coerce.number().int().default(587),
});

export interface AuthToken {
  name: string;
  token: string;
}

export interface OAuthConfig {
  // 對外的 MCP 網址（含 /mcp），也是 token 的 audience
  publicUrl: string;
  ownerPassword: string;
  // 除了 loopback 以外允許的 redirect URI，必須完全相同
  redirectUris: string[];
  // SQLite 檔案路徑；":memory:" 表示重新啟動後要重新登入
  dbPath: string;
}

export interface AppConfig {
  account: {
    email: string;
    password: string;
    imapUser: string;
    fromName: string | undefined;
  };
  // 寄件者：登入帳號之外，允許以這些位址（別名、自訂網域）寄信
  senders: {
    defaultAddress: string;
    allowed: string[];
  };
  imap: { host: string; port: number };
  smtp: { host: string; port: number };
  server: { host: string; port: number };
  authTokens: AuthToken[];
  // 沒有設定時為 undefined，伺服器不提供任何 OAuth 端點
  oauth: OAuthConfig | undefined;
  timeZone: string;
  allowSend: boolean;
  saveSentCopy: boolean;
  maxBodyChars: number;
  attachmentMaxBytes: number;
}

function resolveOAuth(e: z.infer<typeof envSchema>): OAuthConfig | undefined {
  const publicUrl = e.OAUTH_PUBLIC_URL;
  const ownerPassword = e.OAUTH_OWNER_PASSWORD;
  if (publicUrl === undefined && ownerPassword === undefined) return undefined;
  if (publicUrl === undefined || ownerPassword === undefined) {
    throw new Error(
      "Invalid configuration:\n  - OAUTH_PUBLIC_URL and OAUTH_OWNER_PASSWORD must be set together",
    );
  }
  // Bot 的 token 外洩時，不能順便拿來登入授權
  if (e.MCP_AUTH_TOKENS.some((entry) => entry.token === ownerPassword)) {
    throw new Error(
      "Invalid configuration:\n  - OAUTH_OWNER_PASSWORD must differ from every token in MCP_AUTH_TOKENS",
    );
  }
  return {
    publicUrl,
    ownerPassword,
    redirectUris: [CLAUDE_CALLBACK, ...e.OAUTH_REDIRECT_URIS],
    dbPath: e.OAUTH_DB_PATH ?? ":memory:",
  };
}

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    // 只列出欄位與原因，絕不印出實際值（可能含密碼或 token）
    const details = parsed.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "env"}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid configuration:\n${details}`);
  }
  const e = parsed.data;
  const defaultAddress = e.MAIL_FROM ?? e.ICLOUD_EMAIL;
  // 預設寄件者一定在白名單內；比對不分大小寫並去除重複
  const allowed: string[] = [];
  for (const address of [defaultAddress, ...e.MAIL_FROM_ADDRESSES]) {
    if (!allowed.some((item) => item.toLowerCase() === address.toLowerCase())) {
      allowed.push(address);
    }
  }
  return {
    oauth: resolveOAuth(e),
    account: {
      email: e.ICLOUD_EMAIL,
      password: e.ICLOUD_APP_PASSWORD,
      imapUser: e.ICLOUD_IMAP_USER ?? e.ICLOUD_EMAIL,
      fromName: e.MAIL_FROM_NAME,
    },
    senders: { defaultAddress, allowed },
    imap: { host: e.IMAP_HOST, port: e.IMAP_PORT },
    smtp: { host: e.SMTP_HOST, port: e.SMTP_PORT },
    server: { host: e.HOST, port: e.PORT },
    authTokens: e.MCP_AUTH_TOKENS,
    timeZone: e.MAIL_TIMEZONE,
    allowSend: e.ALLOW_SEND,
    saveSentCopy: e.SAVE_SENT_COPY,
    maxBodyChars: e.MAX_BODY_CHARS,
    attachmentMaxBytes: e.ATTACHMENT_MAX_BYTES,
  };
}
