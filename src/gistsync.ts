// gistsync.ts —— Gist 自动同步核心
// 场景：两台机器轮流值班（一台醒着一台休眠），各自跑一份 web-cron，靠 Gist 保持任务配置一致。
// 关键是三方对比（本地指纹 / Gist 指纹 / 同步基线），而不是「有差异就推」——
// 否则刚唤醒的机器 B 会把自己过时的配置推上去，覆盖机器 A 刚推送的新修改。
//   本地≠基线、Gist==基线 → 本地有新修改 → 推送
//   Gist≠基线、本地==基线 → 对方推过、本地是旧的 → 拉取（绝不推）
//   两边都≠基线         → 冲突 → 跳过并告警（等人工处理）
// 指纹只算任务配置字段，排除 id / 执行统计 / 时间戳等易变字段，任务跑一次不会被误判为修改。
import { createHash, createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { computeNextRun } from "./cron.js";
import { read, mutate, makeTask, taskDefaults, normalizeSshKey, sweepOrphanArtifacts } from "./store.js";
import { validateTask, type TaskFields } from "./validate.js";
import type { Task, StoreData, SshKey } from "./types.js";

const TZ = (() => {
  const tz = process.env.APP_TIMEZONE || "Asia/Shanghai";
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return tz; }
  catch { return "Asia/Shanghai"; }
})();
const MAX_REMOTE_TASKS = 1000;
const MAX_REMOTE_BYTES = 8 * 1024 * 1024;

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
  const seen = new Set<string>();
  const normalized = tasks.map(normalizeForHash).filter((t): t is Task => {
    if (t === null) return false;
    const k = t.name + "\n" + t.url; // 与 pull 去重口径一致，重复条目不进指纹
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return configHash(normalized, canonicalRemoteKeys(rawKeys));
}

function gistConfig() {
  return read().gist;
}

// ------------------------------------------------------------------ 可选加密
// GIST_ENCRYPTION_KEY 设置时推送内容 AES-256-GCM 加密（口令 SHA-256 派生
// 密钥、随机 IV），Gist 上只存密文——私密 Gist 明文含 SSH 私钥与任务密码，
// Token 泄露即全丢。格式 {enc:"aes-256-gcm", iv, data}（base64，data 含
// GCM tag 尾部 16 字节）。未设置保持明文兼容旧部署；拉取识别加密格式后
// 解密，未设/设错密钥明确报错且不覆盖本地。指纹始终基于明文，不受影响。
// 注意：多机同步时各机必须设同一口令；一台加密一台明文会互相覆盖格式。
function encryptionKey(): Buffer | null {
  const pass = process.env.GIST_ENCRYPTION_KEY || "";
  return pass ? createHash("sha256").update(pass, "utf8").digest() : null;
}

export function encryptGistContent(plain: string): string {
  const key = encryptionKey();
  if (!key) return plain;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final(), cipher.getAuthTag()]);
  return JSON.stringify({
    enc: "aes-256-gcm", iv: iv.toString("base64"), data: data.toString("base64"),
  });
}

// 返回明文；非加密格式原样返回。加密但无密钥/解密失败抛错（调用方中止，
// 绝不把密文当空配置处理）。
export function decryptGistContent(content: string): string {
  let d: any;
  try { d = JSON.parse(content); } catch { return content; }
  if (!d || d.enc !== "aes-256-gcm") return content;
  const key = encryptionKey();
  if (!key) {
    throw new Error("Gist 内容已加密，但本机未设置 GIST_ENCRYPTION_KEY，已中止同步");
  }
  try {
    const iv = Buffer.from(String(d.iv || ""), "base64");
    const raw = Buffer.from(String(d.data || ""), "base64");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    return Buffer.concat([
      decipher.update(raw.subarray(0, raw.length - 16)), decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new Error("Gist 内容解密失败：GIST_ENCRYPTION_KEY 不正确或内容损坏，已中止同步");
  }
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
// 返回 null = Gist 里没有该文件（与「文件存在但任务为空数组」严格区分）。
async function readCapped(r: Response, cap: number): Promise<string> {
  if (!r.body) {
    const t = await r.text();
    if (t.length > cap) throw new Error("Gist 内容过大（上限 8MB）");
    return t;
  }
  const reader = r.body.getReader();
  const decoder = new TextDecoder();
  let out = "", total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => undefined);
      throw new Error("Gist 内容过大（上限 8MB）");
    }
    out += decoder.decode(value, { stream: true });
  }
  return out + decoder.decode();
}

