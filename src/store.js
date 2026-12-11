/**
 * v2 配置存储：三张表 + 全局默认值，全部可在页面里增删改。
 *
 *   servers  —— 服务器（host/端口/账号/认证/部署根目录/跳板机）
 *   modules  —— 代码模块（本地路径、构建方式、产物、默认日志规则）
 *   targets  —— 部署关系（某台服务器上的某个模块：分支、远端目录、启动脚本、端口、日志）
 *
 * 落盘：dpdeck.json（跟仓库一起走，便于团队共享）；旧版 dpdeck.yaml 会自动迁移。
 */
import fs from 'node:fs';
import path from 'node:path';
import { expandHome, deepMerge, shortId } from './util.js';
import { parseConfigText } from './yaml.js';
import {
  GLOBAL_DEFAULTS,
  buildCommand,
  findGitRoot,
  inspectPath,
  resolveModulePath,
  template,
} from './config.js';

export const CONFIG_FILES = ['dpdeck.json', 'dpdeck.yaml', 'dpdeck.yml'];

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

export class Store {
  constructor({ file, baseDir } = {}) {
    this.baseDir = baseDir || process.cwd();
    this.explicitFile = file ? expandHome(file, this.baseDir) : null;
    this.file = null;
    this.legacyFile = null;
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
    const candidates = this.explicitFile
      ? [this.explicitFile]
      : CONFIG_FILES.map((f) => path.join(this.baseDir, f));
    const target = candidates.find((f) => fs.existsSync(f));

    if (!target) {
      this.file = this.explicitFile || path.join(this.baseDir, 'dpdeck.json');
      this.data = this.empty();
      this.data.workspace = this.baseDir;
      return this;
    }

    try {
      const raw = fs.readFileSync(target, 'utf8');
      if (target.endsWith('.json')) {
        const parsed = JSON.parse(raw);
        this.data = this.normalize(parsed);
        this.file = target;
      } else {
        const legacy = parseConfigText(raw);
        this.data = this.normalize(this.migrateLegacy(legacy));
        this.legacyFile = target;
        this.file = target.replace(/\.ya?ml$/, '.json');
      }
    } catch (e) {
      this.error = e.message;
      this.file = target.replace(/\.ya?ml$/, '.json');
    }
    return this;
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

  save() {
    if (!this.file) this.file = path.join(this.baseDir, 'dpdeck.json');
    this.data.version = 2;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, `${JSON.stringify(this.data, null, 2)}\n`, 'utf8');
    return this.file;
  }

  saveRawJson(text) {
    const parsed = JSON.parse(text); // 语法校验
    this.data = this.normalize(parsed);
    return this.save();
  }

  rawJson() {
    return `${JSON.stringify(this.data, null, 2)}\n`;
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
    Object.assign(tgt, pick(patch, ['env', 'branch', 'remoteDir', 'script', 'scriptArgs', 'artifact', 'layout', 'note']), {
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

  bulkTargets({ serverId, moduleIds = [], env = '', branch = '', remoteDirTemplate = '' }) {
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
      const dirName = slug(mod.name) || 'app';
      const remoteDir = template(remoteDirTemplate || `${srv.baseDir}/${env || 'default'}/${dirName}`, {
        baseDir: srv.baseDir,
        env: env || 'default',
        module: dirName,
      });
      const tgt = {
        id: `tgt_${shortId(5)}`,
        serverId,
        moduleId,
        env,
        branch,
        remoteDir,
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

  /** 服务器实体 → 引擎用的连接参数 */
  resolveServer(srv) {
    if (!srv) return null;
    const transport = srv.transport || 'ssh';
    return {
      id: srv.id,
      name: srv.name,
      label: srv.label || srv.name,
      transport,
      host: srv.host || '127.0.0.1',
      port: Number(srv.port || 22),
      user: srv.user || 'root',
      key: srv.keyPath ? expandHome(srv.keyPath, this.baseDir) : null,
      password: srv.passwordEnv ? process.env[srv.passwordEnv] || null : null,
      baseDir: transport === 'local' ? expandHome(srv.baseDir, path.dirname(this.file || this.baseDir)) : srv.baseDir,
      sshOptions: srv.sshOptions || [],
      javaHome: srv.javaHome || '',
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
      keepReleases: t.keepReleases ?? GLOBAL_DEFAULTS.keepReleases,
      layout: t.layout || GLOBAL_DEFAULTS.layout,
      port: t.port,
      variables: t.variables || {},
      log: {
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
      ...s,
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
        scriptResolved: resolved ? resolved.script : '',
        logPathResolved: resolved ? resolved.log.path : '',
        buildCommand: resolved ? resolved.buildCommand : '',
        error,
      };
    });

    return {
      version: 2,
      file: this.file,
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
