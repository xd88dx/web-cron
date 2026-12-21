// cron.ts —— 纯函数：cron 解析、时区换算、下次执行时间计算
// 来源：worker/src/cron.js，逻辑逐行保持一致，仅补 TypeScript 类型注解。
// 这样 Node 主线与冻结的 Worker 版共用同一套 cron 语义，不产生分叉实现。
//
// 性能：Intl.DateTimeFormat 的构造很贵（实测约 0.07ms/个），旧实现逐分钟扫描
// 时每分钟新建一个，低频 cron（如每年 1 月 1 日）一次 computeNextRun 要扫满
// 7 天 = 10080 个 formatter，同步阻塞事件循环约 0.8 秒，面板随之卡死。
// 现在 formatter 按时区缓存、cron 字段解析成集合并缓存、扫描时本地时间
// 逐分钟递增、只在整点用 Intl 重新校准（顺带正确处理 DST 跳变）。

export interface ScheduleLike {
  schedule_type: "cron" | "interval";
  cron_expr?: string | null;
  interval_minutes?: number | null;
  jitter_minutes?: number | null;
}

const CACHE_MAX = 512;
function cached<T>(cache: Map<string, T>, key: string, make: () => T): T {
  let v = cache.get(key);
  if (v === undefined) {
    v = make();
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
    cache.set(key, v);
  }
  return v;
}

const tzFmtCache = new Map<string, Intl.DateTimeFormat>();
const tsFmtCache = new Map<string, Intl.DateTimeFormat>();

// APP_TIMEZONE 写错时回退 Asia/Shanghai 并告警一次，而不是全站 500
const tzResolveCache = new Map<string, string>();
function resolveTz(tz: string): string {
  const name = tz || "Asia/Shanghai";
  let resolved = tzResolveCache.get(name);
  if (resolved === undefined) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: name });
      resolved = name;
    } catch {
      console.warn(`[cron] 时区 ${name} 无效，回退 Asia/Shanghai`);
      resolved = "Asia/Shanghai";
    }
    if (tzResolveCache.size >= 64) tzResolveCache.clear();
    tzResolveCache.set(name, resolved);
  }
  return resolved;
}

export function tzParts(date: Date, tz: string) {
  tz = resolveTz(tz);
  const fmt = cached(tzFmtCache, tz, () => new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }));
  const p: Record<string, number> = {};
  for (const x of fmt.formatToParts(date)) {
    if (x.type !== "literal") p[x.type] = Number(x.value);
  }
  return {
    year: p.year,
    minute: p.minute,
    hour: p.hour % 24, // Intl 在 hour12:false 下 0 点可能返回 24
    day: p.day,
    month: p.month,
    weekday: new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay(),
  };
}

// 把一个 cron 字段解析成命中值集合（语义与旧 matchField 逐项一致），结果缓存。
const fieldCache = new Map<string, Set<number>>();
function parseField(field: string, min: number, max: number): Set<number> {
  return cached(fieldCache, min + ":" + max + ":" + field, () => {
    const out = new Set<number>();
    for (const raw of String(field).split(",")) {
      const part = raw.trim();
      if (!part) continue;
      let base = part, step = 1, hasStep = false;
      const slash = base.indexOf("/");
      if (slash >= 0) {
        step = parseInt(base.slice(slash + 1), 10);
        base = base.slice(0, slash);
        hasStep = true;
        if (!Number.isFinite(step) || step < 1) continue;
      }
      let lo: number, hi: number;
      if (base === "*") {
        lo = min; hi = max;
      } else if (base.indexOf("-") >= 0) {
        const ab = base.split("-").map(Number);
        if (!Number.isFinite(ab[0]) || !Number.isFinite(ab[1]) || ab[0] > ab[1]) continue;
        lo = ab[0]; hi = ab[1];
      } else {
        const a = Number(base);
        if (!Number.isFinite(a)) continue;
        lo = a;
        hi = hasStep ? max : a; // "5/10" 表示从 5 起每 10
      }
      if (lo < min || hi > max) continue;
      for (let v = lo; v <= hi; v += step) out.add(v);
    }
    return out;
  });
}

export function matchField(field: string, value: number, min: number, max: number): boolean {
  return parseField(field, min, max).has(value);
}

