// index.ts —— web-cron Node 主线入口（Fastify）
// 单进程：HTTP 服务 + 内嵌调度器 + 可选 Playwright Chromium。
// 监听 $HOST:$PORT（PORT 由托管平台注入）；未设 PANEL_PASSWORD 且未显式
// 设 HOST 时默认只绑 127.0.0.1——面板等价远程执行，裸奔公网不可接受。
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { gzipSync } from "node:zlib";
import Fastify from "fastify";
import { computeNextRun } from "./cron.js";
import { validateTask, type TaskFields } from "./validate.js";
import { browserState, detectBrowser, shutdownBrowser } from "./browser.js";
import {
  initStore, read, mutate, stats, getTask, historyFor, makeTask,
  screenshotsDir, removeScreenshots, removeTaskArtifacts, sweepOrphanArtifacts, drainStore,
} from "./store.js";
import { executeTask, startScheduler, stopScheduler, isRunning, runningCount, runningIds, startRunJob, getJob } from "./scheduler.js";
import {
  pushCore, pullCore, scheduleMutationSync, startAutoSync, stopAutoSync,
} from "./gistsync.js";
import { HTML } from "./ui.js";
import type { Task, StoreData } from "./types.js";

const PORT = parseInt(process.env.PORT || "8080", 10);
const PASSWORD = process.env.PANEL_PASSWORD || "";
const HOST = process.env.HOST || (PASSWORD ? "0.0.0.0" : "127.0.0.1");
const TZ = (() => {
  const tz = process.env.APP_TIMEZONE || "Asia/Shanghai";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    console.warn(`[http] APP_TIMEZONE=${tz} 无效，回退 Asia/Shanghai`);
    return "Asia/Shanghai";
  }
})();
const app = Fastify({ logger: false, bodyLimit: 2 * 1024 * 1024 });
// 空 body + Content-Type: application/json 不报错（logout/run 等无 body POST）
app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
  const text = String(body || "").trim();
  if (!text) return done(null, {});
  try { done(null, JSON.parse(text)); }
  catch (e: any) { e.statusCode = 400; done(e, undefined); }
});
app.setErrorHandler((err: any, _req, reply) => {
  const status = Number(err?.statusCode) || 500;
  reply.code(status)
    .header("content-type", "application/json; charset=utf-8")
    .send(JSON.stringify({ error: status >= 500 ? "服务器内部错误" : String(err?.message || err) }));
});

// 兜底：HTTP/2 客户端（浏览器 -> Cloudflare -> cloudflared）的无 body POST 没有
// Content-Length，cloudflared 转发成 HTTP/1.1 时会补 Transfer-Encoding: chunked；
// Fastify 视为「有 body」，而请求无 Content-Type 时以 '' 查 parser 抛
// 415 FST_ERR_CTP_INVALID_MEDIA_TYPE，面板「立即执行/启停/删除」在 Tunnel 后全挂。
// 在 onRequest 阶段（先于 body 解析决策）对「无 Content-Type 且 Content-Length
// 为 0 / 缺失」的请求剥掉 chunked 声明，让 Fastify 按无 body 正常进入 handler。
app.addHook("onRequest", (req, _reply, done) => {
  if (req.headers["content-type"] === undefined) {
    const cl = req.headers["content-length"];
    if (cl === undefined || cl === "0") delete req.headers["transfer-encoding"];
  }
  done();
});

// 备份结构：/api/export 下载用（Gist 上传走 gistsync.pushCore，同一结构）
function exportPayload() {
  return { app: "web-cron-node", version: 1, exported_at: Date.now(), tasks: read().tasks };
}

// ------------------------------------------------------------------ 通用响应 / CORS / 认证

// 面板 HTML 约 57KB、/api/tasks 随任务数增长，旧实现一律明文 + no-store，
// 经 Tunnel / 免费托管的慢链路每次打开和每 15 秒刷新都要全量传输。
// HTML 启动时预压缩一份并带 ETag，未变化时回 304；JSON 超过 1KB 且客户端
// 支持时 gzip（任务列表通常可压到 1/4 以下）。
const HTML_BUF = Buffer.from(HTML, "utf8");
const HTML_GZIP = gzipSync(HTML_BUF, { level: 9 });
const HTML_ETAG = '"' + createHash("sha256").update(HTML_BUF).digest("hex").slice(0, 16) + '"';

