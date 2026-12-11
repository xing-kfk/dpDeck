/**
 * v2 配置存储：三张表 + 全局默认值，全部可在页面里增删改。
 *
 *   servers  —— 服务器（host/端口/账号/认证/部署根目录/跳板机）
 *   modules  —— 代码模块（本地路径、构建方式、产物、默认日志规则）
 *   targets  —— 部署关系（某台服务器上的某个模块：分支、远端目录、启动脚本、端口、日志）
 *
 * 落盘：SQLite（dpdeck.db，见 src/db.js），一次 CRUD = 一个事务。
 * 旧的 dpdeck.json / dpdeck.yaml 只在库为空时作为种子导入一次，之后不再读它。
 * 需要给团队共享/进 git 时，用「导出 JSON」把当前库导成 dpdeck.json。
 */
import fs from 'node:fs';
import path from 'node:path';
import { expandHome, deepMerge, shortId } from './util.js';
import { parseConfigText } from './yaml.js';
import { isEmpty, openDb, readAll, sqliteHint, writeAll } from './db.js';
import { decryptSecret, encryptSecret, hasSecret } from './secret.js';
import {
  GLOBAL_DEFAULTS,
  buildCommand,
  findGitRoot,
  inspectPath,
  resolveModulePath,
  stripReactorSelectors,
  template,
} from './config.js';

export const SEED_FILES = ['dpdeck.json', 'dpdeck.yaml', 'dpdeck.yml'];
export const DB_FILE = 'dpdeck.db';

const slug = (s) =>
  String(s || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 24);

function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
  return out;
}

/**
 * 解析存储路径
 *  --config 给 .db/.sqlite   → 就是数据库文件
 *  --config 给 .json/.yaml   → 当作种子（导入用），数据库放同目录 <name>.db
 *  不给                      → <baseDir>/.dpdeck/dpdeck.db（本地数据目录，git 忽略）
 *
 * 数据目录（DATABASE_DIR）用来放数据库和运行时文件，启动时自动创建；
 * 代码在哪由数据库里的 modules.path 决定，跟这个目录无关。
 */
export const DATA_DIR = '.dpdeck';

function resolvePaths(file, baseDir) {
  const abs = file ? expandHome(file, baseDir) : null;
  if (abs && /\.(db|sqlite|sqlite3)$/i.test(abs)) return { dbFile: abs, seedFile: null };
  if (abs) {
    // 给了种子文件：库名跟着种子走（x/dpdeck.demo.json → x/dpdeck.demo.db）
    const base = path.basename(abs).replace(/\.(json|ya?ml)$/i, '');
    return { dbFile: path.join(path.dirname(abs), `${base}.db`), seedFile: abs };
  }
  // 默认：项目内的本地数据目录（已 gitignore），没有就建，避免把 db 丢在仓库根
  const dataDir = path.join(baseDir, DATA_DIR);
  const seedFile =
    SEED_FILES.map((f) => path.join(baseDir, f))
      .concat(SEED_FILES.map((f) => path.join(dataDir, f)))
      .find((f) => fs.existsSync(f)) || null;
  return { dbFile: path.join(dataDir, DB_FILE), seedFile };
}

export class Store {
  constructor({ file, baseDir } = {}) {
    this.baseDir = baseDir || process.cwd();
    const { dbFile, seedFile } = resolvePaths(file, this.baseDir);
    this.dbFile = dbFile;
    this.seedFile = seedFile;
    this.file = dbFile; // 对外统一用 file 表示存储位置
    this.legacyFile = null;
    this.db = null;
    this.data = this.empty();
    this.error = null;
    this.load();
  }

  empty() {
    return {
      version: 2,
      workspace: '',
      servers: [],
      modules: [],
      targets: [],
      defaults: JSON.parse(JSON.stringify(GLOBAL_DEFAULTS)),
    };
  }

  /* ==================== 载入 / 保存 ==================== */

