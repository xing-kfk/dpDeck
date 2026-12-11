import fs from 'node:fs';
import path from 'node:path';
import { parseConfigText } from './yaml.js';
import { expandHome, deepMerge, globMatch, listFilesRecursive } from './util.js';

export const CONFIG_CANDIDATES = ['dpdeck.yaml', 'dpdeck.yml', 'dpdeck.json'];

export const DEFAULT_CONFIG_TEXT = `# dpDeck 配置：一个服务写一次，环境差异只写差异。
# 支持 YAML 子集，也可以直接用 JSON（文件以 { 开头即可）。
version: 1

# 你的单仓（monorepo）根目录，支持 ~ 与相对路径
workspace: ~/code/backend

defaults:
  build:
    tool: maven
    args: ["-DskipTests"]
  deploy:
    script: ./bin/start.sh
    artifact: target/*.jar
    keepReleases: 5
  log:
    path: logs/app.log
    success: "Started .* in [0-9.]+ seconds|JVM running"
    failure: "APPLICATION FAILED TO START|BindException|Address already in use"
    timeoutSec: 180
    graceSec: 10
    tailLines: 200

servers:
  test-01:
    host: 10.0.0.11
    port: 22
    user: deploy
    key: ~/.ssh/id_rsa
    baseDir: /data/apps

envs:
  test:
    label: 测试环境
    branch: develop
    servers: [test-01]

services:
  user-service:
    label: 用户服务
    module: user/user-service
    envs:
      test:
        port: 8081
`;

