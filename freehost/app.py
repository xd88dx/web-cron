#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
web-cron - 多功能 Cron 定时任务管理（定时访问设定的网址）
技术栈: Flask + APScheduler + SQLite，无其他重依赖，适合免费托管平台部署。

环境变量:
  PANEL_PASSWORD          管理面板密码（公网托管务必设置；留空则免登录）
  SECRET_KEY              Flask session 密钥（设置了密码时建议修改）
  PORT                    监听端口（托管平台自动注入；本地默认 5000）
  APP_TIMEZONE            调度时区，如 Asia/Shanghai（默认用服务器本地时区）
  WEB_CRON_USE_ENV_PROXY  =1 时 HTTP 请求走系统代理环境变量；默认直连
                          （旧名 CRONWEB_USE_ENV_PROXY 仍兼容）
"""
import gzip
import hashlib
import hmac
import secrets
import json
import os
import random
import sqlite3
import threading
import time
import zlib
from contextlib import closing
from datetime import datetime, timedelta

from apscheduler.schedulers.background import BackgroundScheduler
from apscheduler.triggers.cron import CronTrigger
from apscheduler.triggers.interval import IntervalTrigger
from flask import Flask, jsonify, render_template, request, session
from urllib import request as urlrequest
from urllib.error import HTTPError, URLError

BASE_DIR = os.path.dirname(os.path.abspath(__file__))


def _load_dotenv():
    """从 .env 文件加载变量（仅补位，符合默认约定）：
    系统环境变量优先，.env 只在变量缺失时补上。"""
    env_path = os.path.join(BASE_DIR, ".env")
    if not os.path.exists(env_path):
        return
    with open(env_path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k = k.strip()
            v = v.strip()
            if len(v) >= 2 and ((v[0] == '"' and v[-1] == '"') or (v[0] == "'" and v[-1] == "'")):
                v = v[1:-1]
            os.environ.setdefault(k, v)


_load_dotenv()
DB_PATH = os.path.join(BASE_DIR, "web-cron.db")
PANEL_PASSWORD = os.environ.get("PANEL_PASSWORD", "").strip()
APP_TIMEZONE = os.environ.get("APP_TIMEZONE", "").strip() or None
USE_ENV_PROXY = (
    os.environ.get("WEB_CRON_USE_ENV_PROXY", os.environ.get("CRONWEB_USE_ENV_PROXY", ""))
    .strip() == "1"
)
HISTORY_KEEP = 200  # 每个任务保留的历史条数

app = Flask(__name__)
# SECRET_KEY 未设置时在 init_db 后随机生成并持久化到 settings 表；
# 旧默认密钥写在公开仓库里，任何人都能伪造 session 绕过面板密码。
app.secret_key = os.environ.get("SECRET_KEY") or secrets.token_hex(32)
app.config.update(
    MAX_CONTENT_LENGTH=10 * 1024 * 1024,
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Lax",
    SESSION_COOKIE_SECURE=os.environ.get("COOKIE_SECURE", "").strip() == "1",
)

# urllib 默认会读取 http_proxy 环境变量，免费托管/本地代理环境下容易截胡请求，默认禁用
_opener = urlrequest.build_opener() if USE_ENV_PROXY else urlrequest.build_opener(
    urlrequest.ProxyHandler({})
)

# --------------------------------------------------------------------------- DB


def db():
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    # journal_mode=WAL 是库文件级持久设置，只在 init_db 设一次即可；
    # 旧实现每个连接都执行一遍。busy_timeout 让并发写等待而不是直接报
    # "database is locked"（调度线程写历史与面板操作撞车时尤其明显），
    # synchronous=NORMAL 是 WAL 下的常规搭配，写延迟明显低于默认 FULL。
    conn.execute("PRAGMA busy_timeout=5000")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA cache_size=-8000")
    conn.execute("PRAGMA temp_store=MEMORY")
    return conn


def init_db():
    with closing(db()) as conn:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS tasks(
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                "group" TEXT NOT NULL DEFAULT '',
                url TEXT NOT NULL,
                method TEXT NOT NULL DEFAULT 'GET',
                headers TEXT NOT NULL DEFAULT '',
                body TEXT NOT NULL DEFAULT '',
                schedule_type TEXT NOT NULL DEFAULT 'interval',
                interval_minutes INTEGER,
                cron_expr TEXT,
                jitter_minutes INTEGER NOT NULL DEFAULT 0,
                timeout_seconds INTEGER NOT NULL DEFAULT 30,
                retries INTEGER NOT NULL DEFAULT 0,
                enabled INTEGER NOT NULL DEFAULT 1,
                created_at TEXT,
                updated_at TEXT,
                last_run_at TEXT,
                last_ok INTEGER,
                last_status_code INTEGER,
                last_duration_ms INTEGER,
                last_error TEXT,
                success_count INTEGER NOT NULL DEFAULT 0,
                fail_count INTEGER NOT NULL DEFAULT 0,
                sort_order INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS history(
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                task_id INTEGER NOT NULL,
                task_name TEXT,
                run_at TEXT,
                ok INTEGER,
                status_code INTEGER,
                duration_ms INTEGER,
                error TEXT,
                snippet TEXT
            );
            CREATE TABLE IF NOT EXISTS settings(
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_history_task ON history(task_id, id DESC);
            CREATE INDEX IF NOT EXISTS idx_history_time ON history(run_at);
            """
        )
        # 旧库平滑迁移：tasks 缺列时自动补上（新库由建表语句直接包含）
        cols = [r["name"] for r in conn.execute("PRAGMA table_info(tasks)")]
        if "sort_order" not in cols:
            conn.execute("ALTER TABLE tasks ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0")
            app.logger.info("已迁移：tasks 表新增 sort_order 列")
        if "jitter_minutes" not in cols:
            conn.execute("ALTER TABLE tasks ADD COLUMN jitter_minutes INTEGER NOT NULL DEFAULT 0")
            app.logger.info("已迁移：tasks 表新增 jitter_minutes 列")
        # group 是 SQL 关键字，建列与读写都需双引号标识
        if "group" not in cols:
            conn.execute('ALTER TABLE tasks ADD COLUMN "group" TEXT NOT NULL DEFAULT \'\'')
            app.logger.info("已迁移：tasks 表新增 group 列")
        # 启动清孤儿历史（执行中删任务等竞态遗留）
        conn.execute("DELETE FROM history WHERE task_id NOT IN (SELECT id FROM tasks)")
        conn.commit()
    # 未设 SECRET_KEY 时随机生成并持久化，重启后 session 不失效、也不可伪造
    if not os.environ.get("SECRET_KEY"):
        with closing(db()) as conn:
            row = conn.execute(
                "SELECT value FROM settings WHERE key='secret_key'").fetchone()
            if row and row["value"]:
                app.secret_key = row["value"]
            else:
                app.secret_key = secrets.token_hex(32)
                conn.execute(
                    "INSERT INTO settings(key,value) VALUES('secret_key',?)"
                    " ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    (app.secret_key,),
                )
                conn.commit()