  load() {
    this.error = null;
    if (!sqliteHint()) {
      try {
        this.db = openDb(this.dbFile);
        const d = readAll(this.db);
        if (isEmpty(d)) {
          const seeded = this.readSeed();
          this.data = seeded ? this.normalize(seeded.value) : this.empty();
          if (!this.data.workspace) this.data.workspace = this.baseDir;
          if (seeded) this.legacyFile = seeded.from;
          this.save();
        } else {
          this.data = this.normalize(d);
        }
      } catch (e) {
        this.error = e.message;
        this.db = null;
      }
    } else {
      this.error = sqliteHint();
    }
    return this;
  }

  /** 读一次旧配置文件（json 或 yaml），只在库为空时用 */
  readSeed() {
    if (!this.seedFile || !fs.existsSync(this.seedFile)) return null;
    try {
      const raw = fs.readFileSync(this.seedFile, 'utf8');
      const value = this.seedFile.endsWith('.json') ? JSON.parse(raw) : this.migrateLegacy(parseConfigText(raw));
      return { value, from: this.seedFile };
    } catch (e) {
      this.error = `种子文件解析失败（${this.seedFile}）：${e.message}`;
      return null;
    }
  }

  /** 把内存里的三张表整体写进数据库（单事务，原子） */
  save() {
    if (!this.db) throw new Error(this.error || '数据库未打开');
    this.data.version = 2;
    writeAll(this.db, this.data);
    return this.dbFile;
  }

  /** 导出成 JSON 文本（给「高级」页看 / 给 git 提交用） */
  rawJson() {
    return `${JSON.stringify(this.data, null, 2)}\n`;
  }

  saveRawJson(text) {
    parseConfigText(text); // 只做语法校验，JSON 也走这里
    const parsed = JSON.parse(text);
    this.data = this.normalize(parsed);
    this.save();
    return this.dbFile;
  }

