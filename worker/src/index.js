// index.js —— web-cron Cloudflare Worker 入口
// 架构：Cron Trigger 每分钟唤醒 -> 查 next_run_at 到期任务 -> 执行并计算下次时间
// 存储：D1；认证：X-Auth 请求头比对 PANEL_PASSWORD（secret）
import { computeNextRun, validateCron, fmtTs } from "./cron.js";
import { browserHeaders } from "./headers.js";
import { HTML } from "./ui.js";

const HISTORY_KEEP = 200;

// 旧库平滑迁移：tasks 缺 sort_order / jitter_minutes / "group" 列时自动补上，settings 表不存在时
// 自动创建（列/表已存在时报错被忽略）。新装库由 schema.sql 直接建好；
// 已有部署首个请求/第一次调度时自动完成迁移。group 是 SQL 关键字，需双引号标识。
let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) {
    const ignoreDup = (p) => p.catch((e) => {
      // 只忽略「列已存在」，真错误向上抛且不缓存，下次请求重试
      if (!/duplicate column|already exists/i.test(String(e && e.message || e))) throw e;
    });
    schemaReady = (async () => {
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
        env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_tasks_due ON tasks(enabled, next_run_at)"),
        env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_history_task ON history(task_id, id DESC)"),
        env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_history_time ON history(run_at)"),
      ]);
      await Promise.all([
        ignoreDup(env.DB.prepare("ALTER TABLE tasks ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0").run()),
        ignoreDup(env.DB.prepare("ALTER TABLE tasks ADD COLUMN jitter_minutes INTEGER NOT NULL DEFAULT 0").run()),
        ignoreDup(env.DB.prepare(`ALTER TABLE tasks ADD COLUMN "group" TEXT NOT NULL DEFAULT ''`).run()),
        ignoreDup(env.DB.prepare("ALTER TABLE tasks ADD COLUMN running_until INTEGER").run()),
      ]);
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

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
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
const loginFails = new Map(); // isolate 内尽力而为的登录限流

function authError(req, env) {
  if (!env.PANEL_PASSWORD) return null;
  return req.headers.get("X-Auth") === env.PANEL_PASSWORD
    ? null
    : json({ error: "unauthorized" }, 401);
}

function tz(env) {
  return env.APP_TIMEZONE || "UTC";
}

// ------------------------------------------------------------------ 校验 / 请求头

function validate(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("请求内容无效");
  }
  const str = (v) => (typeof v === "string" ? v : v == null ? "" : String(v));
  const name = str(data.name).trim();
  const url = str(data.url).trim();
  if (!name) throw new Error("名称不能为空");
  if (name.length > 200) throw new Error("名称过长（最多 200 字）");
  if (url.length > 2048 || !/^https?:\/\//i.test(url)) {
    throw new Error("URL 必须以 http:// 或 https:// 开头");
  }
  try {
    if (!new URL(url).hostname) throw new Error("bad host");
  } catch (_) { throw new Error("URL 缺少有效主机名"); }
  if (str(data.headers).length > 8192) throw new Error("请求头过长（最多 8192 字）");
  if (str(data.body).length > 65536) throw new Error("请求体过长（最多 65536 字）");
  const st = data.schedule_type === "cron" ? "cron" : "interval";
  let interval_minutes = null, cron_expr = null;
  if (st === "cron") {
    cron_expr = String(data.cron_expr || "").trim();
    validateCron(cron_expr);
  } else {
    interval_minutes = parseInt(data.interval_minutes, 10);
    if (!Number.isFinite(interval_minutes) || interval_minutes < 1 || interval_minutes > 525600) {
      throw new Error("间隔须在 1~525600 分钟之间");
    }
  }
  const method = String(data.method || "GET").toUpperCase();
  if (!["GET", "POST", "PUT", "DELETE", "HEAD", "PATCH"].includes(method)) {
    throw new Error("不支持的请求方法");
  }
  const timeout_seconds = Math.min(120, Math.max(1, parseInt(data.timeout_seconds, 10) || 30));
  const retries = Math.min(5, Math.max(0, parseInt(data.retries, 10) || 0));
  const jitter_minutes = Math.min(1440, Math.max(0, parseInt(data.jitter_minutes, 10) || 0));
    return {
      name, group: String(data.group || "").trim().slice(0, 50), url, method,
      headers: String(data.headers || ""),
    body: String(data.body || ""),
    schedule_type: st, interval_minutes, cron_expr, jitter_minutes, timeout_seconds, retries,
  };
}

