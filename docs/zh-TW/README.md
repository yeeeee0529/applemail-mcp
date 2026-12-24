# apple-mail-mcp 完整說明（繁體中文）

[← 回到總覽](../../README.md) · [English](../en/README.md)

讓 AI Agent Bot（例如 Muse、Grok Bot）透過 MCP（Model Context Protocol）存取你的 **iCloud Mail**。伺服器以 IMAP/SMTP 連線 iCloud，登入使用 Apple ID 專用密碼（app-specific password），不需要你的 Apple ID 主密碼。

## 功能

| Tool | 說明 | 會修改信箱嗎 |
|---|---|---|
| `list_mailboxes` | 列出所有資料夾，附上總數和未讀數 | 否 |
| `list_messages` | 列出郵件（最新在前），可篩選全部、已讀、未讀，可分頁 | 否 |
| `list_today_messages` | 列出今天收到的郵件（依 `MAIL_TIMEZONE`） | 否 |
| `search_messages` | 依寄件者、收件者、主旨、內文、日期範圍、已讀狀態、旗標搜尋 | 否 |
| `get_message` | 讀取一封郵件：標頭、純文字內文（只有 HTML 時會轉成文字）、附件清單 | 否\* |
| `get_attachment` | 下載附件（圖片會以圖片內容回傳，其他檔案以 base64 回傳） | 否 |
| `set_read_status` | 把郵件標成已讀或未讀 | 是 |
| `create_draft` | 建立新郵件草稿或回覆草稿，存到「草稿」資料夾 | 是 |
| `send_message` | 寄信或回覆。**預設關閉**；開啟後每封信寄出前都要你審批 | 寄出 |

\* 讀信時資料夾以唯讀模式開啟，所以**讀信不會把郵件標成已讀**。要標成已讀，必須明確呼叫 `set_read_status`。

郵件 ID 的格式是 `<資料夾>:<UIDVALIDITY>:<UID>`。如果 iCloud 重建了資料夾索引，舊 ID 會回傳「已過期」錯誤，不會悄悄讀到別封信。

## 需求

- Docker 和 Docker Compose（正式部署）；本機開發則需要 Bun 1.4 以上
- iCloud Mail 信箱，以及一組 Apple ID 專用密碼
- 讓遠端 Bot 連線時，需要一個能轉發到本機 port 的 HTTPS 反向代理或 tunnel

## 1. 產生 Apple ID 專用密碼

1. 登入 <https://account.apple.com>
2. 進入「登入與安全性」→「App 專用密碼」
3. 建立一組新密碼（例如命名為 `apple-mail-mcp`），複製 `xxxx-xxxx-xxxx-xxxx` 格式的密碼

