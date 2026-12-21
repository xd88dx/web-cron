// gistsync.ts —— Gist 自动同步核心
// 场景：两台机器轮流值班（一台醒着一台休眠），各自跑一份 web-cron，靠 Gist 保持任务配置一致。
// 关键是三方对比（本地指纹 / Gist 指纹 / 同步基线），而不是「有差异就推」——
// 否则刚唤醒的机器 B 会把自己过时的配置推上去，覆盖机器 A 刚推送的新修改。
//   本地≠基线、Gist==基线 → 本地有新修改 → 推送
//   Gist≠基线、本地==基线 → 对方推过、本地是旧的 → 拉取（绝不推）
//   两边都≠基线         → 冲突 → 跳过并告警（等人工处理）
// 指纹只算任务配置字段，排除 id / 执行统计 / 时间戳等易变字段，任务跑一次不会被误判为修改。
import { createHash } from "node:crypto";
import { computeNextRun } from "./cron.js";
import { read, mutate, makeTask, taskDefaults, normalizeSshKey, sweepOrphanArtifacts } from "./store.js";
import { validateTask, type TaskFields } from "./validate.js";
import type { Task, StoreData, SshKey } from "./types.js";

const TZ = process.env.APP_TIMEZONE || "Asia/Shanghai";

export const GIST_API = "https://api.github.com/gists";
export const GIST_FILE = "web-cron.json";

// GitHub 请求超时：GFW 对 api.github.com 的连接黑洞会让无超时的 fetch 长时间挂起，
// 卡住自动同步的单飞行标志，导致后续检查全部静默跳过
const GITHUB_TIMEOUT_MS = 15000;

// ------------------------------------------------------------------ 配置指纹

// 参与指纹的配置字段（顺序固定，三版语义一致；各版本可按自身字段增删，只需自洽）
const CONFIG_FIELDS = [
  "name", "group", "url", "method", "headers", "body",
  "schedule_type", "interval_minutes", "cron_expr", "jitter_minutes",
  "timeout_seconds", "retries", "enabled", "sort_order",
  "mode", "browser_wait_until", "browser_wait_selector", "browser_assert",
  "browser_dwell_ms", "browser_proxy", "browser_ua",
  "browser_screenshot", "http_fallback_browser",
  "ssh_host", "ssh_port", "ssh_user", "ssh_command",
  "ssh_random_noop",
  "ssh_auth", "ssh_password", "ssh_key_name",
] as const;

// 规范化：按 (sort_order, id) 排序后投影固定字段，保证同一数据稳定得到同一串
function canonicalConfig(tasks: Task[]): unknown[] {
  return [...tasks]
    .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0) || a.id - b.id)
    .map((t) => {
      const o: Record<string, unknown> = {};
      for (const k of CONFIG_FIELDS) o[k] = (t as unknown as Record<string, unknown>)[k] ?? null;
      return o;
    });
}

// 密钥指纹：只算 name + 内容（private_key/passphrase）；id/created_at 是本机序号，不参与。
// 私钥随 Gist 明文同步（私密 Gist，与任务密码同威胁模型）；导出备份仍不含密钥。
const KEY_FIELDS = ["name", "private_key", "passphrase"] as const;

type KeyFingerprint = Pick<SshKey, "name" | "private_key" | "passphrase">;

function normKey(name: unknown, private_key: unknown, passphrase: unknown): KeyFingerprint {
  return {
    name: String(name || "").trim(),
    private_key: String(private_key || "").replace(/\r\n/g, "\n"),
    passphrase: String(passphrase || ""),
  };
}

function canonicalKeys(keys: KeyFingerprint[]): unknown[] {
  return [...keys]
    .map((k) => normKey(k.name, k.private_key, k.passphrase))
    .filter((k) => k.name)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((k) => {
      const o: Record<string, unknown> = {};
      for (const f of KEY_FIELDS) o[f] = (k as Record<string, unknown>)[f] ?? null;
      return o;
    });
}