def now_str():
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


# ----------------------------------------------------------------------- 调度器

try:
    scheduler = BackgroundScheduler(timezone=APP_TIMEZONE)
except Exception:
    print("[web-cron] APP_TIMEZONE=%r 无效，回退服务器本地时区" % APP_TIMEZONE)
    APP_TIMEZONE = None
    scheduler = BackgroundScheduler()


def convert_cron_dow(expr):
    """标准 cron 星期 0/7=周日、1=周一…6=周六；APScheduler 是 0=周一…6=周日，
    且 from_crontab 不做转换（实测差一天、7 直接报错）。把星期段展开成集合，
    映射到 APScheduler 口径再拼回去，与另两版语义对齐。"""
    parts = str(expr or "").strip().split()
    if len(parts) != 5:
        return expr
    field = parts[4]
    if field == "*":
        return expr
    values = set()
    for part in field.split(","):
        base, _, step_s = part.partition("/")
        step = int(step_s) if step_s else 1
        if step < 1:
            raise ValueError("cron 星期段步长无效: %s" % part)
        if base == "*":
            lo, hi = 0, 7
        elif "-" in base:
            a, b = base.split("-", 1)
            lo, hi = int(a), int(b)
        else:
            lo = hi = int(base)
            if step_s:
                hi = 7
        if lo < 0 or hi > 7 or lo > hi:
            raise ValueError("cron 星期段超出范围 0-7: %s" % part)
        for v in range(lo, hi + 1, step):
            values.add((v + 6) % 7)  # 标准 0/7(周日)->6, 1(周一)->0, …, 6(周六)->5
    if not values:
        raise ValueError("cron 星期段无有效取值: %s" % field)
    parts[4] = ",".join(str(v) for v in sorted(values))
    return " ".join(parts)


def make_cron_trigger(expr):
    return CronTrigger.from_crontab(convert_cron_dow(expr), timezone=APP_TIMEZONE)


def schedule_task(row):
    """按任务配置注册/更新 APScheduler 任务"""
    job_id = "task_%s" % row["id"]
    # 随机加时：APScheduler 的 jitter 在每次计算下次触发时间时，于 [0, jitter] 秒内
    # 取随机值累加到固定触发时间上（BaseTrigger._apply_jitter / uniform(0, jitter)），
    # 与完整版 computeNextRun 的「0~N 分钟随机加时」语义一致。
    jitter = int(row["jitter_minutes"] or 0) * 60
    if row["schedule_type"] == "cron":
        trigger = make_cron_trigger(row["cron_expr"])
        if jitter:
            trigger.jitter = jitter  # from_crontab 不收 jitter，按其内部字段名补上
    else:
        trigger = IntervalTrigger(
            minutes=int(row["interval_minutes"]), timezone=APP_TIMEZONE, jitter=jitter
        )
    scheduler.add_job(
        execute_task,
        trigger,
        args=[row["id"]],
        id=job_id,
        replace_existing=True,
        max_instances=1,
        coalesce=True,
        misfire_grace_time=120,
    )


def schedule_task_safe(row):
    """commit 后注册调度：失败只记日志不抛 500（任务已落库）；
    注册前复查任务仍存在且启用，避免并发删除后 job 被复活空转。"""
    try:
        with closing(db()) as conn:
            cur = conn.execute(
                "SELECT enabled FROM tasks WHERE id=?", (row["id"],)).fetchone()
        if cur is None or not cur["enabled"]:
            unschedule_task(row["id"])
            return
        schedule_task(row)
    except Exception as e:
        app.logger.error("注册调度失败 task_%s: %s", row["id"], e)


def unschedule_task(task_id):
    try:
        scheduler.remove_job("task_%s" % task_id)
    except Exception:
        pass


def next_run_str(task_id):
    try:
        job = scheduler.get_job("task_%s" % task_id)
        if job and job.next_run_time:
            return job.next_run_time.strftime("%Y-%m-%d %H:%M:%S")
    except Exception:
        pass
    return None


# --------------------------------------------------------------------- HTTP 执行

# 真实浏览器 UA 池：每次请求随机挑选，避免固定的 Python-urllib UA 被 WAF 直接拒绝
BROWSER_UAS = [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0",
]


def browser_headers(method):
    """构造一组贴近真实浏览器的请求头；用户自定义头可覆盖其中任意一项"""
    ua = random.choice(BROWSER_UAS)
    headers = {
        "User-Agent": ua,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,"
                  "image/avif,image/webp,image/apng,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        "Accept-Encoding": "gzip, deflate",
        "Connection": "keep-alive",
        "Cache-Control": "no-cache",
        "Pragma": "no-cache",
    }
    is_firefox = "Firefox" in ua and "Chrome" not in ua
    if not is_firefox:
        # Chromium 系才带 Client Hints，版本号与 UA 保持一致
        import re
        ver_m = re.search(r"Chrome/(\d+)", ua)
        ver = ver_m.group(1) if ver_m else "141"
        edge = " Edg/" in ua
        mac = "Macintosh" in ua
        brands = ['"Not?A_Brand";v=8', '"Chromium";v=%s' % ver]
        if edge:
            brands.insert(1, '"Microsoft Edge";v=%s' % ver)
        else:
            brands.insert(1, '"Google Chrome";v=%s' % ver)
        headers["sec-ch-ua"] = ", ".join(brands)
        headers["sec-ch-ua-mobile"] = "?0"
        headers["sec-ch-ua-platform"] = '"macOS"' if mac else '"Windows"'
        if method in ("GET", "HEAD"):
            headers["Sec-Fetch-Dest"] = "document"
            headers["Sec-Fetch-Mode"] = "navigate"
            headers["Sec-Fetch-Site"] = "none"
            headers["Sec-Fetch-User"] = "?1"
    if method in ("GET", "HEAD"):
        headers["Upgrade-Insecure-Requests"] = "1"
    return headers


def parse_headers(text):
    """支持 JSON 对象或每行 `Key: Value` 两种写法"""
    text = (text or "").strip()
    if not text:
        return {}
    if text.startswith("{"):
        try:
            return {str(k): str(v) for k, v in json.loads(text).items()}
        except Exception:
            return {}
    headers = {}
    for line in text.splitlines():
        if ":" in line:
            k, v = line.split(":", 1)
            if k.strip():
                headers[k.strip()] = v.strip()
    return headers


