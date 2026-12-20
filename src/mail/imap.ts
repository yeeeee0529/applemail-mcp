import {
  type FetchMessageObject,
  ImapFlow,
  type MessageAddressObject,
  type MessageStructureObject,
  type SearchObject,
} from "imapflow";
import type { AppConfig } from "../config.ts";
import { decodeMessageId, encodeMessageId, groupByMailbox } from "./ids.ts";
import {
  attachmentBytes,
  attachmentSize,
  describeAttachments,
  extractBody,
  flattenAddresses,
  parseRawMessage,
} from "./parse.ts";
import { formatInZone, imapDateWindow } from "./time.ts";
import {
  type AttachmentContent,
  type GetMessageOptions,
  type MailAddress,
  type MailBackend,
  type MailboxInfo,
  MailError,
  type MessageDetail,
  type MessageSummary,
  type QueryOptions,
  type QueryResult,
  type ReplyContext,
  type SearchCriteria,
} from "./types.ts";

// 一次 FETCH 帶太多 UID 會讓指令列過長，分批處理
const FETCH_CHUNK = 500;

const SUMMARY_QUERY = {
  uid: true,
  envelope: true,
  flags: true,
  internalDate: true,
  size: true,
  bodyStructure: true,
} as const;

// iCloud 若沒有回報 special-use 旗標時使用的預設資料夾名稱
const SPECIAL_MAILBOX_FALLBACK: Record<"\\Drafts" | "\\Sent", string> = {
  "\\Drafts": "Drafts",
  "\\Sent": "Sent Messages",
};

// 把對外的搜尋條件轉成 IMAP SEARCH；日期範圍先放寬，精確過濾在取得 internalDate 後做
export function toImapSearch(criteria: SearchCriteria): SearchObject {
  const search: SearchObject = {};
  if (criteria.from) search.from = criteria.from;
  if (criteria.to) search.to = criteria.to;
  if (criteria.subject) search.subject = criteria.subject;
  if (criteria.body) search.body = criteria.body;
  if (criteria.text) search.text = criteria.text;
  if (criteria.read !== undefined) search.seen = criteria.read;
  if (criteria.flagged !== undefined) search.flagged = criteria.flagged;
  const window = imapDateWindow(criteria);
  if (window.since) search.since = window.since;
  if (window.before) search.before = window.before;
  if (Object.keys(search).length === 0) search.all = true;
  return search;
}

export function hasAttachmentPart(
  node: MessageStructureObject | undefined,
): boolean {
  if (!node) return false;
  if (node.childNodes?.length) return node.childNodes.some(hasAttachmentPart);
  if (node.disposition?.toLowerCase() === "attachment") return true;
  // 沒有標 disposition 但帶檔名的非文字 part（例如部分郵件程式寄出的 PDF）也視為附件
  const named = Boolean(
    node.dispositionParameters?.filename ?? node.parameters?.name,
  );
  return named && !node.type.startsWith("text/");
}

function toAddresses(list: MessageAddressObject[] | undefined): MailAddress[] {
  return (list ?? [])
    .filter((item) => item.address)
    .map((item) =>
      item.name
        ? { name: item.name, address: item.address ?? "" }
        : { address: item.address ?? "" },
    );
}