// 整条表达式解析成 5 个集合并缓存；段数不对返回 null。
const cronCache = new Map<string, Set<number>[] | null>();
function parseCron(expr: string): Set<number>[] | null {
  return cached(cronCache, String(expr || ""), () => {
    const f = String(expr || "").trim().split(/\s+/);
    if (f.length !== 5) return null;
    const sets = [
      parseField(f[0], 0, 59),
      parseField(f[1], 0, 23),
      parseField(f[2], 1, 31),
      parseField(f[3], 1, 12),
      parseField(f[4], 0, 7),
    ] as Set<number>[] & { domRestricted?: boolean; dowRestricted?: boolean };
    // 标准 cron: 日与星期都受限时取 OR, 只有一个受限时以受限者为准
    sets.domRestricted = !f[2].startsWith("*");
    sets.dowRestricted = !f[4].startsWith("*");
    return sets;
  });
}

function dateMatch(sets: Set<number>[] & { domRestricted?: boolean; dowRestricted?: boolean },
                   p: ReturnType<typeof tzParts>): boolean {
  if (!sets[3].has(p.month)) return false;
  const dom = sets[2].has(p.day);
  const dow = sets[4].has(p.weekday) || (p.weekday === 0 && sets[4].has(7));
  if (sets.domRestricted && sets.dowRestricted) return dom || dow;
  if (sets.domRestricted) return dom;
  if (sets.dowRestricted) return dow;
  return true;
}

function partsMatch(sets: Set<number>[], p: ReturnType<typeof tzParts>): boolean {
  return sets[0].has(p.minute) && sets[1].has(p.hour) && dateMatch(sets, p);
}

export function cronMatches(expr: string, date: Date, tz: string): boolean {
  const sets = parseCron(expr);
  if (!sets) return false;
  return partsMatch(sets, tzParts(date, tz));
}

const FIELD_RANGES: Array<[number, number, string]> = [
  [0, 59, "分钟"], [0, 23, "小时"], [1, 31, "日期"], [1, 12, "月份"], [0, 7, "星期"],
];

export function validateCron(expr: string): true {
  const text = String(expr || "").trim();
  if (text.length > 128) throw new Error("cron 表达式过长");
  const f = text.split(/\s+/);
  if (f.length !== 5) throw new Error("cron 表达式必须 5 段: 分 时 日 月 周");
  if (!f.every((x) => /^[0-9*,/-]+$/.test(x))) {
    throw new Error("cron 表达式含非法字符");
  }
  // 逐段查数值范围/步长/空集：旧校验只查字符集，99 * * * *、*/0、5-2
  // 都能保存，之后永远匹配不上、被兜底逻辑变成每天误执行。
  for (let i = 0; i < 5; i++) {
    const [min, max, label] = FIELD_RANGES[i];
    for (const part of f[i].split(",")) {
      const slash = part.indexOf("/");
      const base = slash >= 0 ? part.slice(0, slash) : part;
      const step = slash >= 0 ? Number(part.slice(slash + 1)) : 1;
      if (!Number.isInteger(step) || step < 1) {
        throw new Error(`cron ${label}段步长无效: ${part}`);
      }
      if (base === "*") continue;
      const range = base.split("-").map(Number);
      if (range.some((n) => !Number.isInteger(n) || n < min || n > max)) {
        throw new Error(`cron ${label}段超出范围 ${min}-${max}: ${part}`);
      }
      if (range.length === 2 && range[0] > range[1]) {
        throw new Error(`cron ${label}段范围无效: ${part}`);
      }
      if (range.length > 2) throw new Error(`cron ${label}段无效: ${part}`);
    }
    if (parseField(f[i], min, max).size === 0) {
      throw new Error(`cron ${label}段无有效取值: ${f[i]}`);
    }
  }
  // 日期与月份组合必须真实存在（2 月 31 日这类永远不会触发）
  const days = parseField(f[2], 1, 31);
  const months = parseField(f[3], 1, 12);
  const maxDay = (m: number) => (m === 2 ? 29 : [4, 6, 9, 11].includes(m) ? 30 : 31);
  let possible = false;
  for (const m of months) for (const d of days) if (d <= maxDay(m)) possible = true;
  if (!possible) throw new Error("cron 日期与月份组合不存在（如 2 月 31 日）");
  return true;
}

