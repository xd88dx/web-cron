// store.ts —— SQLite 增量存储（Node 内置 node:sqlite，零原生依赖）
// 内存保留全量快照供读路径使用；每次 mutate 只把 diff（变更的任务行、
// 新增/删除的历史行、密钥、meta）以一个事务写入 WAL 数据库。
// 旧实现每次变更全量 JSON.stringify+重写整个 store.json：300 任务×200 历史
// 时文件 44MB、单次新建任务 296ms 且同步阻塞事件循环；增量写后与总量无关。
// 旧 store.json 首次启动自动迁移，迁移后改名为 .migrated.bak 保留。
import fs from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import fsSync from "node:fs";
import path from "node:path";
import { computeNextRun } from "./cron.js";
import type { StoreData, Task, HistoryEntry, StoreStats, GistConfig, SshKey, SshHostKey } from "./types.js";
import type { TaskFields } from "./validate.js";

const DATA_DIR = path.resolve(process.env.DATA_DIR || "data");
const FILE = path.join(DATA_DIR, "store.json");
const DB_FILE = path.join(DATA_DIR, "store.db");
const TZ = process.env.APP_TIMEZONE || "Asia/Shanghai";
export const HISTORY_KEEP = 200;

function empty(): StoreData {
  return {
    version: 1, seqTask: 0, seqHistory: 0, seqKey: 0,
    tasks: [], history: [], sshKeys: [], sshHostKeys: [],
    gist: normalizeGist(null),
  };
}

// Gist 同步配置：旧数据没有该字段时补默认值
export function normalizeGist(raw: any): GistConfig {
  const g = raw && typeof raw === "object" ? raw : {};
  return {
    token: String(g.token || ""),
    gist_id: String(g.gist_id || ""),
    auto: g.auto ? 1 : 0,
    interval_min: Math.min(1440, Math.max(1, parseInt(g.interval_min, 10) || 5)),
    baseline_hash: String(g.baseline_hash || ""),
    synced_at: Number(g.synced_at) || null,
    last_result: String(g.last_result || ""),
  };
}

// 读取旧数据时补齐新增字段，保证升级不丢任务
export function taskDefaults(): Omit<Task, "id" | "name" | "url"> {
  return {
    method: "GET", headers: "", body: "",
    group: "",
    schedule_type: "interval", interval_minutes: 5, cron_expr: null,
    jitter_minutes: 0,
    timeout_seconds: 30, retries: 0, enabled: 1,
    mode: "http",
    ssh_host: "", ssh_port: 22, ssh_user: "", ssh_command: "", ssh_random_noop: 0,
    ssh_auth: "password", ssh_password: "", ssh_key_name: "",
    browser_wait_until: "domcontentloaded",
    browser_wait_selector: "", browser_assert: "", browser_dwell_ms: 0,
    browser_proxy: "", browser_ua: "", browser_screenshot: 0,
    http_fallback_browser: 0,
    created_at: Date.now(), updated_at: Date.now(), next_run_at: null,
    last_run_at: null, last_ok: null, last_status_code: null,
    last_duration_ms: null, last_error: "", last_mode: null,
    last_final_url: "", last_page_title: "", last_challenge: 0,
    success_count: 0, fail_count: 0,
    sort_order: 0,
  };
}

function normalizeTask(t: any): Task {
  return { ...taskDefaults(), ...t } as Task;
}

// SSH 私钥：旧数据/手改数据缺字段时补默认值
export function normalizeSshKey(raw: any): SshKey {
  const k = raw && typeof raw === "object" ? raw : {};
  return {
    id: Number(k.id) || 0,
    name: String(k.name || "").trim(),
    private_key: String(k.private_key || ""),
    passphrase: String(k.passphrase || ""),
    created_at: Number(k.created_at) || Date.now(),
  };
}

// 新建任务：默认值在前，f 覆盖；next_run_at 按调度类型（含随机加时）计算
export function makeTask(id: number, f: TaskFields, now: number): Task {
  return {
    id, ...taskDefaults(), ...f,
    created_at: now, updated_at: now,
    next_run_at: computeNextRun(f, now, TZ),
  };
}

