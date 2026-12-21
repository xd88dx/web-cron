// index.js —— web-cron Cloudflare Worker 入口
// 架构：Cron Trigger 每分钟唤醒 -> 查 next_run_at 到期任务 -> 执行并计算下次时间
// 存储：D1；认证：PANEL_PASSWORD（secret）登录签发 HMAC 会话 cookie，
// API 亦接受 X-Auth 头（脚本调用）。未设 PANEL_PASSWORD 时 fail-closed（503）。
import { computeNextRun, validateCron, fmtTs } from "./cron.js";
import { browserHeaders } from "./headers.js";
import { HTML } from "./ui.js";

const HISTORY_KEEP = 200;

// 旧库平滑迁移：settings.schema_version 与代码版本一致时只做一条 SELECT 即返回
// （Cron 每分钟唤醒多为新 isolate，旧实现每冷启动打 10 条 DDL 且未授权请求也能触发）。
// 版本不符（全新库 / 旧库）才跑建表 + 补列，完成后写入版本号。
const SCHEMA_VERSION = "3";
let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) {
    const ignoreDup = (p) => p.catch((e) => {
      // 只忽略「列已存在」，真错误向上抛且不缓存，下次请求重试
      if (!/duplicate column|already exists/i.test(String(e && e.message || e))) throw e;
    });
    schemaReady = (async () => {
      try {
        const r = await env.DB.prepare(
          "SELECT value FROM settings WHERE key='schema_version'").first();
        if (r && String(r.value) === SCHEMA_VERSION) return;
      } catch (_) { /* settings 表尚不存在，走建表流程 */ }
      // 全新 D1 没跑 schema.sql 也能自建表
      await env.DB.batch([
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS tasks (
          id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
          "group" TEXT NOT NULL DEFAULT '', url TEXT NOT NULL,
          method TEXT NOT NULL DEFAULT 'GET', headers TEXT NOT NULL DEFAULT '',
          body TEXT NOT NULL DEFAULT '', schedule_type TEXT NOT NULL DEFAULT 'interval',
          interval_minutes INTEGER, cron_expr TEXT,
          jitter_minutes INTEGER NOT NULL DEFAULT 0,
          timeout_seconds INTEGER NOT NULL DEFAULT 30,
          retries INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER, updated_at INTEGER, next_run_at INTEGER,
          last_run_at INTEGER, last_ok INTEGER, last_status_code INTEGER,
          last_duration_ms INTEGER, last_error TEXT,
          success_count INTEGER NOT NULL DEFAULT 0,
          fail_count INTEGER NOT NULL DEFAULT 0,
          sort_order INTEGER NOT NULL DEFAULT 0, running_until INTEGER)`),
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS history (
          id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL,
          task_name TEXT, run_at INTEGER, ok INTEGER, status_code INTEGER,
          duration_ms INTEGER, error TEXT, snippet TEXT)`),
        env.DB.prepare("CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL)"),
        // 异步手动执行 job：POST run 返回 job_id 后台执行，面板轮询此表取结果
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS jobs (
          id TEXT PRIMARY KEY, task_id INTEGER NOT NULL, status TEXT NOT NULL,
          result_json TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`),
        env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs(created_at)"),
        // 登录/x-auth 失败限流（跨 isolate 共享，替代旧 isolate 内 Map）
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS login_fails (
          ip TEXT PRIMARY KEY, n INTEGER NOT NULL, until INTEGER NOT NULL)`),
        env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_tasks_due ON tasks(enabled, next_run_at)"),
        env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_history_task ON history(task_id, id DESC)"),
        // 24h 统计 COUNT+SUM(ok) 走覆盖索引 (run_at, ok)，不再逐行回表
        env.DB.prepare("DROP INDEX IF EXISTS idx_history_time"),
        env.DB.prepare("CREATE INDEX idx_history_time ON history(run_at, ok)"),
      ]);
      await Promise.all([
        ignoreDup(env.DB.prepare("ALTER TABLE tasks ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0").run()),
        ignoreDup(env.DB.prepare("ALTER TABLE tasks ADD COLUMN jitter_minutes INTEGER NOT NULL DEFAULT 0").run()),
        ignoreDup(env.DB.prepare(`ALTER TABLE tasks ADD COLUMN "group" TEXT NOT NULL DEFAULT ''`).run()),
        ignoreDup(env.DB.prepare("ALTER TABLE tasks ADD COLUMN running_until INTEGER").run()),
      ]);
      await env.DB.prepare(
        "INSERT INTO settings(key,value) VALUES('schema_version',?) " +
        "ON CONFLICT(key) DO UPDATE SET value=excluded.value"
      ).bind(SCHEMA_VERSION).run();
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

// 面板 HTML 的 ETag（首次计算后缓存），配合 no-cache 让浏览器校验命中时只回 304
let _htmlEtag = null;
async function htmlEtag() {
  if (!_htmlEtag) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(HTML));
    _htmlEtag = '"' + [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16) + '"';
  }
  return _htmlEtag;
}

function json(data, status = 200, extraHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...(extraHeaders || {}),
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      // 面板与 API 同源，不需要 CORS；ACAO:* 会让任意网站跨源调用
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
    },
  });
}
const fail = (msg, status = 400) => json({ error: msg }, status);

// 恒定时间字符串比较（长度不同也走完全程，避免时序侧信道）
function timingSafeEqualStr(a, b) {
  const ea = new TextEncoder().encode(String(a));
  const eb = new TextEncoder().encode(String(b));
  let diff = ea.length ^ eb.length;
  const len = Math.max(ea.length, eb.length);
  for (let i = 0; i < len; i++) diff |= (ea[i % ea.length] || 0) ^ (eb[i % eb.length] || 0);
  return diff === 0 && ea.length === eb.length;
}

// 会话 cookie：<expMs>.<base64url(HMAC-SHA256(PANEL_PASSWORD, expMs))>，7 天过期。
// 密码本身不再进浏览器存储；改 PANEL_PASSWORD 即全员失效。
const SESSION_COOKIE = "wc_session";
const SESSION_TTL_MS = 7 * 86400000;

async function sessionSign(env, exp) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(env.PANEL_PASSWORD),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(String(exp)));
  return btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function makeSessionCookie(env) {
  const exp = Date.now() + SESSION_TTL_MS;
  const value = exp + "." + await sessionSign(env, exp);
  return SESSION_COOKIE + "=" + value +
    "; Path=/; Max-Age=" + Math.floor(SESSION_TTL_MS / 1000) +
    "; HttpOnly; Secure; SameSite=Lax";
}

async function validSession(req, env) {
  const cookie = req.headers.get("cookie") || "";
  const m = cookie.match(new RegExp("(?:^|;\\s*)" + SESSION_COOKIE + "=([^;]+)"));
  if (!m) return false;
  const dot = m[1].indexOf(".");
  if (dot <= 0) return false;
  const exp = Number(m[1].slice(0, dot));
  if (!Number.isFinite(exp) || exp <= Date.now()) return false;
  return timingSafeEqualStr(m[1].slice(dot + 1), await sessionSign(env, exp));
}

// 未设 PANEL_PASSWORD 一律 503（fail-closed）：旧实现默认全 API 裸奔，
// 漏设 secret 等于把开放代理 + 全部任务凭据交给全网。
function passwordMissing(env) {
  return !env.PANEL_PASSWORD
    ? fail("未设置 PANEL_PASSWORD，面板已锁定。请先执行 wrangler secret put PANEL_PASSWORD 设置访问密码", 503)
    : null;
}

// 登录与 X-Auth 失败统一限流，计数存 D1 跨 isolate 共享（旧实现 isolate 内 Map，
// 多 isolate 分散计数形同虚设）。每请求至多一次 D1 写；过期行在 job 清理时顺带删。
const AUTH_FAIL_LIMIT = 10;
const AUTH_FAIL_WINDOW_MS = 300000;

function clientIp(req) {
  return req.headers.get("cf-connecting-ip") || "unknown";
}