def do_http(task):
    """执行一次 HTTP 请求，返回 (ok, status_code, duration_ms, error, snippet)"""
    headers = browser_headers((task["method"] or "GET").upper())
    headers.update(parse_headers(task["headers"]))  # 用户自定义头优先
    method = (task["method"] or "GET").upper()
    data = None
    if method != "GET" and task["body"]:
        data = task["body"].encode("utf-8")
        headers.setdefault("Content-Type", "application/json")
    req = urlrequest.Request(task["url"], data=data, method=method, headers=headers)
    start = time.monotonic()
    timeout_s = int(task["timeout_seconds"])
    code, snippet, err = None, "", ""

    def read_capped(resp):
        # 分块读 + 总 deadline：urlopen 的 timeout 只是单次 socket 超时，
        # 慢滴漏服务器能把执行线程挂远超 timeout_seconds。
        chunks, total = [], 0
        while total < 262144:
            if time.monotonic() - start > timeout_s:
                raise TimeoutError("timeout")
            chunk = resp.read(min(65536, 262144 - total))
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
        raw = b"".join(chunks)
        enc = (resp.headers.get("Content-Encoding") or "").lower()
        # 解压输出同样限 256KB，防 gzip 炸弹（256KB 压缩可膨胀到 GB 级）
        try:
            if "gzip" in enc:
                raw = zlib.decompressobj(31).decompress(raw, 262144)
            elif "deflate" in enc:
                try:
                    raw = zlib.decompressobj().decompress(raw, 262144)
                except Exception:
                    raw = zlib.decompressobj(-zlib.MAX_WBITS).decompress(raw, 262144)
        except Exception:
            pass
        return raw.decode("utf-8", "replace")

    try:
        with _opener.open(req, timeout=timeout_s) as resp:
            code = resp.status
            snippet = read_capped(resp)
        ok = 200 <= code < 400
        if not ok:
            err = "HTTP %s" % code
    except HTTPError as e:
        ok = False
        code = e.code
        err = "HTTP %s" % e.code
        try:
            snippet = read_capped(e)
        except Exception:
            snippet = ""
    except URLError as e:
        ok = False
        err = str(getattr(e, "reason", e))
    except Exception as e:  # 超时、连接失败等
        ok = False
        err = "%s: %s" % (type(e).__name__, e)
    dur = int((time.monotonic() - start) * 1000)
    return ok, code, dur, err, snippet[:2000]


_running = set()
_running_lock = threading.Lock()


def execute_task(task_id):
    """执行任务（含重试），写历史并更新统计。供调度器与手动执行共用。
    同一任务防重入：调度器 max_instances=1 只挡定时触发，手动连点或
    手动与定时撞车旧实现会并发执行两次。"""
    with _running_lock:
        if task_id in _running:
            return dict(ok=False, status_code=None, duration_ms=0,
                        error="任务正在执行中，请稍后再试", run_at=now_str(), snippet="")
        _running.add(task_id)
    try:
        return _execute_task_inner(task_id)
    finally:
        with _running_lock:
            _running.discard(task_id)


def _execute_task_inner(task_id):
    with closing(db()) as conn:
        row = conn.execute("SELECT * FROM tasks WHERE id=?", (task_id,)).fetchone()
    if row is None:
        return None
    attempts = max(0, int(row["retries"] or 0)) + 1
    result = (False, None, 0, "unknown", "")
    for i in range(attempts):
        result = do_http(row)
        if result[0]:
            break
        if i < attempts - 1:
            time.sleep(min(5, 2 ** i))  # 1s, 2s, 4s, 5s...
    ok, code, dur, err, snippet = result
    run_at = now_str()
    with closing(db()) as conn:
        # 执行期间任务被删时不再写入，避免孤儿日志（统计会算它、界面上却永远看不到）
        if conn.execute("SELECT 1 FROM tasks WHERE id=?", (row["id"],)).fetchone() is None:
            return dict(ok=ok, status_code=code, duration_ms=dur, error=err,
                        run_at=run_at, snippet=snippet)
        conn.execute(
            "INSERT INTO history(task_id,task_name,run_at,ok,status_code,duration_ms,error,snippet)"
            " VALUES(?,?,?,?,?,?,?,?)",
            (row["id"], row["name"], run_at, int(ok), code, dur, err, snippet),
        )
        conn.execute(
            "UPDATE tasks SET last_run_at=?, last_ok=?, last_status_code=?,"
            " last_duration_ms=?, last_error=?, success_count=success_count+?,"
            " fail_count=fail_count+? WHERE id=?",
            (run_at, int(ok), code, dur, err, 1 if ok else 0, 0 if ok else 1, row["id"]),
        )
        conn.execute(
            "DELETE FROM history WHERE task_id=? AND id NOT IN"
            " (SELECT id FROM history WHERE task_id=? ORDER BY id DESC LIMIT ?)",
            (row["id"], row["id"], HISTORY_KEEP),
        )
        conn.commit()
    return dict(
        ok=ok, status_code=code, duration_ms=dur, error=err, run_at=run_at,
        snippet=snippet,
    )


# -------------------------------------------------------------------------- 响应压缩

@app.after_request
def security_headers(resp):
    resp.headers.setdefault("X-Content-Type-Options", "nosniff")
    resp.headers.setdefault("X-Frame-Options", "DENY")
    resp.headers.setdefault("Referrer-Policy", "no-referrer")
    if request.path.startswith("/api/"):
        resp.headers["Cache-Control"] = "no-store"
    return resp


@app.after_request
def compress_response(resp):
    """面板 HTML 与 /api/tasks 在慢链路上全量明文传输很吃亏；
    超过 1KB 的 HTML/JSON 且客户端支持时 gzip（通常压到 1/4 以下）。"""
    if resp.direct_passthrough or resp.status_code != 200:
        return resp
    if "gzip" not in request.headers.get("Accept-Encoding", ""):
        return resp
    if resp.mimetype not in ("text/html", "application/json"):
        return resp
    data = resp.get_data()
    if len(data) < 1024:
        return resp
    resp.set_data(gzip.compress(data, compresslevel=6))
    resp.headers["Content-Encoding"] = "gzip"
    resp.headers["Content-Length"] = str(len(resp.get_data()))
    resp.headers["Vary"] = "Accept-Encoding"
    return resp


# -------------------------------------------------------------------------- 认证


@app.before_request
def guard():
    if not PANEL_PASSWORD:
        return None
    p = request.path
    if p == "/" or p.startswith("/static") or p == "/api/login":
        return None
    if p.startswith("/api/") and session.get("auth") != _pw_fingerprint():
        return jsonify(error="unauthorized"), 401
    return None


# -------------------------------------------------------------------------- 路由