function acceptsGzip(req: any): boolean {
  return /\bgzip\b/.test(String(req?.headers?.["accept-encoding"] || ""));
}

function json(reply: any, data: unknown, status = 200) {
  const body = JSON.stringify(data);
  reply.code(status)
    .header("content-type", "application/json; charset=utf-8")
    .header("cache-control", "no-store")
    .header("vary", "accept-encoding");
  if (body.length > 1024 && acceptsGzip(reply.request)) {
    return reply.header("content-encoding", "gzip").send(gzipSync(body));
  }
  return reply.send(body);
}
const fail = (reply: any, msg: string, status = 400) => json(reply, { error: msg }, status);

// ------------------------------------------------------------------ 认证
// 会话 cookie：HMAC-SHA256 签名（密钥由 PANEL_PASSWORD 派生，改密码即全失效），
// HttpOnly + SameSite=Lax，7 天过期；x-forwarded-proto=https 时加 Secure。
// 密码不再进 localStorage。x-auth 头保留兼容脚本调用，恒定时间比较。
// 所有认证失败（登录 + x-auth）统一按 IP 限流：旧实现只限 /api/login，
// 攻击者绕过登录端点对任意 /api/* 无限爆破 x-auth。
const SESSION_COOKIE = "cw_session";
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const authFails = new Map<string, { n: number; until: number }>();

function sessionKey(): Buffer {
  return createHash("sha256").update("web-cron-session:" + PASSWORD).digest();
}
function makeSession(): string {
  const exp = Date.now() + SESSION_TTL_MS;
  const sig = createHmac("sha256", sessionKey()).update(String(exp)).digest("base64url");
  return exp + "." + sig;
}
function validSession(req: any): boolean {
  const cookie = String(req.headers.cookie || "");
  const m = cookie.match(new RegExp("(?:^|;\\s*)" + SESSION_COOKIE + "=([^;]+)"));
  if (!m) return false;
  const [expStr, sig] = decodeURIComponent(m[1]).split(".");
  const exp = Number(expStr);
  if (!exp || exp < Date.now() || !sig) return false;
  const expect = createHmac("sha256", sessionKey()).update(String(exp)).digest("base64url");
  const a = Buffer.from(sig), b = Buffer.from(expect);
  return a.length === b.length && timingSafeEqual(a, b);
}
function passwordMatches(given: unknown): boolean {
  const a = createHash("sha256").update(String(given ?? "")).digest();
  const b = createHash("sha256").update(PASSWORD).digest();
  return timingSafeEqual(a, b);
}
function authRateLimited(ip: string): boolean {
  const rec = authFails.get(ip);
  return Boolean(rec && rec.until > Date.now() && rec.n >= 10);
}
function recordAuthFail(ip: string): void {
  const rec = authFails.get(ip);
  const cur = rec && rec.until > Date.now() ? rec : { n: 0, until: Date.now() + 300000 };
  cur.n += 1;
  if (authFails.size > 1000) {
    // 只清过期条目，不整表清（整表清可被刷重置限流计数）
    const now = Date.now();
    for (const [k, v] of authFails) if (v.until <= now) authFails.delete(k);
  }
  authFails.set(ip, cur);
}
function sessionCookieHeader(req: any, value: string, maxAgeSec: number): string {
  const secure = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https";
  return SESSION_COOKIE + "=" + encodeURIComponent(value) +
    "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + maxAgeSec + (secure ? "; Secure" : "");
}

app.addHook("onRequest", async (req, reply) => {
  reply.header("x-content-type-options", "nosniff");
  reply.header("x-frame-options", "DENY");
  reply.header("referrer-policy", "no-referrer");
  if (req.method === "OPTIONS") { reply.code(204).send(); return; }
  const p = (req.url || "").split("?")[0];
  if (PASSWORD && p.startsWith("/api/") && p !== "/api/login" && p !== "/api/logout") {
    if (validSession(req)) return;
    const ip = req.ip || "unknown";
    if (authRateLimited(ip)) {
      reply.code(429).header("content-type", "application/json; charset=utf-8")
        .send(JSON.stringify({ error: "认证失败次数过多，请 5 分钟后再试" }));
      return;
    }
    if (passwordMatches(req.headers["x-auth"])) return;
    // 只统计「带了错误凭据」的失败；无凭据的未登录探测回 401 不计数，
    // 否则正常打开面板的未登录请求会把自己限流掉。
    if (req.headers["x-auth"] !== undefined) recordAuthFail(ip);
    reply.code(401).header("content-type", "application/json; charset=utf-8")
      .send(JSON.stringify({ error: "unauthorized" }));
  }
});

