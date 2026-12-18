# web-cron —— 多功能定时任务管理（HTTP + 真实浏览器仿真）
# 方案 B（2026-12-18）：弃官方 playwright 全家桶镜像，改 node:22-slim 按需装 chromium。
# 官方镜像自带 firefox/webkit 等本项目永不使用的浏览器（约 600M），依赖集也更庞杂；
# 精简后仅保留 chromium 系与 CJK 字体，功能不变：
#   * playwright 仍为 optionalDependencies，缺失/浏览器不可用时整体降级纯 HTTP
#   * chromium：新 headless 主路径（channel="chromium"）
#   * headless_shell：随 `install chromium` 一并安装，作为 channel 失败兜底（browser.ts fallback）
# 多架构（amd64/arm64）由 publish 工作流原生 runner 构建，apt 与 playwright 均支持双架构。
#
# 构建：docker build --build-arg NPM_REGISTRY=https://registry.npmmirror.com -t web-cron .
# 运行：docker run --init --ipc=host --shm-size=1g -p 8080:8080 -e PANEL_PASSWORD=xxx web-cron

# ---------------- 编译阶段 ----------------
FROM node:22-bookworm-slim AS build
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
WORKDIR /app
ARG NPM_REGISTRY=https://registry.npmjs.org/
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --registry="$NPM_REGISTRY"
COPY src ./src
RUN npx tsc -p tsconfig.json

# ---------------- 运行阶段 ----------------
FROM node:22-bookworm-slim
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    NODE_ENV=production \
    APP_TIMEZONE=Asia/Shanghai \
    DATA_DIR=/app/data \
    PORT=8080 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /app
ARG NPM_REGISTRY=https://registry.npmjs.org/
COPY package.json package-lock.json ./
# 只装生产依赖：编译产物由 build 阶段拷贝进来，devDependencies（typescript/tsx）不进最终镜像
RUN npm ci --omit=dev --registry="$NPM_REGISTRY" && npm cache clean --force
# 仅装 chromium 系（含 headless_shell 兜底）；--with-deps 按 playwright 官方清单拉齐
# 浏览器系统依赖；额外补 CJK 字体（中文页面拟真与截图渲染）与 tzdata（APP_TIMEZONE）。
RUN npx playwright install --with-deps chromium \
    && apt-get install -y --no-install-recommends fonts-noto-cjk fonts-noto-color-emoji tzdata \
    && apt-get clean && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/dist ./dist
RUN mkdir -p /app/data/profiles /app/data/screenshots

EXPOSE 8080
VOLUME ["/app/data"]
CMD ["node", "dist/index.js"]