async function authFailRec(env, ip) {
  const r = await env.DB.prepare("SELECT n, until FROM login_fails WHERE ip=?").bind(ip).first();
  if (!r || Number(r.until) <= Date.now()) return null;
  return { n: Number(r.n) || 0, until: Number(r.until) };
}

async function recordAuthFail(env, ip) {
  const now = Date.now();
  // 单语句 upsert：窗口已过期则重置计数与窗口，否则累加
  await env.DB.prepare(
    "INSERT INTO login_fails(ip,n,until) VALUES(?,1,?) " +
    "ON CONFLICT(ip) DO UPDATE SET " +
    "n=CASE WHEN until<=? THEN 1 ELSE n+1 END, " +
    "until=CASE WHEN until<=? THEN ? ELSE until END"
  ).bind(ip, now + AUTH_FAIL_WINDOW_MS, now, now, now + AUTH_FAIL_WINDOW_MS).run();
}

async function clearAuthFails(env, ip) {
  await env.DB.prepare("DELETE FROM login_fails WHERE ip=?").bind(ip).run();
}

async function authError(req, env) {
  const xauth = req.headers.get("X-Auth");
  if (xauth !== null) {
    const ip = clientIp(req);
    const rec = await authFailRec(env, ip);
    if (rec && rec.n >= AUTH_FAIL_LIMIT) {
      return fail("认证失败次数过多，请 5 分钟后再试", 429);
    }
    if (timingSafeEqualStr(xauth, env.PANEL_PASSWORD)) {
      if (rec) await clearAuthFails(env, ip);
      return null;
    }
    await recordAuthFail(env, ip);
    return json({ error: "unauthorized" }, 401);
  }
  if (await validSession(req, env)) return null;
  return json({ error: "unauthorized" }, 401);
}

function tz(env) {
  return env.APP_TIMEZONE || "UTC";
}

// ------------------------------------------------------------------ 校验 / 请求头

// SSRF 目标拦截：默认拦云 metadata / link-local；BLOCK_PRIVATE_TARGETS=1 时
// 额外拦私网/loopback 字面地址。Worker 无法做 DNS 解析校验，域名解析到私网
// （DNS rebinding）不在拦截范围——fetch 跟随重定向到内网同样拦不住，
// 这是平台边界，公网部署务必设 PANEL_PASSWORD 并只给可信用户。
function targetBlockReason(url, env) {
  if (env && String(env.ALLOW_PRIVATE_TARGETS || "") === "1") return null;
  let host;
  try { host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, ""); }
  catch (_) { return null; }
  const v4 = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  const oct = v4 ? v4.slice(1).map(Number) : null;
  const isMetadata =
    host === "metadata.google.internal" || host === "metadata" ||
    host === "fd00:ec2::254" ||
    (oct && ((oct[0] === 169 && oct[1] === 254) || // link-local 含 169.254.169.254
             (oct[0] === 100 && oct[1] === 100 && oct[2] === 100 && oct[3] === 200))) ||
    /^fe[89ab][0-9a-f]:/.test(host); // fe80::/10 link-local
  if (isMetadata) return "目标地址被拦截（云 metadata / link-local）";
  if (!env || String(env.BLOCK_PRIVATE_TARGETS || "") !== "1") return null;
  const isPrivate =
    host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") ||
    host === "::1" || host === "::" || /^f[cd][0-9a-f]{2}:/.test(host) || // fc00::/7
    (oct && (oct[0] === 127 || oct[0] === 10 || oct[0] === 0 ||
             (oct[0] === 172 && oct[1] >= 16 && oct[1] <= 31) ||
             (oct[0] === 192 && oct[1] === 168)));
  return isPrivate ? "目标地址被拦截（私网/loopback，BLOCK_PRIVATE_TARGETS=1）" : null;
}

function validate(data, env) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("请求内容无效");
  }
  // 字符串字段传对象/数组直接报错，不再 String() 成 "[object Object]" 入库
  const str = (v, field) => {
    if (v == null) return "";
    if (typeof v !== "string") throw new Error(field + " 必须是字符串");
    return v;
  };
  const name = str(data.name, "name").trim();
  const url = str(data.url, "url").trim();
  if (!name) throw new Error("名称不能为空");
  if (name.length > 200) throw new Error("名称过长（最多 200 字）");
  if (url.length > 2048 || !/^https?:\/\//i.test(url)) {
    throw new Error("URL 必须以 http:// 或 https:// 开头");
  }
  try {
    if (!new URL(url).hostname) throw new Error("bad host");
  } catch (_) { throw new Error("URL 缺少有效主机名"); }
  const blocked = targetBlockReason(url, env);
  if (blocked) throw new Error(blocked);
  const headers = str(data.headers, "headers");
  const bodyText = str(data.body, "body");
  const group = str(data.group, "group").trim().slice(0, 50);
  if (headers.length > 8192) throw new Error("请求头过长（最多 8192 字）");
  if (bodyText.length > 65536) throw new Error("请求体过长（最多 65536 字）");
  parseHeaders(headers); // 保存时即校验，非法 JSON 头不再静默丢弃凭据
  const st = data.schedule_type === "cron" ? "cron" : "interval";
  let interval_minutes = null, cron_expr = null;
  if (st === "cron") {
    cron_expr = str(data.cron_expr, "cron_expr").trim();
    validateCron(cron_expr);
  } else {
    interval_minutes = parseInt(data.interval_minutes, 10);
    if (!Number.isFinite(interval_minutes) || interval_minutes < 1 || interval_minutes > 525600) {
      throw new Error("间隔须在 1~525600 分钟之间");
    }
  }
  const method = (str(data.method, "method") || "GET").toUpperCase();
  if (!["GET", "POST", "PUT", "DELETE", "HEAD", "PATCH"].includes(method)) {
    throw new Error("不支持的请求方法");
  }
  const timeout_seconds = Math.min(120, Math.max(1, parseInt(data.timeout_seconds, 10) || 30));
  const retries = Math.min(5, Math.max(0, parseInt(data.retries, 10) || 0));
  const jitter_minutes = Math.min(1440, Math.max(0, parseInt(data.jitter_minutes, 10) || 0));
  return {
    name, group, url, method, headers, body: bodyText,
    schedule_type: st, interval_minutes, cron_expr, jitter_minutes, timeout_seconds, retries,
  };
}