// --------------------------------------------------------------------------- 页面

app.get("/", async (req, reply) => {
  reply.header("content-type", "text/html; charset=utf-8")
    // no-cache = 可缓存但每次向服务端校验，ETag 命中只回 304 空 body
    .header("cache-control", "no-cache")
    .header("etag", HTML_ETAG)
    .header("vary", "accept-encoding");
  if (req.headers["if-none-match"] === HTML_ETAG) return reply.code(304).send();
  if (acceptsGzip(req)) {
    return reply.header("content-encoding", "gzip").send(HTML_GZIP);
  }
  return reply.send(HTML_BUF);
});

app.post("/api/login", async (req, reply) => {
  const ip = req.ip || "unknown";
  if (!PASSWORD) return json(reply, { ok: true });
  if (authRateLimited(ip)) {
    return fail(reply, "登录失败次数过多，请 5 分钟后再试", 429);
  }
  const d = (req.body || {}) as any;
  if (passwordMatches(d.password)) {
    authFails.delete(ip);
    reply.header("set-cookie", sessionCookieHeader(req, makeSession(), SESSION_TTL_MS / 1000));
    return json(reply, { ok: true });
  }
  recordAuthFail(ip);
  return fail(reply, "密码错误", 401);
});

app.post("/api/logout", async (req, reply) => {
  reply.header("set-cookie", sessionCookieHeader(req, "", 0));
  return json(reply, { ok: true });
});

// --------------------------------------------------------------------------- 任务 API

// 列表只回展示字段：旧实现每 15 秒把完整 task（含 headers/body/ssh_password
// 等凭据）发给浏览器，任一 XSS/扩展即可窃取全部凭据，体积也随字段膨胀。
// 编辑时按 id 单查详情。
const LIST_FIELDS = [
  "id", "name", "group", "url", "method", "mode",
  "ssh_user", "ssh_host", "ssh_port", "ssh_command",
  "schedule_type", "interval_minutes", "cron_expr", "jitter_minutes",
  "retries", "enabled", "next_run_at", "last_run_at", "last_ok",
  "last_status_code", "last_duration_ms", "last_error", "last_challenge",
  "sort_order",
] as const;

app.get("/api/tasks", async (_req, reply) => {
  const d = read();
  const bs = browserState();
  const list = [...d.tasks].sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0) || a.id - b.id);
  return json(reply, {
    tasks: list.map((t) => {
      const o: Record<string, unknown> = { running: isRunning(t.id) ? 1 : 0 };
      for (const k of LIST_FIELDS) o[k] = t[k];
      return o;
    }),
    stats: stats(),
    auth_required: Boolean(PASSWORD),
    timezone: TZ,
    browser_available: bs.capable,
    browser_running: bs.running,
    browser_reason: bs.reason,
  });
});

app.get("/api/tasks/:id", async (req, reply) => {
  const t = getTask(Number((req.params as any).id));
  if (!t) return fail(reply, "任务不存在", 404);
  return json(reply, { task: t });
});

app.post("/api/tasks", async (req, reply) => {
  let f: TaskFields;
  try { f = validateTask(req.body); } catch (e: any) { return fail(reply, e.message); }
  const now = Date.now();
  const t = await mutate((d: StoreData) => {
    if (d.tasks.length >= 1000) return null; // 上限在写锁内检查，并发创建不越界
    d.seqTask += 1;
    const task = makeTask(d.seqTask, f, now);
    // 新任务排在列表末尾
    task.sort_order = d.tasks.reduce((m, x) => Math.max(m, x.sort_order || 0), 0) + 1;
    d.tasks.push(task);
    return task;
  });
  if (!t) return fail(reply, "任务数量已达上限（1000）");
  scheduleMutationSync();
  return json(reply, { ok: true, id: t.id, next_run_at: t.next_run_at });
});

