import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer";
import type { AppConfig } from "../config.ts";
import type {
  ComposedMessage,
  MailAddress,
  MailSender,
  OutgoingMail,
  ReplyContext,
} from "./types.ts";

function formatAddresses(list: MailAddress[]) {
  return list.map((item) =>
    item.name ? { name: item.name, address: item.address } : item.address,
  );
}

// 組出 RFC 5322 原始信件；草稿保留 Bcc 標頭（方便使用者在 Mail 看到），寄出時則移除
export async function composeMessage(
  mail: OutgoingMail,
  options: { keepBcc: boolean; messageId?: string },
): Promise<ComposedMessage> {
  const composer = new MailComposer({
    messageId: options.messageId,
    from: formatAddresses([mail.from])[0],
    to: formatAddresses(mail.to),
    cc: formatAddresses(mail.cc),
    bcc: formatAddresses(mail.bcc),
    subject: mail.subject,
    text: mail.text,
    inReplyTo: mail.inReplyTo,
    references: mail.references,
  });
  const node = composer.compile();
  node.keepBcc = options.keepBcc;
  const raw = await node.build();
  const recipients = [...mail.to, ...mail.cc, ...mail.bcc].map(
    (item) => item.address,
  );
  return {
    raw,
    messageId: node.messageId(),
    envelopeFrom: mail.from.address,
    recipients,
  };
}

// 依原信補齊回覆所需的標頭：In-Reply-To、References、「Re:」主旨與預設收件者
export function applyReplyContext(
  mail: OutgoingMail,
  context: ReplyContext,
): OutgoingMail {
  const references = [...context.references];
  if (context.messageId && !references.includes(context.messageId)) {
    references.push(context.messageId);
  }
  const subject =
    mail.subject.trim() !== ""
      ? mail.subject
      : /^re:/i.test(context.subject)
        ? context.subject
        : `Re: ${context.subject}`;
  return {
    ...mail,
    to: mail.to.length > 0 ? mail.to : context.replyTo,
    subject,
    inReplyTo: context.messageId,
    references: references.length > 0 ? references : undefined,
  };
}

export class SmtpMailSender implements MailSender {
  private readonly transporter;

  constructor(config: AppConfig) {
    // iCloud SMTP：587 埠，連線後強制 STARTTLS 升級
    this.transporter = nodemailer.createTransport({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.port === 465,
      requireTLS: config.smtp.port !== 465,
      auth: { user: config.account.email, pass: config.account.password },
      connectionTimeout: 15_000,
      socketTimeout: 60_000,
    });
  }

  async send(message: ComposedMessage) {
    const info = await this.transporter.sendMail({
      envelope: { from: message.envelopeFrom, to: message.recipients },
      raw: message.raw,
    });
    return {
      accepted: info.accepted.map(String),
      rejected: info.rejected.map(String),
    };
  }
}