async function gistFileContent(j: any, token: string): Promise<string | null> {
  const f = j?.files?.[GIST_FILE];
  if (!f) return null;
  if (typeof f.content === "string" && f.content.length > MAX_REMOTE_BYTES) {
    throw new Error("Gist 内容过大（上限 8MB）");
  }
  if (f.truncated && f.raw_url) {
    // raw_url 只允许 https + githubusercontent.com 域才带 Authorization，
    // 防异常响应把 Token 发往任意主机。
    let u: URL;
    try { u = new URL(String(f.raw_url)); } catch { throw new Error("Gist raw_url 无效"); }
    const hostOk = u.protocol === "https:" &&
      (u.hostname === "githubusercontent.com" || u.hostname.endsWith(".githubusercontent.com"));
    const r = await fetch(u, {
      headers: hostOk ? gistHeaders(token) : { "user-agent": "web-cron" },
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    if (!r.ok) throw new Error("读取 Gist 全文失败: HTTP " + r.status);
    return await readCapped(r, MAX_REMOTE_BYTES);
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
  const content = encryptGistContent(JSON.stringify({
    app: "web-cron-node", version: 1, exported_at: now, tasks, sshKeys,
  }, null, 2));
  let r: Response;
  try {
    r = g.gist_id
      ? await fetch(`${GIST_API}/${encodeURIComponent(g.gist_id)}`, {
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
  await setGist({ gist_id, baseline_hash: hash, synced_at: now, last_result: reason });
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
  for (const rk of rawKeys) {
    if (next.length >= 50) break;
    const k = normalizeSshKey(rk);
    if (!k.name || k.name.length > 100 || !k.private_key ||
        k.private_key.length > 65536 || k.passphrase.length > 256 || seen.has(k.name)) continue;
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
    r = await fetch(`${GIST_API}/${encodeURIComponent(g.gist_id)}`, {
      headers: gistHeaders(g.token), signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
  } catch (e: any) {
    throw new Error("无法访问 GitHub API：" + String(e?.message || e));
  }
  if (!r.ok) throw new Error(await gistError(r));
  const j = await r.json() as any;
  const rawContent = await gistFileContent(j, g.token);
  if (rawContent === null) throw new Error(`Gist 中没有找到 ${GIST_FILE}`);
  const content = decryptGistContent(rawContent); // 加密且无/错密钥时抛错中止
  let d: any;
  try { d = JSON.parse(content); } catch { throw new Error("Gist 备份内容不是合法 JSON"); }
  if (!Array.isArray(d?.tasks)) throw new Error("Gist 备份中没有任务数据");
  // 合法空数组 = 对方删光了全部任务，拉取应传播删除（清空本地），
  // 与文件缺失/内容损坏严格区分，后两者绝不清空。
  const tasks = d.tasks;
  if (tasks.length > MAX_REMOTE_TASKS) {
    throw new Error(`Gist 备份任务过多（${tasks.length}，上限 ${MAX_REMOTE_TASKS}）`);
  }
  let imported = 0, skipped = 0;
  await mutate((store: StoreData) => {
    const used = new Set<number>();
    const seenKeys = new Set<string>();
    const nextTasks: Task[] = [];
    for (const raw of tasks) {
      let f: TaskFields;
      try { f = validateTask(raw); } catch { skipped++; continue; }
      const dedupKey = f.name + "\n" + f.url;
      if (seenKeys.has(dedupKey)) { skipped++; continue; }
      seenKeys.add(dedupKey);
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
    // 远端有条目但全部校验失败时中止，绝不能把本地任务清空（内容损坏/三版
    // 共用一个 Gist 且条目不兼容时最容易触发）；合法空数组不在此列。
    if (tasks.length > 0 && imported === 0) {
      throw new Error("Gist 备份中没有可导入的任务，已取消拉取");
    }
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

// 三方对比决策 + 执行全程持同一把同步锁：旧实现决策在锁外、只有最后
// push/pull 入锁，手动推/拉可插入决策与执行之间按过期状态覆盖新状态。
// 锁内调用 Inner 版避免自死锁。远端三态严格区分：
//   文件缺失（remoteHash=""）→ 本地重新推送恢复
//   合法空数组（remoteHash=空配置指纹）→ 对方删光，拉取传播删除
//   解析失败/超限 → 中止本轮，绝不反向覆盖
async function autoSyncOnce(): Promise<string | null> {
  return withSyncLock(async () => {
    const now = Date.now();
    const g = gistConfig();
    if (!g.token || !g.auto) return null;
    if (!g.gist_id) {
      if (!read().tasks.length && !read().sshKeys.length) return null;
      await pushCoreInner(now, "已推送");
      return "pushed";
    }
    let resp: Response;
    try {
      resp = await fetch(`${GIST_API}/${encodeURIComponent(g.gist_id)}`, {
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
    let content: string | null;
    try {
      content = await gistFileContent(j, g.token);
    } catch (e: any) {
      await recordResult("自动同步失败：" + String(e?.message || e));
      return null;
    }
    let remoteHash = ""; // 文件缺失
    if (content !== null) {
      let plain: string;
      try { plain = decryptGistContent(content); } catch (e: any) {
        await recordResult("自动同步失败：" + String(e?.message || e));
        return null;
      }
      let d: any;
      try { d = JSON.parse(plain); } catch {
        await recordResult("自动同步失败：Gist 内容不是合法 JSON，已跳过");
        return null;
      }
      if (!Array.isArray(d?.tasks)) {
        await recordResult("自动同步失败：Gist 内容缺少任务数组，已跳过");
        return null;
      }
      if (d.tasks.length > MAX_REMOTE_TASKS) {
        await recordResult(`自动同步失败：Gist 任务过多（上限 ${MAX_REMOTE_TASKS}），已跳过`);
        return null;
      }
      // 缺 sshKeys 字段（旧版本推送）：指纹按本地密钥算，避免误判远端删了密钥
      const remoteKeys = Array.isArray(d.sshKeys) ? d.sshKeys : read().sshKeys;
      remoteHash = hashLikeLocal(d.tasks, remoteKeys);
    }

    const store = read();
    const localHash = configHash(store.tasks, store.sshKeys);
    const base = g.baseline_hash;

    if (!base) {
      // 本机从未与该 Gist 同步过：以 Gist 为准（新机器加入轮换直接拿最新配置）
      if (remoteHash && remoteHash === localHash) {
        await setGist({ baseline_hash: remoteHash, synced_at: now, last_result: "已建立基线" });
        return "baseline";
      }
      if (!remoteHash) {
        await pushCoreInner(now, "已推送");
        return "pushed";
      }
      await pullCoreInner(now, "已拉取");
      return "pulled";
    }

    if (remoteHash && localHash === remoteHash) {
      if (base !== localHash) {
        await setGist({ baseline_hash: localHash, synced_at: now, last_result: "已同步" });
      }
      return "same";
    }
    const localChanged = localHash !== base;
    const remoteChanged = remoteHash !== base;
    if (!localChanged && !remoteChanged) return "same";
    if (localChanged && !remoteChanged) {
      await pushCoreInner(now, "已推送");
      return "pushed";
    }
    if (remoteChanged && !localChanged) {
      if (!remoteHash) {
        await pushCoreInner(now, "已推送"); // 文件被删：本地是最后一致状态，推回去
        return "pushed";
      }
      await pullCoreInner(now, "已拉取"); // 含合法空数组：传播删光
      return "pulled";
    }
    await recordResult("⚠ 冲突：本地与 Gist 都有修改，已跳过自动同步，请手动选择上传或下载");
    return "conflict";
  });
}

// 单飞行 + pending 合并：同步期间的新触发不丢弃，当前轮结束后立刻补跑一轮
// （旧实现直接 return，本地修改只能等兜底轮询，最长 interval_min 分钟）。
let syncPending = false;
async function autoSync(trigger: "mutation" | "timer"): Promise<void> {
  if (syncRunning) { syncPending = true; return; }
  syncRunning = true;
  try {
    do {
      syncPending = false;
      try {
        await autoSyncOnce();
      } catch (e: any) {
        await recordResult("自动同步失败：" + String(e?.message || e)).catch(() => undefined);
      }
    } while (syncPending);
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
