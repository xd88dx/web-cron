// scheduler.ts —— 定时调度与执行编排
// 防重核心：tick 时「先占坑」—— 在同一个原子写里把 next_run_at 推进到下次，
// 再异步执行。即使单个任务拖过多个触发窗口，也不会被重复捞起。
// Node 单进程单事件循环，天然没有多 worker 各起一份调度器的问题。
import { computeNextRun } from "./cron.js";
import { doHttp, shouldFallback } from "./http.js";
import { doSsh } from "./ssh.js";
import { browserState, executeBrowser } from "./browser.js";
import { mutate, read, insertHistory, getTask, removeScreenshots, removeTaskArtifacts } from "./store.js";
import type { Task, ExecResult } from "./types.js";

const TZ = (() => {
  const tz = process.env.APP_TIMEZONE || "Asia/Shanghai";
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return tz; }
  catch { return "Asia/Shanghai"; }
})();
const TICK_MS = 5000;
const running = new Set<number>();
// 全局执行并发上限：浏览器另有信号量，HTTP/SSH 到期扎堆时不无限开连接
const MAX_CONCURRENT = Math.max(1, parseInt(process.env.MAX_CONCURRENT_TASKS || "10", 10) || 10);
let activeExec = 0;
const execWaiters: Array<() => void> = [];
// 等待队列有界：旧实现无界排队，claim 后排队数小时、手动执行 409、
// 关机强退且该期触发已被推进不补跑。超限时 tick 不 claim（保持到期，
// 下一轮再派发）；手动执行超限直接报错而非无限挂连接。
const MAX_QUEUE = 200;
export function execQueueFull(): boolean {
  return activeExec >= MAX_CONCURRENT && execWaiters.length >= MAX_QUEUE;
}
async function acquireExec(): Promise<void> {
  if (activeExec < MAX_CONCURRENT) { activeExec++; return; }
  if (execWaiters.length >= MAX_QUEUE) throw new Error("执行队列已满，请稍后再试");
  await new Promise<void>((r) => execWaiters.push(r));
}
function releaseExec(): void {
  const next = execWaiters.shift();
  if (next) next();
  else activeExec--;
}
export function runningCount(): number { return running.size; }

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export function isRunning(id: number): boolean { return running.has(id); }
export function runningIds(): Set<number> { return new Set(running); }

// 单次执行：按 mode 分派，并处理「自动升级」与「环境降级」
async function executeOnce(task: Task): Promise<ExecResult> {
  if (task.mode === "ssh") {
    const res = await doSsh(task, read().sshKeys, {
      list: read().sshHostKeys,
      record: async (hostport, fingerprint) => {
        await mutate((d) => {
          if (!d.sshHostKeys.some((k) => k.hostport === hostport)) {
            d.sshHostKeys.push({ hostport, fingerprint, first_seen: Date.now() });
          }
        });
      },
    });
    res.note = "SSH 命令";
    return res;
  }

  const capable = browserState().capable;
  const wantBrowser = task.mode === "browser";

  if (wantBrowser && !capable) {
    const res = await doHttp(task);
    res.degraded = true;
    res.note = "本应使用浏览器仿真，当前环境无 Chromium，已自动降级为 HTTP";
    if (!res.error) res.error = "已降级为 HTTP（当前环境不支持浏览器仿真）";
    return res;
  }

  if (wantBrowser) {
    const res = await executeBrowser(task);
    res.note = "真实浏览器仿真（Chromium）" + (res.note ? " · " + res.note : "");
    return res;
  }

  const res = await doHttp(task);
  res.note = "HTTP 请求";
  if (!res.ok && task.http_fallback_browser && shouldFallback(res)) {
    if (browserState().capable) {
      const br = await executeBrowser(task);
      br.note = "HTTP 触发反爬信号 → 已自动升级为浏览器仿真重试" + (br.note ? " · " + br.note : "");
      return br;
    }
    res.note = "HTTP 请求（需浏览器升级，但当前环境不支持）";
    res.error = (res.error ? res.error + " · " : "") + "需浏览器仿真但当前环境不支持，未自动升级";
  }
  return res;
}

