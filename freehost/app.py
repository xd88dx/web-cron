#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
web-cron - 多功能 Cron 定时任务管理（定时访问设定的网址）
技术栈: Flask + APScheduler + SQLite，无其他重依赖，适合免费托管平台部署。

环境变量:
  PANEL_PASSWORD          管理面板密码（公网托管务必设置；留空则免登录，
                          且未显式设 HOST 时只绑 127.0.0.1）
  SECRET_KEY              Flask session 密钥（设置了密码时建议修改）
  PORT / HOST             监听端口/地址（托管平台自动注入 PORT；本地默认 5000）
  APP_TIMEZONE            调度与展示时区，如 Asia/Shanghai（默认服务器本地时区）
  MAX_CONCURRENT_TASKS    同时执行的任务上限（默认 5）
  ALLOW_PRIVATE_TARGETS   =1 时允许访问云 metadata/链路本地地址（默认拦截，防 SSRF）
  BLOCK_PRIVATE_TARGETS   =1 时拦截私网/loopback 目标（默认放行，保活场景需要）
  ALLOW_OPEN_PANEL        =1 时允许无密码绑非本地地址（默认拒绝启动）
  GIST_ENCRYPTION_KEY     设置时 Gist 内容 AES-256-GCM 加密推送/拉取解密
  WEB_CRON_USE_ENV_PROXY  =1 时 HTTP 请求走系统代理环境变量；默认直连
                          （旧名 CRONWEB_USE_ENV_PROXY 仍兼容）
