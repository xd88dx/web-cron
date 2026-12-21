// ssh.ts —— SSH 命令执行（ssh2 纯 JS 库，密码 / 私钥两种认证，Windows/Linux 行为一致）
// 任务按名称引用密钥（ssh_key_name）；密钥随 Gist 在多部署间同步，导出备份不含密钥。
import { Client } from "ssh2";
import { randomInt, createHash } from "node:crypto";
import type { Task, SshKey, SshHostKey, ExecResult } from "./types.js";

export type ResolvedAuth =
  | { kind: "key"; privateKey: string; passphrase: string }
  | { kind: "password"; password: string };

// 认证解析：key 方式按名称查本机密钥，查不到直接报错（提示用户去密钥管理添加）
export function resolveSshAuth(task: Task, keys: SshKey[]): ResolvedAuth {
  if (task.ssh_auth === "key") {
    const k = keys.find((x) => x.name === task.ssh_key_name);
    if (!k) {
      throw new Error(`密钥不存在：${task.ssh_key_name}（请在「管理密钥」中添加同名密钥）`);
    }
    return { kind: "key", privateKey: k.private_key, passphrase: k.passphrase };
  }
  return { kind: "password", password: task.ssh_password };
}

// 随机无害前缀（任务开关 ssh_random_noop 开启时生效）：在原命令前拼 1~3 个 no-op。
// 只能前缀不能后缀——ssh exec 返回远程 shell 最后一条命令的退出码，后缀 no-op 会把非 0 吞成 0。
// 只用 POSIX / csh 都认的 true 与 :；不产生输出、不制造 CPU 负载（不碰平台的用量计量口径）。
const NOOPS = [":", "true"] as const;
export function decorateSshCommand(command: string): string {
  const n = randomInt(1, 4);
  const parts: string[] = [];
  for (let i = 0; i < n; i++) {
    parts.push(NOOPS[randomInt(NOOPS.length)] === ":" ? `: ${randomInt(1, 1e9)}` : "true");
  }
  return `${parts.join("; ")}; ${command}`;
}

