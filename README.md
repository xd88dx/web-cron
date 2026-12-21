# web-cron

定时访问设定网址的多功能定时任务管理。**普通站点走轻量 HTTP 请求，个别有反爬 / 需要拟真访问的站点走真实 Chromium 浏览器仿真**，按任务分别配置。

典型场景：自建代理的伪装页若 10 分钟内无人访问会被服务商暂停，纯 HTTP 保活请求被判定为脚本而无法唤醒应用，此时用浏览器模式定时访问。

技术栈：Node.js 22 + TypeScript + Fastify + Playwright + SQLite 增量存储（Node 内置 node:sqlite；旧 store.json 首次启动自动迁移为 store.db，原文件改名 .migrated.bak 保留）。
仓库：`git@github.com:xd88dx/web-cron.git` · 镜像：`ghcr.io/xd88dx/web-cron`

## 版本说明

本仓库包含三套实现，**功能上是同一产品的不同档位**；但代码各自独立 —— Worker 与 Python 运行时无法复用 Node 主线的文件系统和 Chromium，因此不是同一份代码按开关裁剪：

| 目录 | 版本 | 定位 |
|---|---|---|
| `./`（仓库根） | **Node 主线（完整版）** | Docker / GHCR 全功能：HTTP + 真实 Chromium 浏览器仿真 |
| `worker/` | Cloudflare Worker 版 | 纯 HTTP，D1 + Cron Trigger，无浏览器仿真 |
| `freehost/` | 免费托管 / 翼龙面板版（Python） | 纯 HTTP，Flask + APScheduler + SQLite，无浏览器仿真 |

后两者是完整版的**功能阉割版**：保留任务 CRUD、启停、立即执行、间隔 / cron、失败重试、执行历史、统计、导出导入、密码保护；砍掉浏览器仿真、截图、Client Hints 身份一致性、HTTP→浏览器自动升级。三版 API 路径一致，导出的 JSON 备份可互相导入（导入逐条校验、按名称+URL 去重、总数上限 1000；Node 版 ssh/browser 任务导入纯 HTTP 版会被跳过）。各版 README 里有完整对照表。
三版 cron 语义统一为标准 cron（日与星期都受限时取 OR，如 `0 0 1 * 1` = 每月 1 号或每周一）；非法日期组合（如 2 月 31 日）保存时报错。

## 功能

- 任务增删改、启停、立即执行、执行日志、统计面板、JSON 导出/导入
- 调度：固定间隔（每 N 分钟）或 5 段式 cron 表达式（带校验、按 `APP_TIMEZONE` 判定时区）
- **随机加时**：每任务可设 0~N 分钟，每次触发前随机取值累加到固定触发时间（间隔与 Cron 均生效），避免固定规律
- **Gist 同步**：面板右上角一键把任务配置上传到 GitHub 私密 Gist / 从 Gist 恢复，用于多实例间同步；只同步任务配置，不同步执行历史。恢复为智能合并：名称+URL 相同的任务原位更新（沿用 id 与日志），其余新建，被替换任务的孤儿日志自动清理
- **Gist 自动同步**：可选开启，任务增删改后立即检查 + 每 N 分钟兜底；按「本地指纹 / Gist 指纹 / 同步基线」三方对比决策——本地有修改→自动推送，Gist 有对方更新→自动拉取，两边都改→跳过并在弹窗告警。适合多台机器轮流值班的场景：改过配置的机器推送，刚唤醒的机器追平，不会把过时配置推上去覆盖新修改
- 请求：GET/POST/PUT/DELETE/HEAD/PATCH、自定义请求头、请求体、超时、失败重试
- **双模式**（每个任务独立配置）：
  - `🌐 HTTP`：Node fetch + 固定真实浏览器 UA + 完整浏览器头（Accept-Language / sec-ch-ua 版本对齐 / Sec-Fetch-*）
  - `🧭 浏览器仿真`：真实 headless Chromium，执行 JS、渲染 DOM、加载子资源、跟随重定向、自动 Cookie
  - `🖥️ SSH 命令`：定时在远程服务器执行一条命令（保活 / 远程触发），密码或私钥认证，详见下方「SSH 命令任务」
