import type {
  CallToolResult,
  InputRequiredResult,
  RequestStateCodec,
  ServerContext,
} from "@modelcontextprotocol/server";
import addressparser from "nodemailer/lib/addressparser";
import * as z from "zod/v4";
import type { AppConfig } from "../config.ts";
import {
  type MailAddress,
  type MailBackend,
  MailError,
  type MailSender,
} from "../mail/types.ts";

export interface SendConfirmationState {
  digest: string;
}

export interface ToolDeps {
  config: AppConfig;
  backend: MailBackend;
  sender: MailSender;
  confirmationCodec: RequestStateCodec<SendConfirmationState>;
}

export function jsonResult(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

export function errorResult(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

// 統一錯誤處理：MailError 是預期內錯誤（找不到郵件等），其他錯誤記 log 後回傳訊息，不讓請求變 500
export type ToolHandler<A> = (
  args: A,
  ctx: ServerContext,
) => Promise<CallToolResult | InputRequiredResult>;

export function safeHandler<A>(
  name: string,
  handler: ToolHandler<A>,
): ToolHandler<A> {
  return async (args, ctx) => {
    try {
      return await handler(args, ctx);
    } catch (error) {
      if (error instanceof MailError) return errorResult(error.message);
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[tool:${name}] unexpected error: ${message}`);
      return errorResult(`Unexpected error in ${name}: ${message}`);
    }
  };
}

// ---- 共用的輸入 schema ----

export const mailboxInput = z
  .string()
  .min(1)
  .default("INBOX")
  .describe(
    'Mailbox path, e.g. "INBOX", "Sent Messages", "Archive". Use list_mailboxes to see all.',
  );

export const statusInput = z
  .enum(["all", "read", "unread"])
  .default("all")
  .describe("Filter by read status");

export const limitInput = z
  .number()
  .int()
  .min(1)
  .max(100)
  .default(20)
  .describe("Maximum number of messages to return (newest first)");

export const offsetInput = z
  .number()
  .int()
  .min(0)
  .default(0)
  .describe("Number of messages to skip, for paging");

export const messageIdInput = z
  .string()
  .min(1)
  .describe(
    'Message id returned by list/search tools, format "<mailbox>:<uidValidity>:<uid>"',
  );

export const addressListInput = z
  .array(z.string().min(1))
  .max(50)
  .default([])
  .describe(
    'Email addresses, either "user@example.com" or "Name <user@example.com>"',
  );

export function statusToRead(
  status: "all" | "read" | "unread",
): boolean | undefined {
  if (status === "all") return undefined;
  return status === "read";
}

const emailSchema = z.email();

// 解析 "Name <a@b.c>" 或純位址，並逐一驗證格式
export function parseAddressList(values: string[]): MailAddress[] {
  const result: MailAddress[] = [];
  for (const value of values) {
    const parsed = addressparser(value, { flatten: true });
    if (parsed.length === 0)
      throw new MailError(`Invalid email address: ${value}`);
    for (const item of parsed) {
      if (!item.address || !emailSchema.safeParse(item.address).success) {
        throw new MailError(`Invalid email address: ${value}`);
      }
      result.push(
        item.name
          ? { name: item.name, address: item.address }
          : { address: item.address },
      );
    }
  }
  return result;
}

export function formatAddressForDisplay(list: MailAddress[]): string {
  if (list.length === 0) return "（無）";
  return list
    .map((item) =>
      item.name ? `${item.name} <${item.address}>` : item.address,
    )
    .join(", ");
}
