import { convert } from "html-to-text";
import PostalMime, {
  type Address,
  type Attachment,
  type Email,
} from "postal-mime";
import type { AttachmentInfo, MailAddress } from "./types.ts";

export interface ParsedBody {
  body: string;
  bodyFormat: "text" | "html-converted" | "empty";
  bodyTruncated: boolean;
  html?: string;
}

export function parseRawMessage(raw: Uint8Array): Promise<Email> {
  return PostalMime.parse(raw, { attachmentEncoding: "arraybuffer" });
}

// postal-mime 的地址可能是群組，統一攤平成單一地址清單
export function flattenAddresses(
  input: Address | Address[] | undefined,
): MailAddress[] {
  if (!input) return [];
  const list = Array.isArray(input) ? input : [input];
  const result: MailAddress[] = [];
  for (const item of list) {
    if (item.group) {
      for (const member of item.group) {
        result.push(toMailAddress(member.name, member.address));
      }
    } else if (item.address) {
      result.push(toMailAddress(item.name, item.address));
    }
  }
  return result;
}

function toMailAddress(name: string, address: string): MailAddress {
  return name ? { name, address } : { address };
}

export function htmlToText(html: string): string {
  return convert(html, {
    wordwrap: false,
    selectors: [
      // 連結保留網址、圖片不輸出，避免追蹤像素的網址塞滿內文
      { selector: "a", options: { hideLinkHrefIfSameAsText: true } },
      { selector: "img", format: "skip" },
    ],
  }).trim();
}

// 取得內文：優先純文字，沒有才把 HTML 轉成文字；超過 maxChars 就截斷
export function extractBody(
  email: Pick<Email, "text" | "html">,
  maxChars: number,
  includeHtml: boolean,
): ParsedBody {
  let body = "";
  let bodyFormat: ParsedBody["bodyFormat"] = "empty";
  if (email.text?.trim()) {
    body = email.text.trim();
    bodyFormat = "text";
  } else if (email.html?.trim()) {
    body = htmlToText(email.html);
    bodyFormat = "html-converted";
  }
  const bodyTruncated = body.length > maxChars;
  if (bodyTruncated) body = body.slice(0, maxChars);

  const result: ParsedBody = { body, bodyFormat, bodyTruncated };
  if (includeHtml && email.html) {
    result.html =
      email.html.length > maxChars ? email.html.slice(0, maxChars) : email.html;
  }
  return result;
}

export function attachmentSize(attachment: Attachment): number {
  const content = attachment.content;
  if (typeof content === "string") return Buffer.byteLength(content);
  return content.byteLength;
}

export function attachmentBytes(attachment: Attachment): Uint8Array {
  const content = attachment.content;
  if (typeof content === "string") return Buffer.from(content);
  if (content instanceof Uint8Array) return content;
  return new Uint8Array(content);
}

export function describeAttachments(
  attachments: Attachment[],
): AttachmentInfo[] {
  return attachments.map((attachment, index) => {
    const info: AttachmentInfo = {
      index,
      mimeType: attachment.mimeType,
      size: attachmentSize(attachment),
      inline:
        attachment.disposition === "inline" || attachment.related === true,
    };
    if (attachment.filename) info.filename = attachment.filename;
    return info;
  });
}