- **自动升级**：HTTP 模式任务开启开关后，遇 403 / 429 / 503 / 挑战页时自动用浏览器重试一次
- **自动降级**：环境无 Chromium 时，浏览器模式任务自动按 HTTP 执行并在面板与日志中标注 `已降级`
- 拟人化：UA 按任务固定（不再逐次随机）、`navigator.webdriver` 抹除、viewport/locale/timezone/dpr、每任务独立 `storageState` 持久化（跨次访问表现为回头客）、可选停留与滚动
- **身份自洽**（浏览器模式）：UA / `sec-ch-ua` / `navigator.userAgentData` 由运行时 Chromium 主版本统一派生，避免「UA 说 Chrome/141、Client Hints 说 Chromium/156」这类真实浏览器不可能出现的矛盾。详见下方「浏览器身份一致性」
- 密码保护：`PANEL_PASSWORD`（公网部署**必须设置**；登录签发 HttpOnly 会话 cookie，密码不存浏览器；未设密码且未显式设 `HOST` 时只绑 127.0.0.1）
- 手动执行异步化：点「立即执行」立即返回、面板轮询结果（API 默认 202 + job 查询，`{sync:true}` 兼容旧同步调用）
- SSH 主机指纹 TOFU：首次连接记录指纹、变更拒绝告警，「管理密钥」内可查看/重置
- 更新日志见 [CHANGELOG.md](CHANGELOG.md)

## 本地运行（纯 HTTP 模式，无需浏览器）

```bash
npm install --registry=https://registry.npmmirror.com
npm run build
npm test
PORT=8080 PANEL_PASSWORD=your-password npm start
# 打开 http://127.0.0.1:8080
```

## 启用浏览器仿真

```bash
npm install playwright@1.64.1
npx playwright install chromium      # Windows / macOS / Linux 均可
PORT=8080 npm start
```

启动后服务会在后台探测 Chromium，面板右上角显示「🧭 浏览器仿真：可用」。探测失败时自动降级，不影响 HTTP 任务。

## 部署方式一：Docker / GHCR 镜像（全功能，推荐）

官方 Playwright 镜像已含 Chromium 与系统依赖，但**不含 playwright npm 包**，且镜像 tag 必须与包版本一致（本项目 `1.64.1`），否则找不到浏览器。基础镜像已核实同时提供 `linux/amd64` 与 `linux/arm64` manifest。

**直接拉 GHCR 镜像**（由 `.github/workflows/docker-publish.yml` 自动构建）：

```bash
docker pull ghcr.io/xd88dx/web-cron:latest
docker run -d --init --ipc=host --shm-size=1g \
  -e PANEL_PASSWORD=your-password -e APP_TIMEZONE=Asia/Shanghai \
  -v $(pwd)/data:/app/data -p 8080:8080 ghcr.io/xd88dx/web-cron:latest
```

**本地构建**（仓库根目录即构建上下文）：

```bash
docker compose up -d --build
# 或手动；国内网络可指定 npm 镜像
docker build --build-arg NPM_REGISTRY=https://registry.npmmirror.com -t web-cron .
docker run -d --init --ipc=host --shm-size=1g \
  -e PANEL_PASSWORD=your-password -e APP_TIMEZONE=Asia/Shanghai \
  -v $(pwd)/data:/app/data -p 8080:8080 web-cron
```

`--init`、`--ipc=host` 是官方文档明确推荐（缺 IPC 会让 Chromium OOM 崩溃）。官方同时说明该镜像**不建议用于访问不受信任的网站**，抓取场景应改用非 root 用户：

```bash
docker run -d --init --ipc=host --shm-size=1g --user pwuser \
  --security-opt seccomp=seccomp_profile.json \
  -e PANEL_PASSWORD=... -v $(pwd)/data:/app/data -p 8080:8080 web-cron
```