// 拖拽排序持久化：ids 必须恰好是全部任务 id 的一个排列，按数组顺序写入 sort_order
app.post("/api/tasks/reorder", async (req, reply) => {
  const ids: unknown = (req.body as any)?.ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 1000 ||
      ids.some((x) => !Number.isInteger(x))) {
    return fail(reply, "ids 必须是非空的任务 id 数组（最多 1000）");
  }
  const r = await mutate((d) => {
    const want = ids as number[];
    const byId = new Map(d.tasks.map((t) => [t.id, t]));
    if (want.length !== byId.size || new Set(want).size !== want.length ||
        want.some((id) => !byId.has(id))) {
      return null;
    }
    // 排序不触碰 updated_at：它参与执行完成写回的并发守卫语义
    want.forEach((id, i) => { byId.get(id)!.sort_order = i + 1; });
    return true;
  });
  if (r === null) return fail(reply, "ids 必须恰好包含全部任务 id");
  scheduleMutationSync();
  return json(reply, { ok: true });
});

// 批量改任务分组：分组管理面板的重命名 / 删除都落到这里（group 传 "" 即摘除分组）。
// 分组不参与调度计算，改完无需重排 next_run_at。
app.post("/api/tasks/batch-group", async (req, reply) => {
  const d = (req.body || {}) as any;
  const ids: unknown = d.ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 1000 ||
      ids.some((x) => !Number.isInteger(x))) {
    return fail(reply, "ids 必须是非空的任务 id 数组（最多 1000）");
  }
  const group = String(d.group ?? "").trim().slice(0, 50);
  let updated = 0;
  const idSet = new Set(ids as number[]);
  await mutate((db: StoreData) => {
    for (const t of db.tasks) {
      if (idSet.has(t.id)) { t.group = group; updated++; }
    }
  });
  scheduleMutationSync();
  return json(reply, { ok: true, updated });
});

app.put("/api/tasks/:id", async (req, reply) => {
  const id = Number((req.params as any).id);
  let f: TaskFields;
  try { f = validateTask(req.body); } catch (e: any) { return fail(reply, e.message); }
  const now = Date.now();
  const r = await mutate((d) => {
    const t = d.tasks.find((x) => x.id === id);
    if (!t) return null;
    Object.assign(t, f, { updated_at: now });
    t.next_run_at = t.enabled ? computeNextRun(t, now, TZ) : null;
    return { next_run_at: t.next_run_at };
  });
  if (!r) return fail(reply, "任务不存在", 404);
  scheduleMutationSync();
  return json(reply, { ok: true, next_run_at: r.next_run_at });
});

app.delete("/api/tasks/:id", async (req, reply) => {
  const id = Number((req.params as any).id);
  // 截图名与删除在同一 mutate 内收集：旧实现锁外收集，执行完成恰在
  // 收集后插入 history 时截图名漏收，文件成孤儿。
  const shotNames = await mutate((d) => {
    const i = d.tasks.findIndex((x) => x.id === id);
    if (i < 0) return null;
    const shots = d.history.filter((h) => h.task_id === id && h.screenshot).map((h) => h.screenshot);
    d.tasks.splice(i, 1);
    d.history = d.history.filter((h) => h.task_id !== id);
    return shots;
  });
  if (shotNames === null) return fail(reply, "任务不存在", 404);
  await removeTaskArtifacts(id, shotNames);
  scheduleMutationSync();
  return json(reply, { ok: true });
});

app.post("/api/tasks/:id/toggle", async (req, reply) => {
  const id = Number((req.params as any).id);
  const r = await mutate((d) => {
    const t = d.tasks.find((x) => x.id === id);
    if (!t) return null;
    t.enabled = t.enabled ? 0 : 1;
    t.next_run_at = t.enabled ? computeNextRun(t, Date.now(), TZ) : null;
    return { enabled: t.enabled, next_run_at: t.next_run_at };
  });
  if (!r) return fail(reply, "任务不存在", 404);
  scheduleMutationSync();
  return json(reply, { ok: true, ...r });
});

