import { describe, expect, test } from "bun:test";
import { authenticate } from "../src/auth.ts";
import { loadConfig } from "../src/config.ts";
import { applyReplyContext, composeMessage } from "../src/mail/compose.ts";
import {
  decodeMessageId,
  encodeMessageId,
  groupByMailbox,
} from "../src/mail/ids.ts";
import { hasAttachmentPart, toImapSearch } from "../src/mail/imap.ts";
import {
  describeAttachments,
  extractBody,
  parseRawMessage,
} from "../src/mail/parse.ts";
import { formatInZone, parseDateInput, todayRange } from "../src/mail/time.ts";
import { MailError } from "../src/mail/types.ts";
import { parseAddressList } from "../src/tools/shared.ts";
import { mailDigest, resolveSender } from "../src/tools/write.ts";

const ME = { address: "me@icloud.com" };

describe("message ids", () => {
  test("round-trips mailbox names containing colons", () => {
    const id = encodeMessageId({
      mailbox: "Work:2026",
      uidValidity: "123",
      uid: 9,
    });
    expect(id).toBe("Work:2026:123:9");
    expect(decodeMessageId(id)).toEqual({
      mailbox: "Work:2026",
      uidValidity: "123",
      uid: 9,
    });
  });

  test("rejects malformed ids", () => {
    for (const bad of [
      "",
      "INBOX",
      "INBOX:1",
      "INBOX:x:1",
      "INBOX:1:0",
      ":1:2",
    ]) {
      expect(() => decodeMessageId(bad)).toThrow(MailError);
    }
  });

  test("groups by mailbox", () => {
    const groups = groupByMailbox(["INBOX:1:1", "Archive:2:5", "INBOX:1:2"]);
    expect(groups.get("INBOX")?.map((ref) => ref.uid)).toEqual([1, 2]);
    expect(groups.get("Archive")?.length).toBe(1);
  });
});

describe("time", () => {
  test("today range in Asia/Taipei", () => {
    // 2026-12-20 01:30 台北時間 = 2026-12-19 17:30 UTC
    const { since, before } = todayRange(
      "Asia/Taipei",
      new Date("2026-12-19T17:30:00Z"),
    );
    expect(since.toISOString()).toBe("2026-12-19T16:00:00.000Z");
    expect(before.toISOString()).toBe("2026-12-20T16:00:00.000Z");
  });

  test("today range spans 23 hours on a DST start day", () => {
    const { since, before } = todayRange(
      "America/New_York",
      new Date("2026-03-08T15:00:00Z"),
    );
    expect(since.toISOString()).toBe("2026-03-08T05:00:00.000Z");
    expect(before.toISOString()).toBe("2026-03-09T04:00:00.000Z");
  });

  test("parses date-only input as local midnight and keeps full timestamps", () => {
    expect(parseDateInput("2026-12-01", "Asia/Taipei").toISOString()).toBe(
      "2026-11-30T16:00:00.000Z",
    );
    expect(
      parseDateInput("2026-12-01T08:00:00Z", "Asia/Taipei").toISOString(),
    ).toBe("2026-12-01T08:00:00.000Z");
    expect(() => parseDateInput("yesterday", "Asia/Taipei")).toThrow(MailError);
  });

  test("formats with the zone offset", () => {
    expect(formatInZone(new Date("2026-12-20T02:03:04Z"), "Asia/Taipei")).toBe(
      "2026-12-20T10:03:04+08:00",
    );
  });
});

describe("IMAP helpers", () => {
  test("search criteria widen the date window by a day", () => {
    const search = toImapSearch({
      from: "alice",
      read: false,
      since: new Date("2026-12-20T00:00:00Z"),
    });
    expect(search.from).toBe("alice");
    expect(search.seen).toBe(false);
    expect((search.since as Date).toISOString()).toBe(
      "2026-12-19T00:00:00.000Z",
    );
  });

  test("empty criteria search all", () => {
    expect(toImapSearch({})).toEqual({ all: true });
  });

  test("detects attachments in body structure", () => {
    expect(
      hasAttachmentPart({
        type: "multipart/mixed",
        childNodes: [
          { type: "text/plain" },
          { type: "application/pdf", disposition: "attachment" },
        ],
      }),
    ).toBe(true);
    expect(
      hasAttachmentPart({
        type: "multipart/alternative",
        childNodes: [{ type: "text/plain" }, { type: "text/html" }],
      }),
    ).toBe(false);
    expect(
      hasAttachmentPart({
        type: "application/pdf",
        parameters: { name: "a.pdf" },
      }),
    ).toBe(true);
  });
});

