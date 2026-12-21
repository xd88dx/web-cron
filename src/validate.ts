// validate.ts —— 任务输入校验与规范化
import { validateCron } from "./cron.js";
import type { Mode, Task, WaitUntil } from "./types.js";

const METHODS = ["GET", "POST", "PUT", "DELETE", "HEAD", "PATCH"];
const WAIT_UNTILS: WaitUntil[] = ["commit", "domcontentloaded", "load", "networkidle"];

export type TaskFields = Pick<
  Task,
  | "name" | "group" | "url" | "method" | "headers" | "body"
  | "schedule_type" | "interval_minutes" | "cron_expr" | "jitter_minutes"
  | "timeout_seconds" | "retries" | "mode"
  | "ssh_host" | "ssh_port" | "ssh_user" | "ssh_command"
  | "ssh_random_noop"
  | "ssh_auth" | "ssh_password" | "ssh_key_name"
  | "browser_wait_until" | "browser_wait_selector" | "browser_assert"
  | "browser_dwell_ms" | "browser_proxy" | "browser_ua"
  | "browser_screenshot" | "http_fallback_browser"
>;

// 严格整数：拒绝 "10abc"、3.9、true 这类 parseInt 会静默截断/误读的值。
// 缺省（undefined/null/空串）返回 def；其余非法直接报错，保存时暴露而非运行时惊喜。
function int(v: unknown, def: number, min: number, max: number, label = "数值"): number {
  if (v === undefined || v === null || v === "") return def;
  let n: number;
  if (typeof v === "number") n = v;
  else if (typeof v === "string" && /^-?\d+$/.test(v.trim())) n = Number(v.trim());
  else throw new Error(`${label}必须是整数`);
  if (!Number.isInteger(n)) throw new Error(`${label}必须是整数`);
  return Math.min(max, Math.max(min, n));
}

function str(v: unknown, label: string, max: number): string {
  if (v === undefined || v === null) return "";
  if (typeof v !== "string" && typeof v !== "number") throw new Error(`${label}必须是文本`);
  const t = String(v);
  if (t.length > max) throw new Error(`${label}过长（最多 ${max} 字）`);
  return t;
}

// SSRF 边界：云 metadata / link-local 默认拦截（面板被攻破或误填时不至于
// 直达云凭据端点）；loopback/私网放行——个人保活/内网探测是本产品定位。
// 确需访问 metadata/link-local 时设 ALLOW_PRIVATE_TARGETS=1 显式放行。
const BLOCKED_HOSTS = new Set(["169.254.169.254", "metadata.google.internal", "metadata.goog"]);
function assertUrlAllowed(url: string): void {
  if (process.env.ALLOW_PRIVATE_TARGETS === "1") return;
  const host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const linkLocal = host.startsWith("169.254.") || host.startsWith("fe80:");
  if (BLOCKED_HOSTS.has(host) || linkLocal) {
    throw new Error("URL 指向云 metadata / link-local 地址，已拦截（确需访问设 ALLOW_PRIVATE_TARGETS=1）");
  }
}