  /** 导出到磁盘（默认 <baseDir>/dpdeck.json），用于进 git / 交接 */
  exportJson(target) {
    const file = target ? expandHome(target, this.baseDir) : path.join(this.baseDir, 'dpdeck.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, this.rawJson(), 'utf8');
    return file;
  }

  close() {
    try {
      this.db?.close();
    } catch {
      /* ignore */
    }
    this.db = null;
  }


  normalize(d) {
    const out = this.empty();
    out.workspace = expandHome(d.workspace || this.baseDir, this.baseDir);
    out.defaults = deepMerge(out.defaults, d.defaults || {});
    out.servers = (d.servers || []).map((s) => ({
      id: s.id || `srv_${shortId(5)}`,
      name: s.name || '未命名服务器',
      label: s.label || s.name || '',
      transport: s.transport || 'ssh',
      host: s.host || '',
      port: Number(s.port || 22),
      user: s.user || 'root',
      keyPath: s.keyPath || s.key || '',
      // 密文入库：历史配置里的明文密码在这里顺手加密一次
      password: s.password ? encryptSecret(s.password) : '',
      passwordEnv: s.passwordEnv || '',
      baseDir: s.baseDir || '/data/apps',
      sshOptions: s.sshOptions || [],
      javaHome: s.javaHome || '',
      note: s.note || '',
    }));
    out.modules = (d.modules || []).map((m) => ({
      id: m.id || `mod_${shortId(5)}`,
      name: m.name || '未命名模块',
      label: m.label || m.name || '',
      path: m.path || '',
      repoRoot: m.repoRoot || '',
      build: {
        tool: m.build?.tool || 'maven',
        args: Array.isArray(m.build?.args) ? m.build.args : ['-DskipTests'],
        command: m.build?.command || '',
      },
      artifact: m.artifact || GLOBAL_DEFAULTS.artifact,
      extra: m.extra || [],
      log: deepMerge(GLOBAL_DEFAULTS.log, m.log || {}),
      note: m.note || '',
    }));
    out.targets = (d.targets || []).map((t) => ({
      id: t.id || `tgt_${shortId(5)}`,
      serverId: t.serverId || '',
      moduleId: t.moduleId || '',
      env: t.env || '',
      branch: t.branch || '',
      remoteDir: t.remoteDir || '',
      workDir: t.workDir || '',
      script: t.script || '',
      scriptArgs: t.scriptArgs || '',
      port: t.port == null || t.port === '' ? null : Number(t.port),
      artifact: t.artifact || '',
      keepReleases: t.keepReleases == null ? null : Number(t.keepReleases),
      layout: t.layout || '',
      variables: t.variables || {},
      extra: t.extra || [],
      log: t.log || {},
      note: t.note || '',
    }));
    return out;
  }

  /** 旧 dpdeck.yaml → v2 */
  migrateLegacy(legacy) {
    const workspace = legacy.workspace || this.baseDir;
    const wsAbs = expandHome(workspace, this.baseDir);
    const gDefaults = legacy.defaults || {};
    const release = gDefaults.deploy || {};
    const servers = [];
    for (const [name, s] of Object.entries(legacy.servers || {})) {
      servers.push({
        id: `srv_${slug(name) || shortId(4)}`,
        name,
        label: s.label || name,
        transport: s.transport || 'ssh',
        host: s.host || '',
        port: s.port || 22,
        user: s.user || 'deploy',
        keyPath: s.key || '',
        baseDir: s.baseDir || '/data/apps',
        sshOptions: s.sshOptions || [],
      });
    }
    const serverByName = new Map(servers.map((s) => [s.name, s]));

    const envs = legacy.envs || {};
    const modules = [];
    const targets = [];

    for (const [svcName, svc] of Object.entries(legacy.services || {})) {
      const svcBase = { ...svc };
      delete svcBase.envs;
      const modId = `mod_${slug(svcName) || shortId(4)}`;
      modules.push({
        id: modId,
        name: svcName,
        label: svc.label || svcName,
        path: path.resolve(wsAbs, svc.module || svcName),
        repoRoot: '',
        build: {
          tool: svcBase.build?.tool || gDefaults.build?.tool || 'maven',
          args: svcBase.build?.args || gDefaults.build?.args || ['-DskipTests'],
          command: svcBase.build?.command || '',
        },
        artifact: svcBase.artifact || release.artifact || GLOBAL_DEFAULTS.artifact,
        extra: svcBase.extra || release.extra || [],
        log: deepMerge(GLOBAL_DEFAULTS.log, deepMerge(gDefaults.log || {}, svcBase.log || {})),
      });

      for (const [envName, env] of Object.entries(envs)) {
        const over = (svc.envs && svc.envs[envName]) || {};
        const serverName = over.server || env.server || (env.servers && env.servers[0]);
        const srv = serverName ? serverByName.get(serverName) : null;
        if (!srv) continue;
        targets.push({
          id: `tgt_${slug(`${svcName}-${envName}`) || shortId(4)}`,
          serverId: srv.id,
          moduleId: modId,
          env: envName,
          branch: over.branch || env.branch || 'auto',
          remoteDir:
            over.remoteDir ||
            `${srv.baseDir}/${envName}/${slug(svcName) || svcName}`,
          script: over.script || release.script || './start.sh',
          port: over.port == null ? null : Number(over.port),
          artifact: over.artifact || '',
          keepReleases: over.keepReleases == null ? null : Number(over.keepReleases),
          layout: '',
          variables: deepMerge(env.variables || {}, over.variables || {}),
          extra: [],
          log: over.log || {},
        });
      }
    }

    return { version: 2, workspace: wsAbs, servers, modules, targets, defaults: GLOBAL_DEFAULTS };
  }

  /* ==================== 服务器 ==================== */

  upsertServer(patch) {
    const name = String(patch.name || '').trim();
    if (!name) throw new Error('服务器名称不能为空');
    let srv = patch.id ? this.data.servers.find((s) => s.id === patch.id) : null;
    const dup = this.data.servers.find((s) => s.name === name && s.id !== patch.id);
    if (dup) throw new Error(`服务器名称已存在：${name}`);

    const fields = pick(patch, ['label', 'transport', 'host', 'port', 'user', 'keyPath', 'passwordEnv', 'baseDir', 'sshOptions', 'javaHome', 'note']);
    if (fields.port != null) fields.port = Number(fields.port) || 22;

    // 密码：只接受明文输入，落库前加密；留空表示「不修改」，clearPassword:true 才是清空
    if (patch.clearPassword) fields.password = '';
    else if (typeof patch.password === 'string' && patch.password !== '') fields.password = encryptSecret(patch.password);

    const transport = fields.transport || srv?.transport || 'ssh';
    const host = fields.host ?? srv?.host ?? '';
    if (transport === 'ssh' && !host) throw new Error('ssh 服务器必须填写 host');
    if (!srv) {
      srv = {
        id: `srv_${shortId(5)}`,
        name,
        label: name,
        transport: 'ssh',
        host: '',
        port: 22,
        user: 'root',
        keyPath: '',
        password: '',
        passwordEnv: '',
        baseDir: '/data/apps',
        sshOptions: [],
        javaHome: '',
        note: '',
      };
      this.data.servers.push(srv);
    }
    Object.assign(srv, fields, { name });
    this.save();
    return srv;
  }

  deleteServer(id) {
    const before = this.data.servers.length;
    this.data.servers = this.data.servers.filter((s) => s.id !== id);
    const orphan = this.data.targets.filter((t) => t.serverId === id);
    this.data.targets = this.data.targets.filter((t) => t.serverId !== id);
    this.save();
    return { removed: before !== this.data.servers.length, removedTargets: orphan.length };
  }

  /* ==================== 模块 ==================== */

  upsertModule(patch) {
    const name = String(patch.name || '').trim();
    if (!name) throw new Error('模块名称不能为空');
    if (!String(patch.path || '').trim()) throw new Error('必须填写本地代码路径');
    const dup = this.data.modules.find((m) => m.name === name && m.id !== patch.id);
    if (dup) throw new Error(`模块名称已存在：${name}`);

    let mod = patch.id ? this.data.modules.find((m) => m.id === patch.id) : null;
    if (!mod) {
      mod = {
        id: `mod_${shortId(5)}`,
        name,
        label: name,
        path: '',
        repoRoot: '',
        build: { tool: 'maven', args: ['-DskipTests'], command: '' },
        artifact: GLOBAL_DEFAULTS.artifact,
        extra: [],
        log: { ...GLOBAL_DEFAULTS.log },
        note: '',
      };
      this.data.modules.push(mod);
    }
    mod.name = name;
    if (patch.label !== undefined) mod.label = patch.label;
    if (patch.path !== undefined) mod.path = String(patch.path).trim();
    if (patch.repoRoot !== undefined) mod.repoRoot = String(patch.repoRoot || '').trim();
    if (patch.artifact !== undefined) mod.artifact = patch.artifact || GLOBAL_DEFAULTS.artifact;
    if (patch.extra !== undefined) mod.extra = patch.extra || [];
    if (patch.note !== undefined) mod.note = patch.note;
    if (patch.build) mod.build = { ...mod.build, ...patch.build };
    if (patch.log) mod.log = deepMerge(mod.log, patch.log);
    this.save();
    return mod;
  }

  deleteModule(id) {
    const before = this.data.modules.length;
    this.data.modules = this.data.modules.filter((m) => m.id !== id);
    const orphan = this.data.targets.filter((t) => t.moduleId === id);
    this.data.targets = this.data.targets.filter((t) => t.moduleId !== id);
    this.save();
    return { removed: before !== this.data.modules.length, removedTargets: orphan.length };
  }

  /* ==================== 部署关系 ==================== */

  upsertTarget(patch) {
    let tgt = patch.id ? this.data.targets.find((t) => t.id === patch.id) : null;
    const serverId = patch.serverId || tgt?.serverId;
    const moduleId = patch.moduleId || tgt?.moduleId;
    if (!serverId) throw new Error('必须选择服务器');
    if (!moduleId) throw new Error('必须选择模块');
    if (!this.data.servers.some((s) => s.id === serverId)) throw new Error('服务器不存在');
    if (!this.data.modules.some((m) => m.id === moduleId)) throw new Error('模块不存在');

    if (!tgt) {
      tgt = {
        id: `tgt_${shortId(5)}`,
        serverId,
        moduleId,
        env: '',
        branch: '',
        remoteDir: '',
        workDir: '',
        script: '',
        scriptArgs: '',
        port: null,
        artifact: '',
        keepReleases: null,
        layout: '',
        variables: {},
        extra: [],
        log: {},
        note: '',
      };
      this.data.targets.push(tgt);
    }
    Object.assign(tgt, pick(patch, ['env', 'branch', 'remoteDir', 'workDir', 'script', 'scriptArgs', 'artifact', 'layout', 'note']), {
      serverId,
      moduleId,
    });
    if (patch.port !== undefined) tgt.port = patch.port === '' || patch.port == null ? null : Number(patch.port);
    if (patch.keepReleases !== undefined) {
      tgt.keepReleases = patch.keepReleases === '' || patch.keepReleases == null ? null : Number(patch.keepReleases);
    }
    if (patch.variables !== undefined) tgt.variables = patch.variables || {};
    if (patch.extra !== undefined) tgt.extra = patch.extra || [];
    if (patch.log !== undefined) tgt.log = patch.log || {};
    this.save();
    return tgt;
  }

  deleteTarget(id) {
    const before = this.data.targets.length;
    this.data.targets = this.data.targets.filter((t) => t.id !== id);
    this.save();
    return { removed: before !== this.data.targets.length };
  }

  bulkTargets({ serverId, moduleIds = [], env = '', branch = '', remoteDirTemplate = '', log = {} }) {
    if (!serverId) throw new Error('必须选择服务器');
    const srv = this.data.servers.find((s) => s.id === serverId);
    if (!srv) throw new Error('服务器不存在');
    const created = [];
    const skipped = [];
    for (const moduleId of moduleIds) {
      const mod = this.data.modules.find((m) => m.id === moduleId);
      if (!mod) continue;
      if (this.data.targets.some((t) => t.serverId === serverId && t.moduleId === moduleId)) {
        skipped.push(mod.name);
        continue;
      }
      // 模板原样存：{baseDir} {env} {module} {branch} {port} 这些占位符在 resolveTarget 时才渲染，
      // 存的时候渲染掉的话，以后改服务器 baseDir / 改环境名就全得手工改一遍
      const remoteDir = String(remoteDirTemplate || '').trim();
      const tgt = {
        id: `tgt_${shortId(5)}`,
        serverId,
        moduleId,
        env,
        branch,
        remoteDir,
        workDir: '',
        script: '',
        scriptArgs: '',
        port: null,
        artifact: '',
        keepReleases: null,
        layout: '',
        variables: {},
        extra: [],
        // 日志判定（成功/失败标志等）跟单个创建一样落库，不留空等全局默认兜底
        log: log && typeof log === 'object' ? log : {},
        note: '',
      };
      this.data.targets.push(tgt);
      created.push(tgt);
    }
    this.save();
    return { created, skipped };
  }

  /* ==================== 解析 ==================== */

  server(id) {
    return this.data.servers.find((s) => s.id === id) || null;
  }

  module(id) {
    return this.data.modules.find((m) => m.id === id) || null;
  }

  target(id) {
    return this.data.targets.find((t) => t.id === id) || null;
  }

  /** 服务器实体 → 引擎用的连接参数（密码在这里解密，仅供子进程环境变量用） */
  resolveServer(srv) {
    if (!srv) return null;
    const transport = srv.transport || 'ssh';
    let password = '';
    let passwordError = '';
    if (srv.password) {
      try {
        password = decryptSecret(srv.password);
      } catch (e) {
        passwordError = e.message;
      }
    } else if (srv.passwordEnv) {
      // 兼容老配置：密码放在环境变量里
      password = process.env[srv.passwordEnv] || '';
    }
    return {
      id: srv.id,
      name: srv.name,
      label: srv.label || srv.name,
      transport,
      host: srv.host || '127.0.0.1',
      port: Number(srv.port || 22),
      user: srv.user || 'root',
      key: srv.keyPath ? expandHome(srv.keyPath, this.baseDir) : null,
      password: password || null,
      passwordError: passwordError || null,
      baseDir: transport === 'local' ? expandHome(srv.baseDir, path.dirname(this.file || this.baseDir)) : srv.baseDir,
      sshOptions: srv.sshOptions || [],
      javaHome: srv.javaHome || '',
    };
  }

  /** 对外展示用的服务器对象：密码只给「有没有」，不给密文也不给明文 */
  publicServer(srv) {
    if (!srv) return null;
    const { password, passwordEnv, ...rest } = srv;
    return {
      ...rest,
      hasPassword: hasSecret(password) || !!passwordEnv,
      password: '',
      passwordEnv: passwordEnv || '',
    };
  }

  moduleResolved(mod) {
    const abs = resolveModulePath(mod.path, this.data.workspace || this.baseDir);
    const repoRoot = mod.repoRoot ? expandHome(mod.repoRoot, this.baseDir) : findGitRoot(abs);
    return { abs, repoRoot: repoRoot || null };
  }

  /** 产出部署引擎所需的 profile */
  resolveTarget(id, { branch } = {}) {
    const t = this.target(id);
    if (!t) throw new Error(`部署关系不存在: ${id}`);
    const srv = this.server(t.serverId);
    const mod = this.module(t.moduleId);
    if (!srv) throw new Error('该部署关系关联的服务器已被删除');
    if (!mod) throw new Error('该部署关系关联的模块已被删除');

    const { abs: moduleAbs, repoRoot } = this.moduleResolved(mod);
    const server = this.resolveServer(srv);
    const branchFinal = branch || t.branch || 'auto';
    const dirName = slug(mod.name) || 'app';
    const ctx = {
      baseDir: server.baseDir,
      env: t.env || 'default',
      module: dirName,
      branch: branchFinal,
      port: t.port || '',
    };
    const remoteDir = template(t.remoteDir || `${server.baseDir}/${t.env || 'default'}/${dirName}`, ctx);

    // 执行目录：留空 = jar 目录；可以写 ../ 这样的相对路径，也可以写绝对路径
    const workDirCtx = { ...ctx, remoteDir, jarDir: remoteDir };
    const workDirRaw = template(t.workDir || '', workDirCtx);
    const workDir = !workDirRaw
      ? remoteDir
      : workDirRaw.startsWith('/')
        ? workDirRaw
        : path.posix.normalize(path.posix.join(remoteDir, workDirRaw));

    const log = deepMerge(deepMerge(GLOBAL_DEFAULTS.log, mod.log || {}), t.log || {});
    const artifact = t.artifact || mod.artifact || GLOBAL_DEFAULTS.artifact;
    const buildCmd = buildCommand({
      tool: mod.build?.tool,
      args: mod.build?.args,
      command: mod.build?.command,
      modulePath: moduleAbs,
      repoRoot,
    });
    const buildCmdDisplay = template(buildCmd, {
      module: repoRoot ? path.relative(repoRoot, moduleAbs).split(path.sep).join('/') : slug(mod.name),
      branch: branchFinal,
      env: t.env || 'default',
      service: mod.name,
      port: t.port || '',
    });
    const warnings = [];
    if (!fs.existsSync(moduleAbs)) warnings.push(`模块代码路径不存在：${moduleAbs}`);
    if (!repoRoot) warnings.push('没有找到 git 仓库根，无法按分支打包');
    if (!t.branch) warnings.push('未设置分支，将使用工作区当前分支');
    const { ignored } = stripReactorSelectors((mod.build?.args || []).map((a) => String(a).trim()).filter(Boolean));
    if (ignored.length) {
      warnings.push(`已忽略构建参数 ${ignored.join(' ')}：聚合工程统一在最外层整包构建（只挑子模块容易因兄弟模块依赖而报错）`);
    }

    return {
      id: t.id,
      service: mod.name,
      label: mod.label || mod.name,
      env: t.env || 'default',
      envLabel: t.env || '未分组',
      branch: branchFinal,
      module: repoRoot ? path.relative(repoRoot, moduleAbs) || '.' : '.',
      moduleAbs,
      moduleDir: moduleAbs,
      workspace: repoRoot || path.dirname(moduleAbs),
      server,
      remoteDir,
      artifactPattern: artifact,
      buildCommandRaw: buildCmd,
      buildCommand: buildCmdDisplay,
      buildTool: mod.build?.tool || 'maven',
      buildCwdRel: null,
      buildCwd: repoRoot || moduleAbs,
      script: t.script || GLOBAL_DEFAULTS.script,
      scriptArgs: t.scriptArgs || '',
      workDir,
      // 拼出最终要执行的命令，UI 和日志里都直接展示这一条
      startCommand: [template(t.script || GLOBAL_DEFAULTS.script, workDirCtx), t.scriptArgs || '']
        .filter(Boolean)
        .join(' ')
        .trim(),
      keepReleases: t.keepReleases ?? GLOBAL_DEFAULTS.keepReleases,
      layout: t.layout || GLOBAL_DEFAULTS.layout,
      port: t.port,
      variables: t.variables || {},
      log: {
        source: log.source === 'output' ? 'output' : 'file',
        path: log.path,
        success: log.success,
        failure: log.failure,
        timeoutSec: Number(log.timeoutSec || 180),
        graceSec: Number(log.graceSec || 0),
        tailLines: Number(log.tailLines || 300),
      },
      extra: [...(mod.extra || []), ...(t.extra || [])],
      raw: { extra: [...(mod.extra || []), ...(t.extra || [])] },
      warnings,
    };
  }

  /* ==================== 给前端的视图 ==================== */

  view() {
    const servers = this.data.servers.map((s) => ({
      ...this.publicServer(s),
      baseDirResolved: this.resolveServer(s)?.baseDir || s.baseDir,
      targetsCount: this.data.targets.filter((t) => t.serverId === s.id).length,
    }));

    const modules = this.data.modules.map((m) => {
      const { abs, repoRoot } = this.moduleResolved(m);
      const info = inspectPath(abs);
      return {
        ...m,
        absPath: abs,
        repoRoot,
        exists: info.exists,
        isRepo: !!info.gitRoot,
        packaging: info.pom?.packaging || (info.gradle ? 'gradle' : ''),
        artifactId: info.pom?.artifactId || '',
        targetsCount: this.data.targets.filter((t) => t.moduleId === m.id).length,
        warnings: [
          !info.exists ? `路径不存在：${abs}` : null,
          !info.gitRoot ? '不是 git 仓库（无法按分支打包）' : null,
        ].filter(Boolean),
      };
    });

    const targets = this.data.targets.map((t) => {
      const srv = this.server(t.serverId);
      const mod = this.module(t.moduleId);
      let resolved = null;
      let error = null;
      try {
        resolved = this.resolveTarget(t.id);
      } catch (e) {
        error = e.message;
      }
      return {
        ...t,
        serverName: srv ? srv.label || srv.name : '(服务器已删除)',
        serverKey: srv ? srv.name : '',
        serverHost: srv ? `${srv.user}@${srv.host}` : '',
        moduleName: mod ? mod.label || mod.name : '(模块已删除)',
        moduleKey: mod ? mod.name : '',
        modulePath: mod ? this.moduleResolved(mod).abs : '',
        remoteDirResolved: resolved ? resolved.remoteDir : '',
        workDirResolved: resolved ? resolved.workDir : '',
        startCommand: resolved ? resolved.startCommand : '',
        scriptResolved: resolved ? resolved.script : '',
        logPathResolved: resolved ? resolved.log.path : '',
        buildCommand: resolved ? resolved.buildCommand : '',
        error,
      };
    });

    return {
      version: 2,
      storage: 'sqlite',
      file: this.dbFile,
      dbFile: this.dbFile,
      seedFile: this.seedFile,
      legacyFile: this.legacyFile,
      workspace: this.data.workspace,
      defaults: this.data.defaults,
      servers,
      modules,
      targets,
      error: this.error,
      stats: {
        servers: servers.length,
        modules: modules.length,
        targets: targets.length,
        envs: [...new Set(targets.map((t) => t.env).filter(Boolean))].length,
      },
    };
  }
}