@app.route("/")
def index():
    return render_template("index.html")


_login_fails = {}
_login_lock = threading.Lock()


def _pw_fingerprint():
    return hashlib.sha256(PANEL_PASSWORD.encode()).hexdigest()[:16]


@app.post("/api/login")
def login():
    ip = request.remote_addr or "unknown"
    now = time.time()
    with _login_lock:
        rec = _login_fails.get(ip)
        if rec and rec[1] > now and rec[0] >= 10:
            return jsonify(error="登录失败次数过多，请 5 分钟后再试"), 429
    data = request.get_json(force=True, silent=True) or {}
    given = data.get("password", "") if isinstance(data, dict) else ""
    if isinstance(given, str) and hmac.compare_digest(given, PANEL_PASSWORD):
        with _login_lock:
            _login_fails.pop(ip, None)
        session["auth"] = _pw_fingerprint()
        return jsonify(ok=True)
    with _login_lock:
        rec = _login_fails.get(ip)
        if not rec or rec[1] <= now:
            rec = [0, now + 300]
        rec[0] += 1
        if len(_login_fails) > 1000:
            _login_fails.clear()
        _login_fails[ip] = rec
    return jsonify(error="密码错误"), 401


@app.post("/api/logout")
def logout():
    session.clear()
    return jsonify(ok=True)


def _s(v):
    return v if isinstance(v, str) else ""


def validate_payload(data):
    if not isinstance(data, dict):
        return None, "请求内容无效"
    name = _s(data.get("name")).strip()
    url = _s(data.get("url")).strip()
    if not name:
        return None, "名称不能为空"
    if len(name) > 200:
        return None, "名称过长（最多 200 字）"
    if len(url) > 2048 or not url.startswith(("http://", "https://")):
        return None, "URL 必须以 http:// 或 https:// 开头"
    from urllib.parse import urlparse
    try:
        host = urlparse(url).hostname
    except Exception:
        host = None
    if not host:
        return None, "URL 缺少有效主机名"
    st = data.get("schedule_type") or "interval"
    if st not in ("interval", "cron"):
        return None, "调度类型无效"
    minutes, expr = None, None
    if st == "interval":
        try:
            minutes = int(data.get("interval_minutes"))
        except (TypeError, ValueError):
            return None, "间隔分钟无效"
        if minutes < 1 or minutes > 525600:
            return None, "间隔须在 1~525600 分钟之间"
    else:
        expr = _s(data.get("cron_expr")).strip()
        if len(expr) > 128:
            return None, "cron 表达式过长"
        try:
            make_cron_trigger(expr)
        except Exception as e:
            return None, "cron 表达式无效（5 段式: 分 时 日 月 周）: %s" % e
    method = (data.get("method") or "GET").upper()
    if method not in ("GET", "POST", "PUT", "DELETE", "HEAD", "PATCH"):
        return None, "不支持的请求方法"
    try:
        timeout = min(120, max(1, int(data.get("timeout_seconds") or 30)))
        retries = min(5, max(0, int(data.get("retries") or 0)))
        jitter = min(1440, max(0, int(data.get("jitter_minutes") or 0)))
    except (TypeError, ValueError):
        return None, "超时/重试次数无效"
    headers = _s(data.get("headers")).strip()
    body = _s(data.get("body"))
    if len(headers) > 8192:
        return None, "请求头过长（最多 8192 字）"
    if len(body) > 65536:
        return None, "请求体过长（最多 65536 字）"
    if headers.startswith("{"):
        try:
            parsed = json.loads(headers)
            if not isinstance(parsed, dict):
                raise ValueError("not object")
        except Exception:
            return None, "请求头 JSON 格式无效"
    return dict(
        name=name, group=_s(data.get("group")).strip()[:50], url=url, method=method,
        headers=headers,
        body=body,
        schedule_type=st, interval_minutes=minutes, cron_expr=expr,
        jitter_minutes=jitter, timeout_seconds=timeout, retries=retries,
    ), None


@app.get("/api/tasks")
def list_tasks():
    with closing(db()) as conn:
        rows = [dict(r) for r in conn.execute(
            "SELECT * FROM tasks ORDER BY sort_order ASC, id ASC")]
        n_tasks = len(rows)
        n_enabled = sum(1 for r in rows if r["enabled"])
        since = (datetime.now() - timedelta(hours=24)).strftime("%Y-%m-%d %H:%M:%S")
        today = datetime.now().strftime("%Y-%m-%d") + " 00:00:00"
        h24 = conn.execute(
            "SELECT COUNT(*) c, SUM(ok) s,"
            " SUM(CASE WHEN run_at >= ? THEN 1 ELSE 0 END) today"
            " FROM history WHERE run_at >= ?",
            (today, since),
        ).fetchone()
    ok24 = int(h24["s"] or 0)
    total24 = int(h24["c"] or 0)
    today_runs = int(h24["today"] or 0)
    # 一次取齐全部 job 的下次时间，旧实现逐任务 get_job（每次都抢调度器锁）
    next_map = {}
    try:
        for job in scheduler.get_jobs():
            if job.next_run_time:
                next_map[job.id] = job.next_run_time.strftime("%Y-%m-%d %H:%M:%S")
    except Exception:
        pass
    for t in rows:
        t["next_run_at"] = next_map.get("task_%s" % t["id"]) if t["enabled"] else None
    stats = dict(
        tasks=n_tasks, enabled=n_enabled,
        rate24=round(ok24 * 100.0 / total24, 1) if total24 else None,
        runs24=total24, runs_today=today_runs,
    )
    return jsonify(tasks=rows, stats=stats, auth_required=bool(PANEL_PASSWORD))


@app.post("/api/tasks")
def create_task():
    data = request.get_json(force=True, silent=True) or {}
    fields, err = validate_payload(data)
    if err:
        return jsonify(error=err), 400
    now = now_str()
    with closing(db()) as conn:
        if conn.execute("SELECT COUNT(*) c FROM tasks").fetchone()["c"] >= 1000:
            return jsonify(error="任务数量已达上限（1000）"), 400
        # 新任务排在列表末尾
        next_sort = int(conn.execute(
            "SELECT COALESCE(MAX(sort_order),0) m FROM tasks").fetchone()["m"] or 0) + 1
        cur = conn.execute(
            "INSERT INTO tasks(name,\"group\",url,method,headers,body,schedule_type,"
            "interval_minutes,cron_expr,jitter_minutes,timeout_seconds,retries,enabled,sort_order,created_at,updated_at)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,?)",
            (fields["name"], fields["group"], fields["url"], fields["method"], fields["headers"],
             fields["body"], fields["schedule_type"], fields["interval_minutes"],
             fields["cron_expr"], fields["jitter_minutes"], fields["timeout_seconds"],
             fields["retries"], next_sort, now, now),
        )
        conn.commit()
        row = conn.execute("SELECT * FROM tasks WHERE id=?", (cur.lastrowid,)).fetchone()
    if row["enabled"]:
        schedule_task_safe(row)
    schedule_mutation_sync()
    return jsonify(task=dict(row))