describe("MIME parsing", () => {
  const raw = [
    "From: Alice <alice@example.com>",
    "To: me@icloud.com",
    "Subject: =?UTF-8?B?5ris6Kmm?=",
    "Message-ID: <m1@example.com>",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="b1"',
    "",
    "--b1",
    "Content-Type: text/html; charset=utf-8",
    "",
    '<p>Hello <b>world</b> <a href="https://example.com">link</a><img src="https://t.example/p.gif"></p>',
    "--b1",
    'Content-Type: text/plain; name="note.txt"',
    'Content-Disposition: attachment; filename="note.txt"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from("attached!").toString("base64"),
    "--b1--",
    "",
  ].join("\r\n");

  test("converts HTML-only bodies to text and lists attachments", async () => {
    const email = await parseRawMessage(new TextEncoder().encode(raw));
    expect(email.subject).toBe("測試");
    const body = extractBody(email, 1000, false);
    expect(body.bodyFormat).toBe("html-converted");
    expect(body.body).toContain("Hello world");
    expect(body.body).toContain("https://example.com");
    expect(body.body).not.toContain("t.example");
    const attachments = describeAttachments(email.attachments);
    expect(attachments).toEqual([
      {
        index: 0,
        filename: "note.txt",
        mimeType: "text/plain",
        size: 9,
        inline: false,
      },
    ]);
  });

  test("truncates long bodies", () => {
    const body = extractBody({ text: "x".repeat(800) }, 500, false);
    expect(body.body.length).toBe(500);
    expect(body.bodyTruncated).toBe(true);
  });
});

describe("compose", () => {
  test("reply fills recipients, subject and threading headers", () => {
    const mail = applyReplyContext(
      { from: ME, to: [], cc: [], bcc: [], subject: "", text: "ok" },
      {
        messageId: "<orig@example.com>",
        references: ["<root@example.com>"],
        subject: "Hello",
        replyTo: [{ address: "alice@example.com" }],
        recipients: [],
      },
    );
    expect(mail.to).toEqual([{ address: "alice@example.com" }]);
    expect(mail.subject).toBe("Re: Hello");
    expect(mail.inReplyTo).toBe("<orig@example.com>");
    expect(mail.references).toEqual([
      "<root@example.com>",
      "<orig@example.com>",
    ]);
  });

  test("does not double the Re: prefix", () => {
    const mail = applyReplyContext(
      { from: ME, to: [], cc: [], bcc: [], subject: "", text: "ok" },
      { references: [], subject: "RE: Hello", replyTo: [], recipients: [] },
    );
    expect(mail.subject).toBe("RE: Hello");
  });

  test("Bcc is kept only when asked and always in the envelope", async () => {
    const mail = {
      from: { name: "Me", address: "me@mydomain.com" },
      to: [{ address: "a@example.com" }],
      cc: [],
      bcc: [{ address: "b@example.com" }],
      subject: "s",
      text: "t",
    };
    const sent = await composeMessage(mail, { keepBcc: false });
    expect(sent.raw.toString()).toContain("From: Me <me@mydomain.com>");
    expect(sent.envelopeFrom).toBe("me@mydomain.com");
    expect(sent.raw.toString()).not.toContain("b@example.com");
    expect(sent.recipients).toEqual(["a@example.com", "b@example.com"]);
    const draft = await composeMessage(mail, {
      keepBcc: true,
      messageId: sent.messageId,
    });
    expect(draft.raw.toString()).toContain("Bcc: b@example.com");
    expect(draft.messageId).toBe(sent.messageId);
  });

  test("approval digest changes when content changes", () => {
    const base = {
      from: ME,
      to: [{ address: "a@example.com" }],
      cc: [],
      bcc: [],
      subject: "s",
      text: "t",
    };
    const digest = mailDigest(base, undefined);
    expect(
      mailDigest({ ...base, to: [{ address: "A@example.com" }] }, undefined),
    ).toBe(digest);
    expect(mailDigest({ ...base, text: "t2" }, undefined)).not.toBe(digest);
    expect(
      mailDigest({ ...base, bcc: [{ address: "x@example.com" }] }, undefined),
    ).not.toBe(digest);
    expect(mailDigest(base, "INBOX:1:1")).not.toBe(digest);
    expect(
      mailDigest({ ...base, from: { address: "me@mydomain.com" } }, undefined),
    ).not.toBe(digest);
  });

  describe("sender selection", () => {
    const config = loadConfig({
      ICLOUD_EMAIL: "me@icloud.com",
      ICLOUD_APP_PASSWORD: "x",
      MCP_AUTH_TOKENS: `muse:${"a".repeat(32)}`,
      MAIL_FROM: "hello@mydomain.com",
      MAIL_FROM_ADDRESSES: "Work@MyDomain.com, me@icloud.com",
      MAIL_FROM_NAME: "Minkai",
    });
    const reply = (addresses: string[]) => ({
      references: [],
      subject: "s",
      replyTo: [],
      recipients: addresses.map((address) => ({ address })),
    });

    test("defaults to MAIL_FROM with the display name", () => {
      expect(resolveSender(config, undefined, undefined)).toEqual({
        name: "Minkai",
        address: "hello@mydomain.com",
      });
    });

    test("accepts an allowed address case-insensitively", () => {
      expect(resolveSender(config, "work@mydomain.com", undefined)).toEqual({
        name: "Minkai",
        address: "Work@MyDomain.com",
      });
      expect(
        resolveSender(config, "Team <work@mydomain.com>", undefined),
      ).toEqual({ name: "Team", address: "Work@MyDomain.com" });
    });

    test("rejects addresses outside the allowlist", () => {
      expect(() =>
        resolveSender(config, "ceo@mydomain.com", undefined),
      ).toThrow(MailError);
      expect(() =>
        resolveSender(config, "a@x.com, me@icloud.com", undefined),
      ).toThrow(MailError);
    });

    test("replies from the alias the original was sent to", () => {
      expect(
        resolveSender(
          config,
          undefined,
          reply(["friend@example.com", "work@mydomain.com"]),
        ).address,
      ).toBe("Work@MyDomain.com");
      expect(
        resolveSender(config, undefined, reply(["list@example.com"])).address,
      ).toBe("hello@mydomain.com");
      expect(
        resolveSender(config, "me@icloud.com", reply(["work@mydomain.com"]))
          .address,
      ).toBe("me@icloud.com");
    });
  });

  test("parses address lists", () => {
    expect(
      parseAddressList(["Bob <bob@example.com>", "c@example.com"]),
    ).toEqual([
      { name: "Bob", address: "bob@example.com" },
      { address: "c@example.com" },
    ]);
    expect(() => parseAddressList(["not an address"])).toThrow(MailError);
  });
});