`seccomp_profile.json` 见 [Playwright 官方仓库](https://github.com/microsoft/playwright/blob/main/utils/docker/seccomp_profile.json)。以非 root 运行时需保证 `/app/data` 可写。

## GHCR 自动构建工作流

`.github/workflows/docker-publish.yml`：

| 触发 | 产物 tag |
|---|---|
| push 到 `main` | `:latest`、`:main`、`:sha-<short>` |
| push `v*` tag | `:<tag>` |
| `workflow_dispatch` | 按当前 ref 打 tag |

流程：`vet`（Node 22 → `npm ci` → `npm run build` → `npm test`）通过后，`docker` job 用 Buildx + QEMU 构建 **linux/amd64 + linux/arm64** 双架构并推送到 `ghcr.io/xd88dx/web-cron`，用 GHA cache 加速。`permissions` 需 `contents: read` + `packages: write`（已配置）。

> 相对常见的 Go 版示例有两点必要差异：vet 换成 Node 工具链；**必须加 `docker/setup-qemu-action@v3`** —— Dockerfile 里有 `RUN npm ci`，在 amd64 runner 上构建 arm64 镜像若不装 QEMU 会报 `exec format error`。

## 部署方式二：免费托管（hostfree 等，自动降级）

> 本节指**完整版自身**在无 Chromium 环境下自动降级为纯 HTTP。若要完全不含浏览器代码、面向翼龙面板 / Python 免费托管的独立精简版，见 `freehost/` 目录；Cloudflare Workers 版见 `worker/`。

```bash
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --registry=https://registry.npmmirror.com
npm run build
PANEL_PASSWORD=your-password PORT=$PORT npm start
```

`playwright` 是 `optionalDependencies`，加上 `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` 后不会下载浏览器二进制；运行时探测失败即自动降级为纯 HTTP。面板会明确显示降级原因。启动命令 `npm start`（或 `node dist/index.js`），服务监听 `0.0.0.0:$PORT`。

> 免费托管的 Web 进程通常会被闲置休眠，调度器随进程停止。可给自己加一个「每 N 分钟访问自身」的 HTTP 任务做自保活。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `8080` | 监听端口（平台自动注入时以平台为准） |
| `HOST` | 未设密码时 `127.0.0.1`，设密码时 `0.0.0.0` | 监听地址；显式设置则以设置为准 |
| `PANEL_PASSWORD` | 空 | 管理密码，**公网必设**；登录后用 HttpOnly 会话 cookie，API 也兼容 `X-Auth` 头；认证失败统一限流 |
| `APP_TIMEZONE` | `Asia/Shanghai` | cron 判定时区、浏览器 `timezoneId` |
| `DATA_DIR` | `./data` | 数据目录（store.db / profiles / screenshots，目录 700、库文件 600） |
| `MAX_CONCURRENT_TASKS` | `10` | 全局执行并发上限（等待队列有界，超限保持到期下轮派发） |
| `BROWSER_WAKE_GATE` | 开 | 浏览器唤醒门控开关（设 `0` 关闭） |
| `ALLOW_PRIVATE_TARGETS` | 空 | 设 `1` 放行云 metadata/link-local 目标（默认拦截防 SSRF） |
| `BLOCK_PRIVATE_TARGETS` | 空 | 设 `1` 额外拦截私网/loopback 目标（默认放行以支持内网保活；执行前 DNS 解析校验防 rebinding） |
| `GIST_ENCRYPTION_KEY` | 空 | 设置后 Gist 推送内容 AES-256-GCM 加密，多部署须同口令 |
| `SCREENSHOT_MAX_MB` | `200` | 截图总配额（0=不限），超限删最旧 |
| `PROFILE_MAX_MB` | `100` | 浏览器 profile 总配额（0=不限） |
| `BROWSER_MAX_CONCURRENCY` | `2` | 浏览器任务并发上限（共享一个 Chromium 的信号量） |
| `BROWSER_IDLE_TTL` | `600` | 空闲多少秒后回收 Chromium 实例 |
| `BROWSER_CHANNEL` | `chromium` | Playwright channel；失败自动回退到默认通道 |
| `BROWSER_PROXY` | 空 | 保留（代理请按任务配置 `browser_proxy`） |
| `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD` | — | 免费托管设为 `1`，跳过浏览器下载 |

## 任务字段（浏览器相关）

| 字段 | 默认 | 说明 |
|---|---|---|
| `mode` | `http` | `http` / `browser` / `ssh` |
| `browser_wait_until` | `domcontentloaded` | `commit` / `domcontentloaded` / `load` / `networkidle` |
| `browser_wait_selector` | 空 | 等待出现的 CSS 选择器 |
| `browser_assert` | 空 | 成功断言：CSS 选择器 / `text:包含文本` / `js:表达式` |
| `browser_dwell_ms` | `0` | 加载后随机停留（0–30000ms）+ 轻微滚动 |
| `browser_proxy` | 空 | 任务级代理，支持 `http://` / `https://` / `socks5://` |
| `browser_ua` | 空 | 固定 UA；留空则按 `task.id` 哈希稳定分配（浏览器模式自动对齐运行时 Chromium 主版本） |
| `browser_screenshot` | `0` | 失败或遇挑战页时保存截图（可在日志中查看） |
| `http_fallback_browser` | `0` | HTTP 遇反爬信号时自动升级为浏览器重试 |

日志额外记录：`mode` / `final_url` / `page_title` / `challenge` / `degraded` / `note` / `screenshot`。

## 调度与并发

- 每 5 秒检查一次到期任务；**先占坑**：取到任务立即把 `next_run_at` 推进到下次，再异步执行，慢任务跨触发窗口也不会重复执行
- 开启「随机加时」的任务，每次推进 `next_run_at` 时在 `[固定下次时间, 固定下次时间 + N 分钟)` 内随机取值，每次触发重新随机
- HTTP 任务在 Node 事件循环内并发；浏览器任务经共享 Chromium 的信号量限流（默认 2）
- 单进程运行。**不要起多个 worker / 多个容器副本**（会各自跑一份调度器导致重复执行）；需要多副本时须外置分布式锁
- 常驻 Chromium 约 150–300MB，每 context 约 +30–80MB；10 任务 / 每 5 分钟在 2GB 内存 VPS 上够用

## 性能说明

- cron 下次时间计算：`Intl.DateTimeFormat` 按时区缓存、表达式解析成集合缓存、逐分钟扫描时本地时间递增并在整点校准（DST 正确）。低频 cron（如 `0 0 1 1 *`）单次计算从约 800ms 同步阻塞降到约 1ms，创建/编辑/启停/导入不再卡住面板。
- 面板传输：HTML 预压缩 gzip + ETag（未变化回 304），`/api/tasks` 等 JSON 超过 1KB 时 gzip，慢链路（Tunnel / 免费托管）下流量约为原来的 1/4~1/10。
- 面板刷新：数据与筛选条件未变化时跳过整表重建；页面不可见或弹窗打开时暂停自动刷新；搜索输入去抖；刷新请求防堆叠。执行/启停/删除/保存按钮有忙碌状态并防重复提交。
- 同一任务防重入：手动立即执行与定时触发撞车、或连点执行按钮，不会并发跑两次（Node / Python 版返回「正在执行中」）。
- Worker 版到期任务并发执行、导入一次 batch 写入；Python 版 SQLite 启用 busy_timeout / synchronous=NORMAL、历史时间索引，导入单事务提交。
- 低频 cron（每月/每年/2 月 29 日）按日期整天跳步扫描最长 40 年，不再因 7 天窗口扫不到而每天误执行；非法表达式（越界、零步长、2 月 31 日）在保存时直接报错。Python 版星期语义与另两版对齐（0/7=周日）。
- 日志弹窗可一键清空某任务全部日志（连带截图与上次执行状态）；删任务连带清理历史、截图与浏览器 profile，启动与 Gist 拉取后自动清扫孤儿文件/日志；执行中删任务不产生孤儿记录。
- 安全收口：去掉全开 CORS、加安全响应头、登录失败限流、Gist Token 不回明文（保存留空不修改）、Python 版 SECRET_KEY 未设时随机生成并持久化；Gist 内容超 1MB 走 raw_url 拉全文，远端条目全部无效时拉取中止不清空本地。
- 面板视觉升级：渐变品牌标识、玻璃顶栏、卡片/表格/弹窗质感、骨架屏，并支持系统暗色模式。

## 浏览器身份一致性

真实 Chromium 会**自己生成** `sec-ch-ua` / `sec-ch-ua-mobile` / `sec-ch-ua-platform`，以及 JS 可见的
`navigator.userAgentData`。若只用 `userAgent` 覆盖 UA，就会出现「UA 写 Chrome/141、Client Hints 写
Chromium/156」——真实浏览器两者必然同版本，这是常见 bot 检测点。

本版做法（`src/headers.ts`）：

1. `browser.version()` 取运行时主版本（实测 Playwright 1.64.1 自带 Chromium `156.0.8078.4` → `156`）
2. 由该版本派生浏览器模式 UA 池（Chrome/Windows、Edge/Windows、Chrome/macOS，均 `Chrome/<ver>.0.0.0`），
   按 `task.id` 哈希固定分配给任务
3. 同一版本生成 `sec-ch-ua` 品牌串与 `sec-ch-ua-platform`，经 `extraHTTPHeaders` 覆盖 Chromium 默认值
4. 经 `addInitScript` 覆盖 `Navigator.prototype.userAgentData`（含 `getHighEntropyValues`），使 JS 视图与 wire 头一致
5. 浏览器模式 UA 池**不含 Firefox**：Firefox UA 配 Chromium 的 TLS 栈与 Client Hints 无法自洽
6. **删除而非遮蔽 `navigator.webdriver`**：真实浏览器的 `navigator` 上根本不存在该属性。早期版本用
   `Object.defineProperty(navigator,'webdriver',{get:()=>undefined})` 只是遮蔽，`'webdriver' in navigator`
   仍为 `true`，在 bot.sannysoft.com 的 `WebDriver (New)` 检测上报 `present (failed)`。现改为
   `delete Navigator.prototype.webdriver`（实测该属性 `configurable: true`），修复后该项为 `present (passed)`。

用户自定义请求头优先级最高，可覆盖任意默认头。若手动把 `browser_ua` 设为非 Chromium 系 UA（如 Firefox），
Client Hints 会被置空（Chromium 无法真正删除该头），`navigator.userAgentData` 属性也会被删除，
且 TLS 栈仍是 Chromium —— 日志 `note` 会明确标注「拟真度受限」。
**浏览器模式建议使用 Chromium 系 UA，Firefox UA 留给 HTTP 模式**。

> 已实测：默认身份、Chrome/Windows、Edge/Windows、Chrome/macOS 四种情况下，wire UA、JS UA、
> `sec-ch-ua`、`brands`、`platform`、`getHighEntropyValues().uaFullVersion` 全部指向同一版本 156，
> 且 UA 中不含 `HeadlessChrome`。bot.sannysoft.com 渲染后 `WebDriver (New)` / `WebDriver Advanced`
> 均为 passed，`Plugins` / `Permissions` / `HEADCHR_*` 检测通过。

## SSH 命令任务（🖥️ SSH 模式，Node 主线独有）

定时在远程服务器执行一条命令（如保活 `true`、触发脚本），基于 `ssh2` 纯 JS 库，Windows/Linux 行为一致。

- **认证方式**：密码，或私钥（服务端可存多把私钥，任务表单下拉选择；入口在 SSH 参数区的「管理密钥…」）
- **双向命令区**：SSH 参数区下方实时反显预期命令（含固定附加的 `-o` 参数）；也可以把现成的
  `ssh -p 2222 -o BatchMode=yes user@host true` 直接粘贴进去，自动解析回填主机 / 端口 / 用户 / 命令 / 超时
- 固定附加 `-o BatchMode=yes -o StrictHostKeyChecking=no`（不校验主机指纹，等价 StrictHostKeyChecking=no）；
  超时秒数同时作为连接与命令总超时；成功 = 远程命令 exit 0，退出码记入状态列，stdout/stderr 前 2000 字符入日志
- 失败重试 / 随机加时 / 间隔与 cron 调度 / Gist 同步对 SSH 任务同样生效（url 形如 `ssh://user@host:port`）
- **随机 no-op 前缀**（可选，勾选「远程命令」后的复选框）：每次执行前随机拼 1~3 个 `true` / `:` 到原命令前面，
  每次命令串不同；只做前缀，退出码与输出仍由原命令决定，不产生输出、不制造 CPU 负载。表单预览显示原文，前缀只在执行时拼接

**SSH 专属限制**：

- **私钥随 Gist 明文同步**（私密 Gist，持 Token 者与 GitHub 可读，与任务密码同一威胁模型）：一台机器添加密钥后自动同步到其他部署，同名任务拉取后直接可用，无需逐机配置；**导出备份文件仍不含密钥**
- 任务密码随任务配置进 Gist（与 HTTP 任务自定义 Authorization 头的现状一致），介意请统一用密钥方式
- `worker/` 与 `freehost/` 版不认识 `mode:"ssh"`：拉取时按无效任务跳过（安全），但**对方再推送会把 ssh 任务从 Gist 抹掉**——SSH 任务只在 Node 主线机器间启用自动同步
- SSH 任务与密钥都进指纹字段集，升级后首次自动同步会报一次「两边都有修改」冲突，手动上传一次重建基线即可

## 验证

```bash
npm run build && npm test     # 68 项纯逻辑单测（cron / 时区 / 随机加时 / UA / 请求头 / 浏览器身份自洽 / 挑战页判定 / SSH 校验、认证解析与随机前缀）
```

端到端手动验证：创建 HTTP 任务 → 立即执行 → 查看日志；创建浏览器任务 → 确认 `navigator.webdriver` 被删除、Cookie 跨两次执行保留；把 `next_run_at` 改到过去触发定时链路；无 Chromium 环境确认降级路径。

**关于「HTTP 能否保活」的判据提醒**：拿到 `HTTP 200` 不等于唤醒成功。伪装页返回 200 只说明落地页可取，
服务商是否重置闲置计时器取决于请求侧指纹（TLS/HTTP2、Client Hints、子资源加载等），这些不在响应体里。
因此为需要唤醒的站点**必须选浏览器模式**，并用服务商侧的状态（代理是否可用）作为最终判据，而不是页面状态码。

公开 bot 检测站对照实测（本机网络，2026-11-05）：`bot.sannysoft.com`、`abrahamjuliot.github.io/creepjs`、
`bot.incolumitas.com`、`nowsecure.nl` 四个站点 HTTP 模式均返回 200，**未复现「HTTP 被拦 / 浏览器通过」**；
差异体现在浏览器模式的 snippet 是渲染后 DOM（含 JS 指纹结果），HTTP 模式是原始源码。
这些站点仅用于验证自身浏览器指纹，未对第三方施压。

## 已知限制与合规边界

- **不解决 CAPTCHA / Turnstile**。遇到 Cloudflare 挑战页如实判失败并在日志标记 `挑战页`，不伪造通过。浏览器仿真只是让请求表现得像真实浏览器，用于站点保活与公开 healthcheck，不应被用于规避站点防护或违反服务条款的场景。
- `storageState` 只持久化 Cookie / localStorage / IndexedDB 的 origin 数据，不等同于完整 Chrome profile（无 Service Worker 注册、无 HTTP 缓存）。
- Cloudflare Worker 版在 `worker/`、Python 免费托管版在 `freehost/`，均为纯 HTTP；三版安全边界一致：能登录面板即可请求内网地址（metadata/link-local 默认拦截），公网部署必须设 `PANEL_PASSWORD`。
- 升级注意：保存任务时会清空与 mode 不适用的字段（如 ssh 任务的 headers、http 任务的 ssh 密码），旧导出/Gist 数据首次同步可能判为本地变更，手动上传一次重建基线即可。
- 旧 Python 版 SQLite 数据可先用其 `/api/export` 导出 JSON，再用本版「导入备份」迁移。