function parseHeaders(text) {
  const s = String(text || "").trim();
  if (!s) return {};
  if (s.charAt(0) === "{") {
    let o;
    try { o = JSON.parse(s); } catch (_) { throw new Error("请求头 JSON 解析失败"); }
    if (!o || typeof o !== "object" || Array.isArray(o)) {
      throw new Error("请求头 JSON 必须是对象");
    }
    const out = {};
    for (const k of Object.keys(o)) {
      if (o[k] !== null && typeof o[k] === "object") {
        throw new Error("请求头 " + k + " 的值必须是字符串");
      }
      out[k] = String(o[k] == null ? "" : o[k]);
    }
    return out;
  }
  const out = {};
  for (const line of s.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

// ------------------------------------------------------------------ Gist 同步
// 上传 / 下载的都只是任务配置（与导出备份同一结构），执行历史永远不参与同步。
// 配置（Token / Gist ID / 自动同步基线等）存在 D1 的 settings 表（key=gist 的 JSON）。
// 自动同步是三方对比（本地指纹 / Gist 指纹 / 基线）：本地变了→推，Gist 变了→拉，
// 两边都变→跳过并告警——防止轮换场景下刚唤醒的机器把过时配置推上去覆盖新修改。

const GIST_API = "https://api.github.com/gists";
const GIST_FILE = "web-cron.json";

// Gist 配置按字段分行存 settings（gist_token / gist_id / ...），保存时只写
// 相对快照变化的字段：旧实现整 JSON 读-改-写，同步与面板改配置并发时
// 后写者用旧快照覆盖 baseline/token。旧版 key=gist 的整 JSON 仍可读（迁移兜底）。
const GIST_FIELDS = ["token", "gist_id", "auto", "interval_min",
                     "baseline_hash", "synced_at", "last_result", "last_check_at"];

async function gistConfig(env) {
  const r = await env.DB.prepare(
    "SELECT key, value FROM settings WHERE key='gist' OR key LIKE 'gist\_%' ESCAPE '\\'"
  ).all();
  const kv = {};
  for (const row of r.results || []) kv[row.key] = row.value;
  let legacy = {};
  try { legacy = JSON.parse(kv.gist || "{}") || {}; } catch (_) {}
  const get = (f) => (kv["gist_" + f] !== undefined ? kv["gist_" + f] : legacy[f]);
  return {
    token: String(get("token") || ""),
    gist_id: String(get("gist_id") || ""),
    auto: Number(get("auto")) ? 1 : 0,
    interval_min: Math.min(1440, Math.max(1, parseInt(get("interval_min"), 10) || 5)),
    baseline_hash: String(get("baseline_hash") || ""),
    synced_at: Number(get("synced_at")) || null,
    last_result: String(get("last_result") || ""),
    last_check_at: Number(get("last_check_at")) || 0,
  };
}

// 只写相对 prev 快照变化的字段；prev 缺省时全写（首次迁移）
async function saveGistConfig(env, cfg, prev) {
  const stmts = [];
  for (const f of GIST_FIELDS) {
    const v = cfg[f] == null ? "" : String(cfg[f]);
    if (prev && String(prev[f] == null ? "" : prev[f]) === v) continue;
    stmts.push(env.DB.prepare(
      "INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
    ).bind("gist_" + f, v));
  }
  if (stmts.length) await env.DB.batch(stmts);
}

// ------------------------------------------------------------------ 同步锁
// 跨 isolate 互斥：settings.sync_lock = "<过期ms>:<owner>"，条件 UPSERT 原子抢占
// （仅当现有租约已过期才覆盖）。手动 push/pull、配置保存、autoSync 共用；
// 抢不到时手动操作回 409、autoSync 静默跳过。租约 120s 覆盖 Gist 请求超时上限。
const SYNC_LOCK_TTL_MS = 120000;

async function acquireSyncLock(env) {
  const now = Date.now();
  const token = (now + SYNC_LOCK_TTL_MS) + ":" + crypto.randomUUID();
  const r = await env.DB.prepare(
    "INSERT INTO settings(key,value) VALUES('sync_lock',?) " +
    "ON CONFLICT(key) DO UPDATE SET value=excluded.value " +
    "WHERE CAST(substr(settings.value,1,instr(settings.value,':')-1) AS INTEGER) < ?"
  ).bind(token, now).run();
  return r?.meta?.changes === 1 ? token : null;
}

async function releaseSyncLock(env, token) {
  await env.DB.prepare("DELETE FROM settings WHERE key='sync_lock' AND value=?")
    .bind(token).run().catch(() => {});
}

// 抢锁失败抛带 status=409 的错误；fn 抛错也释放
async function withSyncLock(env, fn) {
  const token = await acquireSyncLock(env);
  if (!token) {
    const e = new Error("同步进行中，请稍后再试");
    e.status = 409;
    throw e;
  }
  try { return await fn(); } finally { await releaseSyncLock(env, token); }
}

// Gist API 单文件 content 超约 1MB 会截断并带 truncated + raw_url，必须拉全文；
// 全文流式限量读 8MB，超限报错（防任意大文件打爆 isolate 内存）
const GIST_CONTENT_MAX = 8 * 1024 * 1024;
async function gistFileContent(j, token) {
  const f = j && j.files && j.files[GIST_FILE];
  if (!f) return "";
  if (f.truncated && f.raw_url) {
    const r = await fetch(f.raw_url, {
      headers: gistHeaders(token), signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) throw new Error("读取 Gist 全文失败: HTTP " + r.status);
    if (!r.body) return "";
    const reader = r.body.getReader();
    const decoder = new TextDecoder();
    let text = "", total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > GIST_CONTENT_MAX) {
        await reader.cancel().catch(() => {});
        throw new Error("Gist 备份文件过大（超过 8MB）");
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  }
  const content = typeof f.content === "string" ? f.content : "";
  if (content.length > GIST_CONTENT_MAX) throw new Error("Gist 备份文件过大（超过 8MB）");
  return content;
}

// Gist 可选加密：设 GIST_ENCRYPTION_KEY（secret）后推送内容 AES-256-GCM 加密，
// 格式与 Node 版一致：JSON {enc:"aes-256-gcm",iv,data}（base64），
// 密钥 = 口令 SHA-256，iv 12 字节随机，data 含 GCM tag。拉取自动识别解密；
// 未设密钥却拉到密文、或密钥错误时明确报错，绝不按空/损坏处理覆盖本地。
function b64Encode(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 32768) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 32768));
  }
  return btoa(bin);
}
function b64Decode(text) {
  const bin = atob(String(text || ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function gistCryptoKey(env) {
  const pass = String(env.GIST_ENCRYPTION_KEY || "");
  if (!pass) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pass));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}
async function gistEncrypt(env, plaintext) {
  const key = await gistCryptoKey(env);
  if (!key) return plaintext;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv }, key, new TextEncoder().encode(plaintext));
  return JSON.stringify({
    enc: "aes-256-gcm", iv: b64Encode(iv), data: b64Encode(new Uint8Array(data)),
  });
}
async function gistDecryptMaybe(env, content) {
  let d;
  try { d = JSON.parse(content); } catch (_) { return content; }
  if (!d || d.enc !== "aes-256-gcm") return content;
  const key = await gistCryptoKey(env);
  if (!key) throw new Error("Gist 备份已加密，请先设置 GIST_ENCRYPTION_KEY 再拉取");
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: b64Decode(d.iv) }, key, b64Decode(d.data));
    return new TextDecoder().decode(plain);
  } catch (_) {
    throw new Error("Gist 解密失败：GIST_ENCRYPTION_KEY 错误或备份内容损坏");
  }
}

function gistHeaders(token) {
  return {
    "authorization": "Bearer " + token,
    "accept": "application/vnd.github+json",
    "user-agent": "web-cron",
    "content-type": "application/json",
  };
}

async function gistError(r) {
  if (r.status === 401) return "GitHub Token 无效或缺少 gist 权限";
  if (r.status === 403) return "GitHub API 拒绝访问（可能限流，或 Token 无 gist 权限）";
  if (r.status === 404) return "Gist 不存在，请检查 Gist ID";
  return "GitHub API HTTP " + r.status;
}

// ------------------------------------------------------------------ 配置指纹
// 参与指纹的配置字段（顺序固定）；id / 执行统计 / 时间戳等易变字段不参与。
const CONFIG_FIELDS = [
  "name", "group", "url", "method", "headers", "body",
  "schedule_type", "interval_minutes", "cron_expr", "jitter_minutes",
  "timeout_seconds", "retries", "enabled", "sort_order",
];

async function configHash(rows) {
  const canon = [...rows]
    .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0) || (a.id || 0) - (b.id || 0))
    .map((r) => {
      const o = {};
      for (const k of CONFIG_FIELDS) o[k] = r[k] != null ? r[k] : null;
      return o;
    });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(canon)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Gist 上的原始 JSON 先过与本地一致的规范化（validate + enabled/sort_order），再算指纹，
// 避免「原始 JSON vs 库内规范化行」的差异让两边指纹永远对不上、造成反复空拉。
function hashLikeLocal(tasks, env) {
  const normalized = [];
  for (const raw of tasks) {
    let f;
    try { f = validate(raw, env); } catch (_) { continue; }
    const o = {};
    for (const k of CONFIG_FIELDS) o[k] = f[k] != null ? f[k] : null;
    o.enabled = raw && raw.enabled === 0 ? 0 : 1;
    o.sort_order = Number(raw && raw.sort_order) > 0 ? Number(raw.sort_order) : 0;
    normalized.push(o);
  }
  return configHash(normalized);
}

// ------------------------------------------------------------------ 推 / 拉核心（端点与自动同步共用）