describe("config and auth", () => {
  const base = {
    ICLOUD_EMAIL: "me@icloud.com",
    ICLOUD_APP_PASSWORD: "secret-password-value",
    MCP_AUTH_TOKENS: `muse:${"a".repeat(32)}`,
  };

  test("applies defaults", () => {
    const config = loadConfig(base);
    expect(config.server).toEqual({ host: "127.0.0.1", port: 3000 });
    expect(config.allowSend).toBe(false);
    expect(config.timeZone).toBe("Asia/Taipei");
    expect(config.account.imapUser).toBe("me@icloud.com");
    expect(config.senders).toEqual({
      defaultAddress: "me@icloud.com",
      allowed: ["me@icloud.com"],
    });
  });

  test("builds the sender allowlist with MAIL_FROM first and no duplicates", () => {
    const config = loadConfig({
      ...base,
      MAIL_FROM: "hello@mydomain.com",
      MAIL_FROM_ADDRESSES: "work@mydomain.com, HELLO@mydomain.com,,",
    });
    expect(config.senders).toEqual({
      defaultAddress: "hello@mydomain.com",
      allowed: ["hello@mydomain.com", "work@mydomain.com"],
    });
    expect(() =>
      loadConfig({ ...base, MAIL_FROM_ADDRESSES: "ok@x.com,not-an-email" }),
    ).toThrow("MAIL_FROM_ADDRESSES");
  });

  test("reports problems without leaking secret values", () => {
    let message = "";
    try {
      loadConfig({ ...base, MCP_AUTH_TOKENS: "muse:short", PORT: "99999" });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("MCP_AUTH_TOKENS");
    expect(message).toContain("PORT");
    expect(message).not.toContain("short");
    expect(message).not.toContain("secret-password-value");
  });

  test("authenticates bearer tokens", () => {
    const tokens = [
      { name: "muse", token: "a".repeat(32) },
      { name: "grok", token: "b".repeat(32) },
    ];
    expect(authenticate(`Bearer ${"b".repeat(32)}`, tokens)?.name).toBe("grok");
    expect(authenticate(`bearer ${"a".repeat(32)}`, tokens)?.name).toBe("muse");
    expect(authenticate(`Bearer ${"c".repeat(32)}`, tokens)).toBeUndefined();
    expect(authenticate("Basic abc", tokens)).toBeUndefined();
    expect(authenticate(null, tokens)).toBeUndefined();
  });
});
