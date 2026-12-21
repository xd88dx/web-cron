// http.ts —— 纯 HTTP 执行（普通站点走这条），以及挑战页 / fallback 判定
import { browserHeaders, pickUa } from "./headers.js";
import { parseHeaders } from "./validate.js";
import { gateSleepError } from "./blitzgate.js";
import { assertUrlAllowed } from "./netguard.js";
import type { Task, ExecResult } from "./types.js";

const CHALLENGE_MARKERS = [
  "just a moment", "checking your browser", "attention required",
  "cf-challenge-running", "cf-browser-verification", "cloudflare ray id",
  "enable javascript and cookies to continue", "verify you are human",
  "请稍候", "正在验证", "验证您是真人", "请开启 javascript",
];

export function looksLikeChallenge(text: string): boolean {
  const s = String(text || "").toLowerCase();
  return CHALLENGE_MARKERS.some((m) => s.indexOf(m) >= 0);
}

function extractTitle(html: string): string {
  const m = String(html || "").match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? m[1].replace(/\s+/g, " ").trim().slice(0, 300) : "";
}

function baseResult(): ExecResult {
  return {
    ok: false, status_code: null, duration_ms: 0, error: "", snippet: "",
    mode: "http", final_url: "", page_title: "", challenge: false,
    screenshot: "", degraded: false, note: "",
  };
}

export async function doHttp(task: Task): Promise<ExecResult> {
  const r = baseResult();
  const method = (task.method || "GET").toUpperCase();
  const ua = pickUa(task.id, task.browser_ua);   // 同一任务固定 UA
  const headers = browserHeaders(method, ua);
  try {
    Object.assign(headers, parseHeaders(task.headers)); // 用户自定义头优先
  } catch (e: any) {
    r.error = String(e?.message || e);
    return r;
  }

  let body: string | undefined;
  if (method !== "GET" && method !== "HEAD" && task.body) {
    body = task.body;
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
      headers["Content-Type"] = "application/json";
    }
  }

  const timeoutMs = task.timeout_seconds * 1000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const t0 = performance.now();
  try {
    // 手动跟随重定向（最多 5 跳）：每跳执行前做 DNS 解析检查防 rebinding
    // （公网 URL 302 跳 metadata/内网是经典 SSRF 跳板，fetch 自动跟随查不到）。
    // 方法改写与 fetch 行为对齐：303 及 301/302 的 POST 改 GET 并丢 body，
    // 307/308 保持方法与 body；跨主机时剥掉 Authorization/Cookie。
    let resp: Response | null = null;
    let curUrl = task.url;
    let curMethod = method;
    let curBody = body;
    let curHeaders = headers;
    for (let hop = 0; hop <= 5; hop++) {
      await assertUrlAllowed(curUrl);
      resp = await fetch(curUrl, {
        method: curMethod, headers: curHeaders, body: curBody,
        signal: ctrl.signal, redirect: "manual",
      });
      const loc = resp.headers.get("location");
      if (![301, 302, 303, 307, 308].includes(resp.status) || !loc) break;
      if (hop === 5) break; // 超过 5 跳：以最后一次 3xx 作为结果
      const next = new URL(loc, curUrl);
      if (!/^https?:$/.test(next.protocol)) break;
      await resp.body?.cancel().catch(() => undefined);
      if (resp.status === 303 || ((resp.status === 301 || resp.status === 302) && curMethod === "POST")) {
        curMethod = "GET"; curBody = undefined;
      }
      if (next.host !== new URL(curUrl).host) {
        curHeaders = { ...curHeaders };
        for (const k of Object.keys(curHeaders)) {
          if (["authorization", "cookie"].includes(k.toLowerCase())) delete curHeaders[k];
        }
      }
      curUrl = next.toString();
    }
    resp = resp!;
    r.status_code = resp.status;
    r.final_url = curUrl;
    // 流式限量读取：snippet 只需 2000 字、标题/挑战判定在头部，
    // 读满约 8KB 即 cancel 停读——慢速大响应不再把 timeout 窗口耗在
    // 无用数据上，解压炸弹单 chunk 也先按字节预算截断再 decode。
    const READ_BUDGET = 8192;
    let text = "";
    if (resp.body) {
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const room = READ_BUDGET - total;
        const chunk = value.byteLength > room ? value.subarray(0, room) : value;
        total += chunk.byteLength;
        text += decoder.decode(chunk, { stream: true });
        if (total >= READ_BUDGET) {
          await reader.cancel().catch(() => undefined);
          break;
        }
      }
      text += decoder.decode();
    }
    r.snippet = text.slice(0, 2000);
    r.page_title = extractTitle(text);
    r.challenge = looksLikeChallenge(r.snippet) || looksLikeChallenge(r.page_title);
    const codeOk = resp.status >= 200 && resp.status < 400;
    r.ok = codeOk && !r.challenge;
    if (!r.ok) {
      // blitz 平台特例：休眠网关对程序请求回 503 JSON，明确提示而不是笼统的 HTTP 503
      const gateMsg = gateSleepError(resp.headers.get("x-blitz-gate"), resp.status);
      r.error = gateMsg || (r.challenge ? "疑似反爬挑战页" : "HTTP " + resp.status);
    }
  } catch (e: any) {
    r.error = e?.name === "AbortError" ? "timeout" : String(e?.message || e);
  } finally {
    clearTimeout(timer);
    r.duration_ms = Math.round(performance.now() - t0);
  }
  return r;
}

// HTTP 失败后是否值得升级到真实浏览器重试（保守：只对明确的反爬信号触发）
export function shouldFallback(res: ExecResult): boolean {
  if (res.challenge) return true;
  if (res.status_code === null) return true;          // 网络层失败
  return [403, 429, 503].includes(res.status_code);
}
