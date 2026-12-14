/**
 * SQLite 存储层（零依赖，用 Node 22.5+ 内置的 node:sqlite）
 *
 * 三张表 + 一张 meta：
 *   servers  id/name/host/...   ssh_options 用 JSON 文本存
 *   modules  id/name/path/...   build/log/extra 用 JSON 文本存
 *   targets  server_id/module_id + 分支/目录/脚本/端口/日志/变量
 *   meta     workspace / defaults / version
 *
 * 外键 ON DELETE CASCADE：删服务器或模块，关联的部署关系自动清掉，不靠应用层补刀。
 */
import fs from 'node:fs';
import path from 'node:path';

let DatabaseSync = null;
let sqliteError = null;
try {
  // Node 22.5+ 内置；实验特性，会打一条 ExperimentalWarning（用 --no-warnings 可关）
  ({ DatabaseSync } = await import('node:sqlite'));
} catch (e) {
  sqliteError = e;
}

export function sqliteAvailable() {
  return !!DatabaseSync;
}

export function sqliteHint() {
  return sqliteError
    ? `当前 Node 没有内置 SQLite（${process.version}）。请升级到 Node 22.5+，或用 node --experimental-sqlite 启动。`
    : null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS servers (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL UNIQUE,
  label        TEXT,
  transport    TEXT NOT NULL DEFAULT 'ssh',
  host         TEXT,
  port         INTEGER DEFAULT 22,
  "user"       TEXT,
  key_path     TEXT,
  password     TEXT,
  password_env TEXT,
  base_dir     TEXT,
  ssh_options  TEXT,
  java_home    TEXT,
  note         TEXT,
  position     INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS modules (
  id        TEXT PRIMARY KEY,
  name      TEXT NOT NULL UNIQUE,
  label     TEXT,
  path      TEXT,
  repo_root TEXT,
  build     TEXT,
  artifact  TEXT,
  extra     TEXT,
  log       TEXT,
  note      TEXT,
  position  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS targets (
  id            TEXT PRIMARY KEY,
  server_id     TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  module_id     TEXT NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
  env           TEXT,
  branch        TEXT,
  remote_dir    TEXT,
  work_dir      TEXT,
  script        TEXT,
  script_args   TEXT,
  port          INTEGER,
  artifact      TEXT,
  keep_releases INTEGER,
  backup        INTEGER NOT NULL DEFAULT 0,
  layout        TEXT,
  variables     TEXT,
  extra         TEXT,
  log           TEXT,
  note          TEXT,
  position      INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_targets_server ON targets(server_id);
CREATE INDEX IF NOT EXISTS idx_targets_module ON targets(module_id);
`;

export function openDb(file) {
  if (!DatabaseSync) throw new Error(sqliteHint());
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA busy_timeout = 5000'); // 多进程时等锁而不是立刻报错
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

/** 老库补列：SQLite 不支持 IF NOT EXISTS 加列，只能自己查表结构 */
function migrate(db) {
  const cols = new Set(db.prepare('PRAGMA table_info(servers)').all().map((c) => c.name));
  if (!cols.has('password')) {
    db.exec('ALTER TABLE servers ADD COLUMN password TEXT');
  }
  const tcols = new Set(db.prepare('PRAGMA table_info(targets)').all().map((c) => c.name));
  if (!tcols.has('work_dir')) {
    db.exec('ALTER TABLE targets ADD COLUMN work_dir TEXT');
  }
  if (!tcols.has('backup')) {
    // 老库补列：默认 0（不备份），和「默认不开启」保持一致
    db.exec('ALTER TABLE targets ADD COLUMN backup INTEGER NOT NULL DEFAULT 0');
  }
}

/* ==================== 读 ==================== */
const j = (v, fallback) => {
  if (v == null || v === '') return fallback;
  try {
    return JSON.parse(v);
  } catch {
    return fallback;
  }
};
const num = (v) => (v == null || v === '' ? null : Number(v));

export function readAll(db) {
  const meta = {};
  for (const row of db.prepare('SELECT key, value FROM meta').all()) meta[row.key] = row.value;

  const servers = db
    .prepare('SELECT * FROM servers ORDER BY position, name')
    .all()
    .map((r) => ({
      id: r.id,
      name: r.name,
      label: r.label || r.name,
      transport: r.transport || 'ssh',
      host: r.host || '',
      port: r.port == null ? 22 : Number(r.port),
      user: r.user || 'root',
      keyPath: r.key_path || '',
      password: r.password || '',
      passwordEnv: r.password_env || '',
      baseDir: r.base_dir || '/data/apps',
      sshOptions: j(r.ssh_options, []),
      javaHome: r.java_home || '',
      note: r.note || '',
    }));

  const modules = db
    .prepare('SELECT * FROM modules ORDER BY position, name')
    .all()
    .map((r) => ({
      id: r.id,
      name: r.name,
      label: r.label || r.name,
      path: r.path || '',
      repoRoot: r.repo_root || '',
      build: j(r.build, { tool: 'maven', args: ['-DskipTests'], command: '' }),
      artifact: r.artifact || 'target/*.jar',
      extra: j(r.extra, []),
      log: j(r.log, {}),
      note: r.note || '',
    }));

  const targets = db
    .prepare('SELECT * FROM targets ORDER BY position, id')
    .all()
    .map((r) => ({
      id: r.id,
      serverId: r.server_id,
      moduleId: r.module_id,
      env: r.env || '',
      branch: r.branch || '',
      remoteDir: r.remote_dir || '',
      workDir: r.work_dir || '',
      script: r.script || '',
      scriptArgs: r.script_args || '',
      port: num(r.port),
      artifact: r.artifact || '',
      keepReleases: num(r.keep_releases),
      backup: !!r.backup,
      layout: r.layout || '',
      variables: j(r.variables, {}),
      extra: j(r.extra, []),
      log: j(r.log, {}),
      note: r.note || '',
    }));

  return {
    version: Number(meta.version || 2),
    workspace: meta.workspace || '',
    defaults: j(meta.defaults, {}),
    servers,
    modules,
    targets,
  };
}

export function isEmpty(d) {
  return !d.servers.length && !d.modules.length && !d.targets.length && !d.workspace;
}

/* ==================== 写（全量快照，事务内） ==================== */
export function writeAll(db, data) {
  const S = (v) => (v == null ? null : JSON.stringify(v));
  const N = (v) => (v == null || v === '' ? null : Number(v));

  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('DELETE FROM targets');
    db.exec('DELETE FROM modules');
    db.exec('DELETE FROM servers');
    db.exec('DELETE FROM meta');

    const meta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
    meta.run('version', String(data.version || 2));
    meta.run('workspace', data.workspace || '');
    meta.run('defaults', JSON.stringify(data.defaults || {}));

    const insServer = db.prepare(`INSERT INTO servers
      (id, name, label, transport, host, port, "user", key_path, password, password_env, base_dir, ssh_options, java_home, note, position)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    data.servers.forEach((s, i) =>
      insServer.run(
        s.id,
        s.name,
        s.label ?? null,
        s.transport || 'ssh',
        s.host || null,
        N(s.port) ?? 22,
        s.user || null,
        s.keyPath || null,
        s.password || null,
        s.passwordEnv || null,
        s.baseDir || null,
        S(s.sshOptions || []),
        s.javaHome || null,
        s.note || null,
        i
      )
    );

    const insModule = db.prepare(`INSERT INTO modules
      (id, name, label, path, repo_root, build, artifact, extra, log, note, position)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
    data.modules.forEach((m, i) =>
      insModule.run(
        m.id,
        m.name,
        m.label ?? null,
        m.path || null,
        m.repoRoot || null,
        S(m.build || {}),
        m.artifact || null,
        S(m.extra || []),
        S(m.log || {}),
        m.note || null,
        i
      )
    );

    const insTarget = db.prepare(`INSERT INTO targets
      (id, server_id, module_id, env, branch, remote_dir, work_dir, script, script_args, port, artifact, keep_releases, backup, layout, variables, extra, log, note, position)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    data.targets.forEach((t, i) =>
      insTarget.run(
        t.id,
        t.serverId,
        t.moduleId,
        t.env || null,
        t.branch || null,
        t.remoteDir || null,
        t.workDir || null,
        t.script || null,
        t.scriptArgs || null,
        N(t.port),
        t.artifact || null,
        N(t.keepReleases),
        t.backup ? 1 : 0,
        t.layout || null,
        S(t.variables || {}),
        S(t.extra || []),
        S(t.log || {}),
        t.note || null,
        i
      )
    );

    db.exec('COMMIT');
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
    throw e;
  }
}