@app.post("/api/tasks/reorder")
def reorder_tasks():
    """拖拽排序持久化：ids 必须恰好是全部任务 id 的一个排列，按数组顺序写入 sort_order"""
    data = request.get_json(force=True, silent=True) or {}
    ids = data.get("ids")
    if (not isinstance(ids, list) or not ids
            or not all(isinstance(x, int) and not isinstance(x, bool) for x in ids)):
        return jsonify(error="ids 必须是非空的任务 id 数组"), 400
    with closing(db()) as conn:
        have = [r["id"] for r in conn.execute("SELECT id FROM tasks")]
        if len(ids) != len(have) or len(set(ids)) != len(ids) or set(ids) != set(have):
            return jsonify(error="ids 必须恰好包含全部任务 id"), 400
        now = now_str()
        conn.executemany(
            "UPDATE tasks SET sort_order=?, updated_at=? WHERE id=?",
            [(i + 1, now, tid) for i, tid in enumerate(ids)],
        )
        conn.commit()
    schedule_mutation_sync()
    return jsonify(ok=True)


@app.post("/api/tasks/batch-group")
def batch_group_tasks():
    """批量改任务分组：分组管理面板的重命名 / 删除都落到这里（group 传 "" 即摘除分组）"""
    data = request.get_json(force=True, silent=True) or {}
    ids = data.get("ids")
    if (not isinstance(ids, list) or not ids
            or not all(isinstance(x, int) and not isinstance(x, bool) for x in ids)):
        return jsonify(error="ids 必须是非空的任务 id 数组"), 400
    group = _s(data.get("group")).strip()[:50]
    updated = 0
    with closing(db()) as conn:
        for i in range(0, len(ids), 500):
            chunk = ids[i:i + 500]
            marks = ",".join("?" for _ in chunk)
            cur = conn.execute(
                f'UPDATE tasks SET "group"=? WHERE id IN ({marks})',
                [group, *chunk],
            )
            updated += cur.rowcount
        conn.commit()
    schedule_mutation_sync()
    return jsonify(ok=True, updated=updated)


@app.put("/api/tasks/<int:task_id>")
def update_task(task_id):
    data = request.get_json(force=True, silent=True) or {}
    fields, err = validate_payload(data)
    if err:
        return jsonify(error=err), 400
    now = now_str()
    with closing(db()) as conn:
        cur = conn.execute(
            "UPDATE tasks SET name=?,\"group\"=?,url=?,method=?,headers=?,body=?,schedule_type=?,"
            "interval_minutes=?,cron_expr=?,jitter_minutes=?,timeout_seconds=?,retries=?,updated_at=?"
            " WHERE id=?",
            (fields["name"], fields["group"], fields["url"], fields["method"], fields["headers"],
             fields["body"], fields["schedule_type"], fields["interval_minutes"],
             fields["cron_expr"], fields["jitter_minutes"], fields["timeout_seconds"],
             fields["retries"], now, task_id),
        )
        conn.commit()
        if cur.rowcount == 0:
            return jsonify(error="任务不存在"), 404
        row = conn.execute("SELECT * FROM tasks WHERE id=?", (task_id,)).fetchone()
    unschedule_task(task_id)
    if row["enabled"]:
        schedule_task_safe(row)
    schedule_mutation_sync()
    return jsonify(task=dict(row))


@app.post("/api/tasks/<int:task_id>/toggle")
def toggle_task(task_id):
    with closing(db()) as conn:
        cur = conn.execute(
            "UPDATE tasks SET enabled=1-enabled WHERE id=?", (task_id,))
        if cur.rowcount == 0:
            return jsonify(error="任务不存在"), 404
        conn.commit()
        row = conn.execute("SELECT * FROM tasks WHERE id=?", (task_id,)).fetchone()
        new_val = row["enabled"]
    if new_val:
        schedule_task_safe(row)
    else:
        unschedule_task(task_id)
    schedule_mutation_sync()
    return jsonify(task=dict(row))


@app.delete("/api/tasks/<int:task_id>")
def delete_task(task_id):
    with closing(db()) as conn:
        cur = conn.execute("DELETE FROM tasks WHERE id=?", (task_id,))
        if cur.rowcount == 0:
            return jsonify(error="任务不存在"), 404
        conn.execute("DELETE FROM history WHERE task_id=?", (task_id,))
        conn.commit()
    unschedule_task(task_id)
    schedule_mutation_sync()
    return jsonify(ok=True)


@app.post("/api/tasks/<int:task_id>/run")
def run_task_now(task_id):
    result = execute_task(task_id)
    if result is None:
        return jsonify(error="任务不存在"), 404
    return jsonify(result=result)


@app.delete("/api/tasks/<int:task_id>/history")
def clear_task_history(task_id):
    """清空该任务全部日志，并重置「上次执行」状态，与列表展示保持一致。"""
    with closing(db()) as conn:
        if conn.execute("SELECT 1 FROM tasks WHERE id=?", (task_id,)).fetchone() is None:
            return jsonify(error="任务不存在"), 404
        cur = conn.execute("DELETE FROM history WHERE task_id=?", (task_id,))
        cleared = cur.rowcount
        conn.execute(
            "UPDATE tasks SET last_run_at=NULL, last_ok=NULL, last_status_code=NULL,"
            " last_duration_ms=NULL, last_error=NULL, success_count=0, fail_count=0 WHERE id=?",
            (task_id,),
        )
        conn.commit()
    return jsonify(ok=True, cleared=cleared)


@app.get("/api/tasks/<int:task_id>/history")
def task_history(task_id):
    try:
        limit = min(200, max(1, int(request.args.get("limit", 50))))
    except (TypeError, ValueError):
        limit = 50
    with closing(db()) as conn:
        rows = [dict(r) for r in conn.execute(
            "SELECT * FROM history WHERE task_id=? ORDER BY id DESC LIMIT ?",
            (task_id, limit))]
    return jsonify(history=rows)


@app.get("/api/export")
def export_data():
    with closing(db()) as conn:
        tasks = [dict(r) for r in conn.execute("SELECT * FROM tasks ORDER BY id")]
    payload = dict(app="web-cron", version=1, exported_at=now_str(), tasks=tasks)
    return app.response_class(
        json.dumps(payload, ensure_ascii=False, indent=2),
        mimetype="application/json",
        headers={"Content-Disposition": "attachment; filename=web-cron_backup.json"},
    )


