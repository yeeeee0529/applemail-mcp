import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync } from "node:fs";

export const CODE_TTL_SECONDS = 60;
export const ACCESS_TTL_SECONDS = 60 * 60;
export const REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;
// 剛輪替掉的 refresh token 在這段時間內又出現，多半是同一個 client 重試或同時送出兩次：
// 一樣拒絕，但不撤銷整個授權。超過這段時間才視為外洩
const REFRESH_REUSE_GRACE_SECONDS = 30;
// 用過的授權碼多留一天，才能認出重放並撤銷對應的授權
const USED_CODE_RETENTION_SECONDS = 24 * 60 * 60;

export interface CodeRequest {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

export interface AccessGrant {
  grantId: string;
  resource: string;
  expiresAt: number;
}

interface CodeRow {
  grant_id: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  expires_at: number;
  used_at: number | null;
}

interface TokenRow {
  grant_id: string;
  client_id: string;
  resource: string;
  expires_at: number;
  used_at: number | null;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function newSecret(): string {
  return randomBytes(32).toString("base64url");
}

// 授權資料。授權碼和 token 都是 256 位元亂數，資料庫只存 SHA-256 雜湊，檔案外流也換不回可用的 token。
// 只有通過擁有者密碼之後才會寫入，未登入的人無法讓資料庫長大。
export class OAuthStore {
  readonly #db: Database;
  readonly #now: () => number;