// Gist 上的原始密钥 JSON 用同一套规范化，保证两侧指纹可比
function canonicalRemoteKeys(rawKeys: any[]): KeyFingerprint[] {
  const list: KeyFingerprint[] = [];
  for (const rk of rawKeys) {
    const k = rk && typeof rk === "object" ? rk : {};
    const n = normKey(k.name, k.private_key, k.passphrase);
    if (n.name) list.push(n);
  }
  list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return list;
}

export function configHash(tasks: Task[], keys: KeyFingerprint[] = []): string {
  return createHash("sha256")
    .update(JSON.stringify([...canonicalConfig(tasks), ...canonicalKeys(keys)]), "utf8")
    .digest("hex");
}

// Gist 上的原始 JSON 先过与本地一致的规范化（validate + 默认值 + enabled/sort_order），
// 再算指纹——否则「null vs ""」这类规范化差异会让两边指纹永远对不上，造成反复空拉。
function normalizeForHash(raw: any): Task | null {
  let f: TaskFields;
  try { f = validateTask(raw); } catch { return null; }
  const t = { ...taskDefaults(), ...f } as Task;
  t.enabled = raw && raw.enabled === 0 ? 0 : 1;
  t.sort_order = Number(raw?.sort_order) > 0 ? Number(raw.sort_order) : 0;
  return t;
}

export function hashLikeLocal(tasks: any[], rawKeys: any[] = []): string {
  const normalized = tasks.map(normalizeForHash).filter((t): t is Task => t !== null);
  return configHash(normalized, canonicalRemoteKeys(rawKeys));
}

function gistConfig() {
  return read().gist;
}

// ------------------------------------------------------------------ GitHub API

function gistHeaders(token: string): Record<string, string> {
  return {
    "authorization": `Bearer ${token}`,
    "accept": "application/vnd.github+json",
    "user-agent": "web-cron",
    "content-type": "application/json",
  };
}

async function gistError(r: Response): Promise<string> {
  if (r.status === 401) return "GitHub Token 无效或缺少 gist 权限";
  if (r.status === 403) return "GitHub API 拒绝访问（可能限流，或 Token 无 gist 权限）";
  if (r.status === 404) return "Gist 不存在，请检查 Gist ID";
  return "GitHub API HTTP " + r.status;
}