// 手动执行默认异步：立即返回 202 + job_id，后台执行，GET /api/jobs/:id 轮询。
// 兼容旧同步调用：body {sync:true} 或 ?sync=1 时同步返回 {result}。
app.post("/api/tasks/:id/run", async (req, reply) => {
  const id = Number((req.params as any).id);
  if (!getTask(id)) return fail(reply, "任务不存在", 404);
  const q = new URL(req.url, "http://x").searchParams;
  const sync = q.get("sync") === "1" || (req.body as any)?.sync === true;
  if (!sync) {
    try {
      const job = startRunJob(id);
      return json(reply, { job_id: job.job_id, task_id: id, status: job.status }, 202);
    } catch (e: any) {
      return fail(reply, String(e?.message || e), Number(e?.statusCode) || 503);
    }
  }
  if (isRunning(id)) return fail(reply, "任务正在执行中，请稍后再试", 409);
  let res;
  try { res = await executeTask(id); }
  catch (e: any) { return fail(reply, String(e?.message || e), 503); }
  if (!res) {
    // 检查后被删返回 404，与正在执行 409 区分
    return getTask(id)
      ? fail(reply, "任务正在执行中，请稍后再试", 409)
      : fail(reply, "任务不存在", 404);
  }
  return json(reply, { result: res });
});

app.get("/api/jobs/:job_id", async (req, reply) => {
  const job = getJob(String((req.params as any).job_id || ""));
  if (!job) return fail(reply, "job 不存在或已过期", 404);
  return json(reply, {
    job_id: job.job_id, task_id: job.task_id, status: job.status,
    created_at: job.created_at, finished_at: job.finished_at,
    result: job.result, error: job.error,
  });
});

app.get("/api/tasks/:id/history", async (req, reply) => {
  const id = Number((req.params as any).id);
  if (!getTask(id)) return fail(reply, "任务不存在", 404);
  const q = new URL(req.url, "http://x").searchParams;
  const limit = Math.min(200, Math.max(1, parseInt(q.get("limit") || "50", 10) || 50));
  return json(reply, { history: historyFor(id, limit), timezone: TZ });
});

// 清空某任务的全部执行日志：历史记录 + 截图文件一并删，
// 任务的「上次执行」状态同步重置，避免日志已空但列表还挂着旧结果。
app.delete("/api/tasks/:id/history", async (req, reply) => {
  const id = Number((req.params as any).id);
  if (!getTask(id)) return fail(reply, "任务不存在", 404);
  let shotNames: string[] = [];
  const cleared = await mutate((d) => {
    shotNames = d.history.filter((h) => h.task_id === id && h.screenshot).map((h) => h.screenshot);
    const before = d.history.length;
    d.history = d.history.filter((h) => h.task_id !== id);
    const t = d.tasks.find((x) => x.id === id);
    if (t) {
      t.last_run_at = null;
      t.last_ok = null;
      t.last_status_code = null;
      t.last_duration_ms = null;
      t.last_error = "";
      t.last_mode = null;
      t.last_final_url = "";
      t.last_page_title = "";
      t.last_challenge = 0;
      t.success_count = 0;
      t.fail_count = 0;
    }
    return before - d.history.length;
  });
  await removeScreenshots(shotNames);
  return json(reply, { ok: true, cleared });
});

// --------------------------------------------------------------------------- SSH 密钥
// 私钥经 Gist 在多部署间同步（gistsync.ts），导出备份仍不含密钥；
// 列表只回名称与元信息，不回私钥内容。

app.get("/api/sshkeys", async (_req, reply) => {
  const keys = [...read().sshKeys].sort((a, b) => a.id - b.id);
  return json(reply, {
    keys: keys.map((k) => ({
      id: k.id, name: k.name, created_at: k.created_at,
      has_passphrase: Boolean(k.passphrase),
    })),
    timezone: TZ,
  });
});

app.post("/api/sshkeys", async (req, reply) => {
  const d = (req.body || {}) as any;
  const name = String(d.name || "").trim();
  const private_key = String(d.private_key || "").replace(/\r\n/g, "\n");
  const passphrase = String(d.passphrase || "");
  if (!name) return fail(reply, "密钥名称不能为空");
  if (name.length > 100) return fail(reply, "密钥名称过长（最多 100 字）");
  if (private_key.length > 65536) return fail(reply, "私钥过长（最多 64KB）");
  if (passphrase.length > 256) return fail(reply, "私钥口令过长（最多 256 字）");
  if (!private_key.includes("PRIVATE KEY")) {
    return fail(reply, "私钥内容无效（应包含 -----BEGIN ... PRIVATE KEY-----）");
  }
  const key = await mutate((db: StoreData) => {
    if (db.sshKeys.length >= 50) return "full" as const;
    if (db.sshKeys.some((k) => k.name === name)) return null;
    db.seqKey += 1;
    const k = { id: db.seqKey, name, private_key, passphrase, created_at: Date.now() };
    db.sshKeys.push(k);
    return k;
  });
  if (key === "full") return fail(reply, "密钥数量已达上限（50）");
  if (!key) return fail(reply, "同名密钥已存在", 409);
  scheduleMutationSync();
  return json(reply, { ok: true, id: key.id });
});