async function runWithRetries(task: Task): Promise<ExecResult> {
  const attempts = Math.max(0, Number(task.retries) || 0) + 1;
  let res: ExecResult | null = null;
  for (let i = 0; i < attempts; i++) {
    res = await executeOnce(task);
    if (res.ok) break;
    if (i < attempts - 1) await sleep(Math.min(5000, 2 ** i * 1000));
  }
  return res!;
}

export async function executeTask(
  taskId: number,
  opts: { now?: number } = {},
): Promise<ExecResult | null> {
  const task = getTask(taskId);
  if (!task) return null;
  // 防重入在这里统一占坑：旧实现只有调度 tick 把 id 放进 running，
  // 手动「立即执行」不入 set，接口层的 isRunning 检查永远为假，
  // 连点或与定时触发撞车会并发执行同一任务。检查与占坑之间无 await，单线程下原子。
  if (running.has(taskId)) return null;
  running.add(taskId);
  try {
    return await executeTaskInner(task, opts);
  } finally {
    running.delete(taskId);
  }
}

async function executeTaskInner(
  task: Task,
  opts: { now?: number },
): Promise<ExecResult> {
  const taskId = task.id;
  const snapshot: Task = { ...task };
  await acquireExec();
  let res: ExecResult;
  try {
    res = await runWithRetries(snapshot);
  } finally {
    releaseExec();
  }
  const now = Date.now();

  let droppedShots: string[] = [];
  await mutate((d) => {
    const t = d.tasks.find((x) => x.id === taskId);
    if (!t) return;
    t.last_run_at = now;
    t.last_ok = res.ok ? 1 : 0;
    t.last_status_code = res.status_code;
    t.last_duration_ms = res.duration_ms;
    t.last_error = res.error;
    t.last_mode = res.mode;
    t.last_final_url = res.final_url;
    t.last_page_title = res.page_title;
    t.last_challenge = res.challenge ? 1 : 0;
    t.success_count += res.ok ? 1 : 0;
    t.fail_count += res.ok ? 0 : 1;
    droppedShots = insertHistory(d, {
      task_id: taskId, task_name: t.name, run_at: now,
      ok: res.ok ? 1 : 0, status_code: res.status_code,
      duration_ms: res.duration_ms, error: res.error, snippet: res.snippet,
      mode: res.mode, final_url: res.final_url, page_title: res.page_title,
      challenge: res.challenge ? 1 : 0, screenshot: res.screenshot,
      degraded: res.degraded ? 1 : 0, note: res.note,
    });
  });
  if (droppedShots.length) await removeScreenshots(droppedShots);
  // 执行期间任务被删：history 已丢弃，本次写出的截图/profile 一并清掉不留孤儿
  if (!getTask(taskId)) {
    await removeTaskArtifacts(taskId, res.screenshot ? [res.screenshot] : []);
  }
  return res;
}

export async function tick(): Promise<void> {
  const now = Date.now();
  // 快速路径：绝大多数 tick 没有到期任务，不触发落盘。
  // 正在执行的任务不算到期派发：不推进它的 next_run_at，执行完后下一轮
  // tick 再补跑，避免长执行把定时触发静默吞掉。
  const hasDue = read().tasks.some(
    (t) => t.enabled === 1 && t.next_run_at !== null && t.next_run_at <= now && !running.has(t.id),
  );
  if (!hasDue) return;

  // 只 claim 执行容量（并发 + 队列）能容纳的数量，其余保持到期状态
  // 下一轮 tick 继续派发，不先推进 next_run_at 把触发吞掉。
  const capacity = Math.max(0, MAX_CONCURRENT + MAX_QUEUE - activeExec - execWaiters.length);
  if (capacity === 0) return;
  const due = await mutate((d) => {
    const out: Task[] = [];
    for (const t of d.tasks) {
      if (out.length >= capacity) break;
      if (t.enabled === 1 && t.next_run_at !== null && t.next_run_at <= now && !running.has(t.id)) {
        t.next_run_at = computeNextRun(t, now, TZ); // 先占坑
        out.push({ ...t });
      }
    }
    return out;
  });

  // Node 事件循环内并发派发；浏览器任务由 browser.ts 的信号量限制到 MAX。
  // running 占坑由 executeTask 内部统一处理。
  await Promise.allSettled(due.map(async (t) => {
    try { await executeTask(t.id, { now }); }
    catch (e) { console.error("[scheduler] task " + t.id + " failed: " + String(e)); }
  }));
}