@app.post("/api/import")
def import_data():
    data = request.get_json(force=True, silent=True) or {}
    tasks = data.get("tasks") or []
    if not isinstance(tasks, list) or not tasks:
        return jsonify(error="导入文件中没有任务数据"), 400
    if len(tasks) > 1000:
        return jsonify(error="导入任务过多（最多 1000 个）"), 400
    imported, skipped = 0, 0
    to_schedule = []
    with closing(db()) as conn:
        so = int(conn.execute(
            "SELECT COALESCE(MAX(sort_order),0) m FROM tasks").fetchone()["m"] or 0)
        seen = {(r["name"], r["url"]) for r in conn.execute("SELECT name,url FROM tasks")}
        for t in tasks:
            fields, err = validate_payload(t)
            if err:
                skipped += 1
                continue
            key = (fields["name"], fields["url"])
            if key in seen:
                skipped += 1  # 重复导入不翻倍
                continue
            seen.add(key)
            now = now_str()
            so += 1
            enabled = 1 if t.get("enabled", 1) else 0
            cur = conn.execute(
                "INSERT INTO tasks(name,\"group\",url,method,headers,body,schedule_type,"
                "interval_minutes,cron_expr,jitter_minutes,timeout_seconds,retries,enabled,sort_order,created_at,updated_at)"
                " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (fields["name"], fields["group"], fields["url"], fields["method"], fields["headers"],
                 fields["body"], fields["schedule_type"], fields["interval_minutes"],
                 fields["cron_expr"], fields["jitter_minutes"], fields["timeout_seconds"],
                 fields["retries"], enabled, so, now, now),
            )
            if enabled:
                to_schedule.append(dict(fields, id=cur.lastrowid))
            imported += 1
        # 单事务提交：旧实现逐条 commit + 逐条回查，导入几十个任务要等很久
        conn.commit()
    for row in to_schedule:
        schedule_task_safe(row)
    schedule_mutation_sync()
    return jsonify(ok=True, imported=imported, skipped=skipped)


# ---------------------------------------------------------------------- Gist 同步
# 上传 / 下载的都只是任务配置（与导出备份同一结构），执行历史永远不参与同步。
# 配置（Token / Gist ID / 自动同步基线等）存在 settings 表（key=gist，值为 JSON 字符串）。
# 自动同步是三方对比（本地指纹 / Gist 指纹 / 基线）：本地变了→推，Gist 变了→拉，
# 两边都变→跳过并告警——防止轮换场景下刚唤醒的机器把过时配置推上去覆盖新修改。

GIST_API = "https://api.github.com/gists"
GIST_FILE = "web-cron.json"


class GistError(Exception):
    """Gist 同步失败（含原因），路由层转成 502"""


def get_setting(key, default=""):
    with closing(db()) as conn:
        row = conn.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
    return row["value"] if row else default


def set_setting(key, value):
    with closing(db()) as conn:
        conn.execute(
            "INSERT INTO settings(key,value) VALUES(?,?)"
            " ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (key, value),
        )
        conn.commit()


def gist_config():
    try:
        g = json.loads(get_setting("gist") or "{}") or {}
    except Exception:
        g = {}
    try:
        interval_min = min(1440, max(1, int(g.get("interval_min") or 5)))
    except (TypeError, ValueError):
        interval_min = 5
    return {
        "token": str(g.get("token") or ""),
        "gist_id": str(g.get("gist_id") or ""),
        "auto": 1 if g.get("auto") else 0,
        "interval_min": interval_min,
        "baseline_hash": str(g.get("baseline_hash") or ""),
        "synced_at": str(g.get("synced_at") or ""),
        "last_result": str(g.get("last_result") or ""),
    }


def save_gist_config(cfg):
    set_setting("gist", json.dumps({
        "token": cfg.get("token", ""), "gist_id": cfg.get("gist_id", ""),
        "auto": 1 if cfg.get("auto") else 0, "interval_min": cfg.get("interval_min") or 5,
        "baseline_hash": cfg.get("baseline_hash", ""), "synced_at": cfg.get("synced_at", ""),
        "last_result": cfg.get("last_result", ""),
    }, ensure_ascii=False))


def gist_request(method, url, token, payload=None):
    """调用 GitHub Gist API，返回 (http_status, 解析后的 dict)；网络异常向上抛"""
    headers = {
        "Authorization": "Bearer %s" % token,
        "Accept": "application/vnd.github+json",
        "User-Agent": "web-cron",
        "Content-Type": "application/json",
    }
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urlrequest.Request(url, data=data, method=method, headers=headers)
    try:
        with _opener.open(req, timeout=30) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except HTTPError as e:
        return e.code, {}


def gist_file_content(j, token):
    """Gist API 单文件 content 超约 1MB 会截断并带 truncated + raw_url，必须拉全文。"""
    fobj = ((j or {}).get("files") or {}).get(GIST_FILE) or {}
    if fobj.get("truncated") and fobj.get("raw_url"):
        req = urlrequest.Request(fobj["raw_url"], headers={
            "Authorization": "Bearer %s" % token, "User-Agent": "web-cron"})
        with _opener.open(req, timeout=30) as resp:
            return resp.read(16 * 1024 * 1024).decode("utf-8")
    return fobj.get("content") or ""


def gist_api_error(status):
    if status == 401:
        return "GitHub Token 无效或缺少 gist 权限"
    if status == 403:
        return "GitHub API 拒绝访问（可能限流，或 Token 无 gist 权限）"
    if status == 404:
        return "Gist 不存在，请检查 Gist ID"
    return "GitHub API HTTP %s" % status


# ------------------------------------------------------------------ 配置指纹
# 参与指纹的配置字段（顺序固定）；id / 执行统计 / 时间戳等易变字段不参与，
# 任务跑一次不会被误判为「有修改」。ensure_ascii=False + 紧凑分隔符与 JS 序列化一致。
CONFIG_FIELDS = [
    "name", "group", "url", "method", "headers", "body",
    "schedule_type", "interval_minutes", "cron_expr", "jitter_minutes",
    "timeout_seconds", "retries", "enabled", "sort_order",
]