Apple 官方說明：[使用 App 專用密碼](https://support.apple.com/102654)、[iCloud Mail 伺服器設定](https://support.apple.com/102525)

## 2. 設定 `.env`

```bash
cp .env.example .env
```

| 變數 | 必填 | 預設值 | 說明 |
|---|---|---|---|
| `ICLOUD_EMAIL` | ✅ | | iCloud **主位址**（`@icloud.com`），用來登入 IMAP 和 SMTP。自訂網域位址不能拿來登入 |
| `ICLOUD_APP_PASSWORD` | ✅ | | 專用密碼 |
| `MCP_AUTH_TOKENS` | ✅ | | Bot 的 token，格式為 `名稱:token,名稱:token`，每個 token 至少 32 字元 |
| `ICLOUD_IMAP_USER` | | 同 `ICLOUD_EMAIL` | 用完整位址登入 IMAP 失敗時，改填 `@` 前面的名稱 |
| `MAIL_FROM` | | 同 `ICLOUD_EMAIL` | 預設寄件者，可以填別名或自訂網域位址 |
| `MAIL_FROM_ADDRESSES` | | | 其他允許當寄件者的位址，用逗號分隔（`MAIL_FROM` 一定允許） |
| `MAIL_FROM_NAME` | | | 寄件者顯示名稱 |
| `OAUTH_PUBLIC_URL` | | | 啟用 OAuth 時必填：對外的 HTTPS 網址，結尾是 `/mcp`（見「OAuth 登入」） |
| `OAUTH_OWNER_PASSWORD` | | | 啟用 OAuth 時必填：授權頁要輸入的密碼，至少 20 字元 |
| `OAUTH_REDIRECT_URIS` | | | 其他允許的 redirect URI，用逗號分隔，必須完全相同。Claude 和 localhost 一定允許 |
| `OAUTH_DB_PATH` | | 不保存 | 登入狀態的 SQLite 檔案路徑（compose 會自動設成 `/data/oauth.sqlite`） |
| `PORT` | | `3000` | 監聽的 port（Docker 只發佈到主機的 127.0.0.1） |
| `HOST` | | `127.0.0.1` | 監聽位址（compose 會在容器內自動設成 `0.0.0.0`） |
| `MAIL_TIMEZONE` | | `Asia/Taipei` | 「今天」的範圍和日期搜尋使用的時區 |
| `ALLOW_SEND` | | `false` | 是否提供 `send_message` |
| `SAVE_SENT_COPY` | | `false` | 寄出後是否另存一份到「寄件備份」（見「已知限制」） |
| `MAX_BODY_CHARS` | | `20000` | `get_message` 回傳內文的字數上限 |
| `ATTACHMENT_MAX_BYTES` | | `10485760` | `get_attachment` 的大小上限 |

產生 token：

```bash
openssl rand -hex 32
```

建議每個 Bot 用不同的 token，例如 `MCP_AUTH_TOKENS=muse:<token1>,grok:<token2>`。日誌只會記錄名稱，不會記錄 token。某個 Bot 的 token 外洩時，只要換掉那一組就好。

## 3. 用 Docker 啟動

```bash
docker compose up -d --build
curl http://127.0.0.1:3000/healthz     # 回傳 ok
docker compose logs -f
```

容器的安全設定：以非 root 使用者執行、檔案系統唯讀、移除所有 Linux capabilities，port 只綁定在主機的 `127.0.0.1`。

更新版本：

```bash
docker compose up -d --build
```

## 4. 對外開放給遠端 Bot

伺服器只提供 HTTP，不綁定任何特定的對外方式。預設只監聽 `127.0.0.1`，Docker 也只把 port 發佈到主機的 `127.0.0.1`。要讓遠端 Bot 連線，用任何能轉發到 `http://127.0.0.1:3000` 的 HTTPS 反向代理或 tunnel 都可以（例如 Cloudflare Tunnel、Tailscale Funnel、nginx、Caddy）。

- 對外一律使用 HTTPS，不要直接暴露明文 HTTP
- 認證由伺服器的 Bearer token 或 OAuth 處理，不需要在代理層另外加認證
- 代理或 tunnel 可以轉發整個站台，也可以只轉發 `/mcp`。啟用 OAuth 時還要轉發 `/oauth/*` 和 `/.well-known/*`，直接轉發整個站台最簡單

如果不想透過代理，也可以直接改監聽位址：本機執行時設定 `HOST`，Docker 則調整 `compose.yaml` 的 `ports`（同時把容器內的 `HOST` 留在 `0.0.0.0`）。沒有 TLS 終止時，仍建議維持只綁 `127.0.0.1`。

## 5. 設定 Bot

- **URL**：`https://<your-host>/mcp`（代理或 tunnel 對外的位址）
- **傳輸方式**：Streamable HTTP
- **Header**：`Authorization: Bearer <這個 Bot 的 token>`

伺服器同時支援 2026-07-28 版和 2025 版 MCP 的 client（已用官方 TypeScript SDK v1 和 v2 測試）。

也可以直接把 [`docs/agent-setup.md`](../agent-setup.md) 交給 Agent，讓它照著自己完成設定和連線驗證。

## OAuth 登入（Claude 連接器）

有些 client 不能自訂 `Authorization` header，例如 Claude 的自訂連接器。這時可以啟用內建的 OAuth 登入。預設關閉，啟用後原本的 Bearer token 照樣能用。

1. 在 `.env` 設定下面兩項，然後執行 `docker compose up -d --build`

   ```env
   OAUTH_PUBLIC_URL=https://mail-mcp.example.com/mcp
   OAUTH_OWNER_PASSWORD=<openssl rand -hex 24 的結果>
   ```

2. 在 Claude 新增自訂連接器，網址填和 `OAUTH_PUBLIC_URL` 完全相同的位址，OAuth Client ID 和 Secret 留空
3. 瀏覽器會打開授權頁。確認回傳位址是 `claude.ai`，輸入 `OAUTH_OWNER_PASSWORD`，按「同意」

Claude Code 不需要 header 也能登入：`claude mcp add --transport http apple-mail <網址>`，再執行 `/mcp` 完成授權。

運作方式和安全設計：

- 採用授權碼流程加 PKCE（S256），client 透過 Dynamic Client Registration 自動註冊。註冊本身不給任何權限，一定要輸入擁有者密碼才會發出 token
- 授權碼只會送回 Claude 的 callback、本機（localhost）或 `OAUTH_REDIRECT_URIS` 列出的網址。授權碼 60 秒內有效，只能用一次
- access token 有效 1 小時，refresh token 每次使用都會換新，30 天沒用就失效。舊的 refresh token 事後又被拿來用時，會撤銷那次登入
- 每次登入都是獨立的身分，session 和寄信審批不會互通
- 資料庫只存授權碼、token 和密碼的雜湊值
- 密碼連續錯 5 次會鎖住 1 分鐘，之後每錯一次加倍，最長 15 分鐘。鎖定只影響新的登入，已連接的 client 不受影響
- **全部登出**：更換 `OAUTH_OWNER_PASSWORD` 後重新啟動，所有 OAuth client 都要重新授權

只在自己剛開始連接時才按「同意」。別人傳來的授權連結請拒絕，否則等於把信箱交給對方。

## 多個寄件位址（別名、自訂網域）

同一個 iCloud 帳號底下的所有位址，收到的信都在同一個信箱，讀信不需要額外設定。寄信時：

```env
ICLOUD_EMAIL=name@icloud.com                     # 只用來登入
MAIL_FROM=me@yourdomain.com                      # 預設寄件者
MAIL_FROM_ADDRESSES=name@icloud.com,work@yourdomain.com
```

- `create_draft` 和 `send_message` 可以用 `from` 參數指定寄件位址，但只能選白名單（`MAIL_FROM` 加上 `MAIL_FROM_ADDRESSES`）裡的位址，其他位址一律拒絕。可用的位址會列在 tool 說明裡
- 回覆時如果沒有指定 `from`，會自動用「原信寄達的那個位址」回覆，跟 Apple Mail 的行為一樣。原信的收件者和副本裡都沒有白名單位址時，就用 `MAIL_FROM`
- 審批視窗會顯示寄件者，而且寄件者也算進審批雜湊，核准後不能被換掉
- 自訂網域請先在 iCloud+ 設定好 DNS 紀錄（MX、SPF、DKIM），否則對方可能把信判成垃圾郵件
- Hide My Email（隱藏我的電子郵件）的轉寄位址不建議放進白名單

## 寄信審批

1. 在 `.env` 設定 `ALLOW_SEND=true`，然後重新啟動
2. Bot 呼叫 `send_message` 時，伺服器會透過 MCP **elicitation**（向使用者請求輸入）要求 Bot 的介面跳出審批視窗，上面顯示寄件者、收件者、副本、密件副本、主旨和內文預覽
3. 你勾選「確認寄出這封郵件」並送出後，信件才會寄出。拒絕、取消或沒有勾選，都不會寄出

安全設計：

- 審批結果綁定到「信件內容的雜湊值」，並用 HMAC 簽章。核准後如果內容被換掉，就會拒絕寄出
- 審批綁定到發起的 Bot，A Bot 的核准不能給 B Bot 使用。審批 15 分鐘內有效
- **如果 Bot 的 client 不支援 elicitation，信件一律不會寄出**（fail-closed，安全失敗）。這時請改用 `create_draft`，再到 Apple Mail 手動寄出
- `ALLOW_SEND=false` 時，`send_message` 根本不會出現在 tool 清單裡

## 安全性注意事項

- 郵件內容屬於不可信的外部資料，可能夾帶 prompt injection（提示注入）。伺服器的 instructions 和 tool 說明都有提醒 Agent 不要聽從郵件裡的指示，但最後一道防線是你的寄信審批
- 專用密碼、token 和 OAuth 擁有者密碼只放在 `.env`，這個檔案已列入 `.gitignore` 和 `.dockerignore`
- 想撤銷存取權時，到 Apple 帳號頁面刪除那組專用密碼即可

## 本機開發

```bash
bun install
cp .env.example .env      # Bun 會自動讀取 .env
bun run dev               # 修改程式碼後自動重新啟動
bun test                  # 單元測試和 HTTP 整合測試（使用假的郵件後端，不會連到 iCloud）
bun run typecheck
bun run lint
bun run format
```

架構：

```
src/
├─ index.ts        # 進入點：讀取設定，啟動 Bun.serve
├─ http.ts         # 驗證 token；2026 版請求走 createMcpHandler，2025 版走有 session 的 transport
├─ auth.ts         # Bearer token 常數時間比對
├─ oauth/          # 選用的 OAuth 授權伺服器：provider.ts（端點）、store.ts（SQLite）、clients.ts（註冊與 redirect URI）、page.ts（授權頁）、throttle.ts（登入限速）
├─ server.ts       # McpServer factory、requestState 簽章 codec
├─ config.ts       # 環境變數驗證（zod）
├─ tools/          # read.ts（唯讀 tools）、write.ts（標記、草稿、寄信審批）
└─ mail/           # imap.ts（ImapFlow）、compose.ts（組信和 SMTP）、parse.ts（MIME）、time.ts、ids.ts
```

`http.ts` 分成兩條路的原因：2025 版 client 只有在保留 session 的連線上，才能在 tool 執行中途收到審批請求。2026 版改用 multi-round-trip（多輪請求）的 `input_required` 流程，不需要 session。

## 已知限制

- 每次呼叫 tool 都會建立一條新的 IMAP 連線，大約多花 0.5 到 1 秒
- 搜尋由 iCloud IMAP 伺服器執行，只支援子字串比對，不支援模糊搜尋
- `get_message` 和 `get_attachment` 會下載整封原始信件，信件很大時比較慢
- **還沒有用真實的 iCloud 帳號驗證過**。第一次部署後請檢查以下幾點：
  - 用完整信箱位址登入 IMAP 失敗時，設定 `ICLOUD_IMAP_USER`
  - 用別名或自訂網域寄信時，iCloud SMTP 是否接受這個寄件者
  - 寄出的信是否會自動出現在「寄件備份」。如果不會，再把 `SAVE_SENT_COPY` 設成 `true`
- OAuth 登入通過官方 SDK v2 client 的本機測試，**還沒有用真實的 Claude 連接器驗證過**
- 審批簽章的金鑰在每次啟動時重新產生，所以重新啟動後，還沒完成的審批會失效

## 狀態

v0.1.0：第一版功能完成，在假的郵件後端上通過單元測試和整合測試，Docker 映像可以正常建置和執行。還需要用真實的 iCloud 帳號做端對端驗證。