async function gistPushCore(env, now, reason) {
  const g = await gistConfig(env);
  if (!g.token) throw new Error("请先填写 GitHub Token（ghp_ xxx）");
  const xr = await env.DB.prepare("SELECT * FROM tasks ORDER BY id").all();
  const tasks = xr.results || [];
  const hash = await configHash(tasks);
  const content = await gistEncrypt(env, JSON.stringify({
    app: "web-cron-worker", version: 1, exported_at: now, tasks,
  }, null, 2));
  let r;
  try {
    r = g.gist_id
      ? await fetch(GIST_API + "/" + g.gist_id, {
          method: "PATCH", headers: gistHeaders(g.token),
          signal: AbortSignal.timeout(15000),
          body: JSON.stringify({ files: { [GIST_FILE]: { content } } }),
        })
      : await fetch(GIST_API, {
          method: "POST", headers: gistHeaders(g.token),
          signal: AbortSignal.timeout(15000),
          body: JSON.stringify({
            description: "web-cron", public: false,
            files: { [GIST_FILE]: { content } },
          }),
        });
  } catch (e) {
    throw new Error("无法访问 GitHub API：" + String((e && e.message) || e));
  }
  if (!r.ok) throw new Error(await gistError(r));
  const j = await r.json().catch(() => ({}));
  const gist_id = String(j.id || g.gist_id || "");
  await saveGistConfig(env, { ...g, gist_id, baseline_hash: hash, synced_at: now, last_result: reason }, g);
  return { action: g.gist_id ? "pushed" : "created", gist_id, html_url: j.html_url || "" };
}