function toDate(value: Date | string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function chunk<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    result.push(items.slice(i, i + size));
  }
  return result;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class ImapMailBackend implements MailBackend {
  constructor(private readonly config: AppConfig) {}

  // 每次 tool 呼叫各自建立連線：實作簡單、不必處理斷線重連，代價是多一次 TLS + LOGIN
  private async withClient<T>(
    fn: (client: ImapFlow) => Promise<T>,
  ): Promise<T> {
    const client = new ImapFlow({
      host: this.config.imap.host,
      port: this.config.imap.port,
      secure: true,
      auth: {
        user: this.config.account.imapUser,
        pass: this.config.account.password,
      },
      logger: false,
      disableAutoIdle: true,
      connectionTimeout: 15_000,
      socketTimeout: 60_000,
    });
    // 沒有監聽 error 事件時，背景 socket 錯誤會讓整個程序崩潰
    client.on("error", (error: unknown) => {
      console.error(`[imap] connection error: ${describeError(error)}`);
    });
    try {
      await client.connect();
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "authenticationFailed" in error &&
        error.authenticationFailed
      ) {
        throw new MailError(
          "IMAP authentication failed; check ICLOUD_EMAIL, ICLOUD_IMAP_USER and ICLOUD_APP_PASSWORD",
        );
      }
      throw new MailError(
        `Cannot connect to IMAP server: ${describeError(error)}`,
      );
    }
    try {
      return await fn(client);
    } finally {
      await client.logout().catch(() => client.close());
    }
  }

  private async withMailbox<T>(
    client: ImapFlow,
    path: string,
    readOnly: boolean,
    fn: (uidValidity: string) => Promise<T>,
  ): Promise<T> {
    let lock: Awaited<ReturnType<ImapFlow["getMailboxLock"]>>;
    try {
      lock = await client.getMailboxLock(path, { readOnly });
    } catch (error) {
      throw new MailError(
        `Cannot open mailbox "${path}": ${describeError(error)}`,
      );
    }
    try {
      const mailbox = client.mailbox;
      if (!mailbox) throw new MailError(`Cannot open mailbox "${path}"`);
      return await fn(String(mailbox.uidValidity));
    } finally {
      lock.release();
    }
  }

  private assertFresh(id: string, expected: string, actual: string): void {
    if (expected !== actual) {
      throw new MailError(
        `Message id ${id} is stale (mailbox UIDVALIDITY changed); list or search messages again to get fresh ids`,
      );
    }
  }

  private toSummary(
    message: FetchMessageObject,
    mailbox: string,
    uidValidity: string,
  ): MessageSummary {
    const envelope = message.envelope ?? {};
    const flags = message.flags ?? new Set<string>();
    const date = toDate(message.internalDate) ?? toDate(envelope.date);
    const summary: MessageSummary = {
      id: encodeMessageId({ mailbox, uidValidity, uid: message.uid }),
      mailbox,
      uid: message.uid,
      from: toAddresses(envelope.from),
      to: toAddresses(envelope.to),
      subject: envelope.subject ?? "",
      read: flags.has("\\Seen"),
      flagged: flags.has("\\Flagged"),
      answered: flags.has("\\Answered"),
      hasAttachments: hasAttachmentPart(message.bodyStructure),
    };
    if (date) summary.date = formatInZone(date, this.config.timeZone);
    if (message.size !== undefined) summary.size = message.size;
    return summary;
  }

  async listMailboxes(): Promise<MailboxInfo[]> {
    return this.withClient(async (client) => {
      const list = await client.list({
        statusQuery: { messages: true, unseen: true },
      });
      return list
        .filter((entry) => !entry.flags.has("\\Noselect"))
        .map((entry) => {
          const info: MailboxInfo = { path: entry.path, name: entry.name };
          if (entry.specialUse) info.specialUse = entry.specialUse;
          if (entry.status?.messages !== undefined)
            info.total = entry.status.messages;
          if (entry.status?.unseen !== undefined)
            info.unread = entry.status.unseen;
          return info;
        });
    });
  }

  async query(options: QueryOptions): Promise<QueryResult> {
    const { mailbox, criteria, limit, offset } = options;
    return this.withClient((client) =>
      this.withMailbox(client, mailbox, true, async (uidValidity) => {
        const found =
          (await client.search(toImapSearch(criteria), { uid: true })) || [];

        let ordered: number[];
        if (criteria.since || criteria.before) {
          // 有時間範圍時，取回每封的 internalDate 做精確過濾並依時間排序
          const dated: { uid: number; time: number }[] = [];
          for (const part of chunk(found, FETCH_CHUNK)) {
            const rows = await client.fetchAll(
              part,
              { uid: true, internalDate: true },
              { uid: true },
            );
            for (const row of rows) {
              const time = toDate(row.internalDate)?.getTime();
              if (time === undefined) continue;
              if (criteria.since && time < criteria.since.getTime()) continue;
              if (criteria.before && time >= criteria.before.getTime())
                continue;
              dated.push({ uid: row.uid, time });
            }
          }
          ordered = dated.sort((a, b) => b.time - a.time).map((row) => row.uid);
        } else {
          // UID 依到達順序遞增，倒序即為最新在前
          ordered = [...found].sort((a, b) => b - a);
        }

        const page = ordered.slice(offset, offset + limit);
        const messages: MessageSummary[] = [];
        if (page.length > 0) {
          const rows = await client.fetchAll(page, SUMMARY_QUERY, {
            uid: true,
          });
          const byUid = new Map(rows.map((row) => [row.uid, row]));
          for (const uid of page) {
            const row = byUid.get(uid);
            if (row) messages.push(this.toSummary(row, mailbox, uidValidity));
          }
        }
        return { mailbox, total: ordered.length, offset, messages };
      }),
    );
  }

  // 取回整封原始信件；唯讀開啟資料夾，且 ImapFlow 以 BODY.PEEK 取信，不會把信標成已讀
  private async fetchSource<T>(
    client: ImapFlow,
    id: string,
    fn: (message: FetchMessageObject, uidValidity: string) => Promise<T>,
  ): Promise<T> {
    const ref = decodeMessageId(id);
    return this.withMailbox(client, ref.mailbox, true, async (uidValidity) => {
      this.assertFresh(id, ref.uidValidity, uidValidity);
      const message = await client.fetchOne(
        String(ref.uid),
        { ...SUMMARY_QUERY, source: true },
        { uid: true },
      );
      if (message === false || !message.source) {
        throw new MailError(`Message not found: ${id}`);
      }
      return fn(message, uidValidity);
    });
  }

  async getMessage(
    id: string,
    options: GetMessageOptions,
  ): Promise<MessageDetail> {
    const ref = decodeMessageId(id);
    return this.withClient((client) =>
      this.fetchSource(client, id, async (message, uidValidity) => {
        const email = await parseRawMessage(message.source ?? new Uint8Array());
        const summary = this.toSummary(message, ref.mailbox, uidValidity);
        const body = extractBody(email, options.maxChars, options.includeHtml);
        const attachments = describeAttachments(email.attachments);
        const result: MessageDetail = {
          ...summary,
          // 信封資訊抓不到時，改用 MIME 解析結果補上
          from: summary.from.length
            ? summary.from
            : flattenAddresses(email.from),
          to: summary.to.length ? summary.to : flattenAddresses(email.to),
          subject: summary.subject || email.subject || "",
          cc: flattenAddresses(email.cc),
          replyTo: flattenAddresses(email.replyTo),
          ...body,
          attachments,
          hasAttachments:
            summary.hasAttachments || attachments.some((a) => !a.inline),
        };
        if (email.messageId) result.messageId = email.messageId;
        if (email.inReplyTo) result.inReplyTo = email.inReplyTo;
        return result;
      }),
    );
  }

  async getAttachment(id: string, index: number): Promise<AttachmentContent> {
    return this.withClient((client) =>
      this.fetchSource(
        client,
        id,
        async (message): Promise<AttachmentContent> => {
          const email = await parseRawMessage(
            message.source ?? new Uint8Array(),
          );
          const attachment = email.attachments[index];
          if (!attachment) {
            throw new MailError(
              `Attachment index ${index} not found (message has ${email.attachments.length} attachments)`,
            );
          }
          const size = attachmentSize(attachment);
          if (size > this.config.attachmentMaxBytes) {
            throw new MailError(
              `Attachment is ${size} bytes, larger than ATTACHMENT_MAX_BYTES (${this.config.attachmentMaxBytes})`,
            );
          }
          const info = describeAttachments(email.attachments)[index];
          if (!info) throw new MailError(`Attachment index ${index} not found`);
          return {
            ...info,
            base64: Buffer.from(attachmentBytes(attachment)).toString("base64"),
          };
        },
      ),
    );
  }

  async setRead(ids: string[], read: boolean): Promise<number> {
    const groups = groupByMailbox(ids);
    return this.withClient(async (client) => {
      let changed = 0;
      for (const [mailbox, refs] of groups) {
        await this.withMailbox(client, mailbox, false, async (uidValidity) => {
          for (const ref of refs) {
            this.assertFresh(
              encodeMessageId(ref),
              ref.uidValidity,
              uidValidity,
            );
          }
          const uids = refs.map((ref) => ref.uid);
          if (read) {
            await client.messageFlagsAdd(uids, ["\\Seen"], { uid: true });
          } else {
            await client.messageFlagsRemove(uids, ["\\Seen"], { uid: true });
          }
          changed += uids.length;
        });
      }
      return changed;
    });
  }

  async markAnswered(id: string): Promise<void> {
    const ref = decodeMessageId(id);
    await this.withClient((client) =>
      this.withMailbox(client, ref.mailbox, false, async (uidValidity) => {
        this.assertFresh(id, ref.uidValidity, uidValidity);
        await client.messageFlagsAdd([ref.uid], ["\\Answered"], { uid: true });
      }),
    );
  }

  async getReplyContext(id: string): Promise<ReplyContext> {
    const ref = decodeMessageId(id);
    return this.withClient((client) =>
      this.withMailbox(client, ref.mailbox, true, async (uidValidity) => {
        this.assertFresh(id, ref.uidValidity, uidValidity);
        const message = await client.fetchOne(
          String(ref.uid),
          { uid: true, envelope: true, headers: ["references"] },
          { uid: true },
        );
        if (!message) throw new MailError(`Message not found: ${id}`);
        const envelope = message.envelope ?? {};
        const references =
          message.headers?.toString("utf8").match(/<[^<>\s]+>/g) ?? [];
        const replyTo = toAddresses(envelope.replyTo);
        const context: ReplyContext = {
          references,
          subject: envelope.subject ?? "",
          replyTo: replyTo.length ? replyTo : toAddresses(envelope.from),
          recipients: [
            ...toAddresses(envelope.to),
            ...toAddresses(envelope.cc),
          ],
        };
        if (envelope.messageId) context.messageId = envelope.messageId;
        return context;
      }),
    );
  }

  async appendToSpecialMailbox(
    specialUse: "\\Drafts" | "\\Sent",
    raw: Buffer,
    flags: string[],
  ): Promise<{ mailbox: string; uid?: number }> {
    return this.withClient(async (client) => {
      const list = await client.list();
      const target =
        list.find((entry) => entry.specialUse === specialUse)?.path ??
        SPECIAL_MAILBOX_FALLBACK[specialUse];
      const result = await client.append(target, raw, flags);
      if (!result)
        throw new MailError(`Failed to append message to "${target}"`);
      const appended: { mailbox: string; uid?: number } = { mailbox: target };
      if (result.uid !== undefined) appended.uid = result.uid;
      return appended;
    });
  }
}