def config_hash(rows):
    canon = []
    for r in sorted(rows, key=lambda r: (r.get("sort_order") or 0, r.get("id") or 0)):
        o = {}
        for k in CONFIG_FIELDS:
            v = r.get(k)
            o[k] = None if v is None else v
        canon.append(o)
    raw = json.dumps(canon, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def hash_like_local(tasks):
    """Gist 上的原始 JSON 先过与本地一致的规范化（validate_payload），再算指纹"""
    normalized = []
    for raw in tasks:
        if not isinstance(raw, dict):
            continue
        fields, err = validate_payload(raw)
        if err:
            continue
        o = {}
        for k in CONFIG_FIELDS:
            v = fields.get(k)
            o[k] = None if v is None else v
        o["enabled"] = 0 if raw.get("enabled", 1) in (0, False) else 1
        so = raw.get("sort_order")
        o["sort_order"] = so if isinstance(so, int) and not isinstance(so, bool) and so > 0 else 0
        normalized.append(o)
    return config_hash(normalized)


# ------------------------------------------------------------------ 推 / 拉核心（端点与自动同步共用）

def gist_push_core(now, reason):
    g = gist_config()
    if not g["token"]:
        raise GistError("请先填写 GitHub Token（ghp_ xxx）")
    with closing(db()) as conn:
        tasks = [dict(r) for r in conn.execute("SELECT * FROM tasks ORDER BY id")]
    content = json.dumps(
        dict(app="web-cron", version=1, exported_at=now, tasks=tasks),
        ensure_ascii=False, indent=2,
    )
    files = {GIST_FILE: {"content": content}}
    try:
        if g["gist_id"]:
            status, j = gist_request(
                "PATCH", GIST_API + "/" + g["gist_id"], g["token"], {"files": files})
        else:
            status, j = gist_request(
                "POST", GIST_API, g["token"],
                {"description": "web-cron", "public": False, "files": files})
    except Exception as e:
        raise GistError("无法访问 GitHub API：%s" % e)
    if status >= 300:
        raise GistError(gist_api_error(status))
    gist_id = str((j or {}).get("id") or g["gist_id"] or "")
    save_gist_config(dict(g, gist_id=gist_id, baseline_hash=config_hash(tasks),
                          synced_at=now, last_result=reason))
    return {"action": "pushed" if g["gist_id"] else "created",
            "gist_id": gist_id, "html_url": (j or {}).get("html_url") or ""}


def gist_pull_core(now, reason):
    g = gist_config()
    if not g["token"]:
        raise GistError("请先填写 GitHub Token（ghp_ xxx）")
    if not g["gist_id"]:
        raise GistError("还没有 Gist ID，可先执行「上传到 Gist」自动创建")
    try:
        status, j = gist_request("GET", GIST_API + "/" + g["gist_id"], g["token"])
    except Exception as e:
        raise GistError("无法访问 GitHub API：%s" % e)
    if status >= 300:
        raise GistError(gist_api_error(status))
    try:
        content = gist_file_content(j, g["token"])
    except Exception as e:
        raise GistError("读取 Gist 全文失败：%s" % e)
    if not content:
        raise GistError("Gist 中没有找到 %s" % GIST_FILE)
    try:
        data = json.loads(content)
    except Exception:
        raise GistError("Gist 备份内容不是合法 JSON")
    tasks = data.get("tasks") if isinstance(data, dict) else None
    if not isinstance(tasks, list) or not tasks:
        raise GistError("Gist 备份中没有任务数据")

    # 先全部校验再动库：无有效任务直接拒绝，避免把现有任务清空后导入了个寂寞
    prepared, skipped = [], 0
    for t in tasks:
        fields, err = validate_payload(t if isinstance(t, dict) else {})
        if err:
            skipped += 1
            continue
        so = t.get("sort_order")
        so = so if isinstance(so, int) and not isinstance(so, bool) and so > 0 else 0
        prepared.append((fields, 1 if t.get("enabled", 1) else 0, so))
    if not prepared:
        raise GistError("Gist 备份中没有可导入的任务")

    # 智能合并（单事务）：名称+URL 相同的老任务原位更新（沿用 id 与执行日志，统计/创建
    # 时间保留，配置以 Gist 为准），其余按 Gist 新建；未被匹配的老任务移除，其孤儿日志
    # （含历史拉取遗留的）一并清理。中途失败自动回滚，原任务原样保留。
    with closing(db()) as conn:
        old_rows = [dict(r) for r in conn.execute("SELECT id,name,url FROM tasks")]
        used = set()
        try:
            for fields, enabled, so in prepared:
                now_row = now_str()
                hit = next((o for o in old_rows if o["id"] not in used
                            and o["name"] == fields["name"] and o["url"] == fields["url"]), None)
                if hit:
                    used.add(hit["id"])
                    conn.execute(
                        "UPDATE tasks SET name=?,\"group\"=?,url=?,method=?,headers=?,body=?,schedule_type=?,"
                        "interval_minutes=?,cron_expr=?,jitter_minutes=?,timeout_seconds=?,retries=?,"
                        "enabled=?,sort_order=?,updated_at=? WHERE id=?",
                        (fields["name"], fields["group"], fields["url"], fields["method"], fields["headers"],
                         fields["body"], fields["schedule_type"], fields["interval_minutes"],
                         fields["cron_expr"], fields["jitter_minutes"], fields["timeout_seconds"],
                         fields["retries"], enabled, so, now_row, hit["id"]),
                    )
                else:
                    conn.execute(
                        "INSERT INTO tasks(name,\"group\",url,method,headers,body,schedule_type,"
                        "interval_minutes,cron_expr,jitter_minutes,timeout_seconds,retries,enabled,sort_order,created_at,updated_at)"
                        " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                        (fields["name"], fields["group"], fields["url"], fields["method"], fields["headers"],
                         fields["body"], fields["schedule_type"], fields["interval_minutes"],
                         fields["cron_expr"], fields["jitter_minutes"], fields["timeout_seconds"],
                         fields["retries"], enabled, so, now_row, now_row),
                    )
            for o in old_rows:
                if o["id"] not in used:
                    conn.execute("DELETE FROM tasks WHERE id=?", (o["id"],))
            # 清理孤儿日志：不被任何现存任务引用的历史（含历史拉取遗留的）一次性扫掉
            conn.execute("DELETE FROM history WHERE task_id NOT IN (SELECT id FROM tasks)")
            conn.commit()
        except Exception:
            conn.rollback()
            raise
    for o in old_rows:
        unschedule_task(o["id"])
    with closing(db()) as conn:
        rows = [dict(r) for r in conn.execute("SELECT * FROM tasks WHERE enabled=1")]
    for row in rows:
        schedule_task_safe(row)
    save_gist_config(dict(g, baseline_hash=hash_like_local(tasks),
                          synced_at=now, last_result=reason))
    return {"imported": len(prepared), "skipped": skipped}


# ------------------------------------------------------------------ 自动同步（三方对比）

_auto_state = {"running": False, "pending": False, "last_check": 0.0}
_sync_lock = threading.Lock()


def _record_sync(msg):
    g = gist_config()
    g["synced_at"] = now_str()
    g["last_result"] = msg
    save_gist_config(g)