app.delete("/api/sshkeys/:id", async (req, reply) => {
  const id = Number((req.params as any).id);
  const ok = await mutate((db) => {
    const i = db.sshKeys.findIndex((k) => k.id === id);
    if (i < 0) return false;
    db.sshKeys.splice(i, 1);
    return true;
  });
  if (!ok) return fail(reply, "密钥不存在", 404);
  scheduleMutationSync();
  return json(reply, { ok: true });
});

// SSH 主机指纹（TOFU 本机信任锚，不随 Gist 同步）：列表与重置。
// 服务器合法更换后重置，下次连接重新记录新指纹。
app.get("/api/ssh-hostkeys", async (_req, reply) => {
  return json(reply, { hostkeys: read().sshHostKeys, timezone: TZ });
});

app.delete("/api/ssh-hostkeys/:hostport", async (req, reply) => {
  const hostport = decodeURIComponent(String((req.params as any).hostport || ""));
  const ok = await mutate((db) => {
    const i = db.sshHostKeys.findIndex((k) => k.hostport === hostport);
    if (i < 0) return false;
    db.sshHostKeys.splice(i, 1);
    return true;
  });
  if (!ok) return fail(reply, "该主机指纹不存在", 404);
  return json(reply, { ok: true });
});

app.get("/api/export", async (_req, reply) => {
  return json(reply, exportPayload());
});

// --------------------------------------------------------------------------- Gist 同步
// 手动端点 + 配置存取；自动同步的决策逻辑在 gistsync.ts（三方对比：本地 / Gist / 基线）。
// 上传 / 下载的都只是任务配置（与导出备份同一结构），执行历史永远不参与同步。

app.get("/api/gist", async (_req, reply) => {
  const g = read().gist;
  return json(reply, {
    // Token 不回明文：前端只需知道是否已设置；保存时留空表示不修改
    token: "", token_set: Boolean(g.token),
    token_hint: g.token ? "已设置（…" + g.token.slice(-4) + "），留空不修改" : "",
    gist_id: g.gist_id,
    auto: g.auto, interval_min: g.interval_min,
    synced_at: g.synced_at, last_result: g.last_result,
  });
});

app.put("/api/gist", async (req, reply) => {
  const d = (req.body || {}) as any;
  await mutate((st) => {
    const newToken = String(d.token ?? "").trim();
    if (newToken) st.gist.token = newToken; // 留空 = 不修改已保存的 Token
    const newGistId = String(d.gist_id ?? st.gist.gist_id).trim();
    if (newGistId !== st.gist.gist_id) st.gist.baseline_hash = ""; // 换 Gist 重置基线（锁内读旧值）
    st.gist.gist_id = newGistId;
    if (d.auto !== undefined) st.gist.auto = d.auto ? 1 : 0;
    if (d.interval_min !== undefined) {
      st.gist.interval_min = Math.min(1440, Math.max(1, parseInt(d.interval_min, 10) || 5));
    }
  });
  return json(reply, { ok: true });
});

app.post("/api/gist/push", async (_req, reply) => {
  try {
    const r = await pushCore(Date.now(), "手动上传");
    return json(reply, { ok: true, created: r.action === "created", gist_id: r.gist_id, html_url: r.html_url || "" });
  } catch (e: any) {
    return fail(reply, String(e?.message || e), 502);
  }
});

// 下载：用 Gist 备份覆盖本地任务。本地执行历史保留，新任务用全新 id（续号），不与旧日志混淆
app.post("/api/gist/pull", async (_req, reply) => {
  try {
    const r = await pullCore(Date.now(), "手动下载恢复");
    return json(reply, { ok: true, imported: r.imported ?? 0, skipped: r.skipped ?? 0 });
  } catch (e: any) {
    return fail(reply, String(e?.message || e), 502);
  }
});