function parseHeaders(text) {
  const s = String(text || "").trim();
  if (!s) return {};
  if (s.charAt(0) === "{") {
    try {
      const o = JSON.parse(s);
      const out = {};
      for (const k of Object.keys(o)) out[k] = String(o[k]);
      return out;
    } catch (_) { return {}; }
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

async function getSetting(env, key) {
  const r = await env.DB.prepare("SELECT value FROM settings WHERE key=?").bind(key).first();
  return r ? String(r.value || "") : "";
}

async function setSetting(env, key, value) {
  await env.DB.prepare(
    "INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
  ).bind(key, value).run();
}

async function gistConfig(env) {
  let g = {};
  try { g = JSON.parse(await getSetting(env, "gist")) || {}; } catch (_) {}
  return {
    token: String(g.token || ""),
    gist_id: String(g.gist_id || ""),
    auto: g.auto ? 1 : 0,
    interval_min: Math.min(1440, Math.max(1, parseInt(g.interval_min, 10) || 5)),
    baseline_hash: String(g.baseline_hash || ""),
    synced_at: Number(g.synced_at) || null,
    last_result: String(g.last_result || ""),
    last_check_at: Number(g.last_check_at) || 0,
  };
}

async function saveGistConfig(env, cfg) {
  await setSetting(env, "gist", JSON.stringify({
    token: cfg.token || "", gist_id: cfg.gist_id || "",
    auto: cfg.auto ? 1 : 0, interval_min: cfg.interval_min || 5,
    baseline_hash: cfg.baseline_hash || "", synced_at: cfg.synced_at || 0,
    last_result: cfg.last_result || "", last_check_at: cfg.last_check_at || 0,
  }));
}

// Gist API 单文件 content 超约 1MB 会截断并带 truncated + raw_url，必须拉全文
async function gistFileContent(env, j, token) {
  const f = j && j.files && j.files[GIST_FILE];
  if (!f) return "";
  if (f.truncated && f.raw_url) {
    const r = await fetch(f.raw_url, {
      headers: gistHeaders(token), signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) throw new Error("读取 Gist 全文失败: HTTP " + r.status);
    return await r.text();
  }
  return typeof f.content === "string" ? f.content : "";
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
function hashLikeLocal(tasks) {
  const normalized = [];
  for (const raw of tasks) {
    let f;
    try { f = validate(raw); } catch (_) { continue; }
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
  const content = JSON.stringify({
    app: "web-cron-worker", version: 1, exported_at: now, tasks,
  }, null, 2);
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
  await saveGistConfig(env, { ...g, gist_id, baseline_hash: hash, synced_at: now, last_result: reason });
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
  const content = await gistFileContent(env, j, g.token);
  if (!content) throw new Error("Gist 中没有找到 " + GIST_FILE);
  let d;
  try { d = JSON.parse(content); } catch (_) { throw new Error("Gist 备份内容不是合法 JSON"); }
  const tasks = Array.isArray(d.tasks) ? d.tasks : [];
  if (!tasks.length) throw new Error("Gist 备份中没有任务数据");
  const olds = await env.DB.prepare("SELECT id,name,url FROM tasks").all();
  const used = new Set();
  const keptIds = [];
  let imported = 0, skipped = 0;
  const stmts = [];
  for (const t of tasks) {
    let f;
    try { f = validate(t); } catch (_) { skipped++; continue; }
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
      keptIds.push(hit.id);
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
  await env.DB.batch(stmts);
  await saveGistConfig(env, { ...g, baseline_hash: await hashLikeLocal(tasks), synced_at: now, last_result: reason });
  return { action: "pulled", imported, skipped, gist_id: g.gist_id };
}

// ------------------------------------------------------------------ 自动同步（三方对比）

let autoSyncRunning = false;

async function autoSync(env, trigger) {
  if (autoSyncRunning) return;
  autoSyncRunning = true;
  try {
    let g = await gistConfig(env);
    if (!g.token || !g.auto) return;
    // Worker 每分钟被 Cron Trigger 唤醒，按配置间隔节流（last_check_at 持久化，隔离重启也不丢）
    if (trigger === "timer") {
      const intervalMs = Math.max(1, g.interval_min) * 60000;
      if (Date.now() - g.last_check_at < intervalMs - 1500) return;
    }
    const now = Date.now();
    g = { ...g, last_check_at: now };
    await saveGistConfig(env, g);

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
      await saveGistConfig(env, { ...g, synced_at: now, last_result: "自动同步失败：无法访问 GitHub API：" + String((e && e.message) || e) });
      return;
    }
    if (!resp.ok) {
      await saveGistConfig(env, { ...g, synced_at: now, last_result: "自动同步失败：" + await gistError(resp) });
      return;
    }
    const j = await resp.json().catch(() => ({}));
    let remoteTasks = null;
    const content = await gistFileContent(env, j, g.token);
    if (content) {
      try {
        const d = JSON.parse(content);
        if (Array.isArray(d.tasks)) remoteTasks = d.tasks;
      } catch (_) {
        // 内容损坏中止本轮：旧实现按远端为空会反向推送覆盖远端
        await saveGistConfig(env, { ...g, synced_at: now, last_result: "自动同步失败：Gist 内容不是合法 JSON，已跳过" });
        return;
      }
    }
    const remoteHash = remoteTasks && remoteTasks.length ? await hashLikeLocal(remoteTasks) : "";
    const lr = await env.DB.prepare("SELECT * FROM tasks").all();
    const localHash = await configHash(lr.results || []);
    const base = g.baseline_hash;

    if (!base) {
      // 本机从未与该 Gist 同步过：以 Gist 为准（新机器加入轮换直接拿最新配置）
      if (remoteHash === localHash) {
        await saveGistConfig(env, { ...g, baseline_hash: remoteHash, synced_at: now, last_result: "已建立基线" });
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
        await saveGistConfig(env, { ...g, baseline_hash: localHash, synced_at: now, last_result: "已同步" });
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
      await saveGistConfig(env, { ...g, synced_at: now, last_result: "⚠ 冲突：本地与 Gist 都有修改，已跳过自动同步，请手动选择上传或下载" });
    }
  } catch (e) {
    // 自动同步失败不抛出，落状态即可
    try {
      const g = await gistConfig(env);
      await saveGistConfig(env, { ...g, synced_at: Date.now(), last_result: "自动同步失败：" + String((e && e.message) || e) });
    } catch (_) {}
  } finally {
    autoSyncRunning = false;
  }
}

// ---------------------------------------------------------------------- HTTP 执行

async function doHttp(task) {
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
    // 流式限量读取只保留前 256KB，防大响应把 isolate 内存打爆
    if (r.body) {
      const reader = r.body.getReader();
      const decoder = new TextDecoder();
      let text = "", total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        text += decoder.decode(value, { stream: true });
        if (total >= 262144) { await reader.cancel().catch(() => {}); break; }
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
    res = await doHttp(task);
    if (res.ok) break;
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
    env.DB.prepare(
      "UPDATE tasks SET last_run_at=?,last_ok=?,last_status_code=?,last_duration_ms=?,last_error=?," +
      "success_count=success_count+?,fail_count=fail_count+? WHERE id=?"
    ).bind(now, res.ok ? 1 : 0, res.status_code, res.duration_ms, res.error,
           res.ok ? 1 : 0, res.ok ? 0 : 1, task.id),
    // next_run_at 只在配置未被并发编辑（updated_at 未变）且仍启用时写回，
    // 否则保留编辑算出的新调度，不被旧快照覆盖
    ...(reschedule ? [env.DB.prepare(
      "UPDATE tasks SET next_run_at=? WHERE id=? AND enabled=1 AND updated_at IS ?"
    ).bind(next, task.id, task.updated_at ?? null)] : []),
    ...(leaseUntil ? [env.DB.prepare(
      "UPDATE tasks SET running_until=NULL WHERE id=? AND running_until=?"
    ).bind(task.id, leaseUntil)] : []),
    env.DB.prepare(
      "DELETE FROM history WHERE task_id=? AND id NOT IN " +
      "(SELECT id FROM history WHERE task_id=? ORDER BY id DESC LIMIT ?)"
    ).bind(task.id, task.id, HISTORY_KEEP),
  ];
  await env.DB.batch(stmts);
  return res;
}

async function runDue(env, now) {
  const r = await env.DB.prepare(
    "SELECT * FROM tasks WHERE enabled=1 AND next_run_at<=? ORDER BY next_run_at ASC LIMIT 50"
  ).bind(now).all();
  const due = r.results || [];
  // 先占坑：执行 HTTP 之前先推进 next_run_at，避免任务耗时接近 1 分钟时被
  // 下一个 Cron Trigger 重复捞起（与完整版 scheduler.ts 的策略一致）。
  // 开了随机加时的任务两次计算各自重新随机（先占坑值随后被 executeTask 覆盖），
  // 但都落在「固定下次时间 + [0,N) 分钟」内且必然大于 now，防重复语义不变。
  // 原子认领：WHERE 比对 SELECT 时的 next_run_at 原值 + enabled + 租约空闲，
  // 逐条看 changes，只执行认领成功的。两个 scheduled 重叠、或任务刚被
  // 暂停/删除/改期/手动执行占用时，认领失败的那份不会重复执行。
  const claimed = [];
  if (due.length) {
    const results = await env.DB.batch(due.map((t) => env.DB.prepare(
      "UPDATE tasks SET next_run_at=?,running_until=? WHERE id=? AND enabled=1 " +
      "AND next_run_at=? AND (running_until IS NULL OR running_until<?)"
    ).bind(computeNextRun(t, now, tz(env)), now + leaseMs(t), t.id, t.next_run_at, now)));
    due.forEach((t, i) => {
      if (results?.[i]?.meta?.changes === 1) {
        claimed.push({ task: t, leaseUntil: now + leaseMs(t) });
      }
    });
  }
  // 并发执行但限 10 路：免费版每 invocation 子请求上限 50，
  // 50 个任务全并发+重试必然超限；分批跑，未认领的下分钟继续。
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
  await ensureSchema(env);
  const p = url.pathname;
  const method = req.method;
  const body = async () => {
    try {
      const d = await req.json();
      return d && typeof d === "object" && !Array.isArray(d) ? d : {};
    } catch (_) { return {}; }
  };
  // 任务数据变化后触发一次自动同步检查（waitUntil 在响应后继续跑，不阻塞请求）
  const syncLater = () => {
    if (!ctx) return;
    try { ctx.waitUntil(autoSync(env, "mutation").catch(() => {})); } catch (_) {}
  };

  if (p === "/api/login" && method === "POST") {
    const ip = req.headers.get("cf-connecting-ip") || "unknown";
    const rec = loginFails.get(ip);
    if (rec && rec.until > Date.now() && rec.n >= 10) {
      return fail("登录失败次数过多，请 5 分钟后再试", 429);
    }
    const d = await body();
    if (String(d.password || "") === env.PANEL_PASSWORD) {
      loginFails.delete(ip);
      return json({ ok: true });
    }
    const cur = rec && rec.until > Date.now() ? rec : { n: 0, until: Date.now() + 300000 };
    cur.n += 1;
    if (loginFails.size > 1000) loginFails.clear();
    loginFails.set(ip, cur);
    return fail("密码错误", 401);
  }

  const auth = authError(req, env);
  if (auth) return auth;

  if (p === "/api/tasks" && method === "GET") {
    const [tr, st24] = await Promise.all([
      env.DB.prepare("SELECT * FROM tasks ORDER BY sort_order ASC, id ASC").all(),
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
      auth_required: Boolean(env.PANEL_PASSWORD), timezone: tz(env),
    });
  }

  if (p === "/api/tasks" && method === "POST") {
    let f;
    try { f = validate(await body()); } catch (e) { return fail(e.message); }
    const now = Date.now();
    const next = computeNextRun(f, now, tz(env));
    const cnt = await env.DB.prepare("SELECT COUNT(*) c FROM tasks").first();
    if (Number(cnt?.c || 0) >= 1000) return fail("任务数量已达上限（1000）");
    // sort_order 在同一语句内取 MAX+1，并发创建不重复
    const ins = await env.DB.prepare(
      "INSERT INTO tasks(name,\"group\",url,method,headers,body,schedule_type,interval_minutes,cron_expr," +
      "jitter_minutes,timeout_seconds,retries,enabled,sort_order,created_at,updated_at,next_run_at) " +
      "SELECT ?,?,?,?,?,?,?,?,?,?,?,1,COALESCE(MAX(sort_order),0)+1,?,?,? FROM tasks"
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
    if (!ids.length || ids.some((x) => !Number.isInteger(x))) {
      return fail("ids 必须是非空的任务 id 数组");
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
    if (!ids.length || ids.some((x) => !Number.isInteger(x))) {
      return fail("ids 必须是非空的任务 id 数组");
    }
    const tr = await env.DB.prepare("SELECT id FROM tasks").all();
    const have = (tr.results || []).map((r) => Number(r.id));
    const haveSet = new Set(have);
    if (ids.length !== have.length || new Set(ids).size !== ids.length ||
        ids.some((id) => !haveSet.has(id))) {
      return fail("ids 必须恰好包含全部任务 id");
    }
    await env.DB.batch(ids.map((id, i) =>
      env.DB.prepare("UPDATE tasks SET sort_order=?,updated_at=? WHERE id=?")
        .bind(i + 1, Date.now(), id)));
    syncLater();
    return json({ ok: true });
  }

  let m = p.match(/^\/api\/tasks\/(\d+)(?:\/(\w+))?$/);
  if (m) {
    const id = Number(m[1]), action = m[2];
    const task = await env.DB.prepare("SELECT * FROM tasks WHERE id=?").bind(id).first();
    if (!task) return fail("任务不存在", 404);

    if (p === "/api/tasks/" + id && method === "PUT") {
      let f;
      try { f = validate(await body()); } catch (e) { return fail(e.message); }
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
          "UPDATE tasks SET enabled=?,next_run_at=? WHERE id=? AND enabled=?"
        ).bind(enabled, next, id, cur.enabled).run();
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
      const now = Date.now();
      const leaseUntil = now + leaseMs(task);
      const claim = await env.DB.prepare(
        "UPDATE tasks SET running_until=? WHERE id=? AND (running_until IS NULL OR running_until<?)"
      ).bind(leaseUntil, id, now).run();
      if (claim?.meta?.changes !== 1) return fail("任务正在执行中，请稍后再试", 409);
      try {
        const res = await executeTask(env, task, now, false, leaseUntil);
        return json({ result: res });
      } catch (e) {
        await env.DB.prepare(
          "UPDATE tasks SET running_until=NULL WHERE id=? AND running_until=?"
        ).bind(id, leaseUntil).run().catch(() => {});
        throw e;
      }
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
    const r = await env.DB.prepare("SELECT * FROM tasks ORDER BY id").all();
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
    const seen = new Set((existing.results || []).map((t) => t.name + "\n" + t.url));
    const mr = await env.DB.prepare("SELECT COALESCE(MAX(sort_order),0) m FROM tasks").first();
    let so = Number(mr?.m || 0);
    // 先全部校验组装、再一次 batch 写入：旧实现逐条 await INSERT，
    // 导入几十个任务就是几十次 D1 往返，面板长时间无响应。
    const stmts = [];
    for (const t of tasks) {
      let f;
      try { f = validate(t); } catch (_) { skipped++; continue; }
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
    if (stmts.length) await env.DB.batch(stmts);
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
    const newToken = String(d.token ?? "").trim();
    if (newToken) g.token = newToken; // 留空 = 不修改已保存的 Token
    const newGistId = String(d.gist_id != null ? d.gist_id : g.gist_id).trim();
    if (newGistId !== g.gist_id) g.baseline_hash = ""; // 换 Gist 重置同步基线
    g.gist_id = newGistId;
    if (d.auto !== undefined) g.auto = d.auto ? 1 : 0;
    if (d.interval_min !== undefined) {
      g.interval_min = Math.min(1440, Math.max(1, parseInt(d.interval_min, 10) || 5));
    }
    await saveGistConfig(env, g);
    return json({ ok: true });
  }

  if (p === "/api/gist/push" && method === "POST") {
    try {
      const r = await gistPushCore(env, Date.now(), "手动上传");
      return json({ ok: true, created: r.action === "created", gist_id: r.gist_id, html_url: r.html_url || "" });
    } catch (e) {
      return fail(String((e && e.message) || e), 502);
    }
  }

  // 下载：用 Gist 备份覆盖本地任务。本地执行历史保留，D1 自增 id 续号，不与旧日志混淆
  if (p === "/api/gist/pull" && method === "POST") {
    try {
      const r = await gistPullCore(env, Date.now(), "手动下载恢复");
      return json({ ok: true, imported: r.imported || 0, skipped: r.skipped || 0 });
    } catch (e) {
      return fail(String((e && e.message) || e), 502);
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
      console.error("api error:", String(e && e.stack || e));
      return fail("服务器内部错误: " + String((e && e.message) || e), 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(ensureSchema(env)
      .then(() => runDue(env, Date.now()))
      .then(() => autoSync(env, "timer"))
      .catch((e) => console.error("scheduled error:", String(e))));
  },
};
