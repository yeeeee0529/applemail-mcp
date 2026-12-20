// 郵件領域的共用型別，以及 tools 依賴的後端介面（正式環境為 IMAP，測試用假實作）

export interface MailAddress {
  name?: string;
  address: string;
}

export interface MailboxInfo {
  path: string;
  name: string;
  specialUse?: string;
  total?: number;
  unread?: number;
}

export interface MessageSummary {
  id: string;
  mailbox: string;
  uid: number;
  date?: string;
  from: MailAddress[];
  to: MailAddress[];
  subject: string;
  read: boolean;
  flagged: boolean;
  answered: boolean;
  hasAttachments: boolean;
  size?: number;
}

export interface AttachmentInfo {
  index: number;
  filename?: string;
  mimeType: string;
  size: number;
  inline: boolean;
}

export interface MessageDetail extends MessageSummary {
  cc: MailAddress[];
  replyTo: MailAddress[];
  messageId?: string;
  inReplyTo?: string;
  body: string;
  bodyFormat: "text" | "html-converted" | "empty";
  bodyTruncated: boolean;
  html?: string;
  attachments: AttachmentInfo[];
}

export interface AttachmentContent extends AttachmentInfo {
  base64: string;
}

export interface SearchCriteria {
  from?: string;
  to?: string;
  subject?: string;
  body?: string;
  text?: string;
  // 精確到毫秒的時間範圍（since 含、before 不含）
  since?: Date;
  before?: Date;
  read?: boolean;
  flagged?: boolean;
}

export interface QueryOptions {
  mailbox: string;
  criteria: SearchCriteria;
  limit: number;
  offset: number;
}

export interface QueryResult {
  mailbox: string;
  total: number;
  offset: number;
  messages: MessageSummary[];
}

export interface GetMessageOptions {
  maxChars: number;
  includeHtml: boolean;
}

// 回覆郵件時需要的原信資訊
export interface ReplyContext {
  messageId?: string;
  references: string[];
  subject: string;
  replyTo: MailAddress[];
  // 原信的收件者與副本，用來挑選回覆時的寄件別名
  recipients: MailAddress[];
}

export interface MailBackend {
  listMailboxes(): Promise<MailboxInfo[]>;
  query(options: QueryOptions): Promise<QueryResult>;
  getMessage(id: string, options: GetMessageOptions): Promise<MessageDetail>;
  getAttachment(id: string, index: number): Promise<AttachmentContent>;
  setRead(ids: string[], read: boolean): Promise<number>;
  markAnswered(id: string): Promise<void>;
  getReplyContext(id: string): Promise<ReplyContext>;
  appendToSpecialMailbox(
    specialUse: "\\Drafts" | "\\Sent",
    raw: Buffer,
    flags: string[],
  ): Promise<{ mailbox: string; uid?: number }>;
}

export interface OutgoingMail {
  from: MailAddress;
  to: MailAddress[];
  cc: MailAddress[];
  bcc: MailAddress[];
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string[];
}

export interface ComposedMessage {
  raw: Buffer;
  messageId: string;
  // SMTP 信封寄件者（與 From 標頭相同的位址）
  envelopeFrom: string;
  // SMTP 信封收件者（含 Bcc）
  recipients: string[];
}

export interface MailSender {
  send(
    message: ComposedMessage,
  ): Promise<{ accepted: string[]; rejected: string[] }>;
}

// 對使用者顯示、可分辨的錯誤（例如找不到郵件），讓 tool 回傳 isError 而非 500
export class MailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MailError";
  }
}