// 下一个本地午夜的真实时刻（DST 日长 23/25 小时也能对齐；
// 午夜本身被跳过的时区返回次日第一个存在的分钟）。
function nextDayStart(t: number, p: ReturnType<typeof tzParts>, tz: string): [number, ReturnType<typeof tzParts>] {
  const targetWall = Date.UTC(p.year, p.month - 1, p.day + 1);
  let guess = t + (1440 - (p.hour * 60 + p.minute)) * 60000;
  let pp = tzParts(new Date(guess), tz);
  for (let i = 0; i < 4; i++) {
    const wallGuess = Date.UTC(pp.year, pp.month - 1, pp.day, pp.hour, pp.minute);
    const diffMin = Math.round((targetWall - wallGuess) / 60000);
    if (diffMin === 0) break;
    if (diffMin < 0 && (pp.day !== p.day || pp.month !== p.month)) break; // 午夜被 DST 跳过
    guess += diffMin * 60000;
    pp = tzParts(new Date(guess), tz);
  }
  return [guess, pp];
}

// 计算任务在 afterTs 之后的下一次执行时间（毫秒时间戳）
// 随机加时：jitter_minutes > 0 时，在 [0, N) 分钟内取随机毫秒数累加到固定触发时间上，
// 每次调用（创建 / 编辑 / 启用 / 每次触发后的先占坑）都重新随机。
//
// 扫描策略：日期不匹配时整天跳、小时不匹配时整小时跳、分钟不匹配时跳到
// 下一个命中分钟，因此窗口可以拉到 40 年（覆盖 2 月 29 日 + 指定星期这类
// 低频组合），月度/年度任务不再像旧实现那样 7 天扫不到就伪造「明天」
// 导致每天误执行。整天跳按时区偏移精确对齐下一个本地午夜，DST 日也不跳过。
export function computeNextRun(task: ScheduleLike, afterTs: number, tz: string): number {
  let base: number;
  if (task.schedule_type === "cron") {
    const sets = parseCron(String(task.cron_expr || ""));
    base = afterTs + 86400000; // 表达式非法时的兜底（正常路径已被 validateCron 拦截）
    if (sets) {
      const limit = afterTs + 40 * 366 * 86400000;
      let t = Math.floor(afterTs / 60000) * 60000 + 60000;
      let p = tzParts(new Date(t), tz);
      let guard = 0;
      while (t <= limit && guard++ < 300000) {
        if (partsMatch(sets, p)) { base = t; break; }
        if (!sets[3].has(p.month)) {
          // 整月跳: 跳到下个命中月份的 1 号本地午夜
          let nm = p.month;
          do { nm = nm % 12 + 1; } while (!sets[3].has(nm));
          const yearsAhead = nm <= p.month ? 1 : 0;
          const targetWall = Date.UTC(p.year + yearsAhead, nm - 1, 1);
          let guess = t + Math.round((targetWall - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute)) / 60000) * 60000;
          let pp = tzParts(new Date(guess), tz);
          for (let i = 0; i < 4; i++) {
            const diffMin = Math.round((targetWall - Date.UTC(pp.year, pp.month - 1, pp.day, pp.hour, pp.minute)) / 60000);
            if (diffMin === 0) break;
            guess += diffMin * 60000;
            pp = tzParts(new Date(guess), tz);
          }
          t = guess; p = pp;
        } else if (!dateMatch(sets, p)) {
          [t, p] = nextDayStart(t, p, tz);
        } else if (!sets[1].has(p.hour)) {
          t += (60 - p.minute) * 60000;
          p = tzParts(new Date(t), tz);
        } else {
          // 跳到本小时内下一个命中分钟，没有则进下一小时
          let nextMin = -1;
          for (const m of sets[0]) if (m > p.minute && (nextMin < 0 || m < nextMin)) nextMin = m;
          if (nextMin >= 0) {
            t += (nextMin - p.minute) * 60000;
            p = { ...p, minute: nextMin };
          } else {
            t += (60 - p.minute) * 60000;
            p = tzParts(new Date(t), tz);
          }
        }
      }
    }
  } else {
    const mins = Math.max(1, Number(task.interval_minutes) || 1);
    base = Math.floor(afterTs / 60000) * 60000 + mins * 60000;
  }
  const jitter = Math.max(0, Number(task.jitter_minutes) || 0);
  return jitter > 0 ? base + Math.floor(Math.random() * jitter * 60000) : base;
}

export function fmtTs(ts: number | null | undefined, tz: string): string {
  if (!ts) return "";
  tz = resolveTz(tz);
  const fmt = cached(tsFmtCache, tz, () => new Intl.DateTimeFormat("zh-CN", {
    timeZone: tz,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }));
  return fmt.format(new Date(ts)).replace(/\//g, "-");
}
