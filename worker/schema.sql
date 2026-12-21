-- Cloudflare D1 建表脚本
-- wrangler d1 execute web-cron --remote --file=schema.sql
-- 时间字段统一为毫秒时间戳 INTEGER（便于比较与 24h 统计）

CREATE TABLE IF NOT EXISTS tasks (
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
  created_at INTEGER,
  updated_at INTEGER,
  next_run_at INTEGER,
  last_run_at INTEGER,
  last_ok INTEGER,
  last_status_code INTEGER,
  last_duration_ms INTEGER,
  last_error TEXT,
  success_count INTEGER NOT NULL DEFAULT 0,
  fail_count INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  running_until INTEGER
);

CREATE TABLE IF NOT EXISTS history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL,
  task_name TEXT,
  run_at INTEGER,
  ok INTEGER,
  status_code INTEGER,
  duration_ms INTEGER,
  error TEXT,
  snippet TEXT
);

-- 应用级键值配置：Gist 同步字段分行存（gist_token / gist_id / gist_auto /
-- gist_interval_min / gist_baseline_hash / gist_synced_at / gist_last_result /
-- gist_last_check_at），另有 schema_version 与 sync_lock（同步租约锁）
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 异步手动执行 job（POST /api/tasks/:id/run 返回 job_id，面板轮询结果；1 天后清理）
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  task_id INTEGER NOT NULL,
  status TEXT NOT NULL,
  result_json TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 登录 / X-Auth 失败限流（跨 isolate 共享计数）
CREATE TABLE IF NOT EXISTS login_fails (
  ip TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  until INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs(created_at);
CREATE INDEX IF NOT EXISTS idx_tasks_due ON tasks(enabled, next_run_at);
CREATE INDEX IF NOT EXISTS idx_history_task ON history(task_id, id DESC);
-- 覆盖索引：24h 统计 COUNT+SUM(ok) 不回表
CREATE INDEX IF NOT EXISTS idx_history_time ON history(run_at, ok);

-- 注：不要手工写 schema_version；Worker 首次请求/调度时 ensureSchema 会
-- 自行建表补列并写入版本号（本文件只是可选的预建脚本）。