  constructor(path: string, now: () => number = () => Date.now()) {
    this.#now = () => Math.floor(now() / 1000);
    this.#db = new Database(path, { create: true, strict: true });
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.#db.run("PRAGMA foreign_keys = ON");
    this.#db.run(
      "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    );
    this.#db.run(`CREATE TABLE IF NOT EXISTS grants (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      resource TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`);
    this.#db.run(`CREATE TABLE IF NOT EXISTS codes (
      hash TEXT PRIMARY KEY,
      grant_id TEXT NOT NULL REFERENCES grants(id) ON DELETE CASCADE,
      redirect_uri TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER
    )`);
    this.#db.run(`CREATE TABLE IF NOT EXISTS tokens (
      hash TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
      grant_id TEXT NOT NULL REFERENCES grants(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL,
      used_at INTEGER
    )`);
    this.#prune();
  }

  // 擁有者密碼換過就撤銷所有既有授權，讓「改密碼並重新啟動」成為一次登出所有 client 的方法。
  // 資料庫只存 argon2id 雜湊。回傳是否有撤銷
  async bindOwnerPassword(password: string): Promise<boolean> {
    const row = this.#db
      .query<{ value: string }, []>(
        "SELECT value FROM meta WHERE key = 'owner_password_hash'",
      )
      .get();
    if (row && (await Bun.password.verify(password, row.value))) return false;
    const value = await Bun.password.hash(password, "argon2id");
    this.#db.transaction(() => {
      this.#db.run("DELETE FROM grants");
      this.#db.run(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('owner_password_hash', ?)",
        [value],
      );
    })();
    return row !== null;
  }

  createCode(request: CodeRequest): string {
    const code = newSecret();
    const grantId = crypto.randomUUID();
    const now = this.#now();
    this.#db.transaction(() => {
      this.#prune();
      this.#db.run(
        "INSERT INTO grants (id, client_id, resource, created_at) VALUES (?, ?, ?, ?)",
        [grantId, request.clientId, request.resource, now],
      );
      this.#db.run(
        "INSERT INTO codes (hash, grant_id, redirect_uri, code_challenge, expires_at) VALUES (?, ?, ?, ?, ?)",
        [
          hash(code),
          grantId,
          request.redirectUri,
          request.codeChallenge,
          now + CODE_TTL_SECONDS,
        ],
      );
    })();
    return code;
  }

  // 用授權碼換 token。授權碼只要送出過一次就作廢，不論這次驗證成功與否；
  // 重放已用過的授權碼代表可能外洩，連同已發出的 token 一起撤銷
  redeemCode(
    code: string,
    check: { clientId: string; redirectUri: string; codeChallenge: string },
  ): TokenPair | undefined {
    return this.#db.transaction((): TokenPair | undefined => {
      const now = this.#now();
      const row = this.#db
        .query<CodeRow, [string]>(
          `SELECT c.grant_id, g.client_id, c.redirect_uri, c.code_challenge, c.expires_at, c.used_at
           FROM codes c JOIN grants g ON g.id = c.grant_id WHERE c.hash = ?`,
        )
        .get(hash(code));
      if (!row) return undefined;
      if (
        row.used_at !== null ||
        row.expires_at <= now ||
        row.client_id !== check.clientId ||
        row.redirect_uri !== check.redirectUri ||
        row.code_challenge !== check.codeChallenge
      ) {
        this.#deleteGrant(row.grant_id);
        return undefined;
      }
      this.#db.run("UPDATE codes SET used_at = ? WHERE hash = ?", [
        now,
        hash(code),
      ]);
      return this.#issue(row.grant_id);
    })();
  }

  // 每次更新都換發新的 refresh token；已輪替的 token 再次出現時撤銷整個授權
  refresh(refreshToken: string, clientId: string): TokenPair | undefined {
    return this.#db.transaction((): TokenPair | undefined => {
      const now = this.#now();
      const row = this.#findToken(refreshToken, "refresh");
      if (!row || row.client_id !== clientId || row.expires_at <= now) {
        return undefined;
      }
      if (row.used_at !== null) {
        if (now - row.used_at > REFRESH_REUSE_GRACE_SECONDS) {
          this.#deleteGrant(row.grant_id);
        }
        return undefined;
      }
      this.#prune();
      this.#db.run("UPDATE tokens SET used_at = ? WHERE hash = ?", [
        now,
        hash(refreshToken),
      ]);
      return this.#issue(row.grant_id);
    })();
  }

  findAccessToken(accessToken: string): AccessGrant | undefined {
    const row = this.#findToken(accessToken, "access");
    if (!row || row.expires_at <= this.#now()) return undefined;
    return {
      grantId: row.grant_id,
      resource: row.resource,
      expiresAt: row.expires_at,
    };
  }

  // 撤銷 token 所屬的整個授權（access 和 refresh 一起失效）
  revoke(token: string, clientId: string): void {
    const row =
      this.#findToken(token, "refresh") ?? this.#findToken(token, "access");
    if (row && row.client_id === clientId) this.#deleteGrant(row.grant_id);
  }

  close(): void {
    this.#db.close();
  }

  #findToken(token: string, kind: "access" | "refresh"): TokenRow | null {
    return this.#db
      .query<TokenRow, [string, string]>(
        `SELECT t.grant_id, g.client_id, g.resource, t.expires_at, t.used_at
         FROM tokens t JOIN grants g ON g.id = t.grant_id
         WHERE t.hash = ? AND t.kind = ?`,
      )
      .get(hash(token), kind);
  }

  #issue(grantId: string): TokenPair {
    const now = this.#now();
    const pair = { accessToken: newSecret(), refreshToken: newSecret() };
    const insert =
      "INSERT INTO tokens (hash, kind, grant_id, expires_at) VALUES (?, ?, ?, ?)";
    this.#db.run(insert, [
      hash(pair.accessToken),
      "access",
      grantId,
      now + ACCESS_TTL_SECONDS,
    ]);
    this.#db.run(insert, [
      hash(pair.refreshToken),
      "refresh",
      grantId,
      now + REFRESH_TTL_SECONDS,
    ]);
    return pair;
  }

  #deleteGrant(grantId: string): void {
    this.#db.run("DELETE FROM grants WHERE id = ?", [grantId]);
  }

  #prune(): void {
    const now = this.#now();
    this.#db.run("DELETE FROM tokens WHERE expires_at <= ?", [now]);
    this.#db.run("DELETE FROM codes WHERE expires_at <= ?", [
      now - USED_CODE_RETENTION_SECONDS,
    ]);
    this.#db.run(
      `DELETE FROM grants WHERE id NOT IN (SELECT grant_id FROM tokens)
       AND id NOT IN (SELECT grant_id FROM codes)`,
    );
  }
}
