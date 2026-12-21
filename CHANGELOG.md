# 更新日志

本项目所有重要变更记录于此。

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [未发布]

### 新增

- 手动执行异步化（三版）：`POST /api/tasks/:id/run` 默认返回 `202 {job_id}`，
  `GET /api/jobs/:job_id` 轮询结果；`{sync:true}` / `?sync=1` 兼容旧同步行为。
- SSH 主机指纹 TOFU（Node 版）：首次连接记录指纹，变更拒绝并告警；
  `GET/DELETE /api/ssh-hostkeys` 查看与重置，面板「管理密钥」内可操作。
- Gist 同步可选加密（三版）：设置 `GIST_ENCRYPTION_KEY` 后推送内容
  AES-256-GCM 加密，多部署须同口令；未设置保持明文兼容。
- 私网拦截开关（三版）：`BLOCK_PRIVATE_TARGETS=1` 拦截私网/loopback 目标；
  Node/freehost 执行前做 DNS 解析校验与重定向逐跳复检，防 DNS rebinding。
- 截图/profile 磁盘配额（Node 版）：`SCREENSHOT_MAX_MB`（默认 200）、
  `PROFILE_MAX_MB`（默认 100），超限按旧到新清理，每 6 小时定期清扫。
- freehost 多副本调度锁：DB 租约选主，只有 leader 执行定时任务，
  租约过期自动接管；手动执行不受限。
- 会话 cookie 认证（Node/Worker 版）：登录签发 HttpOnly cookie，
  密码不再存浏览器；认证失败统一限流，Worker 版计数落 D1。
- 任务详情接口（三版）：`GET /api/tasks/:id` 返回完整字段，
  列表接口只回展示字段，凭据不再随轮询下发。
- 日志弹窗「清空日志」按钮（三版），连带清理截图与任务状态。
- 面板视觉升级：渐变品牌、玻璃顶栏、卡片质感、系统暗色模式、骨架屏。

### 变更

- Node 版存储由 JSON 全量文件改为 SQLite 增量写入（`store.db`），
  旧 `store.json` 首次启动自动迁移，原文件改名 `.migrated.bak` 保留；
  数据目录权限 700、库文件 600。
- cron 语义三版统一为标准 cron：日与星期都受限时取 OR
  （如 `0 0 1 * 1` = 每月 1 号或每周一）；2 月 31 日等不存在组合保存时报错；
  freehost 改自研 cron 计算，不再用 APScheduler CronTrigger。
- 未设置 `PANEL_PASSWORD` 时：Node/freehost 本地启动只绑 127.0.0.1，
  freehost 公网绑定直接拒绝启动（`ALLOW_OPEN_PANEL=1` 可放行），
  Worker 版全部 `/api/*` 返回 503（fail-closed）。
- Worker 调度按子请求预算分批认领，超预算任务保持到期下一分钟继续；
  schema 自举按版本号校验，手动执行 schema.sql 不再必需。
- 保存任务时清空与 mode 不适用的字段（如 ssh 任务的 headers、
  http 任务的 ssh 密码）；旧数据首次 Gist 同步可能判为本地变更，
  手动上传一次重建基线即可。
- freehost 改用 waitress 单进程多线程（Procfile），依赖锁定版本范围；
  时区全链路统一 `APP_TIMEZONE`；执行并发有界
  （`MAX_CONCURRENT_TASKS`，默认 5）。
- Gist 同步：单锁覆盖决策与执行、同步中触发合并补跑、
  区分远端文件缺失/合法空数组/解析失败，删光任务可传播；
  Worker 版同步锁为 D1 跨 isolate 租约。
- 任务/密钥/导入/Gist 拉取容量上限统一（任务 1000、SSH 密钥 50），
  导入与拉取按名称+URL 去重，远端内容体积上限 8MB。

### 修复

- 低频 cron 计算同步阻塞：时区解析缓存与整月跳步，
  单次约 467ms → 0.46ms；年度/闰日任务不再伪造「明天」导致每天误执行。
- Node 每次变更全量重写数据文件：300 任务场景单次新建约 296ms → 6.4ms。
- 浏览器总时限只是竞速返回、内层成僵尸占名额：超时关闭 context
  并等待内层结束；SSH 连接阶段超时可能永不返回：统一 reject 落定。
- x-auth 可绕过登录限流爆破、任务凭据随列表常态下发、
  面板密码明文存浏览器：会话 cookie + 统一限流 + 列表瘦身。
- SSRF：云 metadata/link-local 目标默认拦截
  （`ALLOW_PRIVATE_TARGETS=1` 放行），重定向逐跳复检。
- 删除/清日志与执行完成竞态留孤儿截图/profile；执行中删任务残留；
  历史裁剪不删截图文件。
- Worker 创建任务 SQL 占位符少一个导致必 500；
  前端 `api()` 超时不覆盖响应体、Worker 版超时参数被忽略；
  `esc()` 单引号转义为死代码（三版）。
- freehost：线程池无界、网络总超时不成立、孤儿日志、
  调度注册失败永久不执行、导入 O(n²) 合并、校验类型漏洞一批。
- 移动端顶栏品牌与按钮竖排挤压（三版）。
- 点编辑等详情请求完成才打开弹窗、显得点击没反应（Node/freehost）：先用列表数据占位立即打开，详情回来再补全。
- 三份 README 过期/错误内容（存储方式、认证方式、cron 语义、
  API 清单、部署步骤等）。

### 安全

- 能登录面板等价能请求内网地址（metadata/link-local 默认拦截、
  私网默认放行以支持保活场景），公网部署必须设置 `PANEL_PASSWORD`。
- Gist 同步默认明文（含 SSH 私钥与任务密码），
  介意者设置 `GIST_ENCRYPTION_KEY` 加密或统一用密钥认证。
