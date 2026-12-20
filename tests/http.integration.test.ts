import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { Client as V1Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport as V1Transport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createHttpHandler } from "../src/http.ts";
import { createServerFactory } from "../src/server.ts";
import {
  FakeBackend,
  FakeSender,
  INBOX_MESSAGE_ID,
  OTHER_TOKEN,
  TEST_TOKEN,
  testConfig,
} from "./fakes.ts";

type Era = "modern" | "legacy";
type ElicitAnswer =
  | { action: "accept"; content: { confirm: boolean } }
  | { action: "decline" | "cancel" };

interface Harness {
  url: URL;
  backend: FakeBackend;
  sender: FakeSender;
  sessions: () => number;
  stop: () => Promise<void>;
}

function startServer(env: Record<string, string> = {}): Harness {
  const config = testConfig(env);
  const backend = new FakeBackend();
  const sender = new FakeSender();
  const handler = createHttpHandler(
    createServerFactory(config, backend, sender),
    config.authTokens,
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: (request) => handler.fetch(request),
  });
  return {
    url: new URL(`http://127.0.0.1:${server.port}/mcp`),
    backend,
    sender,
    sessions: () => handler.sessionCount(),
    stop: async () => {
      await handler.close();
      await server.stop(true);
    },
  };
}

// 以 v2 SDK client 連線；era 決定走 2026-07-28（modern）或 2025 legacy 握手
async function connectV2(
  url: URL,
  era: Era,
  options: { token?: string; answer?: ElicitAnswer; prompts?: string[] } = {},
): Promise<Client> {
  const client = new Client(
    { name: "test-bot", version: "1.0.0" },
    {
      capabilities: options.answer ? { elicitation: { form: {} } } : {},
      versionNegotiation: {
        mode: era === "modern" ? { pin: "2026-07-28" } : "legacy",
      },
    },
  );
  if (options.answer) {
    const answer = options.answer;
    client.setRequestHandler("elicitation/create", async (request) => {
      options.prompts?.push(
        "message" in request.params ? String(request.params.message) : "",
      );
      return answer;
    });
  }
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: {
      headers: { Authorization: `Bearer ${options.token ?? TEST_TOKEN}` },
    },
  });
  await client.connect(transport);
  return client;
}

function textOf(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] })
    .content;
  return content?.find((item) => item.type === "text")?.text ?? "";
}

const sendArgs = {
  to: ["Bob <bob@example.com>"],
  subject: "Quarterly report",
  body: "Please see the numbers.",
};

describe("HTTP auth", () => {
  let h: Harness;
  beforeAll(() => {
    h = startServer();
  });
  afterAll(() => h.stop());

  test("healthz is public", async () => {
    const res = await fetch(new URL("/healthz", h.url));
    expect(res.status).toBe(200);
  });

  test("rejects missing and wrong tokens", async () => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const missing = await fetch(h.url, { method: "POST", headers, body });
    expect(missing.status).toBe(401);
    const wrong = await fetch(h.url, {
      method: "POST",
      headers: { ...headers, authorization: `Bearer ${"x".repeat(40)}` },
      body,
    });
    expect(wrong.status).toBe(401);
  });
});

