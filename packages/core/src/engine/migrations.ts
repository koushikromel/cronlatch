// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Append-only schema migrations for the per-tenant SQLite database.
 * Cost rules (measured, see docs/architecture.md): no indexes on frequently updated columns;
 * event rows live in day tables `ev_YYYYMMDD` (WITHOUT ROWID) and are pruned with DROP TABLE.
 */
export const MIGRATIONS: string[] = [
  `CREATE TABLE monitors(
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '[]',
    slug TEXT NOT NULL UNIQUE,
    badge_id TEXT NOT NULL UNIQUE,
    schedule TEXT NOT NULL,
    grace_s INTEGER NOT NULL,
    status TEXT NOT NULL,
    suspended_reason TEXT,
    last_ping_at INTEGER,
    last_start_at INTEGER,
    last_duration_ms INTEGER,
    last_result TEXT,
    next_due_at INTEGER,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    open_incident_id TEXT,
    retry_attempt INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER,
    run_scheduled_at INTEGER,
    meter_period TEXT,
    meter_pings INTEGER NOT NULL DEFAULT 0,
    meter_runs INTEGER NOT NULL DEFAULT 0,
    config TEXT NOT NULL,
    secrets TEXT,
    channel_ids TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE incidents(
    id TEXT PRIMARY KEY,
    monitor_id TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    reason TEXT NOT NULL,
    next_reminder_at INTEGER
  )`,
  `CREATE TABLE channels(
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    config TEXT NOT NULL,
    is_default INTEGER NOT NULL DEFAULT 1,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE outbox(
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL,
    monitor_id TEXT,
    incident_id TEXT,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER,
    state TEXT NOT NULL,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE maintenance(
    id TEXT PRIMARY KEY,
    monitor_id TEXT,
    starts_at INTEGER NOT NULL,
    ends_at INTEGER NOT NULL,
    reason TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE TABLE api_tokens(
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    hash TEXT NOT NULL UNIQUE,
    prefix TEXT NOT NULL,
    scopes TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  )`,
  `CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
];

export function migrate(sql: SqlStorage): number {
  sql.exec(`CREATE TABLE IF NOT EXISTS _migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)`);
  const row = sql.exec<{ v: number | null }>(`SELECT MAX(version) AS v FROM _migrations`).one();
  const current = row.v ?? 0;
  for (let i = current; i < MIGRATIONS.length; i++) {
    sql.exec(MIGRATIONS[i]!);
    sql.exec(`INSERT INTO _migrations(version, applied_at) VALUES(?, ?)`, i + 1, Date.now());
  }
  return MIGRATIONS.length;
}
