const FREE_FAILURES = 5;
const BASE_LOCK_MS = 60 * 1000;
const MAX_LOCK_MS = 15 * 60 * 1000;
const FORGET_MS = 24 * 60 * 60 * 1000;

// 減緩猜密碼：連續失敗 5 次後鎖住，之後每錯一次鎖定時間加倍，最長 15 分鐘。
// 不分來源 IP，因為伺服器在代理後面，來源標頭可以偽造。
// 代價是有人惡意嘗試時擁有者也要等；已發出的 token 不受影響。
export class LoginThrottle {
  #failures = 0;
  #lastFailure = 0;
  #lockedUntil = 0;

  constructor(private readonly now: () => number = () => Date.now()) {}

  retryAfterSeconds(): number {
    return Math.max(0, Math.ceil((this.#lockedUntil - this.now()) / 1000));
  }

  fail(): void {
    const now = this.now();
    if (now - this.#lastFailure > FORGET_MS) this.#failures = 0;
    this.#lastFailure = now;
    this.#failures += 1;
    if (this.#failures >= FREE_FAILURES) {
      const lock = BASE_LOCK_MS * 2 ** (this.#failures - FREE_FAILURES);
      this.#lockedUntil = now + Math.min(lock, MAX_LOCK_MS);
    }
  }

  succeed(): void {
    this.#failures = 0;
    this.#lockedUntil = 0;
  }
}