export function validateTask(data: any): TaskFields {
  const d = data && typeof data === "object" ? data : {};
  const name = str(d.name, "名称", 200).trim();
  if (!name) throw new Error("名称不能为空");

  const mode: Mode = d.mode === "browser" ? "browser" : d.mode === "ssh" ? "ssh" : "http";
  // SSH 任务没有 http URL，url 由 ssh 参数推导（也作为 Gist 同步的合并键）
  let url = str(d.url, "URL", 2048).trim();
  const ssh_host = str(d.ssh_host, "SSH 主机", 255).trim();
  const ssh_user = str(d.ssh_user, "SSH 用户名", 128).trim();
  const ssh_command = str(d.ssh_command, "SSH 命令", 4096).trim();
  const ssh_port = int(d.ssh_port, 22, 1, 65535, "SSH 端口");
  const ssh_auth: "password" | "key" = d.ssh_auth === "key" ? "key" : "password";
  if (mode === "ssh") {
    if (!ssh_host) throw new Error("SSH 主机不能为空");
    if (!ssh_user) throw new Error("SSH 用户名不能为空");
    if (!ssh_command) throw new Error("SSH 命令不能为空");
    if (ssh_auth === "key" && !String(d.ssh_key_name || "").trim()) {
      throw new Error("密钥方式需选择密钥");
    }
    url = `ssh://${ssh_user}@${ssh_host}:${ssh_port}`;
  } else {
    if (url.length > 2048 || !/^https?:\/\//i.test(url)) {
      throw new Error("URL 必须以 http:// 或 https:// 开头");
    }
    try {
      if (!new URL(url).hostname) throw new Error("bad host");
    } catch { throw new Error("URL 缺少有效主机名"); }
    assertUrlAllowed(url);
  }
  const headersRaw = str(d.headers, "请求头", 8192);
  const bodyRaw = str(d.body, "请求体", 65536);
  // headers 非法 JSON 必须在保存时报错：旧实现 parseHeaders 静默返回 {}，
  // 凭据头被悄悄丢弃，任务以未认证状态执行用户还不知道。
  if (mode !== "ssh" && headersRaw.trim().startsWith("{")) parseHeaders(headersRaw);

  const schedule_type = d.schedule_type === "cron" ? "cron" : "interval";
  let interval_minutes: number | null = null;
  let cron_expr: string | null = null;
  if (schedule_type === "cron") {
    cron_expr = String(d.cron_expr || "").trim();
    validateCron(cron_expr);
  } else {
    interval_minutes = int(d.interval_minutes, 0, 1, 525600, "间隔分钟");
    if (interval_minutes < 1) throw new Error("间隔至少 1 分钟");
  }

  const method = String(d.method || "GET").toUpperCase();
  if (!METHODS.includes(method)) throw new Error("不支持的请求方法");

  const waitUntil = String(d.browser_wait_until || "domcontentloaded") as WaitUntil;

  const proxy = str(d.browser_proxy, "代理地址", 512).trim();
  if (proxy && !/^(https?|socks5h?|socks4):\/\//i.test(proxy)) {
    throw new Error("代理地址需以 http:// / https:// / socks5:// 开头");
  }

  const group = str(d.group, "分组", 50).trim();
  const ssh_password = str(d.ssh_password, "SSH 密码", 1024);
  const ssh_key_name = str(d.ssh_key_name, "SSH 密钥名", 100).trim();
  // mode 不适用字段一律清空：无关字段携带凭据只扩大暴露面
  // （ssh 任务的 headers/body、http 任务的 ssh 密码曾随导出/Gist 一起外泄）。
  const isSsh = mode === "ssh";
  return {
    name, group, url,
    method: isSsh ? "GET" : method,
    headers: isSsh ? "" : headersRaw,
    body: isSsh || mode === "browser" ? "" : bodyRaw,
    schedule_type, interval_minutes, cron_expr,
    jitter_minutes: int(d.jitter_minutes, 0, 0, 1440, "随机加时"),
    timeout_seconds: int(d.timeout_seconds, 30, 1, 120, "超时秒数"),
    retries: int(d.retries, 0, 0, 5, "重试次数"),
    mode,
    ssh_host: isSsh ? ssh_host : "", ssh_port, ssh_user: isSsh ? ssh_user : "",
    ssh_command: isSsh ? ssh_command : "",
    ssh_random_noop: isSsh && d.ssh_random_noop ? 1 : 0,
    ssh_auth,
    ssh_password: isSsh && ssh_auth === "password" ? ssh_password : "",
    ssh_key_name: isSsh && ssh_auth === "key" ? ssh_key_name : "",
    browser_wait_until: WAIT_UNTILS.includes(waitUntil) ? waitUntil : "domcontentloaded",
    browser_wait_selector: isSsh ? "" : str(d.browser_wait_selector, "等待选择器", 512).trim(),
    browser_assert: isSsh ? "" : str(d.browser_assert, "断言", 2048).trim(),
    browser_dwell_ms: isSsh ? 0 : int(d.browser_dwell_ms, 0, 0, 30000, "停留毫秒"),
    browser_proxy: isSsh ? "" : proxy,
    browser_ua: isSsh ? "" : str(d.browser_ua, "User-Agent", 512).trim(),
    browser_screenshot: !isSsh && d.browser_screenshot ? 1 : 0,
    http_fallback_browser: mode === "http" && d.http_fallback_browser ? 1 : 0,
  };
}

// 请求头文本：支持 "Key: Value" 每行，或 JSON 对象
export function parseHeaders(text: unknown): Record<string, string> {
  const s = String(text || "").trim();
  if (!s) return {};
  if (s.charAt(0) === "{") {
    let o: any;
    try { o = JSON.parse(s); } catch { throw new Error("请求头 JSON 解析失败，请检查格式"); }
    if (!o || typeof o !== "object" || Array.isArray(o)) {
      throw new Error("请求头 JSON 必须是对象，如 {\"Authorization\": \"Bearer ...\"}");
    }
    const out: Record<string, string> = {};
    for (const k of Object.keys(o)) {
      if (typeof o[k] === "object" && o[k] !== null) throw new Error(`请求头 ${k} 的值必须是文本`);
      out[k] = String(o[k]);
    }
    return out;
  }
  const out: Record<string, string> = {};
  for (const line of s.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}
