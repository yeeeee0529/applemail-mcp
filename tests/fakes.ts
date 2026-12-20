import { type AppConfig, loadConfig } from "../src/config.ts";
import { encodeMessageId } from "../src/mail/ids.ts";
import type {
  AttachmentContent,
  ComposedMessage,
  GetMessageOptions,
  MailBackend,
  MailboxInfo,
  MessageDetail,
  QueryOptions,
  QueryResult,
  ReplyContext,
} from "../src/mail/types.ts";
import { MailError } from "../src/mail/types.ts";

export const TEST_TOKEN = "t".repeat(40);
export const OTHER_TOKEN = "o".repeat(40);

export function testConfig(overrides: Record<string, string> = {}): AppConfig {
  return loadConfig({
    ICLOUD_EMAIL: "me@icloud.com",
    ICLOUD_APP_PASSWORD: "abcd-efgh-ijkl-mnop",
    MCP_AUTH_TOKENS: `muse:${TEST_TOKEN},grok:${OTHER_TOKEN}`,
    MAIL_FROM_ADDRESSES: "me@mydomain.com,work@mydomain.com",
    ALLOW_SEND: "true",
    ...overrides,
  });
}

export const INBOX_MESSAGE_ID = encodeMessageId({
  mailbox: "INBOX",
  uidValidity: "7",
  uid: 42,
});

// 記憶體內的假後端：記錄所有寫入動作，讓測試可以斷言
export class FakeBackend implements MailBackend {
  readonly readChanges: { ids: string[]; read: boolean }[] = [];
  readonly appended: { specialUse: string; raw: string; flags: string[] }[] =
    [];
  readonly answered: string[] = [];

  async listMailboxes(): Promise<MailboxInfo[]> {
    return [{ path: "INBOX", name: "INBOX", total: 1, unread: 1 }];
  }

  async query(options: QueryOptions): Promise<QueryResult> {
    return {
      mailbox: options.mailbox,
      total: 1,
      offset: options.offset,
      messages: [
        {
          id: INBOX_MESSAGE_ID,
          mailbox: "INBOX",
          uid: 42,
          from: [{ name: "Alice", address: "alice@example.com" }],
          to: [{ address: "me@icloud.com" }],
          subject: "Hello",
          read: false,
          flagged: false,
          answered: false,
          hasAttachments: false,
        },
      ],
    };
  }

  async getMessage(
    id: string,
    _options: GetMessageOptions,
  ): Promise<MessageDetail> {
    if (id !== INBOX_MESSAGE_ID)
      throw new MailError(`Message not found: ${id}`);
    const [summary] = (
      await this.query({ mailbox: "INBOX", criteria: {}, limit: 1, offset: 0 })
    ).messages;
    if (!summary) throw new Error("unreachable");
    return {
      ...summary,
      cc: [],
      replyTo: [],
      messageId: "<orig@example.com>",
      body: "Hi there",
      bodyFormat: "text",
      bodyTruncated: false,
      attachments: [],
    };
  }

  async getAttachment(_id: string, _index: number): Promise<AttachmentContent> {
    return {
      index: 0,
      filename: "a.txt",
      mimeType: "text/plain",
      size: 2,
      inline: false,
      base64: Buffer.from("hi").toString("base64"),
    };
  }

  async setRead(ids: string[], read: boolean): Promise<number> {
    this.readChanges.push({ ids, read });
    return ids.length;
  }

  async markAnswered(id: string): Promise<void> {
    this.answered.push(id);
  }

  async getReplyContext(id: string): Promise<ReplyContext> {
    if (id !== INBOX_MESSAGE_ID)
      throw new MailError(`Message not found: ${id}`);
    return {
      messageId: "<orig@example.com>",
      references: ["<root@example.com>"],
      subject: "Hello",
      replyTo: [{ name: "Alice", address: "alice@example.com" }],
      // 原信寄到自訂網域別名（大小寫不同，用來測試不分大小寫比對）
      recipients: [{ address: "Me@MyDomain.com" }],
    };
  }

  async appendToSpecialMailbox(
    specialUse: "\\Drafts" | "\\Sent",
    raw: Buffer,
    flags: string[],
  ): Promise<{ mailbox: string; uid?: number }> {
    this.appended.push({ specialUse, raw: raw.toString("utf8"), flags });
    return {
      mailbox: specialUse === "\\Drafts" ? "Drafts" : "Sent Messages",
      uid: 1,
    };
  }
}

export class FakeSender {
  readonly sent: ComposedMessage[] = [];

  async send(message: ComposedMessage) {
    this.sent.push(message);
    return { accepted: message.recipients, rejected: [] };
  }
}