function normalizeHistory(h: any): HistoryEntry {
  return {
    id: Number(h.id) || 0, task_id: Number(h.task_id) || 0,
    task_name: String(h.task_name || ""), run_at: Number(h.run_at) || 0,
    ok: h.ok ? 1 : 0, status_code: h.status_code ?? null,
    duration_ms: Number(h.duration_ms) || 0, error: String(h.error || ""),
    snippet: String(h.snippet || ""),
    mode: h.mode === "browser" ? "browser" : h.mode === "ssh" ? "ssh" : "http",
    final_url: String(h.final_url || ""), page_title: String(h.page_title || ""),
    challenge: h.challenge ? 1 : 0, screenshot: String(h.screenshot || ""),
    degraded: h.degraded ? 1 : 0, note: String(h.note || ""),
  };
}

export function normalizeHostKeys(raw: any): SshHostKey[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: SshHostKey[] = [];
  for (const r of raw) {
    const hostport = String(r?.hostport || "").trim();
    const fingerprint = String(r?.fingerprint || "").trim();
    if (!hostport || !fingerprint || seen.has(hostport)) continue;
    seen.add(hostport);
    out.push({ hostport, fingerprint, first_seen: Number(r?.first_seen) || Date.now() });
  }
  return out;
}

let data: StoreData = empty();
let queue: Promise<unknown> = Promise.resolve();

let db: DatabaseSync | null = null;