// 剥离命令首尾成对的单/双引号：用户常从 OpenSSH 命令行整体复制粘贴，外层引号会被带入存储；
// conn.exec 原样直传，引号会让远端 shell 把整串当单个命令名执行（含斜杠时报 "No such file or directory"，exit 127）。
// 只剥一层且要求首尾引号同型，命令内部引号不受影响。
export function stripSurroundingQuotes(cmd: string): string {
  const s = String(cmd || "").trim();
  if (
    s.length >= 2 &&
    ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"')))
  ) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function firstLine(text: string, max = 200): string {
  const line = String(text || "").split(/\r?\n/).find((l) => l.trim()) || "";
  return line.trim().slice(0, max);
}

function baseResult(finalUrl: string): ExecResult {
  return {
    ok: false, status_code: null, duration_ms: 0, error: "", snippet: "",
    mode: "ssh", final_url: finalUrl, page_title: "", challenge: false,
    screenshot: "", degraded: false, note: "SSH 命令",
  };
}

export interface HostKeyStore {
  list: SshHostKey[];
  // 首次见到指纹时记录（TOFU）；返回 Promise，连接成功后等待其落盘
  record: (hostport: string, fingerprint: string) => Promise<void>;
}

export async function doSsh(
  task: Task, keys: SshKey[], hostKeys?: HostKeyStore,
): Promise<ExecResult> {
  const r = baseResult(task.url);
  const timeoutMs = task.timeout_seconds * 1000;
  const t0 = performance.now();
  const conn = new Client();
  let timedOut = false;
  // 总超时：连接 + 认证 + 命令执行全程共享（与 ConnectTimeout 语义对齐）。
  // 统一 reject：连接阶段与执行阶段共用同一个落定通道，超时无条件 reject——
  // 旧实现定时器只 reject 执行 Promise，连接阶段 destroy 只触发 close 不触发
  // error、close 处理又因 timedOut 被忽略，连接 Promise 永不落定、任务永久 running。
  let rejectPending: ((e: Error) => void) | null = null;
  const timer = setTimeout(() => {
    timedOut = true;
    r.error = "timeout";
    try { (conn as any).destroy?.(); } catch { /* noop */ }
    try { conn.end(); } catch { /* noop */ }
    if (rejectPending) rejectPending(new Error("timeout"));
  }, timeoutMs);
  conn.on("error", () => { /* 常驻监听，防 ready 后二次 error 崩进程 */ });
  // 主机指纹 TOFU：首次记录放行，变更拒绝（防中间人冒充目标机接收
  // 命令/密码认证尝试）。服务器合法换机/重装后在面板「管理密钥」里
  // 重置该主机指纹，下次连接重新记录。
  const hostport = `${task.ssh_host}:${task.ssh_port}`;
  let hostKeyError = "";
  let recordPending: Promise<void> | null = null;
  const hostVerifier = (key: Buffer): boolean => {
    const fingerprint = createHash("sha256").update(key).digest("base64").replace(/=+$/, "");
    const known = hostKeys?.list.find((k) => k.hostport === hostport);
    if (!known) {
      if (hostKeys) recordPending = hostKeys.record(hostport, fingerprint).catch(() => undefined);
      return true;
    }
    if (known.fingerprint === fingerprint) return true;
    hostKeyError = `SSH 主机指纹变更（${hostport}）：已记录 SHA256:${known.fingerprint}，` +
      `本次 SHA256:${fingerprint}。若服务器已合法更换，请在「管理密钥」中重置该主机指纹`;
    return false;
  };
  try {
    const auth = resolveSshAuth(task, keys);
    await new Promise<void>((resolve, reject) => {
      rejectPending = reject;
      conn.once("ready", () => { rejectPending = null; resolve(); });
      conn.once("error", (e) => reject(e));
      // close 无条件落定（已 resolve 时 reject 无效）；超时场景由定时器先 reject
      conn.once("close", () => reject(new Error(timedOut ? "timeout" : "连接被对端关闭")));
      conn.connect({
        host: task.ssh_host,
        port: task.ssh_port,
        username: task.ssh_user,
        readyTimeout: timeoutMs,
        hostVerifier: hostVerifier as never,
        ...(auth.kind === "key"
          ? { privateKey: auth.privateKey, passphrase: auth.passphrase || undefined }
          : { password: auth.password }),
      });
    });
    if (recordPending) await recordPending;
    const res = await new Promise<{ code: number | null; out: string; err: string }>(
      (resolve, reject) => {
        rejectPending = reject;
        const clean = stripSurroundingQuotes(task.ssh_command);
        const cmd = task.ssh_random_noop ? decorateSshCommand(clean) : clean;
        if (task.ssh_random_noop) r.note = "SSH 命令（已随机附加 no-op 前缀）";
        conn.exec(cmd, (err, stream) => {
          if (err) { reject(err); return; }
          let out = "", errBuf = "";
          // 输出洪泛防护：先按剩余预算截断 chunk 再 toString，超限后丢弃不拼接
          const append = (c: Buffer) => {
            const room = 8000 - out.length;
            if (room > 0) out += c.subarray(0, room * 3).toString("utf8").slice(0, room);
          };
          stream.on("data", append);
          stream.stderr?.on("data", (c: Buffer) => {
            append(c);
            const room = 1000 - errBuf.length;
            if (room > 0) errBuf += c.subarray(0, room * 3).toString("utf8").slice(0, room);
          });
          stream.on("close", (code: number | null) => {
            rejectPending = null;
            resolve({ code, out, err: errBuf });
          });
        });
      },
    );
    r.status_code = typeof res.code === "number" ? res.code : null;
    r.snippet = res.out.slice(0, 2000);
    if (res.code === 0) {
      r.ok = true;
    } else if (!timedOut) {
      const why = firstLine(res.err);
      r.error = `exit ${res.code ?? "?"}` + (why ? `: ${why}` : "");
    }
  } catch (e) {
    if (hostKeyError) r.error = hostKeyError;
    else if (!timedOut && !r.error) r.error = String((e as Error)?.message || e);
  } finally {
    clearTimeout(timer);
    try { conn.end(); } catch { /* noop */ }
    r.duration_ms = Math.round(performance.now() - t0);
  }
  return r;
}