"""
import calendar
import gzip
import hashlib
import ipaddress
import re
import socket
import hmac
import secrets
import json
import os
import random
import sqlite3
import threading
import time
import sys
import uuid
from collections import OrderedDict
import zlib
from contextlib import closing
from datetime import datetime, timedelta

from apscheduler.schedulers.background import BackgroundScheduler
from apscheduler.triggers.date import DateTrigger
from apscheduler.triggers.interval import IntervalTrigger
from flask import Flask, jsonify, render_template, request, session
from urllib import request as urlrequest
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse

try:
    from zoneinfo import ZoneInfo
except ImportError:  # pragma: no cover - Python < 3.9
    ZoneInfo = None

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
MAX_TASKS = 1000
try:
    MAX_CONCURRENT_TASKS = max(1, min(50, int(os.environ.get("MAX_CONCURRENT_TASKS") or 5)))
except ValueError:
    MAX_CONCURRENT_TASKS = 5
ALLOW_PRIVATE_TARGETS = os.environ.get("ALLOW_PRIVATE_TARGETS", "").strip() == "1"
BLOCK_PRIVATE_TARGETS = os.environ.get("BLOCK_PRIVATE_TARGETS", "").strip() == "1"
ALLOW_OPEN_PANEL = os.environ.get("ALLOW_OPEN_PANEL", "").strip() == "1"
GIST_ENCRYPTION_KEY = os.environ.get("GIST_ENCRYPTION_KEY", "")

# 全链路统一时区：调度、now_str、统计窗口、next_run_at 展示同一口径。
# 旧实现调度用 APP_TIMEZONE、记录时间用服务器本地时区，免费托管 UTC +
# 设 Asia/Shanghai 时面板「上次/下次」相差数小时。
APP_TZ = None
if APP_TIMEZONE and ZoneInfo is not None:
    try:
        APP_TZ = ZoneInfo(APP_TIMEZONE)
    except Exception:
        print("[web-cron] APP_TIMEZONE=%r 无效，回退服务器本地时区" % APP_TIMEZONE)
        APP_TIMEZONE = None


def now_dt():
    return datetime.now(APP_TZ) if APP_TZ else datetime.now().astimezone()

def _is_local_host(host):
    h = (host or "").strip().lower().strip("[]")
    return h in ("", "127.0.0.1", "localhost", "::1") or h.startswith("127.")


def _enforce_panel_guard():
    # 无密码 + 绑非本地地址 = 面板裸奔（等价任意 URL 请求器），拒绝启动。
    # 覆盖三条路径：显式 HOST=0.0.0.0 的 python app.py、Procfile 的
    # waitress-serve（绑 0.0.0.0 且不设 HOST，按 argv 识别）、
    # 以及任何以非本地 HOST 导入本模块的 WSGI 容器。
    # 本地 python app.py 未设 HOST 时只绑 127.0.0.1，不受影响；
    # 确需开放设 ALLOW_OPEN_PANEL=1。
    if PANEL_PASSWORD or ALLOW_OPEN_PANEL:
        return
    host = os.environ.get("HOST", "").strip()
    via_waitress = "waitress" in os.path.basename(sys.argv[0] or "")
    if (host and not _is_local_host(host)) or via_waitress:
        raise SystemExit(
            "[web-cron] 拒绝启动：未设 PANEL_PASSWORD 却绑定非本地地址，"
            "管理面板将对公网裸奔。请设置 PANEL_PASSWORD，"
            "或确需开放时设 ALLOW_OPEN_PANEL=1。")


_enforce_panel_guard()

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

# --------------------------------------------------------------------- SSRF 防护
# 任务 URL 可由面板/导入/Gist 任意指定；默认拦截云 metadata 与链路本地地址，
# 重定向逐跳复检（公网 URL 302 跳内网同样拦）。ALLOW_PRIVATE_TARGETS=1 放行。
_BLOCKED_HOSTS = {"metadata.google.internal", "metadata"}


def _ip_blocked(ip_str):
    try:
        ip = ipaddress.ip_address(ip_str)
    except ValueError:
        return False
    if ip.is_link_local or ip.is_multicast or ip.is_unspecified \
            or ip_str in ("169.254.169.254", "fd00:ec2::254"):
        return True
    # BLOCK_PRIVATE_TARGETS=1: 私网/loopback/reserved 一并拦截
    if BLOCK_PRIVATE_TARGETS and (ip.is_private or ip.is_loopback or ip.is_reserved):
        return True
    return False


def check_target_url(url):
    """目标是否允许访问；不允许时抛 ValueError。
    DNS 解析的全部结果逐个校验（任一命中拦截即拒绝），重定向逐跳调用本函数复检；
    注：校验与实际连接之间仍有 rebinding 时间窗，彻底消除需解析后直连 IP，
    此处以全结果校验把窗口压到最小。"""
    if ALLOW_PRIVATE_TARGETS:
        return
    host = (urlparse(url).hostname or "").lower()
    if not host:
        raise ValueError("URL 缺少有效主机名")
    if host in _BLOCKED_HOSTS:
        raise ValueError("禁止访问云 metadata 地址")
    try:
        ipaddress.ip_address(host)
        if _ip_blocked(host):
            raise ValueError("禁止访问链路本地/metadata/私网地址")
        return
    except ValueError as e:
        if "禁止" in str(e):
            raise
    try:
        infos = socket.getaddrinfo(host, None)
    except Exception:
        return  # 解析失败交给请求本身报错，不在这里误杀
    for info in infos:
        if _ip_blocked(info[4][0]):
            raise ValueError("禁止访问链路本地/metadata/私网地址（%s 解析到 %s）" % (host, info[4][0]))


class _GuardedRedirectHandler(urlrequest.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        check_target_url(newurl)  # 逐跳复检，防 302 跳内网
        return super().redirect_request(req, fp, code, msg, headers, newurl)


# urllib 默认会读取 http_proxy 环境变量，免费托管/本地代理环境下容易截胡请求，默认禁用
_opener = urlrequest.build_opener(_GuardedRedirectHandler) if USE_ENV_PROXY else \
    urlrequest.build_opener(urlrequest.ProxyHandler({}), _GuardedRedirectHandler)

# --------------------------------------------------------------------------- DB


def db():
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    # journal_mode=WAL 是库文件级持久设置，只在 init_db 设一次即可；
    # 旧实现每个连接都执行一遍。busy_timeout 让并发写等待而不是直接报
    # "database is locked"（调度线程写历史与面板操作撞车时尤其明显），
    # synchronous=NORMAL 是 WAL 下的常规搭配，写延迟明显低于默认 FULL。
    conn.execute("PRAGMA busy_timeout=5000")
    conn.execute("PRAGMA foreign_keys=ON")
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
            CREATE TABLE IF NOT EXISTS scheduler_lease(
                id INTEGER PRIMARY KEY CHECK (id=1),
                owner TEXT NOT NULL,
                expires_at REAL NOT NULL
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
        # history 外键迁移：旧库无 FK，删任务靠手工删历史、竞态下留孤儿。
        # 重建为 ON DELETE CASCADE，删任务原子带走历史。
        hsql = conn.execute(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='history'"
        ).fetchone()
        if hsql and "REFERENCES" not in (hsql["sql"] or ""):
            conn.execute("PRAGMA foreign_keys=OFF")
            conn.executescript("""
                CREATE TABLE history_new(
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
                    task_name TEXT, run_at TEXT, ok INTEGER, status_code INTEGER,
                    duration_ms INTEGER, error TEXT, snippet TEXT
                );
                INSERT INTO history_new SELECT * FROM history
                    WHERE task_id IN (SELECT id FROM tasks);
                DROP TABLE history;
                ALTER TABLE history_new RENAME TO history;
                CREATE INDEX IF NOT EXISTS idx_history_task ON history(task_id, id DESC);
                CREATE INDEX IF NOT EXISTS idx_history_time ON history(run_at);
            """)
            conn.execute("PRAGMA foreign_keys=ON")
            app.logger.info("已迁移：history 表增加外键 ON DELETE CASCADE")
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
    return now_dt().strftime("%Y-%m-%d %H:%M:%S")


# ----------------------------------------------------------------------- 调度器

scheduler = BackgroundScheduler(timezone=APP_TZ) if APP_TZ else BackgroundScheduler()

# 多副本调度锁：DB 租约单行，owner=进程 uuid，TTL 90s、每 30s 续租。
# 只有持租约的 leader 真正执行定时任务；抢不到的进程面板照常、调度静默，
# 租约过期后自动接管。手动执行不受租约限制（用户显式触发）。
_LEASE_OWNER = uuid.uuid4().hex
_lease_is_leader = False
_lease_lock = threading.Lock()


def _try_acquire_lease():
    # 抢/续租约：无行、已过期、或本进程持有时原子更新。返回是否 leader。
    global _lease_is_leader
    now = time.time()
    try:
        with closing(db()) as conn:
            conn.execute(
                "INSERT INTO scheduler_lease(id,owner,expires_at) VALUES(1,?,?)"
                " ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,"
                " expires_at=excluded.expires_at"
                " WHERE scheduler_lease.expires_at < ? OR scheduler_lease.owner = ?",
                (_LEASE_OWNER, now + 90, now, _LEASE_OWNER))
            conn.commit()
            row = conn.execute(
                "SELECT owner FROM scheduler_lease WHERE id=1").fetchone()
        leader = bool(row and row["owner"] == _LEASE_OWNER)
    except Exception as e:
        app.logger.error("调度租约抢占失败: %s", e)
        leader = False
    with _lease_lock:
        was = _lease_is_leader
        _lease_is_leader = leader
    if leader and not was:
        app.logger.info("已取得调度租约（leader），定时任务由本进程执行")
        # 刚接管：立即对账补注册，避免等下一个 60s tick
        try:
            reconcile_scheduler()
        except Exception:
            pass
    elif was and not leader:
        app.logger.warning("调度租约已被其他进程接管，本进程调度静默")
    return leader


def is_scheduler_leader():
    with _lease_lock:
        return _lease_is_leader


def _lease_renew_loop():
    while True:
        time.sleep(30)
        _try_acquire_lease()


# --------------------------------------------------------------------- cron 语义
# 自研标准 cron（与 Node/Worker 版一致）：日与星期都受限时取 OR；
# APScheduler CronTrigger 是 AND 且接受 2 月 31 日这类永不触发的组合，
# 故 cron 任务改 DateTrigger 单次触发、执行后重排下一次。

_CRON_RANGES = [(0, 59, "分钟"), (0, 23, "小时"), (1, 31, "日期"),
                (1, 12, "月份"), (0, 7, "星期")]


def _parse_cron_field(field, lo, hi, label):
    values = set()
    for part in field.split(","):
        base, slash, step_s = part.partition("/")
        step = 1
        if slash:
            if not step_s.isdigit() or int(step_s) < 1:
                raise ValueError("cron %s段步长无效: %s" % (label, part))
            step = int(step_s)
        if base == "*":
            a, b = lo, hi
        elif "-" in base:
            x, _, y = base.partition("-")
            if not (x.isdigit() and y.isdigit()):
                raise ValueError("cron %s段无效: %s" % (label, part))
            a, b = int(x), int(y)
        elif base.isdigit():
            a = int(base)
            b = hi if slash else a
        else:
            raise ValueError("cron %s段无效: %s" % (label, part))
        if a < lo or b > hi or a > b:
            raise ValueError("cron %s段超出范围 %d-%d: %s" % (label, lo, hi, part))
        values.update(range(a, b + 1, step))
    if not values:
        raise ValueError("cron %s段无有效取值: %s" % (label, field))
    return values


def parse_cron(expr):
    """解析并校验 5 段 cron，返回 (sets, dom_restricted, dow_restricted)。"""
    text = str(expr or "").strip()
    parts = text.split()
    if len(parts) != 5:
        raise ValueError("cron 表达式必须 5 段: 分 时 日 月 周")
    if not all(re.fullmatch(r"[0-9*,/-]+", x) for x in parts):
        raise ValueError("cron 表达式含非法字符")
    sets = [_parse_cron_field(parts[i], *_CRON_RANGES[i]) for i in range(5)]
    dom_restricted = not parts[2].startswith("*")
    dow_restricted = not parts[4].startswith("*")
    if dom_restricted and not dow_restricted:
        # 日受限、星期不受限时日期组合必须真实存在（2 月 31 日永不触发）；
        # 两者都受限是 OR，2 月 31 日+周一仍会在 2 月的周一触发，不算非法。
        max_day = lambda m: 29 if m == 2 else (30 if m in (4, 6, 9, 11) else 31)
        if not any(d <= max_day(m) for m in sets[3] for d in sets[2]):
            raise ValueError("cron 日期与月份组合不存在（如 2 月 31 日）")
    return sets, dom_restricted, dow_restricted


def validate_cron(expr):
    parse_cron(expr)
    return True


def compute_next_cron(expr, after=None):
    """after 之后下一次触发的 aware datetime（APP_TZ 口径）。"""
    sets, dom_r, dow_r = parse_cron(expr)
    tz = APP_TZ or datetime.now().astimezone().tzinfo
    after = (after or now_dt()).astimezone(tz)
    times = sorted((h, m) for h in sets[1] for m in sets[0])
    day = after.date()
    for _ in range(366 * 40):  # 覆盖 2 月 29 日等低频组合
        if day.month in sets[3]:
            dom = day.day in sets[2]
            dow_val = (day.weekday() + 1) % 7  # 标准 cron: 0/7=周日,1=周一
            dow = dow_val in sets[4] or (dow_val == 0 and 7 in sets[4])
            date_ok = (dom or dow) if (dom_r and dow_r) else \
                dom if dom_r else dow if dow_r else True
            if date_ok:
                for h, m in times:
                    for fold in (0, 1):
                        cand = datetime(day.year, day.month, day.day, h, m,
                                        tzinfo=tz, fold=fold)
                        # DST 不存在的本地时间往返后墙钟不一致，跳过
                        if cand.astimezone(tz).replace(tzinfo=None) != \
                                cand.replace(tzinfo=None):
                            continue
                        if cand > after:
                            return cand
        # 月份不匹配整月跳，避免逐日空转
        if day.month not in sets[3]:
            y, mo = (day.year + 1, 1) if day.month == 12 else (day.year, day.month + 1)
            day = day.replace(year=y, month=mo, day=1)
        else:
            day += timedelta(days=1)
    raise ValueError("cron 在 40 年内无触发时间: %s" % expr)


def schedule_task(row):
    """按任务配置注册/更新 APScheduler 任务。
    cron 用 DateTrigger 单次触发（execute_task 完成后重排），jitter 每次排期随机叠加；
    interval 用 IntervalTrigger 自带 jitter。"""
    job_id = "task_%s" % row["id"]
    jitter_min = int(row["jitter_minutes"] or 0)
    if row["schedule_type"] == "cron":
        nxt = compute_next_cron(row["cron_expr"])
        if jitter_min:
            nxt += timedelta(seconds=random.uniform(0, jitter_min * 60))
        trigger = DateTrigger(run_date=nxt, timezone=APP_TZ)
    else:
        trigger = IntervalTrigger(
            minutes=int(row["interval_minutes"]), timezone=APP_TZ,
            jitter=jitter_min * 60)
    scheduler.add_job(
        execute_task,
        trigger,
        args=[row["id"], True],
        id=job_id,
        replace_existing=True,
        max_instances=1,
        coalesce=True,
        misfire_grace_time=120,
    )


def schedule_many(rows):
    """批量注册：一次查询复查启用状态，替代逐任务新开连接（导入/pull N+1）。"""
    rows = list(rows)
    if not rows:
        return
    try:
        with closing(db()) as conn:
            enabled = {r["id"] for r in conn.execute(
                "SELECT id FROM tasks WHERE enabled=1")}
    except Exception as e:
        app.logger.error("批量注册调度复查失败: %s", e)
        return
    for row in rows:
        if row["id"] not in enabled:
            unschedule_task(row["id"])
            continue
        try:
            schedule_task(row)
        except Exception as e:
            app.logger.error("注册调度失败 task_%s: %s", row["id"], e)


def schedule_task_safe(row):
    schedule_many([row])


def unschedule_task(task_id):
    for jid in ("task_%s" % task_id, "task_retry_%s" % task_id):
        try:
            scheduler.remove_job(jid)
        except Exception:
            pass


def reconcile_scheduler():
    """调度对账：enabled 任务与 job 集合 diff，缺失补注册、多余移除。
    注册失败不再永久静默不执行（旧实现只记日志、面板显示「等待调度」）。
    仅 leader 跑对账，非 leader 不注册/不移除 job。"""
    if not is_scheduler_leader():
        return
    try:
        with closing(db()) as conn:
            rows = [dict(r) for r in conn.execute(
                "SELECT * FROM tasks WHERE enabled=1")]
        want = {"task_%s" % r["id"]: r for r in rows}
        have = {j.id for j in scheduler.get_jobs()
                if j.id.startswith("task_") and not j.id.startswith("task_retry_")}
        missing = [want[jid] for jid in want if jid not in have]
        if missing:
            app.logger.warning("调度对账：补注册 %d 个缺失 job", len(missing))
            schedule_many(missing)
        for jid in have - set(want):
            try:
                scheduler.remove_job(jid)
            except Exception:
                pass
    except Exception as e:
        app.logger.error("调度对账失败: %s", e)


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
        parsed = json.loads(text)  # 非法 JSON 抛错，不再静默丢弃凭据头
        if not isinstance(parsed, dict):
            raise ValueError("请求头 JSON 必须是对象")
        return {str(k): str(v) for k, v in parsed.items()}
    headers = {}
    for line in text.splitlines():
        if ":" in line:
            k, v = line.split(":", 1)
            if k.strip():
                headers[k.strip()] = v.strip()
    return headers


def do_http(task):
    """执行一次 HTTP 请求，返回 (ok, status_code, duration_ms, error, snippet)。
    open+读全程受 timeout_seconds 总 deadline 约束：socket timeout 每次按
    剩余预算设置，慢滴漏/DNS/TLS/重定向链都不能把线程挂超预算。"""
    method = (task["method"] or "GET").upper()
    start = time.monotonic()
    timeout_s = int(task["timeout_seconds"])
    deadline = start + timeout_s

    def remaining():
        left = deadline - time.monotonic()
        if left <= 0:
            raise TimeoutError("timeout")
        return left

    def read_capped(resp):
        chunks, total = [], 0
        while total < 262144:
            # 把底层 socket 超时压到剩余预算，单次 read 不会越过 deadline
            try:
                resp.fp.raw._sock.settimeout(remaining())
            except Exception:
                remaining()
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

    code, snippet, err, ok = None, "", "", False
    try:
        check_target_url(task["url"])
        headers = browser_headers(method)
        headers.update(parse_headers(task["headers"]))  # 用户自定义头优先
        data = None
        if method != "GET" and task["body"]:
            data = task["body"].encode("utf-8")
            headers.setdefault("Content-Type", "application/json")
        req = urlrequest.Request(task["url"], data=data, method=method, headers=headers)
        with _opener.open(req, timeout=remaining()) as resp:
            code = resp.status
            snippet = read_capped(resp)
        ok = 200 <= code < 400
        if not ok:
            err = "HTTP %s" % code
    except HTTPError as e:
        ok, code, err = False, e.code, "HTTP %s" % e.code
        try:
            snippet = read_capped(e)
        except Exception:
            snippet = ""
    except (URLError, ValueError) as e:
        ok = False
        err = str(getattr(e, "reason", e))
    except Exception as e:  # 超时、连接失败等
        ok = False
        err = "%s: %s" % (type(e).__name__, e)
    dur = int((time.monotonic() - start) * 1000)
    return ok, code, dur, err, snippet[:2000]


_running = set()
_running_lock = threading.Lock()
# 全局执行并发上限：旧实现无上限，≥10 个慢任务占满调度池、手动连点无限开线程。
_exec_sem = threading.BoundedSemaphore(MAX_CONCURRENT_TASKS)


def execute_task(task_id, scheduled=False):
    """执行任务（含重试），写历史并更新统计。供调度器与手动执行共用。
    同任务防重入；定时触发撞上手动执行时延后 60 秒补跑，不静默吞掉；
    手动执行等并发名额超时返回 busy（路由转 503），不无限排队开线程。
    定时触发仅 leader 执行；非 leader 静默跳过（不写历史、不补跑，
    leader 进程的同一 job 会正常触发）。"""
    if scheduled and not is_scheduler_leader():
        return dict(ok=False, skipped=True, status_code=None, duration_ms=0,
                    error="非调度 leader，跳过", run_at=now_str(), snippet="")
    with _running_lock:
        busy_self = task_id in _running
        if not busy_self:
            _running.add(task_id)
    if busy_self:
        if scheduled:
            try:
                scheduler.add_job(
                    execute_task, DateTrigger(
                        run_date=now_dt() + timedelta(seconds=60), timezone=APP_TZ),
                    args=[task_id, True], id="task_retry_%s" % task_id,
                    replace_existing=True, max_instances=1, coalesce=True,
                    misfire_grace_time=300)
            except Exception as e:
                app.logger.error("延后补跑注册失败 task_%s: %s", task_id, e)
            return dict(ok=False, status_code=None, duration_ms=0,
                        error="任务正在执行中，已延后 60 秒补跑",
                        run_at=now_str(), snippet="")
        return dict(ok=False, busy=True, status_code=None, duration_ms=0,
                    error="任务正在执行中，请稍后再试", run_at=now_str(), snippet="")
    try:
        wait = 120 if scheduled else 10
        if not _exec_sem.acquire(timeout=wait):
            if scheduled:
                try:
                    scheduler.add_job(
                        execute_task, DateTrigger(
                            run_date=now_dt() + timedelta(seconds=60), timezone=APP_TZ),
                        args=[task_id, True], id="task_retry_%s" % task_id,
                        replace_existing=True, max_instances=1, coalesce=True,
                        misfire_grace_time=300)
                except Exception:
                    pass
            return dict(ok=False, busy=True, status_code=None, duration_ms=0,
                        error="执行并发已满（%d），请稍后再试" % MAX_CONCURRENT_TASKS,
                        run_at=now_str(), snippet="")
        try:
            return _execute_task_inner(task_id)
        finally:
            _exec_sem.release()
    finally:
        with _running_lock:
            _running.discard(task_id)
        if scheduled:
            _reschedule_cron(task_id)


def _reschedule_cron(task_id):
    """cron 单次触发执行后重排下一次（仍启用时）。仅 leader 重排。"""
    if not is_scheduler_leader():
        return
    try:
        with closing(db()) as conn:
            row = conn.execute("SELECT * FROM tasks WHERE id=?", (task_id,)).fetchone()
        if row is not None and row["enabled"] and row["schedule_type"] == "cron":
            schedule_task(row)
    except Exception as e:
        app.logger.error("cron 重排失败 task_%s: %s", task_id, e)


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
        # 4xx（除 408/429）是永久错误，重试只会重复副作用，不重试
        if result[1] is not None and 400 <= result[1] < 500 \
                and result[1] not in (408, 429):
            break
        if i < attempts - 1:
            time.sleep(min(5, 2 ** i))  # 1s, 2s, 4s, 5s...
    ok, code, dur, err, snippet = result
    run_at = now_str()
    with closing(db()) as conn:
        # 原子写历史：INSERT...SELECT...WHERE EXISTS 与删任务同事务串行化，
        # 执行期间任务被删则不写孤儿日志（另有 FK CASCADE 兜底）
        cur = conn.execute(
            "INSERT INTO history(task_id,task_name,run_at,ok,status_code,duration_ms,error,snippet)"
            " SELECT ?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM tasks WHERE id=?)",
            (row["id"], row["name"], run_at, int(ok), code, dur, err, snippet, row["id"]),
        )
        if cur.rowcount:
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
    packed = gzip.compress(data, compresslevel=6)
    resp.set_data(packed)
    resp.headers["Content-Encoding"] = "gzip"
    resp.headers["Content-Length"] = str(len(packed))
    resp.headers["Vary"] = "Accept-Encoding"
    return resp


# -------------------------------------------------------------------------- 认证


@app.before_request
def guard():
    if not PANEL_PASSWORD:
        return None
    p = request.path
    if p == "/" or p == "/api/login":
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


def _int_field(v):
    """严格整数：bool/float/字符串数字一律拒绝（旧实现 true 被当 1 分钟）。"""
    if isinstance(v, bool) or not isinstance(v, int):
        raise ValueError("not int")
    return v


def parse_enabled(v, default=1):
    """enabled 严格解析：旧实现字符串 "false" 为真值被当启用。"""
    if v is None:
        return default
    if isinstance(v, bool):
        return 1 if v else 0
    if isinstance(v, int) and v in (0, 1):
        return v
    if isinstance(v, str) and v.strip().lower() in ("1", "true", "yes", "on"):
        return 1
    if isinstance(v, str) and v.strip().lower() in ("0", "false", "no", "off", ""):
        return 0
    return default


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
    try:
        host = urlparse(url).hostname
    except Exception:
        host = None
    if not host:
        return None, "URL 缺少有效主机名"
    if not ALLOW_PRIVATE_TARGETS and (
            host.lower() in _BLOCKED_HOSTS or _ip_blocked(host)):
        return None, "禁止访问云 metadata/链路本地/私网地址"
    st = data.get("schedule_type") or "interval"
    if st not in ("interval", "cron"):
        return None, "调度类型无效"
    minutes, expr = None, None
    if st == "interval":
        try:
            minutes = _int_field(data.get("interval_minutes"))
        except ValueError:
            return None, "间隔分钟无效"
        if minutes < 1 or minutes > 525600:
            return None, "间隔须在 1~525600 分钟之间"
    else:
        expr = _s(data.get("cron_expr")).strip()
        if len(expr) > 128:
            return None, "cron 表达式过长"
        try:
            validate_cron(expr)
        except Exception as e:
            return None, "cron 表达式无效（5 段式: 分 时 日 月 周）: %s" % e
    if data.get("method") is not None and not isinstance(data.get("method"), str):
        return None, "不支持的请求方法"
    method = (data.get("method") or "GET").upper()
    if method not in ("GET", "POST", "PUT", "DELETE", "HEAD", "PATCH"):
        return None, "不支持的请求方法"
    try:
        timeout = min(120, max(1, _int_field(data["timeout_seconds"])
                                 if data.get("timeout_seconds") is not None else 30))
        retries = min(5, max(0, _int_field(data["retries"])
                             if data.get("retries") is not None else 0))
        jitter = min(1440, max(0, _int_field(data["jitter_minutes"])
                               if data.get("jitter_minutes") is not None else 0))
    except ValueError:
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
            if not isinstance(parsed, dict) or not all(
                    isinstance(v, (str, int, float)) for v in parsed.values()):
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


LIST_COLS = ("id,name,\"group\",url,method,schedule_type,interval_minutes,cron_expr,"
             "jitter_minutes,timeout_seconds,retries,enabled,created_at,updated_at,"
             "last_run_at,last_ok,last_status_code,last_duration_ms,last_error,"
             "success_count,fail_count,sort_order")


def _next_map():
    out = {}
    try:
        for job in scheduler.get_jobs():
            if job.next_run_time:
                t = job.next_run_time
                if APP_TZ:
                    t = t.astimezone(APP_TZ)
                out[job.id] = t.strftime("%Y-%m-%d %H:%M:%S")
    except Exception:
        pass
    return out


@app.get("/api/tasks")
def list_tasks():
    # 列表不返回 headers/body（可达 72KB/任务且含凭据），编辑走详情接口；
    # 15 秒轮询只传展示字段。version 为内容指纹，前端免全量 stringify 签名。
    with closing(db()) as conn:
        rows = [dict(r) for r in conn.execute(
            "SELECT %s FROM tasks ORDER BY sort_order ASC, id ASC" % LIST_COLS)]
        since = (now_dt() - timedelta(hours=24)).strftime("%Y-%m-%d %H:%M:%S")
        today = now_dt().strftime("%Y-%m-%d") + " 00:00:00"
        h24 = conn.execute(
            "SELECT COUNT(*) c, SUM(ok) s,"
            " SUM(CASE WHEN run_at >= ? THEN 1 ELSE 0 END) today"
            " FROM history WHERE run_at >= ?",
            (today, since),
        ).fetchone()
    ok24 = int(h24["s"] or 0)
    total24 = int(h24["c"] or 0)
    next_map = _next_map()
    h = hashlib.sha256()
    for t in rows:
        t["next_run_at"] = next_map.get("task_%s" % t["id"]) if t["enabled"] else None
        h.update(("%s|%s|%s|%s|%s|%s|%s|%s|%s;" % (
            t["id"], t["updated_at"], t["enabled"], t["sort_order"],
            t["last_run_at"], t["last_ok"], t["success_count"],
            t["fail_count"], t["next_run_at"])).encode())
    stats = dict(
        tasks=len(rows), enabled=sum(1 for r in rows if r["enabled"]),
        rate24=round(ok24 * 100.0 / total24, 1) if total24 else None,
        runs24=total24, runs_today=int(h24["today"] or 0),
    )
    h.update(json.dumps(stats, sort_keys=True).encode())
    return jsonify(tasks=rows, stats=stats, version=h.hexdigest()[:16],
                   auth_required=bool(PANEL_PASSWORD))


@app.get("/api/tasks/<int:task_id>")
def task_detail(task_id):
    with closing(db()) as conn:
        row = conn.execute("SELECT * FROM tasks WHERE id=?", (task_id,)).fetchone()
    if row is None:
        return jsonify(error="任务不存在"), 404
    t = dict(row)
    t["next_run_at"] = _next_map().get("task_%s" % task_id) if t["enabled"] else None
    return jsonify(task=t)


@app.post("/api/tasks")
def create_task():
    data = request.get_json(force=True, silent=True) or {}
    fields, err = validate_payload(data)
    if err:
        return jsonify(error=err), 400
    now = now_str()
    with closing(db()) as conn:
        # 单语句原子：上限检查与 sort_order 分配同事务，并发创建不超限不重号
        cur = conn.execute(
            "INSERT INTO tasks(name,\"group\",url,method,headers,body,schedule_type,"
            "interval_minutes,cron_expr,jitter_minutes,timeout_seconds,retries,enabled,sort_order,created_at,updated_at)"
            " SELECT ?,?,?,?,?,?,?,?,?,?,?,?,1,"
            " (SELECT COALESCE(MAX(sort_order),0)+1 FROM tasks),?,?"
            " WHERE (SELECT COUNT(*) FROM tasks) < ?",
            (fields["name"], fields["group"], fields["url"], fields["method"], fields["headers"],
             fields["body"], fields["schedule_type"], fields["interval_minutes"],
             fields["cron_expr"], fields["jitter_minutes"], fields["timeout_seconds"],
             fields["retries"], now, now, MAX_TASKS),
        )
        if cur.rowcount == 0:
            return jsonify(error="任务数量已达上限（1000）"), 400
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
        conn.commit()  # history 由 FK ON DELETE CASCADE 带走
    unschedule_task(task_id)
    schedule_mutation_sync()
    return jsonify(ok=True)


# 异步手动执行 job 状态：内存 dict（重启丢失，执行历史仍落库可查）。
# 保留最近 100 个，已完成超过 1 小时的过期清理。
_jobs = OrderedDict()
_jobs_lock = threading.Lock()


def _prune_jobs_locked():
    cutoff = time.time() - 3600
    for jid in [j for j, v in _jobs.items()
                if v["status"] in ("done", "error") and v["finished_at"] < cutoff]:
        del _jobs[jid]
    while len(_jobs) > 100:
        _jobs.popitem(last=False)


def _run_job(job_id, task_id):
    with _jobs_lock:
        if job_id in _jobs:
            _jobs[job_id]["status"] = "running"
    try:
        result = execute_task(task_id)
        with _jobs_lock:
            job = _jobs.get(job_id)
            if job is None:
                return
            job["finished_at"] = time.time()
            if result is None:
                job["status"] = "error"
                job["error"] = "任务不存在（执行前已被删除）"
            elif result.get("busy"):
                job["status"] = "error"
                job["error"] = result["error"]
                job["result"] = result
            else:
                job["status"] = "done"
                job["result"] = result
    except Exception as e:
        with _jobs_lock:
            job = _jobs.get(job_id)
            if job is not None:
                job["status"] = "error"
                job["error"] = str(e)
                job["finished_at"] = time.time()


@app.post("/api/tasks/<int:task_id>/run")
def run_task_now(task_id):
    data = request.get_json(force=True, silent=True) or {}
    if isinstance(data, dict) and data.get("sync"):
        result = execute_task(task_id)
        if result is None:
            return jsonify(error="任务不存在"), 404
        if result.get("busy"):
            return jsonify(error=result["error"]), 503
        return jsonify(result=result)
    with closing(db()) as conn:
        if conn.execute("SELECT 1 FROM tasks WHERE id=?", (task_id,)).fetchone() is None:
            return jsonify(error="任务不存在"), 404
    job_id = uuid.uuid4().hex
    with _jobs_lock:
        _prune_jobs_locked()
        _jobs[job_id] = dict(job_id=job_id, task_id=task_id, status="queued",
                             result=None, error="", created_at=time.time(),
                             finished_at=0)
    threading.Thread(target=_run_job, args=(job_id, task_id), daemon=True).start()
    return jsonify(job_id=job_id, status="queued"), 202


@app.get("/api/jobs/<job_id>")
def job_status(job_id):
    with _jobs_lock:
        _prune_jobs_locked()
        job = _jobs.get(job_id)
        if job is None:
            return jsonify(error="job 不存在（可能已过期或服务重启）"), 404
        return jsonify(job_id=job["job_id"], task_id=job["task_id"],
                       status=job["status"], result=job["result"],
                       error=job["error"])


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
        if conn.execute("SELECT 1 FROM tasks WHERE id=?", (task_id,)).fetchone() is None:
            return jsonify(error="任务不存在"), 404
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
    if len(tasks) > MAX_TASKS:
        return jsonify(error="导入任务过多（最多 1000 个）"), 400
    imported, skipped = 0, 0
    to_schedule = []
    with closing(db()) as conn:
        so = int(conn.execute(
            "SELECT COALESCE(MAX(sort_order),0) m FROM tasks").fetchone()["m"] or 0)
        seen = {(r["name"], r["url"]) for r in conn.execute("SELECT name,url FROM tasks")}
        existing = len(seen)
        for t in tasks:
            fields, err = validate_payload(t)
            if err:
                skipped += 1
                continue
            key = (fields["name"], fields["url"])
            if key in seen:
                skipped += 1  # 重复导入不翻倍
                continue
            if existing + imported >= MAX_TASKS:
                skipped += 1  # 总数上限：已有 + 本次导入不超 1000
                continue
            seen.add(key)
            now = now_str()
            so += 1
            enabled = parse_enabled(t.get("enabled", 1)) if isinstance(t, dict) else 1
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
    schedule_many(to_schedule)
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


_gist_auto_enabled = False  # 缓存标志：自动同步关闭时增删改不开线程


def save_gist_config(cfg):
    global _gist_auto_enabled
    _gist_auto_enabled = bool(cfg.get("auto"))
    set_setting("gist", json.dumps({
        "token": cfg.get("token", ""), "gist_id": cfg.get("gist_id", ""),
        "auto": 1 if cfg.get("auto") else 0, "interval_min": cfg.get("interval_min") or 5,
        "baseline_hash": cfg.get("baseline_hash", ""), "synced_at": cfg.get("synced_at", ""),
        "last_result": cfg.get("last_result", ""),
    }, ensure_ascii=False))


def _read_capped(resp, cap=8 * 1024 * 1024, timeout_s=30):
    """限量 + 总 deadline 流式读：旧实现 resp.read() 无上限全量入内存，
    慢滴漏可无限挂住同步线程并占着 _sync_lock。"""
    deadline = time.monotonic() + timeout_s
    chunks, total = [], 0
    while total <= cap:
        left = deadline - time.monotonic()
        if left <= 0:
            raise TimeoutError("读取 GitHub 响应超时")
        try:
            resp.fp.raw._sock.settimeout(left)
        except Exception:
            pass
        chunk = resp.read(min(65536, cap + 1 - total))
        if not chunk:
            break
        chunks.append(chunk)
        total += len(chunk)
    if total > cap:
        raise ValueError("GitHub 响应过大（超过 8MB）")
    return b"".join(chunks)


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
            return resp.status, json.loads(_read_capped(resp).decode("utf-8"))
    except HTTPError as e:
        return e.code, {}


def gist_file_content(j, token):
    """Gist API 单文件 content 超约 1MB 会截断并带 truncated + raw_url，必须拉全文。"""
    fobj = ((j or {}).get("files") or {}).get(GIST_FILE) or {}
    if fobj.get("truncated") and fobj.get("raw_url"):
        req = urlrequest.Request(fobj["raw_url"], headers={
            "Authorization": "Bearer %s" % token, "User-Agent": "web-cron"})
        with _opener.open(req, timeout=30) as resp:
            return _read_capped(resp).decode("utf-8")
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
        o["enabled"] = parse_enabled(raw.get("enabled", 1))
        so = raw.get("sort_order")
        o["sort_order"] = so if isinstance(so, int) and not isinstance(so, bool) and so > 0 else 0
        normalized.append(o)
    return config_hash(normalized)


# ------------------------------------------------------------------ 推 / 拉核心（端点与自动同步共用）

def _gist_encrypt(plaintext):
    """AES-256-GCM 加密，格式与 Node/Worker 版一致：
    JSON {enc:"aes-256-gcm", iv:<b64 12字节>, data:<b64 密文+tag>}，
    密钥 = 口令 SHA-256。"""
    import base64
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    key = hashlib.sha256(GIST_ENCRYPTION_KEY.encode("utf-8")).digest()
    iv = os.urandom(12)
    ct = AESGCM(key).encrypt(iv, plaintext.encode("utf-8"), None)
    return json.dumps({"enc": "aes-256-gcm",
                       "iv": base64.b64encode(iv).decode(),
                       "data": base64.b64encode(ct).decode()})


def _gist_decrypt(content):
    """识别加密格式并解密；明文原样返回。解密失败抛 GistError 明确报错。"""
    try:
        obj = json.loads(content)
    except Exception:
        return content
    if not (isinstance(obj, dict) and obj.get("enc") == "aes-256-gcm"):
        return content
    if not GIST_ENCRYPTION_KEY:
        raise GistError("Gist 内容已加密，但本机未设 GIST_ENCRYPTION_KEY，无法解密")
    import base64
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        key = hashlib.sha256(GIST_ENCRYPTION_KEY.encode("utf-8")).digest()
        pt = AESGCM(key).decrypt(base64.b64decode(obj["iv"]),
                                 base64.b64decode(obj["data"]), None)
        return pt.decode("utf-8")
    except GistError:
        raise
    except Exception:
        raise GistError("Gist 内容解密失败：GIST_ENCRYPTION_KEY 不正确或内容损坏")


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
    if GIST_ENCRYPTION_KEY:
        try:
            content = _gist_encrypt(content)
        except Exception as e:
            raise GistError("Gist 加密失败（需 cryptography 库）: %s" % e)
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
    content = _gist_decrypt(content)
    try:
        data = json.loads(content)
    except Exception:
        raise GistError("Gist 备份内容不是合法 JSON")
    tasks = data.get("tasks") if isinstance(data, dict) else None
    if not isinstance(tasks, list) or not tasks:
        raise GistError("Gist 备份中没有任务数据")
    if len(tasks) > MAX_TASKS:
        raise GistError("Gist 备份任务过多（最多 1000 个）")

    # 先全部校验再动库：无有效任务直接拒绝，避免把现有任务清空后导入了个寂寞
    prepared, skipped, seen_keys = [], 0, set()
    for t in tasks:
        fields, err = validate_payload(t if isinstance(t, dict) else {})
        if err:
            skipped += 1
            continue
        key = (fields["name"], fields["url"])
        if key in seen_keys:
            skipped += 1  # 远端同名同 URL 去重，不新建重复任务
            continue
        seen_keys.add(key)
        so = t.get("sort_order")
        so = so if isinstance(so, int) and not isinstance(so, bool) and so > 0 else 0
        prepared.append((fields, parse_enabled(t.get("enabled", 1)), so))
    if not prepared:
        raise GistError("Gist 备份中没有可导入的任务")

    # 智能合并（单事务）：名称+URL 相同的老任务原位更新（沿用 id 与执行日志，统计/创建
    # 时间保留，配置以 Gist 为准），其余按 Gist 新建；未被匹配的老任务移除，其孤儿日志
    # （含历史拉取遗留的）一并清理。中途失败自动回滚，原任务原样保留。
    with closing(db()) as conn:
        old_rows = [dict(r) for r in conn.execute("SELECT id,name,url FROM tasks")]
        old_by_key = {}
        for o in old_rows:
            old_by_key.setdefault((o["name"], o["url"]), []).append(o)
        used = set()
        try:
            for fields, enabled, so in prepared:
                now_row = now_str()
                hit = next((o for o in old_by_key.get((fields["name"], fields["url"]), [])
                            if o["id"] not in used), None)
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
    schedule_many(rows)
    save_gist_config(dict(g, baseline_hash=hash_like_local(tasks),
                          synced_at=now, last_result=reason))
    return {"imported": len(prepared), "skipped": skipped}


# ------------------------------------------------------------------ 自动同步（三方对比）

_auto_state = {"pending": False, "last_check": 0.0}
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
            content = _gist_decrypt(content)
        except GistError as e:
            _record_sync("自动同步失败：" + str(e))
            return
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
    """任务增删改后立即检查一次（后台线程，不阻塞请求）。
    自动同步关闭时直接返回，不再每次增删改都开线程只为读一次配置。"""
    if not _gist_auto_enabled:
        return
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
    # 与 push/pull 同锁：旧实现不持锁，读-改-写可回滚 token/baseline
    if not _sync_lock.acquire(timeout=5):
        return jsonify(error="同步进行中，请稍后再试"), 409
    try:
        return _gist_put_locked()
    finally:
        _sync_lock.release()


def _gist_put_locked():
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
    if not _sync_lock.acquire(timeout=5):
        return jsonify(error="同步进行中，请稍后再试"), 409
    try:
        r = gist_push_core(now_str(), "手动上传")
    except GistError as e:
        return jsonify(error=str(e)), 502
    finally:
        _sync_lock.release()
    return jsonify(ok=True, created=r["action"] == "created", gist_id=r["gist_id"],
                   html_url=r["html_url"])


@app.post("/api/gist/pull")
def gist_pull():
    if not _sync_lock.acquire(timeout=5):
        return jsonify(error="同步进行中，请稍后再试"), 409
    try:
        r = gist_pull_core(now_str(), "手动下载恢复")
    except GistError as e:
        return jsonify(error=str(e)), 502
    finally:
        _sync_lock.release()
    return jsonify(ok=True, imported=r["imported"], skipped=r["skipped"])


# -------------------------------------------------------------------------- 启动

init_db()
_gist_auto_enabled = bool(gist_config()["auto"])
scheduler.start()
# 先抢调度租约再注册 job：非 leader 不注册，避免多副本重复触发；
# 之后租约线程每 30s 续租/抢占，接管时 _try_acquire_lease 内对账补注册。
_try_acquire_lease()
threading.Thread(target=_lease_renew_loop, daemon=True).start()
if is_scheduler_leader():
    with closing(db()) as conn:
        _boot_rows = [dict(r) for r in conn.execute("SELECT * FROM tasks WHERE enabled=1")]
    schedule_many(_boot_rows)
# 调度对账：每 60 秒 diff enabled 任务与 job 集合，注册失败自愈
scheduler.add_job(reconcile_scheduler, "interval", seconds=60,
                  id="scheduler_reconcile_tick")

# Gist 自动同步：启动即检查一次（进程唤醒/重启后立刻追平对方），
# 之后每 60s 兜底唤醒一次 auto_sync，按配置的间隔在内部节流。
threading.Thread(target=auto_sync, args=("timer",), daemon=True).start()
scheduler.add_job(lambda: auto_sync("timer"), "interval", seconds=60, id="gist_auto_sync_tick")

if __name__ == "__main__":
    port = int(os.environ.get("PORT", "5000"))
    host = os.environ.get("HOST", "").strip()
    if not host:
        # 无密码且未显式指定 HOST：只绑本机，面板等价任意 URL 请求器，
        # 不能默认裸奔公网（托管平台走 Procfile 的 waitress-serve）
        host = "0.0.0.0" if PANEL_PASSWORD else "127.0.0.1"
        if not PANEL_PASSWORD:
            print("[web-cron] 未设 PANEL_PASSWORD，仅监听 127.0.0.1；"
                  "公网部署请设 PANEL_PASSWORD（显式 HOST=0.0.0.0 无密码将拒绝启动，"
                  "确需开放设 ALLOW_OPEN_PANEL=1）")
    try:
        from waitress import serve
        serve(app, host=host, port=port, threads=8)
    except ImportError:
        app.run(host=host, port=port, threaded=True)