function openDb(): DatabaseSync {
  if (db) return db;
  db = new DatabaseSync(DB_FILE);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
    CREATE TABLE IF NOT EXISTS tasks(id INTEGER PRIMARY KEY, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS history(id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL,
      run_at INTEGER NOT NULL, ok INTEGER NOT NULL, json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_history_task ON history(task_id, id);
    CREATE INDEX IF NOT EXISTS idx_history_time ON history(run_at, ok);
    CREATE TABLE IF NOT EXISTS ssh_keys(id INTEGER PRIMARY KEY, json TEXT NOT NULL);`);
  try { fsSync.chmodSync(DB_FILE, 0o600); } catch { /* 忽略 */ }
  return db;
}

function loadFromDb(): StoreData | null {
  const d = openDb();
  const meta = new Map<string, string>(
    (d.prepare("SELECT k, v FROM meta").all() as any[]).map((r) => [r.k, r.v]));
  if (!meta.has("seqTask")) return null;
  const tasks = (d.prepare("SELECT json FROM tasks ORDER BY id").all() as any[])
    .map((r) => normalizeTask(JSON.parse(r.json)));
  const history = (d.prepare("SELECT json FROM history ORDER BY id").all() as any[])
    .map((r) => normalizeHistory(JSON.parse(r.json)));
  const sshKeys = (d.prepare("SELECT json FROM ssh_keys ORDER BY id").all() as any[])
    .map((r) => normalizeSshKey(JSON.parse(r.json)));
  return {
    version: 1,
    seqTask: Number(meta.get("seqTask")) || 0,
    seqHistory: Number(meta.get("seqHistory")) || 0,
    seqKey: Number(meta.get("seqKey")) || 0,
    tasks, history, sshKeys,
    sshHostKeys: normalizeHostKeys(JSON.parse(meta.get("sshHostKeys") || "[]")),
    gist: normalizeGist(JSON.parse(meta.get("gist") || "null")),
  };
}

export function initStore(): void {
  fsSync.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  fsSync.mkdirSync(path.join(DATA_DIR, "profiles"), { recursive: true, mode: 0o700 });
  fsSync.mkdirSync(path.join(DATA_DIR, "screenshots"), { recursive: true, mode: 0o700 });
  try { fsSync.chmodSync(DATA_DIR, 0o700); } catch { /* 忽略 */ }
  const fromDb = loadFromDb();
  if (fromDb) {
    data = fromDb;
    console.log(`[store] ${DB_FILE} · ${data.tasks.length} 个任务 / ${data.history.length} 条历史`);
    return;
  }
  if (fsSync.existsSync(FILE)) {
    try {
      const raw = JSON.parse(fsSync.readFileSync(FILE, "utf8"));
      const seenIds = new Set<number>();
      const tasks: Task[] = (Array.isArray(raw.tasks) ? raw.tasks.map(normalizeTask) : [])
        .filter((t: Task) => t.id > 0 && !seenIds.has(t.id) && (seenIds.add(t.id), true));
      const alive = new Set(tasks.map((t) => t.id));
      // 启动即清孤儿历史并按每任务上限裁剪（历史版本/竞态遗留）
      let history: HistoryEntry[] = (Array.isArray(raw.history) ? raw.history.map(normalizeHistory) : [])
        .filter((h: HistoryEntry) => alive.has(h.task_id));
      const keepCount = new Map<number, number>();
      history = history.reverse().filter((h) => {
        const n = (keepCount.get(h.task_id) || 0) + 1;
        keepCount.set(h.task_id, n);
        return n <= HISTORY_KEEP;
      }).reverse();
      const sshKeys: SshKey[] = Array.isArray(raw.sshKeys)
        ? raw.sshKeys.map(normalizeSshKey).filter((k: SshKey) => k.id && k.name)
        : [];
      // enabled 但 next_run_at 为空/非法（旧数据遗留）重算，否则永远不执行
      for (const t of tasks) {
        if (t.enabled && (!t.next_run_at || !Number.isFinite(t.next_run_at))) {
          try { t.next_run_at = computeNextRun(t, Date.now(), TZ); } catch { t.next_run_at = null; }
        }
      }
      data = {
        version: 1,
        // 序号取「存量与现有最大 id」的较大者，防手改/半恢复后生成重复 id
        seqTask: Math.max(Number(raw.seqTask) || 0, tasks.reduce((m, t) => Math.max(m, t.id), 0)),
        seqHistory: Math.max(Number(raw.seqHistory) || 0, history.reduce((m, h) => Math.max(m, h.id), 0)),
        seqKey: Math.max(Number(raw.seqKey) || 0, sshKeys.reduce((m, k) => Math.max(m, k.id), 0)),
        tasks, history, sshKeys,
        sshHostKeys: normalizeHostKeys(raw.sshHostKeys),
        gist: normalizeGist(raw.gist),
      };
    } catch (e) {
      // 文件损坏时不静默丢数据：备份后从空库启动；备份含凭据，只保留最近一份
      const bak = FILE + ".corrupt." + Date.now();
      fsSync.copyFileSync(FILE, bak);
      try {
        for (const name of fsSync.readdirSync(DATA_DIR)) {
          if (name.startsWith("store.json.corrupt.") && path.join(DATA_DIR, name) !== bak) {
            fsSync.unlinkSync(path.join(DATA_DIR, name));
          }
        }
      } catch { /* 忽略 */ }
      console.error("[store] store.json 解析失败，已备份到 " + bak + "，从空库启动:", String(e));
      data = empty();
    }
  }
  try { fsSync.unlinkSync(FILE + ".tmp"); } catch { /* 无残留 */ }
  // 首次启动（或从旧 JSON 迁移）：全量写入 SQLite，旧文件改名保留
  persistSync(empty(), data);
  try { openDb().exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch { /* 忽略 */ }
  if (fsSync.existsSync(FILE)) {
    try {
      fsSync.chmodSync(FILE, 0o600);
      fsSync.renameSync(FILE, FILE + ".migrated.bak");
    } catch { /* 忽略 */ }
  }
  console.log(`[store] ${DB_FILE} · ${data.tasks.length} 个任务 / ${data.history.length} 条历史`);
}

export function read(): StoreData {
  return data;
}

function persistSync(prev: StoreData, draft: StoreData): void {
  const d = openDb();
  d.exec("BEGIN");
  try {
    const diffRows = (table: string, before: Array<{ id: number }>, after: Array<{ id: number }>) => {
      const beforeMap = new Map(before.map((r) => [r.id, r]));
      const afterIds = new Set(after.map((r) => r.id));
      const del = d.prepare(`DELETE FROM ${table} WHERE id=?`);
      for (const r of before) if (!afterIds.has(r.id)) del.run(r.id);
      return beforeMap;
    };
    const prevTasks = diffRows("tasks", prev.tasks, draft.tasks);
    const upTask = d.prepare("INSERT INTO tasks(id,json) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json");
    for (const t of draft.tasks) {
      const old = prevTasks.get(t.id);
      if (!old || JSON.stringify(old) !== JSON.stringify(t)) upTask.run(t.id, JSON.stringify(t));
    }
    const prevKeys = diffRows("ssh_keys", prev.sshKeys, draft.sshKeys);
    const upKey = d.prepare("INSERT INTO ssh_keys(id,json) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json");
    for (const k of draft.sshKeys) {
      const old = prevKeys.get(k.id);
      if (!old || JSON.stringify(old) !== JSON.stringify(k)) upKey.run(k.id, JSON.stringify(k));
    }
    // history 条目不可变：只插入新 id、删除消失 id
    const delHist = d.prepare("DELETE FROM history WHERE id=?");
    const insHist = d.prepare("INSERT OR IGNORE INTO history(id,task_id,run_at,ok,json) VALUES(?,?,?,?,?)");
    let i = 0, j = 0;
    while (i < prev.history.length || j < draft.history.length) {
      const a = prev.history[i], b = draft.history[j];
      if (b === undefined || (a !== undefined && a.id < b.id)) { delHist.run(a.id); i++; }
      else if (a === undefined || b.id < a.id) {
        insHist.run(b.id, b.task_id, b.run_at, b.ok, JSON.stringify(b)); j++;
      } else {
        // 配额清扫会把被删截图的 history.screenshot 清空，条目本身保留：
        // 同 id 仅该字段可变，变化时更新整行 json。
        if (a.screenshot !== b.screenshot) {
          d.prepare("UPDATE history SET json=? WHERE id=?").run(JSON.stringify(b), b.id);
        }
        i++; j++;
      }
    }
    const setMeta = d.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v");
    setMeta.run("seqTask", String(draft.seqTask));
    setMeta.run("seqHistory", String(draft.seqHistory));
    setMeta.run("seqKey", String(draft.seqKey));
    setMeta.run("gist", JSON.stringify(draft.gist));
    setMeta.run("sshHostKeys", JSON.stringify(draft.sshHostKeys));
    d.exec("COMMIT");
  } catch (e) {
    try { d.exec("ROLLBACK"); } catch { /* 忽略 */ }
    throw e;
  }
}

// 关机时等写队列排空，避免已确认的修改丢在半路
export function drainStore(): Promise<unknown> {
  return queue;
}

// 串行化所有写操作；fn 抛错时回滚内存快照，不落盘
export function mutate<T>(fn: (d: StoreData) => T | Promise<T>): Promise<T> {
  const job = queue.then(async () => {
    const snapshot = data;
    // history 条目从不原地修改（只增删），浅拷贝数组即可；旧实现逐条拷贝
    // 全部历史（任务数×200 条），每次启停/执行都要白拷一遍。
    // sshKeys / gist 会被原地改，必须深一层拷贝，否则抛错回滚不干净。
    const draft: StoreData = {
      ...data,
      tasks: data.tasks.map((t) => ({ ...t })),
      history: data.history.slice(),
      sshKeys: data.sshKeys.map((k) => ({ ...k })),
      sshHostKeys: data.sshHostKeys.map((k) => ({ ...k })),
      gist: { ...data.gist },
    };
    try {
      const r = await fn(draft);
      persistSync(snapshot, draft); // 增量事务落盘成功再切换内存
      data = draft;
      return r;
    } catch (e) {
      data = snapshot;
      throw e;
    }
  });
  queue = job.then(() => undefined, () => undefined);
  return job;
}

export function getTask(id: number): Task | undefined {
  return data.tasks.find((t) => t.id === id);
}

export function stats(): StoreStats {
  const since = Date.now() - 86400000;
  let runs24 = 0, ok24 = 0, enabled = 0;
  for (const t of data.tasks) if (t.enabled === 1) enabled++;
  for (const x of data.history) {
    if (x.run_at >= since) { runs24++; if (x.ok === 1) ok24++; }
  }
  return {
    tasks: data.tasks.length,
    enabled,
    runs24,
    rate24: runs24 ? Math.round((ok24 * 1000) / runs24) / 10 : null,
  };
}

// 返回因超限被裁掉的历史条目引用的截图文件名，调用方负责删文件，
// 否则截图只增不减、磁盘上全是无主文件。
export function insertHistory(d: StoreData, entry: Omit<HistoryEntry, "id">): string[] {
  d.seqHistory += 1;
  d.history.push({ id: d.seqHistory, ...entry });
  // 每任务仅保留最近 HISTORY_KEEP 条：从尾部计数、一次性重建数组，
  // 避免旧实现逐条 splice 的 O(n^2) 搬移。
  const keep = new Map<number, number>();
  const kept: HistoryEntry[] = [];
  const droppedShots: string[] = [];
  for (let i = d.history.length - 1; i >= 0; i--) {
    const h = d.history[i];
    const n = (keep.get(h.task_id) || 0) + 1;
    keep.set(h.task_id, n);
    if (n <= HISTORY_KEEP) kept.push(h);
    else if (h.screenshot) droppedShots.push(h.screenshot);
  }
  kept.reverse();
  d.history = kept;
  return droppedShots;
}

export function historyFor(taskId: number, limit: number): HistoryEntry[] {
  // history 按 id 递增追加，倒序收集即可，不必每次全量排序
  const out: HistoryEntry[] = [];
  for (let i = data.history.length - 1; i >= 0 && out.length < limit; i--) {
    if (data.history[i].task_id === taskId) out.push(data.history[i]);
  }
  return out;
}

export function profilesDir(): string { return path.join(DATA_DIR, "profiles"); }
export function screenshotsDir(): string { return path.join(DATA_DIR, "screenshots"); }

const SHOT_RE = /^task_\d+_\d+\.png$/;

// 删除指定截图文件（文件名严格白名单，防路径穿越）；失败静默，孤儿清扫会兜底
export async function removeScreenshots(names: string[]): Promise<void> {
  await Promise.all(names
    .filter((n) => SHOT_RE.test(n))
    .map((n) => fs.unlink(path.join(screenshotsDir(), n)).catch(() => undefined)));
}

// 任务删除时连带清理它的浏览器 profile（Cookie/localStorage）与全部截图。
// 旧实现只删任务与历史记录，profile 和截图永久留在磁盘上。
export async function removeTaskArtifacts(taskId: number, shotNames: string[]): Promise<void> {
  await removeScreenshots(shotNames);
  await Promise.all([
    fs.unlink(path.join(profilesDir(), `task_${taskId}.json`)).catch(() => undefined),
    fs.unlink(path.join(profilesDir(), `task_${taskId}.json.tmp`)).catch(() => undefined),
  ]);
}

// 孤儿清扫 + 磁盘配额：删掉不被任何现存历史引用的截图、不属于任何现存
// 任务的 profile 与崩溃残留 .tmp；总量超配额时按 mtime 从旧到新删。
// 启动时、Gist 拉取后、每 6 小时定期各跑一次。
// 配额：SCREENSHOT_MAX_MB（默认 200）、PROFILE_MAX_MB（默认 100），0 = 不限。
// 截图超限先删未引用，再删最旧的已引用并同步清空对应 history.screenshot
// （历史条目保留，日志里不再挂不存在的截图按钮）；profile 超限删最旧的
// 非运行中任务 profile（runningIds 由调用方传入，store 不反向依赖 scheduler）。
function quotaBytes(envName: string, defMb: number): number {
  const mb = parseFloat(process.env[envName] || "");
  const v = Number.isFinite(mb) ? mb : defMb;
  return v > 0 ? v * 1024 * 1024 : 0;
}

interface FileInfo { name: string; size: number; mtimeMs: number }

async function listFiles(dir: string): Promise<FileInfo[]> {
  const out: FileInfo[] = [];
  try {
    for (const name of await fs.readdir(dir)) {
      try {
        const st = await fs.stat(path.join(dir, name));
        if (st.isFile()) out.push({ name, size: st.size, mtimeMs: st.mtimeMs });
      } catch { /* 竞态删除，忽略 */ }
    }
  } catch { /* 目录不存在等，忽略 */ }
  return out;
}

export async function sweepOrphanArtifacts(
  runningIds: Set<number> = new Set(),
): Promise<{ screenshots: number; profiles: number }> {
  const alive = new Set(data.tasks.map((t) => t.id));
  const referenced = new Set(data.history.map((h) => h.screenshot).filter(Boolean));
  let shots = 0, profiles = 0;
  // 只删 10 分钟前的孤儿文件：正在执行的任务截图已落盘但 history 未插入时
  // 尚不被引用，清扫不能把在途文件删掉；profile 的 .tmp 同理。
  // 配额删除不受此限（总量已超限时优先保磁盘），但已引用截图从最旧删起。
  const cutoff = Date.now() - 10 * 60000;

  // ---- 截图：孤儿 + 配额
  const shotFiles = (await listFiles(screenshotsDir()))
    .filter((f) => SHOT_RE.test(f.name) || f.name.endsWith(".tmp"));
  let shotTotal = shotFiles.reduce((n, f) => n + f.size, 0);
  const shotQuota = quotaBytes("SCREENSHOT_MAX_MB", 200);
  const deletedShots = new Set<string>();
  const deleteShot = async (f: FileInfo) => {
    await fs.unlink(path.join(screenshotsDir(), f.name)).catch(() => undefined);
    deletedShots.add(f.name);
    shotTotal -= f.size;
    shots++;
  };
  for (const f of shotFiles) {
    if (((SHOT_RE.test(f.name) && !referenced.has(f.name)) || f.name.endsWith(".tmp")) &&
        f.mtimeMs < cutoff) {
      await deleteShot(f);
    }
  }
  if (shotQuota > 0 && shotTotal > shotQuota) {
    const rest = shotFiles.filter((f) => !deletedShots.has(f.name))
      .sort((a, b) => a.mtimeMs - b.mtimeMs);
    // 先删未引用的（在途文件也可能中招，但已超配额、且其 history 插入后
    // 截图按钮会 404，属可接受的极端情况），再删最旧的已引用
    for (const f of rest.filter((f) => !referenced.has(f.name))) {
      if (shotTotal <= shotQuota) break;
      await deleteShot(f);
    }
    const clearedRefs: string[] = [];
    for (const f of rest.filter((f) => referenced.has(f.name))) {
      if (shotTotal <= shotQuota) break;
      await deleteShot(f);
      clearedRefs.push(f.name);
    }
    if (clearedRefs.length) {
      const cleared = new Set(clearedRefs);
      await mutate((d) => {
        // history 条目浅拷贝后替换 screenshot，persistSync 同 id 更新该行
        d.history = d.history.map((h) =>
          cleared.has(h.screenshot) ? { ...h, screenshot: "" } : h);
      }).catch(() => undefined);
    }
  }

  // ---- profile：孤儿 + 配额
  const profFiles = (await listFiles(profilesDir()))
    .map((f) => ({ ...f, m: f.name.match(/^task_(\d+)\.json(\.tmp)?$/) }))
    .filter((f) => f.m);
  let profTotal = profFiles.reduce((n, f) => n + f.size, 0);
  const profQuota = quotaBytes("PROFILE_MAX_MB", 100);
  const deletedProfs = new Set<string>();
  const deleteProf = async (f: FileInfo) => {
    await fs.unlink(path.join(profilesDir(), f.name)).catch(() => undefined);
    deletedProfs.add(f.name);
    profTotal -= f.size;
    profiles++;
  };
  for (const f of profFiles) {
    const id = Number(f.m![1]);
    if ((!alive.has(id) || f.m![2]) && f.mtimeMs < cutoff) await deleteProf(f);
  }
  if (profQuota > 0 && profTotal > profQuota) {
    const rest = profFiles.filter((f) => !deletedProfs.has(f.name) && !f.m![2])
      .sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const f of rest) {
      if (profTotal <= profQuota) break;
      if (runningIds.has(Number(f.m![1]))) continue; // 运行中任务的 profile 不动
      await deleteProf(f);
    }
  }

  if (shots || profiles) {
    console.log(`[store] 清扫：删除截图 ${shots} 个、profile ${profiles} 个`);
  }
  return { screenshots: shots, profiles };
}