let timer: NodeJS.Timeout | null = null;
export function startScheduler(): void {
  if (timer) return;
  timer = setInterval(() => {
    tick().catch((e) => console.error("[scheduler] tick error: " + String(e)));
  }, TICK_MS);
  setTimeout(() => tick().catch(() => undefined), 1000);
  console.log(`[scheduler] 启动 · 每 ${TICK_MS / 1000}s 检查 · 时区 ${TZ}`);
}

export function stopScheduler(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

// ------------------------------------------------------------------ 异步手动执行 job
// 手动「立即执行」默认异步：接口立即返回 job_id，后台执行，面板轮询状态。
// 旧同步行为最坏挂连接约 12 分钟（6 次尝试 × 120s），代理超时后服务端
// 仍在跑、用户却以为失败。job 记录只存内存（进程重启即失效，执行结果
// 本身已落 history），保留最近 100 个，完成 10 分钟后过期清理。
export interface RunJob {
  job_id: string;
  task_id: number;
  status: "queued" | "running" | "done" | "error";
  created_at: number;
  finished_at: number | null;
  result: ExecResult | null;
  error: string;
}
const jobs = new Map<string, RunJob>();
let jobSeq = 0;

function pruneJobs(): void {
  const cutoff = Date.now() - 10 * 60000;
  for (const [id, j] of jobs) {
    if (j.finished_at !== null && j.finished_at < cutoff) jobs.delete(id);
  }
  // 超 100 个时删最旧的已完成 job（Map 按插入序）
  if (jobs.size > 100) {
    for (const [id, j] of jobs) {
      if (jobs.size <= 100) break;
      if (j.finished_at !== null) jobs.delete(id);
    }
  }
}

export function getJob(jobId: string): RunJob | undefined {
  pruneJobs();
  return jobs.get(jobId);
}

// 启动异步执行；任务不存在/正在执行/队列满时抛错，接口层映射状态码。
// status 初始值按当前并发占用判定 queued/running（供接口立即返回）。
export function startRunJob(taskId: number): RunJob {
  if (!getTask(taskId)) throw Object.assign(new Error("任务不存在"), { statusCode: 404 });
  if (running.has(taskId)) {
    throw Object.assign(new Error("任务正在执行中，请稍后再试"), { statusCode: 409 });
  }
  if (execQueueFull()) {
    throw Object.assign(new Error("执行队列已满，请稍后再试"), { statusCode: 503 });
  }
  pruneJobs();
  jobSeq += 1;
  const job: RunJob = {
    job_id: `job_${Date.now().toString(36)}_${jobSeq}`,
    task_id: taskId,
    status: activeExec >= MAX_CONCURRENT ? "queued" : "running",
    created_at: Date.now(),
    finished_at: null,
    result: null,
    error: "",
  };
  jobs.set(job.job_id, job);
  // executeTask 内部同步占坑 running，调用后到首个 await 前状态一致；
  // 这里不 await，后台跑完回填 job。
  executeTask(taskId).then((res) => {
    if (res) {
      job.status = "done";
      job.result = res;
    } else {
      // 占坑失败（与定时触发撞车）或任务被删
      job.status = "error";
      job.error = getTask(taskId) ? "任务正在执行中，请稍后再试" : "任务不存在";
    }
    job.finished_at = Date.now();
    pruneJobs();
  }).catch((e: any) => {
    job.status = "error";
    job.error = String(e?.message || e);
    job.finished_at = Date.now();
    pruneJobs();
  });
  // 排队转运行的中间态：acquireExec 拿到名额的时刻不好观测，
  // 轮询方以 done/error 为终态，queued/running 均显示执行中即可。
  if (job.status === "queued") {
    const iv = setInterval(() => {
      if (job.finished_at !== null) { clearInterval(iv); return; }
      if (activeExec < MAX_CONCURRENT || !running.has(taskId)) job.status = "running";
    }, 1000);
    iv.unref?.();
  }
  return job;
}
