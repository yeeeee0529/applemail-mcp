# syntax=docker/dockerfile:1
FROM oven/bun:1.4.4-alpine AS deps
WORKDIR /app
COPY package.json bun.lock ./
# 只安裝正式環境依賴，並以 lockfile 鎖定版本
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.4-alpine
WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
# OAuth 登入狀態的存放位置（掛 volume 時會沿用這裡的擁有者）
RUN mkdir -p /data && chown bun:bun /data
# 以映像內建的非 root 使用者執行
USER bun
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/healthz" >/dev/null || exit 1
CMD ["bun", "run", "src/index.ts"]
