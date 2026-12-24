import { createHash, timingSafeEqual } from "node:crypto";
import type { AuthToken } from "./config.ts";

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

// 先雜湊成固定長度再做常數時間比較，避免從回應時間推測內容或長度
export function secretsEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

// 驗證 Authorization: Bearer <token>。先雜湊成固定長度再做常數時間比較，
// 避免從回應時間推測 token 內容或長度；所有 token 都比對一次，不提早結束。
export function authenticate(
  header: string | null,
  tokens: AuthToken[],
): AuthToken | undefined {
  if (!header) return undefined;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!match?.[1]) return undefined;
  const presented = sha256(match[1]);
  let found: AuthToken | undefined;
  for (const entry of tokens) {
    if (timingSafeEqual(presented, sha256(entry.token)) && !found)
      found = entry;
  }
  return found;
}
