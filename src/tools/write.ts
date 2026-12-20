import { createHash } from "node:crypto";
import {
  acceptedContent,
  inputRequired,
  inputResponse,
  type McpServer,
} from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { applyReplyContext, composeMessage } from "../mail/compose.ts";
import type { AppConfig } from "../config.ts";
import {
  type MailAddress,
  MailError,
  type OutgoingMail,
  type ReplyContext,
} from "../mail/types.ts";
import {
  addressListInput,
  errorResult,
  formatAddressForDisplay,
  jsonResult,
  messageIdInput,
  parseAddressList,
  safeHandler,
  type ToolDeps,
} from "./shared.ts";

export const CONFIRM_KEY = "confirm_send";

// 審批表單：扁平的單一布林欄位（elicitation 只支援扁平的基本型別欄位）
export const confirmSchema = z.object({
  confirm: z.boolean().meta({
    title: "確認寄出這封郵件",
    description: "勾選並送出後才會真的寄出；拒絕或取消則不會寄出",
  }),
});

// tool 說明會列出可用的寄件位址，讓 Agent 知道能選哪些
function buildComposeSchema(allowedSenders: string[]) {
  return z.object({
    from: z
      .string()
      .min(1)
      .optional()
      .describe(
        `Sender address. Must be one of: ${allowedSenders.join(", ")}. When omitted: for replies, the address the original message was sent to (if it is one of these); otherwise ${allowedSenders[0]}.`,
      ),
    to: addressListInput.describe(
      'Recipients ("user@example.com" or "Name <user@example.com>"). When replying and left empty, defaults to the original sender.',
    ),
    cc: addressListInput.describe("Cc recipients"),
    bcc: addressListInput.describe("Bcc recipients"),
    subject: z
      .string()
      .max(998)
      .default("")
      .describe(
        'Subject. When replying and left empty, defaults to "Re: <original subject>".',
      ),
    body: z.string().max(500_000).describe("Plain-text body"),
    replyToId: messageIdInput
      .optional()
      .describe(
        "Message id to reply to; sets In-Reply-To and References headers",
      ),
  });
}

type ComposeArgs = z.infer<ReturnType<typeof buildComposeSchema>>;

const PREVIEW_CHARS = 1500;

function findAllowed(config: AppConfig, address: string): string | undefined {
  const lower = address.toLowerCase();
  return config.senders.allowed.find((item) => item.toLowerCase() === lower);
}

// 決定寄件者：明確指定 > 回覆時原信寄達的別名 > 預設寄件者；一律限定在白名單內
export function resolveSender(
  config: AppConfig,
  requested: string | undefined,
  reply: ReplyContext | undefined,
): MailAddress {
  const withName = (address: string, name?: string): MailAddress => {
    const display = name ?? config.account.fromName;
    return display ? { name: display, address } : { address };
  };

  if (requested !== undefined) {
    const parsed = parseAddressList([requested]);
    const [first] = parsed;
    const allowed = first ? findAllowed(config, first.address) : undefined;
    if (parsed.length !== 1 || !first || !allowed) {
      throw new MailError(
        `Sender ${requested} is not allowed; use one of: ${config.senders.allowed.join(", ")}`,
      );
    }
    return withName(allowed, first.name);
  }

  for (const recipient of reply?.recipients ?? []) {
    const allowed = findAllowed(config, recipient.address);
    if (allowed) return withName(allowed);
  }
  return withName(config.senders.defaultAddress);
}

// 將輸入轉成完整的待寄郵件；若為回覆，補上原信的串接標頭並挑選寄件別名
async function prepareMail(
  deps: ToolDeps,
  args: ComposeArgs,
): Promise<OutgoingMail> {
  const reply = args.replyToId
    ? await deps.backend.getReplyContext(args.replyToId)
    : undefined;
  const mail: OutgoingMail = {
    from: resolveSender(deps.config, args.from, reply),
    to: parseAddressList(args.to),
    cc: parseAddressList(args.cc),
    bcc: parseAddressList(args.bcc),
    subject: args.subject,
    text: args.body,
  };
  return reply ? applyReplyContext(mail, reply) : mail;
}

