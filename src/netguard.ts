// netguard.ts —— 出站目标地址防护（SSRF 边界）
// 默认：拦截云 metadata / link-local（面板被攻破或误填时不直达云凭据端点），
// loopback/私网放行——个人保活/内网探测是本产品定位。
// ALLOW_PRIVATE_TARGETS=1：全部放行（含 metadata）。
// BLOCK_PRIVATE_TARGETS=1：私网/loopback/保留地址一并拦截。
// 执行前做 DNS 解析检查防 rebinding：hostname 解析结果任一命中拦截段即拒绝。
// 注意残余窗口：检查与实际连接之间 DNS 仍可能变化（TOCTOU），彻底根治需
// 解析后直连 IP 并校验 Host/SNI，fetch/浏览器均不便实现；此处挡住绝大多数
// 「公网域名解析到内网/metadata」的常规 rebinding 配置。
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export function allowAllTargets(): boolean {
  return process.env.ALLOW_PRIVATE_TARGETS === "1";
}
export function blockPrivate(): boolean {
  return process.env.BLOCK_PRIVATE_TARGETS === "1";
}

const METADATA_HOSTS = new Set([
  "169.254.169.254", "100.100.100.200",
  "metadata.google.internal", "metadata.goog",
]);

function ipv4Parts(ip: string): number[] | null {
  const p = ip.split(".").map(Number);
  return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? p : null;
}

// metadata / link-local：任何模式（除 ALLOW）都拦
export function isMetadataOrLinkLocal(ip: string): boolean {
  const s = ip.toLowerCase();
  if (METADATA_HOSTS.has(s)) return true;
  const v4 = ipv4Parts(s);
  if (v4) return v4[0] === 169 && v4[1] === 254;
  // fe80::/10
  return /^fe[89ab]/.test(s);
}

// 私网 / loopback / 保留：BLOCK_PRIVATE_TARGETS=1 时拦
export function isPrivateOrReserved(ip: string): boolean {
  const s = ip.toLowerCase();
  // IPv4-mapped IPv6 ::ffff:a.b.c.d 按内嵌 v4 判断
  const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  const v4 = ipv4Parts(mapped ? mapped[1] : s);
  if (v4) {
    const [a, b] = v4;
    return (
      a === 0 || a === 10 || a === 127 ||                    // 本网 / 私网 / loopback
      (a === 172 && b >= 16 && b <= 31) ||                   // 172.16/12
      (a === 192 && b === 168) ||                            // 192.168/16
      (a === 100 && b >= 64 && b <= 127) ||                  // CGNAT 100.64/10
      (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) ||
      a >= 240                                               // 保留 / 广播
    );
  }
  return (
    s === "::1" || s === "::" ||                             // loopback / 未指定
    /^f[cd]/.test(s) ||                                      // fc00::/7 唯一本地
    /^fe[89ab]/.test(s)                                      // fe80::/10 link-local
  );
}

function blockedReason(ipOrHost: string): string | null {
  if (allowAllTargets()) return null;
  if (isMetadataOrLinkLocal(ipOrHost)) {
    return "目标指向云 metadata / link-local 地址，已拦截（确需访问设 ALLOW_PRIVATE_TARGETS=1）";
  }
  if (blockPrivate() && isPrivateOrReserved(ipOrHost)) {
    return "目标指向私网/loopback/保留地址，BLOCK_PRIVATE_TARGETS=1 已拦截";
  }
  return null;
}

// 同步字面检查（保存任务时）：只看 hostname 字面量，不做 DNS
export function assertUrlAllowedSync(url: string): void {
  if (allowAllTargets()) return;
  const host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const reason = blockedReason(host);
  if (reason) throw new Error(reason);
}

// 执行前检查：字面 + DNS 解析结果（防 rebinding）。解析失败不拦截——
// 交给实际请求报错（DNS 故障与 SSRF 是两回事），只拦解析到拦截段的情况。
export async function assertHostAllowed(hostname: string): Promise<void> {
  if (allowAllTargets()) return;
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const literal = blockedReason(host);
  if (literal) throw new Error(literal);
  if (isIP(host)) return; // 字面 IP 已查完
  let addrs: Array<{ address: string }> = [];
  try {
    addrs = await lookup(host, { all: true, verbatim: true });
  } catch { return; }
  for (const { address } of addrs) {
    const reason = blockedReason(address);
    if (reason) throw new Error(`${host} 解析到 ${address}：${reason}`);
  }
}

export async function assertUrlAllowed(url: string): Promise<void> {
  await assertHostAllowed(new URL(url).hostname);
}