// 下载：智能合并。名称+URL 相同的老任务原位更新（沿用 id 与执行日志），
// 其余按 Gist 新建；被替换任务留下的孤儿日志一并清理。
async function gistPullCore(env, now, reason) {
  const g = await gistConfig(env);
  if (!g.token) throw new Error("请先填写 GitHub Token（ghp_ xxx）");
  if (!g.gist_id) throw new Error("还没有 Gist ID，可先执行「上传到 Gist」自动创建");
  let r;
  try {
    r = await fetch(GIST_API + "/" + g.gist_id, {
      headers: gistHeaders(g.token), signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    throw new Error("无法访问 GitHub API：" + String((e && e.message) || e));
  }
  if (!r.ok) throw new Error(await gistError(r));
  const j = await r.json().catch(() => ({}));
  const rawContent = await gistFileContent(j, g.token);
  if (!rawContent) throw new Error("Gist 中没有找到 " + GIST_FILE);
  const content = await gistDecryptMaybe(env, rawContent);
  let d;
  try { d = JSON.parse(content); } catch (_) { throw new Error("Gist 备份内容不是合法 JSON"); }
  const tasks = Array.isArray(d.tasks) ? d.tasks : [];
  if (!tasks.length) throw new Error("Gist 备份中没有任务数据");
  if (tasks.length > 1000) throw new Error("Gist 备份任务过多（最多 1000 个）");
  const olds = await env.DB.prepare("SELECT id,name,url FROM tasks").all();
  const used = new Set();
  const seen = new Set(); // 远端同 name+url 只取第一条，不再生成重复任务
  let imported = 0, skipped = 0;
  const stmts = [];
  for (const t of tasks) {
    let f;
    try { f = validate(t, env); } catch (_) { skipped++; continue; }
    const dupKey = f.name + "\n" + f.url;
    if (seen.has(dupKey)) { skipped++; continue; }
    seen.add(dupKey);
    const next = computeNextRun(f, now, tz(env));
    const enabled = t.enabled === 0 ? 0 : 1;
    // 保留备份里的排序（0/缺失按 0）；不发明新值，保证拉取后指纹与 Gist 一致
    const so = Number(t.sort_order) > 0 ? Number(t.sort_order) : 0;
    imported++;
    const hit = (olds.results || []).find(
      (o) => !used.has(o.id) && o.name === f.name && o.url === f.url
    );
    if (hit) {
      // 原位更新：id 与日志关联保留，配置以 Gist 为准
      used.add(hit.id);
      stmts.push(env.DB.prepare(
        "UPDATE tasks SET name=?,\"group\"=?,url=?,method=?,headers=?,body=?,schedule_type=?,interval_minutes=?," +
        "cron_expr=?,jitter_minutes=?,timeout_seconds=?,retries=?,enabled=?,sort_order=?,updated_at=?,next_run_at=? WHERE id=?"
      ).bind(f.name, f.group, f.url, f.method, f.headers, f.body, f.schedule_type,
             f.interval_minutes, f.cron_expr, f.jitter_minutes, f.timeout_seconds, f.retries,
             enabled, so, now, next, hit.id));
    } else {
      stmts.push(env.DB.prepare(
        "INSERT INTO tasks(name,\"group\",url,method,headers,body,schedule_type,interval_minutes,cron_expr," +
        "jitter_minutes,timeout_seconds,retries,enabled,sort_order,created_at,updated_at,next_run_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
      ).bind(f.name, f.group, f.url, f.method, f.headers, f.body, f.schedule_type,
             f.interval_minutes, f.cron_expr, f.jitter_minutes, f.timeout_seconds, f.retries,
             enabled, so, now, now, next));
    }
  }
  // 远端条目全部校验失败时中止，绝不能把本地任务清空
  if (imported === 0) throw new Error("Gist 备份中没有可导入的任务，已取消拉取");
  // 未被匹配的老任务随本次拉取移除
  for (const o of olds.results || []) {
    if (!used.has(o.id)) stmts.push(env.DB.prepare("DELETE FROM tasks WHERE id=?").bind(o.id));
  }
  // 清理孤儿日志：不被任何现存任务引用的历史（含历史拉取遗留的）一次性扫掉
  stmts.push(env.DB.prepare("DELETE FROM history WHERE task_id NOT IN (SELECT id FROM tasks)"));
  // 分片 batch（每片 100 条）：单 batch 语句数/总长有上限，顺序执行保证孤儿清理在最后
  for (let i = 0; i < stmts.length; i += 100) {
    await env.DB.batch(stmts.slice(i, i + 100));
  }
  await saveGistConfig(env, { ...g, baseline_hash: await hashLikeLocal(tasks, env), synced_at: now, last_result: reason }, g);
  return { action: "pulled", imported, skipped, gist_id: g.gist_id };
}

// ------------------------------------------------------------------ 自动同步（三方对比）

async function autoSync(env, trigger) {
  // 跨 isolate 租约锁：抢不到说明别的 isolate/手动操作正在同步，静默跳过本轮
  const lockToken = await acquireSyncLock(env).catch(() => null);
  if (!lockToken) return;
  try {
    let g = await gistConfig(env);
    if (!g.token || !g.auto) return;
    // Worker 每分钟被 Cron Trigger 唤醒，按配置间隔节流（last_check_at 持久化，隔离重启也不丢）
    if (trigger === "timer") {
      const intervalMs = Math.max(1, g.interval_min) * 60000;
      if (Date.now() - g.last_check_at < intervalMs - 1500) return;
    }
    const now = Date.now();
    const prevCheck = g;
    g = { ...g, last_check_at: now };
    await saveGistConfig(env, g, prevCheck);

    if (!g.gist_id) {
      const tr = await env.DB.prepare("SELECT COUNT(*) c FROM tasks").first();
      if (!Number(tr?.c || 0)) return;
      await gistPushCore(env, now, "已推送");
      return;
    }
    let resp;
    try {
      resp = await fetch(GIST_API + "/" + g.gist_id, {
        headers: gistHeaders(g.token), signal: AbortSignal.timeout(15000),
      });
    } catch (e) {
      await saveGistConfig(env, { ...g, synced_at: now, last_result: "自动同步失败：无法访问 GitHub API：" + String((e && e.message) || e)  }, g);
      return;
    }
    if (!resp.ok) {
      await saveGistConfig(env, { ...g, synced_at: now, last_result: "自动同步失败：" + await gistError(resp)  }, g);
      return;
    }
    const j = await resp.json().catch(() => ({}));
    let remoteTasks = null;
    const rawContent = await gistFileContent(j, g.token);
    if (rawContent) {
      let content;
      try {
        content = await gistDecryptMaybe(env, rawContent);
      } catch (e) {
        await saveGistConfig(env, { ...g, synced_at: now, last_result: "自动同步失败：" + String((e && e.message) || e) + "，已跳过"  }, g);
        return;
      }
      try {
        const d = JSON.parse(content);
        if (Array.isArray(d.tasks)) remoteTasks = d.tasks;
      } catch (_) {
        // 内容损坏中止本轮：旧实现按远端为空会反向推送覆盖远端
        await saveGistConfig(env, { ...g, synced_at: now, last_result: "自动同步失败：Gist 内容不是合法 JSON，已跳过"  }, g);
        return;
      }
    }
    const remoteHash = remoteTasks && remoteTasks.length ? await hashLikeLocal(remoteTasks, env) : "";
    const lr = await env.DB.prepare("SELECT * FROM tasks").all();
    const localHash = await configHash(lr.results || []);
    const base = g.baseline_hash;

    if (!base) {
      // 本机从未与该 Gist 同步过：以 Gist 为准（新机器加入轮换直接拿最新配置）
      if (remoteHash === localHash) {
        await saveGistConfig(env, { ...g, baseline_hash: remoteHash, synced_at: now, last_result: "已建立基线"  }, g);
      } else if (!remoteHash) {
        const tr = await env.DB.prepare("SELECT COUNT(*) c FROM tasks").first();
        if (Number(tr?.c || 0)) await gistPushCore(env, now, "已推送");
      } else {
        await gistPullCore(env, now, "已拉取");
      }
      return;
    }

    if (localHash === remoteHash) {
      if (base !== localHash) {
        await saveGistConfig(env, { ...g, baseline_hash: localHash, synced_at: now, last_result: "已同步"  }, g);
      }
      return;
    }
    const localChanged = localHash !== base;
    const remoteChanged = remoteHash !== base;
    if (!localChanged && !remoteChanged) return;
    if (localChanged && !remoteChanged) {
      await gistPushCore(env, now, "已推送");
    } else if (remoteChanged && !localChanged) {
      if (!remoteHash) {
        // Gist 上文件被删：本地是最后一致状态，重新推上去
        await gistPushCore(env, now, "已推送");
      } else {
        await gistPullCore(env, now, "已拉取");
      }
    } else {
      // 两边都改过：跳过并告警，等人工选择上传或下载
      await saveGistConfig(env, { ...g, synced_at: now, last_result: "⚠ 冲突：本地与 Gist 都有修改，已跳过自动同步，请手动选择上传或下载"  }, g);
    }
  } catch (e) {
    // 自动同步失败不抛出，落状态即可
    try {
      const g = await gistConfig(env);
      await saveGistConfig(env, { ...g, synced_at: Date.now(), last_result: "自动同步失败：" + String((e && e.message) || e)  }, g);
    } catch (_) {}
  } finally {
    await releaseSyncLock(env, lockToken);
  }
}

// ---------------------------------------------------------------------- HTTP 执行

async function doHttp(task, env) {
  const blocked = targetBlockReason(task.url, env);
  if (blocked) {
    return { ok: false, status_code: null, duration_ms: 0, error: blocked, snippet: "" };
  }
  const method = (task.method || "GET").toUpperCase();
  const headers = browserHeaders(method);
  Object.assign(headers, parseHeaders(task.headers)); // 自定义头覆盖默认
  let body;
  if (method !== "GET" && method !== "HEAD" && task.body) {
    body = task.body;
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
      headers["Content-Type"] = "application/json";
    }
  }
  const timeoutMs = Math.min(120, Math.max(1, Number(task.timeout_seconds) || 30)) * 1000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const t0 = performance.now();
  let ok = false, status_code = null, error = "", snippet = "";
  try {
    const r = await fetch(task.url, {
      method, headers, body, signal: ctrl.signal, redirect: "follow",
    });
    status_code = r.status;
    // 只需 2000 字 snippet：读满约 8KB 即 cancel，慢速大响应不再耗满超时窗口
    if (r.body) {
      const reader = r.body.getReader();
      const decoder = new TextDecoder();
      let text = "", total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        text += decoder.decode(value, { stream: true });
        if (total >= 8192) { await reader.cancel().catch(() => {}); break; }
      }
      snippet = (text + decoder.decode()).slice(0, 2000);
    }
    ok = r.status >= 200 && r.status < 400;
    if (!ok) error = "HTTP " + r.status;
  } catch (e) {
    error = e && e.name === "AbortError" ? "timeout" : String((e && e.message) || e);
  } finally {
    clearTimeout(timer);
  }
  return {
    ok, status_code, duration_ms: Math.round(performance.now() - t0),
    error, snippet,
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function leaseMs(task) {
  const timeout = Math.min(120, Math.max(1, Number(task.timeout_seconds) || 30));
  const retries = Math.min(5, Math.max(0, Number(task.retries) || 0));
  return (timeout * (retries + 1) + retries * 5 + 60) * 1000;
}

// 执行一次任务；reschedule=true 时推进 next_run_at（定时任务用），手动执行传 false。
// leaseUntil 为认领时写入的 running_until 值，结束时按值释放租约。
async function executeTask(env, task, now, reschedule, leaseUntil) {
  const attempts = Math.max(0, Number(task.retries) || 0) + 1;
  let res;
  for (let i = 0; i < attempts; i++) {
    res = await doHttp(task, env);
    if (res.ok) break;
    // 4xx 是永久错误（408 超时 / 429 限流除外），重试只会重复提交非幂等请求
    if (res.status_code >= 400 && res.status_code < 500 &&
        res.status_code !== 408 && res.status_code !== 429) break;
    if (i < attempts - 1) await sleep(Math.min(5000, 2 ** i * 1000));
  }
  // next 按完成时刻算：长执行后不会落在过去时间导致下一分钟追赶连跑
  const next = computeNextRun(task, Date.now(), tz(env));
  const stmts = [
    // 执行期间任务被删时不再写入，避免孤儿日志（统计会算它、界面上却永远看不到）
    env.DB.prepare(
      "INSERT INTO history(task_id,task_name,run_at,ok,status_code,duration_ms,error,snippet) " +
      "SELECT ?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM tasks WHERE id=?)"
    ).bind(task.id, task.name, now, res.ok ? 1 : 0, res.status_code,
           res.duration_ms, res.error, res.snippet, task.id),
    // last_* / 计数 / next_run_at / 租约释放合并为一条 UPDATE（旧实现 3 条改同一行）。
    // next_run_at 仅在 reschedule 且配置未被并发编辑（updated_at 未变）且仍启用时写回；
    // 租约仅在仍是自己认领的值时释放。
    env.DB.prepare(
      "UPDATE tasks SET last_run_at=?,last_ok=?,last_status_code=?,last_duration_ms=?,last_error=?," +
      "success_count=success_count+?,fail_count=fail_count+?," +
      "next_run_at=CASE WHEN ?=1 AND enabled=1 AND updated_at IS ? THEN ? ELSE next_run_at END," +
      "running_until=CASE WHEN running_until IS ? THEN NULL ELSE running_until END " +
      "WHERE id=?"
    ).bind(now, res.ok ? 1 : 0, res.status_code, res.duration_ms, res.error,
           res.ok ? 1 : 0, res.ok ? 0 : 1,
           reschedule ? 1 : 0, task.updated_at ?? null, next,
           leaseUntil ?? null, task.id),
  ];
  // 历史修剪降频：计数每满 20 次才扫一遍删超限（其余执行省一条子查询语句；
  // 代价是历史最多暂时超限 19 条，下个 20 倍数时清掉）
  const runCount = (Number(task.success_count) || 0) + (Number(task.fail_count) || 0) + 1;
  if (runCount % 20 === 0) {
    stmts.push(env.DB.prepare(
      "DELETE FROM history WHERE task_id=? AND id NOT IN " +
      "(SELECT id FROM history WHERE task_id=? ORDER BY id DESC LIMIT ?)"
    ).bind(task.id, task.id, HISTORY_KEEP));
  }
  await env.DB.batch(stmts);
  return res;
}

async function runDue(env, now) {
  const r = await env.DB.prepare(
    "SELECT * FROM tasks WHERE enabled=1 AND next_run_at<=? ORDER BY next_run_at ASC LIMIT 50"
  ).bind(now).all();
  const due = r.results || [];
  // 子请求预算认领：免费版每 invocation 50 子请求。按每任务成本
  // （fetch 1+retries + D1 认领/写回约 3）估算，只认领预算内数量，
  // 其余保持到期状态下分钟继续——旧实现全认领后超限任务被记失败且本轮被吞。
  const BUDGET = 40;
  const selected = [];
  let spent = 0;
  for (const t of due) {
    const cost = 1 + Math.min(5, Math.max(0, Number(t.retries) || 0)) + 3;
    if (selected.length && spent + cost > BUDGET) break;
    selected.push(t);
    spent += cost;
  }
  // 先占坑：执行 HTTP 之前先推进 next_run_at，避免任务耗时接近 1 分钟时被
  // 下一个 Cron Trigger 重复捞起（与完整版 scheduler.ts 的策略一致）。
  // 原子认领：WHERE 比对 SELECT 时的 next_run_at 原值 + enabled + 租约空闲，
  // 逐条看 changes，只执行认领成功的。两个 scheduled 重叠、或任务刚被
  // 暂停/删除/改期/手动执行占用时，认领失败的那份不会重复执行。
  const claimed = [];
  if (selected.length) {
    const results = await env.DB.batch(selected.map((t) => env.DB.prepare(
      "UPDATE tasks SET next_run_at=?,running_until=? WHERE id=? AND enabled=1 " +
      "AND next_run_at=? AND (running_until IS NULL OR running_until<?)"
    ).bind(computeNextRun(t, now, tz(env)), now + leaseMs(t), t.id, t.next_run_at, now)));
    selected.forEach((t, i) => {
      if (results?.[i]?.meta?.changes === 1) {
        claimed.push({ task: t, leaseUntil: now + leaseMs(t) });
      }
    });
  }
  // 并发执行限 10 路，避免同分钟任务的 fetch 峰值打满连接
  for (let i = 0; i < claimed.length; i += 10) {
    await Promise.allSettled(claimed.slice(i, i + 10).map(async ({ task: t, leaseUntil }) => {
      try {
        await executeTask(env, t, now, true, leaseUntil);
      } catch (e) {
        console.error("task " + t.id + " failed:", String(e));
        await env.DB.prepare(
          "UPDATE tasks SET running_until=NULL WHERE id=? AND running_until=?"
        ).bind(t.id, leaseUntil).run().catch(() => {});
      }
    }));
  }
}

// --------------------------------------------------------------------------- API

async function handleApi(req, env, url, ctx) {
  const p = url.pathname;
  const method = req.method;
  // fail-closed：未设密码时全部 API（含 login/logout）503，面板 HTML 仍可打开看提示
  const missing = passwordMissing(env);
  if (missing) return missing;
  // 请求体体积预检：import 10MB、其余 1MB（Content-Length 先行拦截，
  // body() 再按实际文本长度兜底 chunked 无长度的情况）
  const bodyLimit = p === "/api/import" ? 10 * 1024 * 1024 : 1024 * 1024;
  const declared = Number(req.headers.get("content-length") || 0);
  if (declared > bodyLimit) return fail("请求体过大", 413);
  const body = async () => {
    const text = await req.text().catch(() => "");
    if (text.length > bodyLimit) {
      const e = new Error("请求体过大");
      e.status = 413;
      throw e;
    }
    try {
      const d = JSON.parse(text || "{}");
      return d && typeof d === "object" && !Array.isArray(d) ? d : {};
    } catch (_) { return {}; }
  };
  // 任务数据变化后触发一次自动同步检查（waitUntil 在响应后继续跑，不阻塞请求）
  const syncLater = () => {
    if (!ctx) return;
    try { ctx.waitUntil(autoSync(env, "mutation").catch(() => {})); } catch (_) {}
  };

  // 登录限流计数在 D1（跨 isolate），登录前需先确保表存在
  if (p === "/api/login" && method === "POST") {
    await ensureSchema(env);
    const ip = clientIp(req);
    const rec = await authFailRec(env, ip);
    if (rec && rec.n >= AUTH_FAIL_LIMIT) {
      return fail("登录失败次数过多，请 5 分钟后再试", 429);
    }
    const d = await body();
    if (timingSafeEqualStr(String(d.password || ""), env.PANEL_PASSWORD)) {
      await clearAuthFails(env, ip); // 登录低频，无条件清（含已过期残留行）
      return json({ ok: true }, 200, { "set-cookie": await makeSessionCookie(env) });
    }
    await recordAuthFail(env, ip);
    return fail("密码错误", 401);
  }

  if (p === "/api/logout" && method === "POST") {
    return json({ ok: true }, 200, {
      "set-cookie": SESSION_COOKIE + "=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax",
    });
  }

  await ensureSchema(env);
  const auth = await authError(req, env);
  if (auth) return auth;

  const jobMatch = p.match(/^\/api\/jobs\/([\w-]+)$/);
  if (jobMatch && method === "GET") {
    const job = await env.DB.prepare("SELECT * FROM jobs WHERE id=?").bind(jobMatch[1]).first();
    if (!job) return fail("job 不存在或已清理", 404);
    let result = null;
    try { result = job.result_json ? JSON.parse(job.result_json) : null; } catch (_) {}
    return json({
      job_id: job.id, task_id: job.task_id, status: job.status,
      result, error: job.error || "",
      created_at: job.created_at, updated_at: job.updated_at,
    });
  }

  if (p === "/api/tasks" && method === "GET") {
    const [tr, st24] = await Promise.all([
      // 列表只回展示字段：headers/body（含凭据）不随 15 秒轮询常态下发，编辑时按 id 单查
      env.DB.prepare(
        "SELECT id,name,\"group\",url,method,schedule_type,interval_minutes,cron_expr," +
        "jitter_minutes,timeout_seconds,retries,enabled,sort_order,next_run_at," +
        "last_run_at,last_ok,last_status_code,last_duration_ms,last_error " +
        "FROM tasks ORDER BY sort_order ASC, id ASC").all(),
      env.DB.prepare("SELECT COUNT(*) c, COALESCE(SUM(ok),0) s FROM history WHERE run_at>=?")
        .bind(Date.now() - 86400000).first(),
    ]);
    const tasks = (tr.results || []).map((t) => Object.assign({}, t, {
      next_run_at_str: t.enabled ? fmtTs(t.next_run_at, tz(env)) : null,
      last_run_at_str: fmtTs(t.last_run_at, tz(env)),
    }));
    const n24 = Number(st24?.c || 0);
    return json({
      tasks,
      stats: {
        tasks: tasks.length,
        enabled: tasks.filter((t) => t.enabled).length,
        runs24: n24,
        rate24: n24 ? Math.round((Number(st24?.s || 0) * 1000) / n24) / 10 : null,
      },
      auth_required: true, timezone: tz(env),
    });
  }

  if (p === "/api/tasks" && method === "POST") {
    let f;
    try { f = validate(await body(), env); } catch (e) { return fail(e.message, e.status || 400); }
    const now = Date.now();
    const next = computeNextRun(f, now, tz(env));
    const cnt = await env.DB.prepare("SELECT COUNT(*) c FROM tasks").first();
    if (Number(cnt?.c || 0) >= 1000) return fail("任务数量已达上限（1000）");
    // sort_order 在同一语句内取 MAX+1，并发创建不重复
    const ins = await env.DB.prepare(
      "INSERT INTO tasks(name,\"group\",url,method,headers,body,schedule_type,interval_minutes,cron_expr," +
      "jitter_minutes,timeout_seconds,retries,enabled,sort_order,created_at,updated_at,next_run_at) " +
      "SELECT ?,?,?,?,?,?,?,?,?,?,?,?,1,COALESCE(MAX(sort_order),0)+1,?,?,? FROM tasks"
    ).bind(f.name, f.group, f.url, f.method, f.headers, f.body, f.schedule_type,
           f.interval_minutes, f.cron_expr, f.jitter_minutes, f.timeout_seconds, f.retries,
           now, now, next).run();
    syncLater();
    return json({ ok: true, id: ins?.meta?.last_row_id ?? null, next_run_at: next });
  }

  // 拖拽排序持久化：ids 必须恰好是全部任务 id 的一个排列，按数组顺序写入 sort_order
  // 批量改任务分组：分组管理面板的重命名 / 删除都落到这里（group 传 "" 即摘除分组）
  if (p === "/api/tasks/batch-group" && method === "POST") {
    const d = await body();
    const ids = Array.isArray(d.ids) ? d.ids : [];
    if (!ids.length || ids.length > 1000 || ids.some((x) => !Number.isInteger(x))) {
      return fail("ids 必须是非空的任务 id 数组（最多 1000 个）");
    }
    const group = String(d.group ?? "").trim().slice(0, 50);
    // D1 单查询绑定参数上限 100，分片执行
    let updated = 0;
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      const marks = chunk.map(() => "?").join(",");
      const r = await env.DB.prepare(
        `UPDATE tasks SET "group"=? WHERE id IN (${marks})`
      ).bind(group, ...chunk).run();
      updated += r?.meta?.changes ?? 0;
    }
    syncLater();
    return json({ ok: true, updated });
  }

  if (p === "/api/tasks/reorder" && method === "POST") {
    const d = await body();
    const ids = Array.isArray(d.ids) ? d.ids : [];
    if (!ids.length || ids.length > 1000 || ids.some((x) => !Number.isInteger(x))) {
      return fail("ids 必须是非空的任务 id 数组（最多 1000 个）");
    }
    const tr = await env.DB.prepare("SELECT id FROM tasks").all();
    const have = (tr.results || []).map((r) => Number(r.id));
    const haveSet = new Set(have);
    if (ids.length !== have.length || new Set(ids).size !== ids.length ||
        ids.some((id) => !haveSet.has(id))) {
      return fail("ids 必须恰好包含全部任务 id");
    }
    // 排序不触碰 updated_at（否则执行中任务的 next_run_at 写回守卫被误伤）；分片 batch
    const stmts = ids.map((id, i) =>
      env.DB.prepare("UPDATE tasks SET sort_order=? WHERE id=?").bind(i + 1, id));
    for (let i = 0; i < stmts.length; i += 100) {
      await env.DB.batch(stmts.slice(i, i + 100));
    }
    syncLater();
    return json({ ok: true });
  }

  let m = p.match(/^\/api\/tasks\/(\d+)(?:\/(\w+))?$/);
  if (m) {
    const id = Number(m[1]), action = m[2];
    const task = await env.DB.prepare("SELECT * FROM tasks WHERE id=?").bind(id).first();
    if (!task) return fail("任务不存在", 404);

    if (p === "/api/tasks/" + id && method === "GET") {
      const { running_until, ...detail } = task;
      return json({ task: detail, timezone: tz(env) });
    }

    if (p === "/api/tasks/" + id && method === "PUT") {
      let f;
      try { f = validate(await body(), env); } catch (e) { return fail(e.message, e.status || 400); }
      const now = Date.now();
      const next = computeNextRun(f, now, tz(env));
      const r = await env.DB.prepare(
        "UPDATE tasks SET name=?,\"group\"=?,url=?,method=?,headers=?,body=?,schedule_type=?,interval_minutes=?," +
        "cron_expr=?,jitter_minutes=?,timeout_seconds=?,retries=?,updated_at=?,next_run_at=? WHERE id=?"
      ).bind(f.name, f.group, f.url, f.method, f.headers, f.body, f.schedule_type,
             f.interval_minutes, f.cron_expr, f.jitter_minutes, f.timeout_seconds, f.retries,
             now, next, id).run();
      if (r?.meta?.changes === 0) return fail("任务不存在", 404);
      syncLater();
      return json({ ok: true, next_run_at: next });
    }

    if (p === "/api/tasks/" + id && method === "DELETE") {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM tasks WHERE id=?").bind(id),
        env.DB.prepare("DELETE FROM history WHERE task_id=?").bind(id),
      ]);
      syncLater();
      return json({ ok: true });
    }

    if (action === "toggle" && method === "POST") {
      // 条件更新防并发双切：WHERE 带旧 enabled 值，冲突时重读重试一次
      let cur = task;
      for (let attempt = 0; attempt < 2; attempt++) {
        const enabled = cur.enabled ? 0 : 1;
        const next = enabled ? computeNextRun(cur, Date.now(), tz(env)) : null;
        const r = await env.DB.prepare(
          "UPDATE tasks SET enabled=?,next_run_at=?,updated_at=? WHERE id=? AND enabled=?"
        ).bind(enabled, next, Date.now(), id, cur.enabled).run();
        if (r?.meta?.changes === 1) {
          syncLater();
          return json({ ok: true, enabled });
        }
        cur = await env.DB.prepare("SELECT * FROM tasks WHERE id=?").bind(id).first();
        if (!cur) return fail("任务不存在", 404);
      }
      return fail("操作冲突，请重试", 409);
    }

    if (action === "run" && method === "POST") {
      // D1 租约防重：手动连点/双端/与定时撞车只跑一份（跨 isolate 有效）
      const d = await body();
      const now = Date.now();
      const leaseUntil = now + leaseMs(task);
      const claim = await env.DB.prepare(
        "UPDATE tasks SET running_until=? WHERE id=? AND (running_until IS NULL OR running_until<?)"
      ).bind(leaseUntil, id, now).run();
      if (claim?.meta?.changes !== 1) return fail("任务正在执行中，请稍后再试", 409);
      const runOnce = async () => {
        try {
          return await executeTask(env, task, now, false, leaseUntil);
        } catch (e) {
          await env.DB.prepare(
            "UPDATE tasks SET running_until=NULL WHERE id=? AND running_until=?"
          ).bind(id, leaseUntil).run().catch(() => {});
          throw e;
        }
      };
      // 兼容旧同步行为：{sync:true} 等执行完直接回 result
      if (d && d.sync === true) {
        const res = await runOnce();
        return json({ result: res });
      }
      // 默认异步：建 job 后立即 202，ctx.waitUntil 后台执行，面板轮询 /api/jobs/:id。
      // 旧同步长连接最坏挂 12 分钟，代理超时后结果丢失且无法查询。
      const jobId = crypto.randomUUID();
      await env.DB.batch([
        // 顺带清理 1 天前旧 job 与过期限流记录
        env.DB.prepare("DELETE FROM jobs WHERE created_at<?").bind(now - 86400000),
        env.DB.prepare("DELETE FROM login_fails WHERE until<=?").bind(now),
        env.DB.prepare(
          "INSERT INTO jobs(id,task_id,status,created_at,updated_at) VALUES(?,?,'running',?,?)"
        ).bind(jobId, id, now, now),
      ]);
      const jobWork = (async () => {
        try {
          const res = await runOnce();
          await env.DB.prepare(
            "UPDATE jobs SET status='done',result_json=?,updated_at=? WHERE id=?"
          ).bind(JSON.stringify(res), Date.now(), jobId).run();
        } catch (e) {
          await env.DB.prepare(
            "UPDATE jobs SET status='failed',error=?,updated_at=? WHERE id=?"
          ).bind(String((e && e.message) || e), Date.now(), jobId).run().catch(() => {});
        }
      })();
      if (ctx) ctx.waitUntil(jobWork); else await jobWork;
      return json({ ok: true, job_id: jobId, status: "running" }, 202);
    }

    if (action === "history" && method === "DELETE") {
      // 清空该任务全部日志，并重置「上次执行」状态，与列表展示保持一致
      const r = await env.DB.batch([
        env.DB.prepare("DELETE FROM history WHERE task_id=?").bind(id),
        env.DB.prepare(
          "UPDATE tasks SET last_run_at=NULL,last_ok=NULL,last_status_code=NULL," +
          "last_duration_ms=NULL,last_error='',success_count=0,fail_count=0 WHERE id=?"
        ).bind(id),
      ]);
      return json({ ok: true, cleared: r?.[0]?.meta?.changes ?? 0 });
    }

    if (action === "history" && method === "GET") {
      const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get("limit") || "50", 10) || 50));
      const r = await env.DB.prepare(
        "SELECT * FROM history WHERE task_id=? ORDER BY id DESC LIMIT ?"
      ).bind(id, limit).all();
      return json({
        history: (r.results || []).map((h) => Object.assign({}, h, {
          run_at_str: fmtTs(h.run_at, tz(env)),
        })),
        timezone: tz(env),
      });
    }
  }

  if (p === "/api/export" && method === "GET") {
    const r = await env.DB.prepare("SELECT * FROM tasks ORDER BY sort_order ASC, id ASC").all();
    return json({ app: "web-cron-worker", version: 1, exported_at: Date.now(),
                  tasks: r.results || [] });
  }

  if (p === "/api/import" && method === "POST") {
    const d = await body();
    const tasks = Array.isArray(d && d.tasks) ? d.tasks : [];
    if (!tasks.length) return fail("导入文件中没有任务数据");
    if (tasks.length > 1000) return fail("导入任务过多（最多 1000 个）");
    let imported = 0, skipped = 0;
    const existing = await env.DB.prepare("SELECT name,url FROM tasks").all();
    const existingCount = (existing.results || []).length;
    if (existingCount >= 1000) return fail("任务数量已达上限（1000）");
    const seen = new Set((existing.results || []).map((t) => t.name + "\n" + t.url));
    // 按备份内 sort_order 排序后依次续排，导出再导入不乱序（无 sort_order 的排最后、保持原序）
    const ordered = tasks.map((t, i) => [t, i]).sort((a, b) => {
      const sa = Number(a[0] && a[0].sort_order) > 0 ? Number(a[0].sort_order) : Infinity;
      const sb = Number(b[0] && b[0].sort_order) > 0 ? Number(b[0].sort_order) : Infinity;
      return sa - sb || a[1] - b[1];
    }).map((x) => x[0]);
    const mr = await env.DB.prepare("SELECT COALESCE(MAX(sort_order),0) m FROM tasks").first();
    let so = Number(mr?.m || 0);
    // 先全部校验组装、再一次 batch 写入：旧实现逐条 await INSERT，
    // 导入几十个任务就是几十次 D1 往返，面板长时间无响应。
    const stmts = [];
    for (const t of ordered) {
      if (existingCount + imported >= 1000) { skipped++; continue; } // 导入后总数不超上限
      let f;
      try { f = validate(t, env); } catch (_) { skipped++; continue; }
      const key = f.name + "\n" + f.url;
      if (seen.has(key)) { skipped++; continue; } // 重复导入不翻倍
      seen.add(key);
      const now = Date.now();
      const next = computeNextRun(f, now, tz(env));
      const enabled = t.enabled === 0 ? 0 : 1;
      so += 1;
      stmts.push(env.DB.prepare(
        "INSERT INTO tasks(name,\"group\",url,method,headers,body,schedule_type,interval_minutes,cron_expr," +
        "jitter_minutes,timeout_seconds,retries,enabled,sort_order,created_at,updated_at,next_run_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
      ).bind(f.name, f.group, f.url, f.method, f.headers, f.body, f.schedule_type,
             f.interval_minutes, f.cron_expr, f.jitter_minutes, f.timeout_seconds, f.retries,
             enabled, so, now, now, next));
      imported++;
    }
    for (let i = 0; i < stmts.length; i += 100) {
      await env.DB.batch(stmts.slice(i, i + 100));
    }
    syncLater();
    return json({ ok: true, imported, skipped });
  }

  // ---------------------------------------------------------------- Gist 同步
  // 端点是薄封装；推/拉核心与三方对比逻辑在模块级（gistPushCore / gistPullCore / autoSync）。

  if (p === "/api/gist" && method === "GET") {
    const g = await gistConfig(env);
    return json({
      token: "", token_set: Boolean(g.token),
      token_hint: g.token ? "已设置（…" + g.token.slice(-4) + "），留空不修改" : "",
      gist_id: g.gist_id,
      auto: g.auto, interval_min: g.interval_min,
      synced_at: g.synced_at, last_result: g.last_result,
    });
  }

  if (p === "/api/gist" && method === "PUT") {
    const d = await body();
    const g = await gistConfig(env);
    const prevGist = { ...g };
    const newToken = String(d.token ?? "").trim();
    if (newToken) g.token = newToken; // 留空 = 不修改已保存的 Token
    const newGistId = String(d.gist_id != null ? d.gist_id : g.gist_id).trim();
    if (newGistId !== g.gist_id) g.baseline_hash = ""; // 换 Gist 重置同步基线
    g.gist_id = newGistId;
    if (d.auto !== undefined) g.auto = d.auto ? 1 : 0;
    if (d.interval_min !== undefined) {
      g.interval_min = Math.min(1440, Math.max(1, parseInt(d.interval_min, 10) || 5));
    }
    try {
      await withSyncLock(env, () => saveGistConfig(env, g, prevGist));
    } catch (e) {
      return fail(String((e && e.message) || e), e.status || 502);
    }
    return json({ ok: true });
  }

  if (p === "/api/gist/push" && method === "POST") {
    try {
      const r = await withSyncLock(env, () => gistPushCore(env, Date.now(), "手动上传"));
      return json({ ok: true, created: r.action === "created", gist_id: r.gist_id, html_url: r.html_url || "" });
    } catch (e) {
      return fail(String((e && e.message) || e), e.status || 502);
    }
  }

  // 下载：用 Gist 备份覆盖本地任务。本地执行历史保留，D1 自增 id 续号，不与旧日志混淆
  if (p === "/api/gist/pull" && method === "POST") {
    try {
      const r = await withSyncLock(env, () => gistPullCore(env, Date.now(), "手动下载恢复"));
      return json({ ok: true, imported: r.imported || 0, skipped: r.skipped || 0 });
    } catch (e) {
      return fail(String((e && e.message) || e), e.status || 502);
    }
  }

  return fail("Not Found", 404);
}