// 審批綁定：對「實際要寄出的內容」（含寄件者）做雜湊，確保使用者同意的就是最後寄出的那封
export function mailDigest(
  mail: OutgoingMail,
  replyToId: string | undefined,
): string {
  const canonical = JSON.stringify([
    mail.from.address.toLowerCase(),
    mail.to.map((a) => a.address.toLowerCase()),
    mail.cc.map((a) => a.address.toLowerCase()),
    mail.bcc.map((a) => a.address.toLowerCase()),
    mail.subject,
    mail.text,
    replyToId ?? null,
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}

export function confirmationMessage(mail: OutgoingMail): string {
  const preview =
    mail.text.length > PREVIEW_CHARS
      ? `${mail.text.slice(0, PREVIEW_CHARS)}\n…（以下省略，共 ${mail.text.length} 字）`
      : mail.text;
  return [
    "AI Agent 要求寄出以下郵件，是否允許？",
    "",
    `寄件者：${formatAddressForDisplay([mail.from])}`,
    `收件者：${formatAddressForDisplay(mail.to)}`,
    `副本：${formatAddressForDisplay(mail.cc)}`,
    `密件副本：${formatAddressForDisplay(mail.bcc)}`,
    `主旨：${mail.subject || "（無主旨）"}`,
    "",
    "內文：",
    preview || "（空白）",
  ].join("\n");
}

export function registerWriteTools(server: McpServer, deps: ToolDeps): void {
  const { backend, config } = deps;
  const composeSchema = buildComposeSchema(config.senders.allowed);

  server.registerTool(
    "set_read_status",
    {
      title: "Mark messages read or unread",
      description:
        "Mark one or more messages as read (read=true) or unread (read=false).",
      inputSchema: z.object({
        ids: z.array(messageIdInput).min(1).max(500),
        read: z.boolean(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    safeHandler("set_read_status", async ({ ids, read }) =>
      jsonResult({ updated: await backend.setRead(ids, read), read }),
    ),
  );

  server.registerTool(
    "create_draft",
    {
      title: "Create draft",
      description:
        "Save a new message or a reply as a draft in the Drafts mailbox. Nothing is sent; the user reviews and sends it from Apple Mail.",
      inputSchema: composeSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    safeHandler("create_draft", async (args) => {
      const mail = await prepareMail(deps, args);
      const message = await composeMessage(mail, { keepBcc: true });
      const saved = await backend.appendToSpecialMailbox(
        "\\Drafts",
        message.raw,
        ["\\Draft", "\\Seen"],
      );
      return jsonResult({
        saved: true,
        mailbox: saved.mailbox,
        messageId: message.messageId,
        from: mail.from,
        to: mail.to,
        subject: mail.subject,
      });
    }),
  );

  // 只有 ALLOW_SEND=true 才註冊：未開放時 Agent 根本看不到這個能力
  if (!config.allowSend) return;

  server.registerTool(
    "send_message",
    {
      title: "Send message",
      description:
        "Send an email (new message or reply) through iCloud SMTP. The user is always asked to approve the exact message first; if they decline, or the client cannot show an approval prompt, nothing is sent. Prefer create_draft when the user has not explicitly asked to send.",
      inputSchema: composeSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    safeHandler("send_message", async (args, ctx) => {
      const mail = await prepareMail(deps, args);
      if (mail.to.length + mail.cc.length + mail.bcc.length === 0) {
        throw new MailError(
          "At least one recipient (to, cc or bcc) is required",
        );
      }
      const digest = mailDigest(mail, args.replyToId);
      const response = inputResponse(ctx.mcpReq.inputResponses, CONFIRM_KEY);

      // 第一輪：還沒有審批結果，要求 client 跳出確認視窗，並把內容雜湊簽章後放進 requestState
      if (response.kind !== "elicit") {
        return inputRequired({
          inputRequests: {
            [CONFIRM_KEY]: inputRequired.elicit({
              message: confirmationMessage(mail),
              requestedSchema: confirmSchema,
            }),
          },
          requestState: await deps.confirmationCodec.mint({ digest }, ctx),
        });
      }

      // 第二輪：requestState 已由 SDK 驗過簽章與期限，這裡再確認內容沒有被換掉
      const state = ctx.mcpReq.requestState<{ digest: string }>();
      if (!state || state.digest !== digest) {
        return errorResult(
          "The approval does not match this message (content changed). Nothing was sent.",
        );
      }
      if (response.action !== "accept") {
        const verb = response.action === "decline" ? "declined" : "cancelled";
        return jsonResult({
          sent: false,
          reason: `The user ${verb} the approval prompt. Nothing was sent.`,
        });
      }
      if (
        acceptedContent(ctx.mcpReq.inputResponses, CONFIRM_KEY, confirmSchema)
          ?.confirm !== true
      ) {
        return jsonResult({
          sent: false,
          reason:
            "The user did not tick the confirmation box. Nothing was sent.",
        });
      }

      const message = await composeMessage(mail, { keepBcc: false });
      const result = await deps.sender.send(message);
      console.log(
        `[send] message sent, ${result.accepted.length} accepted, ${result.rejected.length} rejected`,
      );

      // 寄出後的附帶動作失敗不影響「已寄出」的事實，只回報警告
      const warnings: string[] = [];
      if (args.replyToId) {
        await backend.markAnswered(args.replyToId).catch((error: unknown) => {
          warnings.push(
            `Could not flag the original message as answered: ${String(error)}`,
          );
        });
      }
      if (config.saveSentCopy) {
        // 沿用同一個 Message-ID，讓寄件備份與實際寄出的信件一致
        const copy = await composeMessage(mail, {
          keepBcc: true,
          messageId: message.messageId,
        });
        await backend
          .appendToSpecialMailbox("\\Sent", copy.raw, ["\\Seen"])
          .catch((error: unknown) => {
            warnings.push(
              `Could not save a copy to the Sent mailbox: ${String(error)}`,
            );
          });
      }
      return jsonResult({
        sent: true,
        messageId: message.messageId,
        from: mail.from,
        accepted: result.accepted,
        rejected: result.rejected,
        ...(warnings.length > 0 ? { warnings } : {}),
      });
    }),
  );
}