for (const era of ["modern", "legacy"] as const) {
  describe(`MCP over HTTP (${era} era)`, () => {
    let h: Harness;
    beforeAll(() => {
      h = startServer();
    });
    afterAll(() => h.stop());

    test("lists tools and reads messages", async () => {
      const client = await connectV2(h.url, era);
      // 確認真的走到預期的路徑：modern 無 session，legacy 會建立 session
      expect(h.sessions()).toBe(era === "modern" ? 0 : 1);
      const { tools } = await client.listTools();
      const names = tools.map((tool) => tool.name).sort();
      expect(names).toEqual([
        "create_draft",
        "get_attachment",
        "get_message",
        "list_mailboxes",
        "list_messages",
        "list_today_messages",
        "search_messages",
        "send_message",
        "set_read_status",
      ]);
      const listed = await client.callTool({
        name: "list_messages",
        arguments: { status: "unread" },
      });
      expect(JSON.parse(textOf(listed)).messages[0].id).toBe(INBOX_MESSAGE_ID);
      const missing = await client.callTool({
        name: "get_message",
        arguments: { id: "INBOX:7:999" },
      });
      expect(missing.isError).toBe(true);
      await client.close();
    });

    test("send_message asks for approval and sends on accept", async () => {
      const prompts: string[] = [];
      const client = await connectV2(h.url, era, {
        answer: { action: "accept", content: { confirm: true } },
        prompts,
      });
      const before = h.sender.sent.length;
      const result = await client.callTool({
        name: "send_message",
        arguments: { ...sendArgs, replyToId: INBOX_MESSAGE_ID },
      });
      expect(result.isError).toBeFalsy();
      expect(JSON.parse(textOf(result)).sent).toBe(true);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("Quarterly report");
      expect(prompts[0]).toContain("bob@example.com");
      expect(h.sender.sent.length).toBe(before + 1);
      const sent = h.sender.sent.at(-1);
      const raw = sent?.raw.toString("utf8") ?? "";
      expect(raw).toContain("In-Reply-To: <orig@example.com>");
      // 回覆時自動改用原信寄達的自訂網域別名
      expect(raw).toContain("From: me@mydomain.com");
      expect(sent?.envelopeFrom).toBe("me@mydomain.com");
      expect(prompts[0]).toContain("寄件者：me@mydomain.com");
      expect(h.backend.answered).toContain(INBOX_MESSAGE_ID);
      await client.close();
    });

    for (const answer of [
      { action: "decline" },
      { action: "cancel" },
      { action: "accept", content: { confirm: false } },
    ] as ElicitAnswer[]) {
      test(`send_message does not send on ${JSON.stringify(answer)}`, async () => {
        const client = await connectV2(h.url, era, { answer });
        const before = h.sender.sent.length;
        const result = await client.callTool({
          name: "send_message",
          arguments: sendArgs,
        });
        expect(JSON.parse(textOf(result)).sent).toBe(false);
        expect(h.sender.sent.length).toBe(before);
        await client.close();
      });
    }

    test("send_message never sends when the client cannot show a prompt", async () => {
      const client = await connectV2(h.url, era);
      const before = h.sender.sent.length;
      const outcome = await client
        .callTool({ name: "send_message", arguments: sendArgs })
        .then(
          (result) => ({ isError: result.isError === true }),
          () => ({ isError: true }),
        );
      expect(outcome.isError).toBe(true);
      expect(h.sender.sent.length).toBe(before);
      await client.close();
    });

    test("send_message uses an explicitly chosen allowed sender", async () => {
      const prompts: string[] = [];
      const client = await connectV2(h.url, era, {
        answer: { action: "accept", content: { confirm: true } },
        prompts,
      });
      const result = await client.callTool({
        name: "send_message",
        arguments: { ...sendArgs, from: "work@mydomain.com" },
      });
      expect(JSON.parse(textOf(result)).from.address).toBe("work@mydomain.com");
      expect(prompts[0]).toContain("寄件者：work@mydomain.com");
      expect(h.sender.sent.at(-1)?.envelopeFrom).toBe("work@mydomain.com");
      await client.close();
    });

    test("send_message rejects a sender outside the allowlist before asking", async () => {
      const prompts: string[] = [];
      const client = await connectV2(h.url, era, {
        answer: { action: "accept", content: { confirm: true } },
        prompts,
      });
      const before = h.sender.sent.length;
      const result = await client.callTool({
        name: "send_message",
        arguments: { ...sendArgs, from: "ceo@mydomain.com" },
      });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("not allowed");
      expect(prompts).toHaveLength(0);
      expect(h.sender.sent.length).toBe(before);
      await client.close();
    });

    test("create_draft saves to Drafts without sending", async () => {
      const client = await connectV2(h.url, era);
      const before = h.sender.sent.length;
      const result = await client.callTool({
        name: "create_draft",
        arguments: { ...sendArgs, bcc: ["hidden@example.com"] },
      });
      expect(JSON.parse(textOf(result)).saved).toBe(true);
      const draft = h.backend.appended.at(-1);
      expect(draft?.specialUse).toBe("\\Drafts");
      expect(draft?.flags).toContain("\\Draft");
      expect(draft?.raw).toContain("Bcc: hidden@example.com");
      expect(draft?.raw).toContain("From: me@icloud.com");
      expect(h.sender.sent.length).toBe(before);
      await client.close();
    });
  });
}

describe("send disabled", () => {
  let h: Harness;
  beforeAll(() => {
    h = startServer({ ALLOW_SEND: "false" });
  });
  afterAll(() => h.stop());

  test("send_message is not registered", async () => {
    const client = await connectV2(h.url, "modern");
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).not.toContain("send_message");
    await client.close();
  });
});

describe("legacy sessions", () => {
  let h: Harness;
  beforeAll(() => {
    h = startServer();
  });
  afterAll(() => h.stop());

  test("a session cannot be used with another bot's token", async () => {
    const client = await connectV2(h.url, "legacy");
    const sessionId = (
      client as unknown as { transport?: { sessionId?: string } }
    ).transport?.sessionId;
    expect(sessionId).toBeString();
    const res = await fetch(h.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${OTHER_TOKEN}`,
        "mcp-session-id": sessionId ?? "",
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
    });
    expect(res.status).toBe(404);
    await client.close();
  });

  test("v1 SDK clients get the approval prompt too", async () => {
    const client = new V1Client(
      { name: "v1-bot", version: "1.0.0" },
      { capabilities: { elicitation: { form: {} } } },
    );
    let prompted = 0;
    client.setRequestHandler(ElicitRequestSchema, async () => {
      prompted += 1;
      return { action: "accept", content: { confirm: true } };
    });
    await client.connect(
      new V1Transport(h.url, {
        requestInit: { headers: { Authorization: `Bearer ${TEST_TOKEN}` } },
      }),
    );
    const before = h.sender.sent.length;
    const result = await client.callTool({
      name: "send_message",
      arguments: sendArgs,
    });
    expect(result.isError).toBeFalsy();
    expect(prompted).toBe(1);
    expect(h.sender.sent.length).toBe(before + 1);
    await client.close();
  });
});