app.post("/api/import", { bodyLimit: 10 * 1024 * 1024 }, async (req, reply) => {
  let d: any = req.body;
  if (typeof d === "string") { try { d = JSON.parse(d); } catch { return fail(reply, "导入内容不是合法 JSON"); } }
  const tasks = Array.isArray(d?.tasks) ? d.tasks : [];
  if (!tasks.length) return fail(reply, "导入文件中没有任务数据");
  if (tasks.length > 1000) return fail(reply, "导入任务过多（最多 1000 个）");
  const now = Date.now();
  let imported = 0, skipped = 0;
  await mutate((store) => {
    let nextSort = store.tasks.reduce((m, x) => Math.max(m, x.sort_order || 0), 0);
    // 按名称+URL 去重：同一备份重复导入不再翻倍、双份调度
    const seen = new Set(store.tasks.map((t) => t.name + "\n" + t.url));
    for (const raw of tasks) {
      if (store.tasks.length >= 1000) { skipped++; continue; } // 导入后总数不超上限
      let f: TaskFields;
      try { f = validateTask(raw); } catch { skipped++; continue; }
      const key = f.name + "\n" + f.url;
      if (seen.has(key)) { skipped++; continue; }
      seen.add(key);
      store.seqTask += 1;
      const t = makeTask(store.seqTask, f, now);
      t.enabled = raw.enabled === 0 ? 0 : 1;
      if (!t.enabled) t.next_run_at = null;
      t.sort_order = ++nextSort;
      store.tasks.push(t);
      imported++;
    }
  });
  scheduleMutationSync();
  return json(reply, { ok: true, imported, skipped });
});

// 截图只读接口：文件名严格白名单，防目录穿越
app.get("/api/screenshot", async (req, reply) => {
  const name = new URL(req.url, "http://x").searchParams.get("name") || "";
  if (!/^task_\d+_\d+\.png$/.test(name)) return fail(reply, "非法文件名", 400);
  try {
    const buf = await fs.readFile(path.join(screenshotsDir(), name));
    return reply.header("content-type", "image/png").header("cache-control", "no-store").send(buf);
  } catch {
    return fail(reply, "截图不存在", 404);
  }
});

// --------------------------------------------------------------------------- 启动 / 关闭

async function main() {
  initStore();
  // 启动清扫历史遗留的孤儿截图/profile（不阻塞启动），之后每 6 小时
  // 定期清扫+配额回收（截图/profile 总量上限见 store.ts）
  sweepOrphanArtifacts(runningIds()).catch(() => undefined);
  setInterval(() => {
    sweepOrphanArtifacts(runningIds()).catch(() => undefined);
  }, 6 * 3600000).unref?.();
  await app.listen({ port: PORT, host: HOST });
  console.log(`[http] web-cron 已启动 http://${HOST}:${PORT} · 时区 ${TZ}`);
  if (!PASSWORD) {
    console.warn(HOST === "127.0.0.1"
      ? "[http] ⚠️ 未设置 PANEL_PASSWORD，仅绑定 127.0.0.1；公网访问请设置密码"
      : "[http] ⚠️⚠️ 未设置 PANEL_PASSWORD 且绑定 " + HOST + "，管理面板对公网裸露（等价远程执行），请立即设置密码");
  }
  startScheduler();
  startAutoSync();
  // 浏览器探测放到后台，不阻塞 Web 服务；失败即自动降级为纯 HTTP
  detectBrowser().catch((e) => console.error("[browser] 探测异常: " + String(e)));
}

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  stopScheduler();
  stopAutoSync();
  await app.close().catch(() => undefined);
  // 等在途执行与写队列排空（最多 10 秒），避免已确认修改/执行记录丢在半路
  const deadline = Date.now() + 10000;
  while (runningCount() > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
  }
  await Promise.race([
    drainStore(),
    new Promise((r) => setTimeout(r, Math.max(0, deadline - Date.now()))),
  ]).catch(() => undefined);
  await shutdownBrowser().catch(() => undefined);
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

main().catch((e) => {
  console.error("[fatal] " + String(e?.stack || e));
  process.exit(1);
});