def _auto_sync_once(trigger):
    g = gist_config()
    if not g["token"] or not g["auto"]:
        return
    now = time.time()
    if trigger == "timer":
        # 每 60s 被兜底任务唤醒一次，按配置间隔节流（负责「唤醒后追平对方」）
        if now - _auto_state["last_check"] < max(1, g["interval_min"]) * 60 - 1.5:
            return
    _auto_state["last_check"] = now
    now_s = now_str()

    if not g["gist_id"]:
        with closing(db()) as conn:
            n = conn.execute("SELECT COUNT(*) c FROM tasks").fetchone()["c"]
        if n:
            gist_push_core(now_s, "已推送")
        return

    try:
        status, j = gist_request("GET", GIST_API + "/" + g["gist_id"], g["token"])
    except Exception as e:
        _record_sync("自动同步失败：无法访问 GitHub API：%s" % e)
        return
    if status >= 300:
        _record_sync("自动同步失败：" + gist_api_error(status))
        return
    try:
        content = gist_file_content(j, g["token"])
    except Exception as e:
        _record_sync("自动同步失败：读取 Gist 全文失败：%s" % e)
        return
    remote_tasks = None
    if content:
        try:
            d = json.loads(content)
            if isinstance(d, dict) and isinstance(d.get("tasks"), list):
                remote_tasks = d["tasks"]
        except Exception:
            # 内容损坏中止本轮：旧实现按远端为空会反向推送覆盖远端
            _record_sync("自动同步失败：Gist 内容不是合法 JSON，已跳过")
            return
    remote_hash = hash_like_local(remote_tasks) if remote_tasks else ""
    with closing(db()) as conn:
        local_rows = [dict(r) for r in conn.execute("SELECT * FROM tasks")]
    local_hash = config_hash(local_rows)
    base = g["baseline_hash"]

    if not base:
        # 本机从未与该 Gist 同步过：以 Gist 为准（新机器加入轮换直接拿最新配置）
        if remote_hash == local_hash:
            save_gist_config(dict(g, baseline_hash=remote_hash, synced_at=now_s,
                                  last_result="已建立基线"))
        elif not remote_hash:
            if local_rows:
                gist_push_core(now_s, "已推送")
        else:
            gist_pull_core(now_s, "已拉取")
        return

    if local_hash == remote_hash:
        if base != local_hash:
            save_gist_config(dict(g, baseline_hash=local_hash, synced_at=now_s,
                                  last_result="已同步"))
        return
    local_changed = local_hash != base
    remote_changed = remote_hash != base
    if not local_changed and not remote_changed:
        return
    if local_changed and not remote_changed:
        gist_push_core(now_s, "已推送")
    elif remote_changed and not local_changed:
        if not remote_hash:
            # Gist 上文件被删：本地是最后一致状态，重新推上去
            gist_push_core(now_s, "已推送")
        else:
            gist_pull_core(now_s, "已拉取")
    else:
        # 两边都改过：跳过并告警，等人工选择上传或下载
        _record_sync("⚠ 冲突：本地与 Gist 都有修改，已跳过自动同步，请手动选择上传或下载")


def auto_sync(trigger):
    """入口：单飞行 + pending 合并；所有异常落状态不外抛。
    与手动 push/pull 共用 _sync_lock，避免并发覆盖配置与基线。"""
    if not _sync_lock.acquire(blocking=False):
        if trigger == "mutation":
            _auto_state["pending"] = True
        return
    try:
        while True:
            _auto_state["pending"] = False
            try:
                _auto_sync_once(trigger)
            except Exception as e:
                try:
                    _record_sync("自动同步失败：%s" % e)
                except Exception:
                    pass
            if not _auto_state["pending"]:
                break
            trigger = "mutation"
    finally:
        _sync_lock.release()


def schedule_mutation_sync():
    """任务增删改后立即检查一次（后台线程，不阻塞请求）"""
    threading.Thread(target=auto_sync, args=("mutation",), daemon=True).start()


@app.get("/api/gist")
def gist_get():
    g = gist_config()
    return jsonify(token="", token_set=bool(g["token"]),
                   token_hint=("已设置（…" + g["token"][-4:] + "），留空不修改") if g["token"] else "",
                   gist_id=g["gist_id"], auto=g["auto"],
                   interval_min=g["interval_min"], synced_at=g["synced_at"],
                   last_result=g["last_result"])


@app.put("/api/gist")
def gist_put():
    data = request.get_json(force=True, silent=True) or {}
    g = gist_config()
    new_token = str(data.get("token") or "").strip()
    if new_token:
        g["token"] = new_token  # 留空 = 不修改已保存的 Token
    new_gist_id = str(data.get("gist_id", g["gist_id"]) or "").strip()
    if new_gist_id != g["gist_id"]:
        g["baseline_hash"] = ""  # 换 Gist 重置同步基线
    g["gist_id"] = new_gist_id
    if "auto" in data:
        g["auto"] = 1 if data.get("auto") else 0
    if "interval_min" in data:
        try:
            g["interval_min"] = min(1440, max(1, int(data.get("interval_min") or 5)))
        except (TypeError, ValueError):
            g["interval_min"] = 5
    save_gist_config(g)
    return jsonify(ok=True)


@app.post("/api/gist/push")
def gist_push():
    try:
        with _sync_lock:
            r = gist_push_core(now_str(), "手动上传")
    except GistError as e:
        return jsonify(error=str(e)), 502
    return jsonify(ok=True, created=r["action"] == "created", gist_id=r["gist_id"],
                   html_url=r["html_url"])


@app.post("/api/gist/pull")
def gist_pull():
    try:
        with _sync_lock:
            r = gist_pull_core(now_str(), "手动下载恢复")
    except GistError as e:
        return jsonify(error=str(e)), 502
    return jsonify(ok=True, imported=r["imported"], skipped=r["skipped"])


# -------------------------------------------------------------------------- 启动

init_db()
scheduler.start()
with closing(db()) as conn:
    for r in conn.execute("SELECT * FROM tasks WHERE enabled=1"):
        try:
            schedule_task(r)
        except Exception as e:
            app.logger.error("恢复调度失败 task_%s: %s", r["id"], e)

# Gist 自动同步：启动即检查一次（进程唤醒/重启后立刻追平对方），
# 之后每 60s 兜底唤醒一次 auto_sync，按配置的间隔在内部节流。
threading.Thread(target=auto_sync, args=("timer",), daemon=True).start()
scheduler.add_job(lambda: auto_sync("timer"), "interval", seconds=60, id="gist_auto_sync_tick")

if __name__ == "__main__":
    port = int(os.environ.get("PORT", "5000"))
    app.run(host="0.0.0.0", port=port, threaded=True)