// GitHub Gist API 单文件 content 超过约 1MB 会截断并带 truncated + raw_url，
// 必须走 raw_url 拉全文，否则 JSON 解析失败、自动同步还会误判远端为空反向覆盖。
async function gistFileContent(j: any, token: string): Promise<string> {
  const f = j?.files?.[GIST_FILE];
  if (!f) return "";
  if (f.truncated && f.raw_url) {
    const r = await fetch(f.raw_url, {
      headers: gistHeaders(token), signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    if (!r.ok) throw new Error("读取 Gist 全文失败: HTTP " + r.status);
    return await r.text();
  }
  return typeof f.content === "string" ? f.content : "";
}

async function setGist(patch: Partial<ReturnType<typeof gistConfig>>): Promise<void> {
  await mutate((st) => { Object.assign(st.gist, patch); });
}

// ------------------------------------------------------------------ 推 / 拉核心（端点与自动同步共用）

export interface SyncOutcome {
  action: "pushed" | "pulled" | "created";
  imported?: number;
  skipped?: number;
  gist_id: string;
  html_url?: string;
}

// 手动推/拉与自动同步共用单飞行锁，排队执行，避免并发覆盖配置与基线
let syncChain: Promise<unknown> = Promise.resolve();
function withSyncLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = syncChain.then(fn, fn);
  syncChain = run.then(() => undefined, () => undefined);
  return run;
}

// 上传：无 gist_id 时自动创建私密 Gist 并把 id 回写到本地配置
export function pushCore(now: number, reason: string): Promise<SyncOutcome> {
  return withSyncLock(() => pushCoreInner(now, reason));
}
async function pushCoreInner(now: number, reason: string): Promise<SyncOutcome> {
  const g = gistConfig();
  if (!g.token) throw new Error("请先填写 GitHub Token（ghp_ xxx）");
  const tasks = read().tasks;
  const sshKeys = read().sshKeys;
  const hash = configHash(tasks, sshKeys);
  const content = JSON.stringify({
    app: "web-cron-node", version: 1, exported_at: now, tasks, sshKeys,
  }, null, 2);
  let r: Response;
  try {
    r = g.gist_id
      ? await fetch(`${GIST_API}/${g.gist_id}`, {
          method: "PATCH", headers: gistHeaders(g.token),
          signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
          body: JSON.stringify({ files: { [GIST_FILE]: { content } } }),
        })
      : await fetch(GIST_API, {
          method: "POST", headers: gistHeaders(g.token),
          signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
          body: JSON.stringify({
            description: "web-cron", public: false,
            files: { [GIST_FILE]: { content } },
          }),
        });
  } catch (e: any) {
    throw new Error("无法访问 GitHub API：" + String(e?.message || e));
  }
  if (!r.ok) throw new Error(await gistError(r));
  const j = await r.json() as any;
  const gist_id = String(j.id || g.gist_id || "");
  const patch: Partial<ReturnType<typeof gistConfig>> = {
    gist_id, baseline_hash: hash, synced_at: now, last_result: reason,
  };
  if (gist_id !== g.gist_id) patch.gist_id = gist_id;
  await setGist(patch);
  return { action: g.gist_id ? "pushed" : "created", gist_id, html_url: j.html_url || "" };
}

// 密钥合并：以 Gist 集合为准整体替换（同名沿用本地 id）。
// 旧实现保留本地多余密钥，导致在一台机器删掉的私钥会被另一台推回 Gist 复活；
// 拉取要么是用户手动覆盖、要么是自动同步确认本地未改时才发生，整体替换安全。
// 返回新增数量；调用方需在 mutate 草稿里执行。
export function mergeRemoteKeys(store: StoreData, rawKeys: any, now: number): number {
  // 远端缺 sshKeys 字段（旧版本推送）时不动本地密钥；字段存在（含空数组）才以远端为准
  if (!Array.isArray(rawKeys)) return 0;
  let added = 0;
  const localByName = new Map(store.sshKeys.map((k) => [k.name, k]));
  const next: SshKey[] = [];
  const seen = new Set<string>();
  for (const rk of Array.isArray(rawKeys) ? rawKeys : []) {
    const k = normalizeSshKey(rk);
    if (!k.name || !k.private_key || seen.has(k.name)) continue;
    seen.add(k.name);
    const hit = localByName.get(k.name);
    if (hit) {
      next.push({ ...hit, private_key: k.private_key, passphrase: k.passphrase });
    } else {
      store.seqKey += 1;
      next.push({ id: store.seqKey, name: k.name, private_key: k.private_key,
        passphrase: k.passphrase, created_at: now });
      added++;
    }
  }
  store.sshKeys = next;
  return added;
}

// 下载：智能合并。名称+URL 相同的老任务原位更新（沿用 id 与执行日志，统计/创建时间保留），
// 其余按 Gist 新建（全新 id 续号）；被替换任务留下的孤儿日志一并清理。
// 拉取后本地任务配置与 Gist 完全一致，基线指纹成立，不会引发无谓的反向推送。
export function pullCore(now: number, reason: string): Promise<SyncOutcome> {
  return withSyncLock(() => pullCoreInner(now, reason));
}
async function pullCoreInner(now: number, reason: string): Promise<SyncOutcome> {
  const g = gistConfig();
  if (!g.token) throw new Error("请先填写 GitHub Token（ghp_ xxx）");
  if (!g.gist_id) throw new Error("还没有 Gist ID，可先执行「上传到 Gist」自动创建");
  let r: Response;
  try {
    r = await fetch(`${GIST_API}/${g.gist_id}`, {
      headers: gistHeaders(g.token), signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
  } catch (e: any) {
    throw new Error("无法访问 GitHub API：" + String(e?.message || e));
  }
  if (!r.ok) throw new Error(await gistError(r));
  const j = await r.json() as any;
  const content = await gistFileContent(j, g.token);
  if (!content) throw new Error(`Gist 中没有找到 ${GIST_FILE}`);
  let d: any;
  try { d = JSON.parse(content); } catch { throw new Error("Gist 备份内容不是合法 JSON"); }
  const tasks = Array.isArray(d?.tasks) ? d.tasks : [];
  if (!tasks.length) throw new Error("Gist 备份中没有任务数据");
  let imported = 0, skipped = 0;
  await mutate((store: StoreData) => {
    const used = new Set<number>();
    const nextTasks: Task[] = [];
    for (const raw of tasks) {
      let f: TaskFields;
      try { f = validateTask(raw); } catch { skipped++; continue; }
      const enabled = raw.enabled === 0 ? 0 : 1;
      // 保留备份里的排序（0/缺失按 0，列表按 id 兜底）；不发明新值，保证拉取后指纹与 Gist 一致
      const so = Number(raw.sort_order) > 0 ? Number(raw.sort_order) : 0;
      const hit = store.tasks.find(
        (t) => !used.has(t.id) && t.name === f.name && t.url === f.url,
      );
      if (hit) {
        // 原位更新：id / created_at / 执行统计 / 日志关联全部保留，配置以 Gist 为准
        used.add(hit.id);
        const merged: Task = {
          ...hit, ...f, enabled, sort_order: so, updated_at: now,
          next_run_at: enabled ? computeNextRun({ ...hit, ...f }, now, TZ) : null,
        };
        nextTasks.push(merged);
      } else {
        store.seqTask += 1;
        const t = makeTask(store.seqTask, f, now);
        t.enabled = enabled;
        if (!enabled) t.next_run_at = null;
        t.sort_order = so;
        nextTasks.push(t);
      }
      imported++;
    }
    // 远端条目全部校验失败时中止，绝不能把本地任务清空（内容损坏/三版共用
    // 一个 Gist 且条目不兼容时最容易触发）；抛错触发 mutate 回滚，不落盘。
    if (imported === 0) throw new Error("Gist 备份中没有可导入的任务，已取消拉取");
    store.tasks = nextTasks;
    mergeRemoteKeys(store, d?.sshKeys, now);
    // 清理孤儿日志：不被任何现存任务引用的历史（含历史拉取遗留的）一次性扫掉
    const alive = new Set(nextTasks.map((t) => t.id));
    store.history = store.history.filter((h) => alive.has(h.task_id));
  });
  // 被替换/删除任务的截图与 profile 一并清掉
  await sweepOrphanArtifacts().catch(() => undefined);
  await setGist({
    baseline_hash: hashLikeLocal(tasks, Array.isArray(d?.sshKeys) ? d.sshKeys : []),
    synced_at: now, last_result: reason,
  });
  return { action: "pulled", imported, skipped, gist_id: g.gist_id };
}

// ------------------------------------------------------------------ 自动同步

let syncRunning = false;
let mutationTimer: NodeJS.Timeout | null = null;
let lastCheckAt = 0;
let checkTimer: NodeJS.Timeout | null = null;

async function recordResult(msg: string): Promise<void> {
  if (gistConfig().last_result === msg) return; // 冲突等状态每轮重复时不反复全量落盘
  await setGist({ synced_at: Date.now(), last_result: msg });
}

// 三方对比决策。返回 null 表示无需动作（未启用 / 单飞行中）
async function autoSyncOnce(trigger: "mutation" | "timer"): Promise<string | null> {
  const now = Date.now();
  const g = gistConfig();
  if (!g.token || !g.auto) return null;
  if (!g.gist_id) {
    // 从未推过：本地有任务就直接推（建立基线），空则无事可做
    if (!read().tasks.length) return null;
    await pushCore(now, "已推送");
    return "pushed";
  }
  // 拉取 Gist 现状
  let resp: Response;
  try {
    resp = await fetch(`${GIST_API}/${g.gist_id}`, {
      headers: gistHeaders(g.token), signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
  } catch (e: any) {
    await recordResult("自动同步失败：无法访问 GitHub API：" + String(e?.message || e));
    return null;
  }
  if (!resp.ok) {
    await recordResult("自动同步失败：" + await gistError(resp));
    return null;
  }
  const j = await resp.json() as any;
  let remoteTasks: any[] | null = null;
  let remoteKeys: any[] = [];
  let content = "";
  try {
    content = await gistFileContent(j, g.token);
  } catch (e: any) {
    await recordResult("自动同步失败：" + String(e?.message || e));
    return null;
  }
  if (content) {
    try {
      const d = JSON.parse(content);
      if (Array.isArray(d?.tasks)) remoteTasks = d.tasks;
      if (Array.isArray(d?.sshKeys)) remoteKeys = d.sshKeys;
    } catch {
      // 内容损坏必须中止本轮：旧实现按远端为空处理，会反向推送覆盖远端
      await recordResult("自动同步失败：Gist 内容不是合法 JSON，已跳过");
      return null;
    }
  }
  const remoteHash = remoteTasks && remoteTasks.length
    ? hashLikeLocal(remoteTasks, remoteKeys) : "";

  const store = read();
  const localHash = configHash(store.tasks, store.sshKeys);
  const base = g.baseline_hash;

  if (!base) {
    // 本机从未与该 Gist 同步过：以 Gist 为准（新机器加入轮换直接拿最新配置）
    if (remoteHash === localHash) {
      await setGist({ baseline_hash: remoteHash, synced_at: now, last_result: "已建立基线" });
      return "baseline";
    }
    if (!remoteHash) {
      if (!localHash) return null;
      await pushCore(now, "已推送");
      return "pushed";
    }
    await pullCore(now, "已拉取");
    return "pulled";
  }

  if (localHash === remoteHash) {
    // 两边已一致但基线旧（如上次推成功后写基线失败）：直接对齐基线，
    // 否则会被误判为「两边都改」永久冲突。
    if (base !== localHash) {
      await setGist({ baseline_hash: localHash, synced_at: now, last_result: "已同步" });
    }
    return "same";
  }
  const localChanged = localHash !== base;
  const remoteChanged = remoteHash !== base;
  if (!localChanged && !remoteChanged) return "same";
  if (localChanged && !remoteChanged) {
    await pushCore(now, "已推送");
    return "pushed";
  }
  if (remoteChanged && !localChanged) {
    if (!remoteHash) {
      // Gist 上文件被删：本地是最后一致状态，重新推上去
      await pushCore(now, "已推送");
      return "pushed";
    }
    await pullCore(now, "已拉取");
    return "pulled";
  }
  // 两边都改过：跳过并告警，等人工选择上传或下载
  await recordResult("⚠ 冲突：本地与 Gist 都有修改，已跳过自动同步，请手动选择上传或下载");
  return "conflict";
}

// 单飞行 + 免重入；错误落进 last_result，不抛出
async function autoSync(trigger: "mutation" | "timer"): Promise<void> {
  if (syncRunning) return;
  syncRunning = true;
  try {
    await autoSyncOnce(trigger);
  } catch (e: any) {
    await recordResult("自动同步失败：" + String(e?.message || e)).catch(() => undefined);
  } finally {
    syncRunning = false;
  }
}

// 任务增删改后立即检查（短暂去抖合并连续编辑）；不阻塞 HTTP 响应
export function scheduleMutationSync(): void {
  if (mutationTimer) clearTimeout(mutationTimer);
  mutationTimer = setTimeout(() => {
    mutationTimer = null;
    autoSync("mutation").catch(() => undefined);
  }, 1500);
}

// 兜底轮询：每 60s 醒一次，按配置的间隔节流（负责「唤醒后追平对方」）
async function timerTick(): Promise<void> {
  const g = gistConfig();
  if (!g.token || !g.auto) return;
  const intervalMs = Math.max(1, g.interval_min) * 60000;
  if (Date.now() - lastCheckAt < intervalMs - 1500) return;
  lastCheckAt = Date.now();
  await autoSync("timer");
}

export function startAutoSync(): void {
  if (checkTimer) return;
  // 启动即检查一次（进程唤醒/重启后立刻追平），之后每 60s 节流检查
  setTimeout(() => { timerTick().catch(() => undefined); }, 3000);
  checkTimer = setInterval(() => {
    timerTick().catch((e) => console.error("[gistsync] tick error: " + String(e)));
  }, 60000);
}

export function stopAutoSync(): void {
  if (checkTimer) clearInterval(checkTimer);
  if (mutationTimer) clearTimeout(mutationTimer);
  checkTimer = null;
  mutationTimer = null;
}