// ------------------------------------------------------------------------- Worker

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      const etag = await htmlEtag();
      const headers = {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-cache", etag,
        // 面板页安全头（旧实现只有 API 有）：防 iframe 嵌套点击劫持与 MIME 嗅探；
        // CSP 允许内嵌脚本/样式（面板单文件），其余一律同源
        "content-security-policy":
          "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
          "img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; " +
          "base-uri 'none'; form-action 'self'",
        "x-frame-options": "DENY",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      };
      if (request.headers.get("if-none-match") === etag) {
        return new Response(null, { status: 304, headers });
      }
      return new Response(HTML, { headers });
    }
    if (!url.pathname.startsWith("/api/")) return new Response("Not Found", { status: 404 });
    try {
      return await handleApi(request, env, url, ctx);
    } catch (e) {
      // 内部错误细节只进日志，不回显 D1/SQL message 给客户端
      console.error("api error:", String(e && e.stack || e));
      return fail("服务器内部错误", e && e.status ? e.status : 500);
    }
  },

  async scheduled(event, env, ctx) {
    // runDue 与 autoSync 并行：旧实现串行，长批次执行会饿死自动同步
    ctx.waitUntil(ensureSchema(env)
      .then(() => Promise.allSettled([runDue(env, Date.now()), autoSync(env, "timer")]))
      .then((results) => {
        for (const r of results) {
          if (r.status === "rejected") console.error("scheduled error:", String(r.reason));
        }
      })
      .catch((e) => console.error("scheduled error:", String(e))));
  },
};
