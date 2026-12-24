import { createHash } from "node:crypto";

const STYLE = `
:root { color-scheme: light dark; }
body { font: 16px/1.6 system-ui, sans-serif; max-width: 28rem; margin: 0 auto; padding: 2rem 1rem; }
h1 { font-size: 1.4rem; }
code { overflow-wrap: anywhere; }
.warn, .error { border-left: 4px solid #c2410c; padding-left: .75rem; }
label { display: block; margin-top: 1.5rem; }
input[type=password] { box-sizing: border-box; width: 100%; font: inherit; padding: .5rem; margin-top: .25rem; }
.actions { display: flex; gap: .75rem; margin-top: 1rem; }
button { font: inherit; padding: .5rem 1.25rem; }
`;
const STYLE_HASH = createHash("sha256").update(STYLE).digest("base64");

function escapeHtml(value: string): string {
  return Bun.escapeHTML(value);
}

function htmlResponse(
  title: string,
  body: string,
  status: number,
  headers: Record<string, string> = {},
): Response {
  return new Response(
    `<!doctype html>
<html lang="zh-Hant-TW">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
${body}
</body>
</html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        // 不設 form-action：瀏覽器會連同送出表單後的重新導向一起檢查，回到 client 的那一步會被擋下
        "Content-Security-Policy": `default-src 'none'; style-src 'sha256-${STYLE_HASH}'; frame-ancestors 'none'; base-uri 'none'`,
        "X-Frame-Options": "DENY",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        ...headers,
      },
    },
  );
}

export function errorPage(message: string, status = 400): Response {
  return htmlResponse(
    "無法授權",
    `<h1>無法授權</h1>\n<p>${escapeHtml(message)}</p>`,
    status,
  );
}

export interface ConsentPageOptions {
  clientName: string;
  redirectHost: string;
  loopback: boolean;
  allowSend: boolean;
  // 原封不動帶回表單的授權請求參數；送出後會重新驗證，不信任表單內容
  params: [string, string][];
  error?: string;
  status?: number;
  headers?: Record<string, string>;
}

export function consentPage(options: ConsentPageOptions): Response {
  const hidden = options.params
    .map(
      ([name, value]) =>
        `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`,
    )
    .join("\n");
  const body = `<h1>允許存取你的 iCloud 信箱？</h1>
<p>要求存取的程式自稱 <strong>${escapeHtml(options.clientName || "（未提供名稱）")}</strong>，名稱未經驗證。</p>
<p>授權後會前往：<code><strong>${escapeHtml(options.redirectHost)}</strong></code></p>
<p>它將可以：</p>
<ul>
<li>讀取和搜尋所有郵件與附件</li>
<li>把郵件標成已讀或未讀</li>
<li>建立草稿</li>
${options.allowSend ? "<li>要求寄信，每封都會先請你確認</li>\n" : ""}</ul>
<p class="warn">只有在你剛剛自己開始連接時才同意。如果是別人傳給你的連結，請按「拒絕」。</p>
${options.loopback ? '<p class="warn">授權結果會交給這台電腦上的程式。請確認你正在這台電腦上設定它。</p>\n' : ""}${options.error ? `<p class="error" role="alert">${escapeHtml(options.error)}</p>\n` : ""}<form method="post" action="/oauth/authorize">
${hidden}
<label>擁有者密碼（<code>OAUTH_OWNER_PASSWORD</code>）
<input type="password" name="password" autocomplete="current-password" required autofocus></label>
<div class="actions">
<button type="submit" name="decision" value="allow">同意</button>
<button type="submit" name="decision" value="deny" formnovalidate>拒絕</button>
</div>
</form>`;
  return htmlResponse(
    "授權存取 iCloud 信箱",
    body,
    options.status ?? 200,
    options.headers,
  );
}
