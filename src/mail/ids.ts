import { MailError } from "./types.ts";

// 對外郵件 ID 格式：<mailbox>:<uidValidity>:<uid>
// IMAP 的 UID 只在 (資料夾, UIDVALIDITY) 組合下唯一，帶上 uidValidity 才能偵測過期 ID
export interface MessageRef {
  mailbox: string;
  uidValidity: string;
  uid: number;
}

export function encodeMessageId(ref: MessageRef): string {
  return `${ref.mailbox}:${ref.uidValidity}:${ref.uid}`;
}

export function decodeMessageId(id: string): MessageRef {
  // 資料夾名稱可能含冒號，所以從右邊切
  const uidSep = id.lastIndexOf(":");
  const validitySep = uidSep > 0 ? id.lastIndexOf(":", uidSep - 1) : -1;
  if (validitySep <= 0) {
    throw new MailError(`Invalid message id: ${id}`);
  }
  const mailbox = id.slice(0, validitySep);
  const uidValidity = id.slice(validitySep + 1, uidSep);
  const uidText = id.slice(uidSep + 1);
  if (!/^\d+$/.test(uidValidity) || !/^\d+$/.test(uidText)) {
    throw new MailError(`Invalid message id: ${id}`);
  }
  const uid = Number(uidText);
  if (!Number.isSafeInteger(uid) || uid <= 0) {
    throw new MailError(`Invalid message id: ${id}`);
  }
  return { mailbox, uidValidity, uid };
}

// 依資料夾分組，方便對同一個資料夾批次下 IMAP 指令
export function groupByMailbox(ids: string[]): Map<string, MessageRef[]> {
  const groups = new Map<string, MessageRef[]>();
  for (const id of ids) {
    const ref = decodeMessageId(id);
    const list = groups.get(ref.mailbox) ?? [];
    list.push(ref);
    groups.set(ref.mailbox, list);
  }
  return groups;
}