export function findConfigFile(startDir = process.cwd()) {
  for (const name of CONFIG_CANDIDATES) {
    const p = path.join(startDir, name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/** 用 {module} {service} {env} {branch} {workspace} {port} 做模板替换 */
export function template(str, ctx) {
  if (typeof str !== 'string') return str;
  return str.replace(/\{(\w+)\}/g, (m, k) => (k in ctx && ctx[k] != null ? String(ctx[k]) : m));
}

export class ConfigStore {
  constructor({ file, baseDir } = {}) {
    this.baseDir = baseDir || process.cwd();
    this.file = file ? expandHome(file, this.baseDir) : findConfigFile(this.baseDir);
    this.rawText = '';
    this.data = {};
    this.error = null;
    this.loadedAt = 0;
    this.load();
  }

  load() {
    if (!this.file || !fs.existsSync(this.file)) {
      this.data = {};
      this.rawText = DEFAULT_CONFIG_TEXT;
      this.error = null;
      this.loadedAt = Date.now();
      return this;
    }
    try {
      this.rawText = fs.readFileSync(this.file, 'utf8');
      this.data = parseConfigText(this.rawText) || {};
      this.error = null;
    } catch (e) {
      this.error = e.message;
      this.data = this.data || {};
    }
    this.loadedAt = Date.now();
    return this;
  }

  saveRaw(text) {
    parseConfigText(text); // 先校验
    if (!this.file) this.file = path.join(this.baseDir, 'dpdeck.yaml');
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, text, 'utf8');
    this.rawText = text;
    this.load();
    return this;
  }

  get workspace() {
    const ws = this.data.workspace || '.';
    return expandHome(ws, path.dirname(this.file || this.baseDir) || this.baseDir);
  }

  get services() {
    return this.data.services || {};
  }

  get envs() {
    return this.data.envs || { test: { label: '测试环境' } };
  }

  get servers() {
    return this.data.servers || {};
  }

  resolveServer(name) {
    const s = this.servers[name];
    if (!s) return null;
    const transport = s.transport || 'ssh';
    const baseDir = s.baseDir || (transport === 'local' ? '.' : '/data/apps');
    return {
      name,
      transport,
      host: s.host || '127.0.0.1',
      port: Number(s.port || 22),
      user: s.user || process.env.USER || 'root',
      key: s.key ? expandHome(s.key) : null,
      password: s.password || null,
      baseDir:
        transport === 'local'
          ? expandHome(baseDir, path.dirname(this.file || this.baseDir) || this.baseDir)
          : baseDir,
      sshOptions: s.sshOptions || [],
      javaHome: s.javaHome || null,
      label: s.label || name,
    };
  }

  /**
   * 展开一个部署档位：service × env，环境只覆盖差异字段
   */
  resolveProfile(serviceName, envName, { branch } = {}) {
    const svc = this.services[serviceName];
    if (!svc) throw new Error(`服务不存在: ${serviceName}`);
    const env = this.envs[envName];
    if (!env) throw new Error(`环境不存在: ${envName}`);

    const svcBase = { ...svc };
    delete svcBase.envs;
    const envOver = (svc.envs && svc.envs[envName]) || {};
    const merged = deepMerge(deepMerge({}, svcBase), envOver);

    const defaults = this.data.defaults || {};
    const build = deepMerge(deepMerge({}, defaults.build || {}), merged.build || {});
    const log = deepMerge(deepMerge({}, defaults.log || {}), merged.log || {});
    const release = deepMerge(deepMerge({}, defaults.deploy || {}), merged.deploy || {});

    const serverName = merged.server || env.server || (env.servers && env.servers[0]) || null;
    const server = serverName ? this.resolveServer(serverName) : null;

    const branchResolved = branch || merged.branch || env.branch || 'auto';
    const moduleRel = merged.module || serviceName;
    const moduleDir = expandHome(moduleRel, this.workspace);

    const remoteDir = template(
      merged.remoteDir || '{baseDir}/{env}/{service}',
      { baseDir: server ? server.baseDir : '/data/apps', env: envName, service: serviceName }
    );

    const ctx = {
      module: moduleRel,
      service: serviceName,
      env: envName,
      branch: branchResolved,
      workspace: this.workspace,
      port: merged.port || '',
    };

    const artifactPattern = template(release.artifact || 'target/*.jar', ctx);
    // 保留未渲染的原始命令，交给部署引擎在检出分支后再渲染 {branch}/{commit}
    const commandRaw = build.command || this.buildCommand({ tool: build.tool || 'maven', moduleRel, ctx, args: build.args });
    const command = template(commandRaw, ctx);

    const warnings = [];
    if (!server) warnings.push(`服务 ${serviceName} 在环境 ${envName} 未指定服务器`);
    if (!fs.existsSync(moduleDir)) warnings.push(`模块目录不存在: ${moduleDir}`);

    return {
      id: `${serviceName}@${envName}`,
      service: serviceName,
      label: merged.label || svc.label || serviceName,
      env: envName,
      envLabel: env.label || envName,
      branch: branchResolved,
      branchMode: branchResolved === 'auto' ? 'auto' : 'fixed',
      module: moduleRel,
      moduleDir,
      workspace: this.workspace,
      server,
      remoteDir: template(remoteDir, ctx),
      artifactPattern,
      buildCommand: command,
      buildCommandRaw: commandRaw,
      buildTool: build.tool || 'maven',
      buildCwdRel: build.cwd || null,
      buildCwd: build.cwd ? expandHome(template(build.cwd, ctx), this.workspace) : this.workspace,
      script: release.script || './bin/start.sh',
      scriptArgs: release.scriptArgs || '',
      keepReleases: Number(release.keepReleases || 5),
      layout: release.layout || 'fixed', // fixed | timestamped
      port: merged.port || null,
      variables: deepMerge(deepMerge({}, env.variables || {}), merged.variables || {}),
      log: {
        path: template(log.path || 'logs/app.log', ctx),
        success: log.success || 'Started .* in [0-9.]+ seconds',
        failure: log.failure || 'APPLICATION FAILED TO START|Exception in thread|BindException',
        timeoutSec: Number(log.timeoutSec || 180),
        graceSec: Number(log.graceSec || 0),
        tailLines: Number(log.tailLines || 200),
      },
      warnings,
      raw: merged,
    };
  }

  buildCommand({ tool, moduleRel, args = [], ctx }) {
    const argStr = (args || []).map((a) => template(String(a), ctx)).join(' ');
    if (tool === 'gradle') {
      return `./gradlew :${moduleRel.replace(/\//g, ':')}:bootJar ${argStr}`.trim();
    }
    if (tool === 'custom') return '';
    // maven：多模块用 -pl 精确构建（含依赖）；无父 pom 时用 -f 指定模块 pom
    const rootPom = path.join(this.workspace, 'pom.xml');
    const hasRoot = fs.existsSync(rootPom);
    if (hasRoot && moduleRel && moduleRel !== '.') {
      return `mvn -B -ntp -pl ${moduleRel} -am -DskipTests package ${argStr}`.trim();
    }
    if (moduleRel && moduleRel !== '.' && fs.existsSync(path.join(this.workspace, moduleRel, 'pom.xml'))) {
      return `mvn -B -ntp -f ${moduleRel}/pom.xml -DskipTests package ${argStr}`.trim();
    }
    return `mvn -B -ntp package ${argStr}`.trim();
  }

  /** 生成前端需要的轻量视图（不含密码） */
  view() {
    const envs = Object.entries(this.envs).map(([name, e]) => ({
      name,
      label: e.label || name,
      branch: e.branch || 'auto',
      servers: e.servers || (e.server ? [e.server] : []),
    }));
    const services = Object.keys(this.services).map((name) => {
      const envOver = this.services[name].envs || {};
      return {
        name,
        label: this.services[name].label || name,
        module: this.services[name].module || name,
        envs: envs.map((e) => {
          let p = null;
          try {
            p = this.resolveProfile(name, e.name);
          } catch {
            /* ignore */
          }
          return {
            env: e.name,
            branch: p ? p.branch : 'auto',
            server: p && p.server ? p.server.name : null,
            serverLabel: p && p.server ? p.server.label : null,
            remoteDir: p ? p.remoteDir : null,
            module: p ? p.module : null,
            port: p ? p.port : null,
            warnings: p ? p.warnings : [],
            configured: !!envOver[e.name] || !!this.data.envs?.[e.name]?.servers,
          };
        }),
      };
    });
    const servers = Object.keys(this.servers).map((n) => {
      const s = this.resolveServer(n);
      return {
        name: n,
        label: s.label,
        transport: s.transport,
        host: s.host,
        port: s.port,
        user: s.user,
        baseDir: s.baseDir,
        auth: s.key ? 'key' : s.password ? 'password' : 'agent',
      };
    });
    return {
      file: this.file,
      workspace: this.workspace,
      workspaceExists: fs.existsSync(this.workspace),
      error: this.error,
      envs,
      services,
      servers,
      raw: this.rawText,
    };
  }
}

/**
 * 扫描工作区，找出可部署的 Maven/Gradle 模块，生成 services 片段
 */
export function scanWorkspace(workspace, { maxDepth = 5 } = {}) {
  if (!fs.existsSync(workspace)) return { modules: [], error: `工作区不存在: ${workspace}` };
  const found = [];
  const walk = (dir, depth) => {
    if (depth > maxDepth || found.length > 200) return;
    let ents = [];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const pom = ents.find((e) => e.isFile() && e.name === 'pom.xml');
    if (pom && dir !== workspace) {
      const info = readPom(path.join(dir, 'pom.xml'));
      if (info && info.packaging !== 'pom') {
        found.push({
          module: path.relative(workspace, dir),
          artifactId: info.artifactId,
          version: info.version || null,
          groupId: info.groupId || null,
          springBoot: info.springBoot,
          packaging: info.packaging || 'jar',
          name: info.name || info.artifactId,
        });
      }
    }
    const gradleBuild = ents.find((e) => e.isFile() && (e.name === 'build.gradle' || e.name === 'build.gradle.kts'));
    if (gradleBuild && dir !== workspace) {
      found.push({
        module: path.relative(workspace, dir),
        artifactId: path.basename(dir),
        springBoot: true,
        packaging: 'gradle',
        name: path.basename(dir),
      });
    }
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      if (['node_modules', '.git', 'target', 'build', '.idea', 'out', '.gradle', '.mvn', '.dpdeck'].includes(e.name)) continue;
      walk(path.join(dir, e.name), depth + 1);
    }
  };
  walk(workspace, 0);
  return { modules: found, error: null, workspace };
}

function readPom(file) {
  try {
    const t = fs.readFileSync(file, 'utf8');
    const pick = (tag) => {
      const m = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(t);
      return m ? m[1].trim() : null;
    };
    return {
      artifactId: pick('artifactId'),
      version: pick('version'),
      groupId: pick('groupId'),
      packaging: pick('packaging'),
      name: pick('name'),
      springBoot: /spring-boot-maven-plugin/.test(t),
      parent: (() => {
        const m = /<parent>[\s\S]*?<artifactId>([^<]+)<\/artifactId>/.exec(t);
        return m ? m[1].trim() : null;
      })(),
    };
  } catch {
    return null;
  }
}

export function findArtifact(moduleDir, pattern) {
  if (!fs.existsSync(moduleDir)) return null;
  const files = listFilesRecursive(moduleDir, {
    skipDirs: ['node_modules', '.git', 'src', '.idea', 'out', 'classes', 'test-classes'],
  });
  const rels = files.map((f) => path.relative(moduleDir, f));
  const hits = rels.filter((r) => globMatch(pattern, r) && !r.endsWith('.sources.jar') && !r.endsWith('.original'));
  if (!hits.length) return null;
  // 取最新修改的那个
  const withStat = hits.map((r) => ({ r, m: fs.statSync(path.join(moduleDir, r)).mtimeMs }));
  withStat.sort((a, b) => b.m - a.m);
  return path.join(moduleDir, withStat[0].r);
}
