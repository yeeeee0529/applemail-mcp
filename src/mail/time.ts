import { MailError } from "./types.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

// 取得某個時區在指定時刻相對 UTC 的偏移（毫秒）
function zoneOffsetMs(at: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(at));
  const get = (type: string) =>
    Number(parts.find((part) => part.type === type)?.value);
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
  );
  return asUtc - Math.floor(at / 1000) * 1000;
}

// 把「某時區的當地日期 00:00」轉成 UTC 時刻；做兩次修正以處理夏令時間切換
function zonedMidnight(
  year: number,
  month: number,
  day: number,
  timeZone: string,
): Date {
  const guess = Date.UTC(year, month - 1, day);
  let result = guess - zoneOffsetMs(guess, timeZone);
  result = guess - zoneOffsetMs(result, timeZone);
  return new Date(result);
}

// 取得指定時刻在某時區的當地年月日
function localDateParts(
  at: Date,
  timeZone: string,
): { year: number; month: number; day: number } {
  const [year, month, day] = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
    .format(at)
    .split("-")
    .map(Number);
  return { year: year ?? 0, month: month ?? 0, day: day ?? 0 };
}

// 回傳 [今天 00:00, 明天 00:00) 的時間範圍
export function todayRange(
  timeZone: string,
  now: Date = new Date(),
): { since: Date; before: Date } {
  const { year, month, day } = localDateParts(now, timeZone);
  const since = zonedMidnight(year, month, day, timeZone);
  // 用「隔天的當地日期」再算一次，不直接 +24h，避免夏令時間的 23/25 小時日
  const next = localDateParts(
    new Date(since.getTime() + DAY_MS + 3 * 60 * 60 * 1000),
    timeZone,
  );
  const before = zonedMidnight(next.year, next.month, next.day, timeZone);
  return { since, before };
}

// 解析 tool 輸入的日期：YYYY-MM-DD 視為該時區當天 00:00；含時間的 ISO 8601 照原值解析
export function parseDateInput(value: string, timeZone: string): Date {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (dateOnly) {
    const [, y, m, d] = dateOnly;
    return zonedMidnight(Number(y), Number(m), Number(d), timeZone);
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new MailError(
      `Invalid date: ${value} (use YYYY-MM-DD or ISO 8601 date-time)`,
    );
  }
  return parsed;
}

// 以指定時區格式化成 ISO 8601（含偏移），方便 Bot 直接讀懂當地時間
export function formatInZone(date: Date, timeZone: string): string {
  const offset = zoneOffsetMs(date.getTime(), timeZone);
  const local = new Date(date.getTime() + offset);
  const sign = offset >= 0 ? "+" : "-";
  const abs = Math.abs(offset) / 60000;
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return `${local.toISOString().slice(0, 19)}${sign}${hh}:${mm}`;
}

// IMAP SEARCH 的 SINCE/BEFORE 只到「日」且時區由伺服器決定，先放寬一天預篩，再用精確時間過濾
export function imapDateWindow(range: { since?: Date; before?: Date }): {
  since?: Date;
  before?: Date;
} {
  return {
    since: range.since ? new Date(range.since.getTime() - DAY_MS) : undefined,
    before: range.before
      ? new Date(range.before.getTime() + DAY_MS)
      : undefined,
  };
}
