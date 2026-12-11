/**
 * 通用辅助：模板替换、模块扫描、git 根探测、构建命令生成、产物查找。
 * v2 起配置不再直接产生「档位」，而由 store.js 按 servers/modules/targets 组合。
 */
import fs from 'node:fs';
import path from 'node:path';
import { expandHome, globMatch, listFilesRecursive } from './util.js';

export const GLOBAL_DEFAULTS = {
  build: { tool: 'maven', args: ['-DskipTests'], command: '' },
  artifact: 'target/*.jar',
  extra: [],
  script: './start.sh',
  keepReleases: 5,
  layout: 'fixed',
  log: {
    path: 'logs/app.log',
    success: 'Started .* in [0-9.]+ seconds|JVM running for|Application is now running',
    failure: 'APPLICATION FAILED TO START|BindException|Address already in use|OutOfMemoryError',
    timeoutSec: 180,
    graceSec: 10,
    tailLines: 300,
  },
};

/** {module} {service} {env} {branch} {commit} {port} {workspace} {baseDir} */
export function template(str, ctx) {
  if (typeof str !== 'string') return str;
  return str.replace(/\{(\w+)\}/g, (m, k) => (k in ctx && ctx[k] != null ? String(ctx[k]) : m));
}

/** 从某个目录向上找 git 仓库根（只查 .git，够快，UI 里要批量调） */
export function findGitRoot(dir) {
  let cur = path.resolve(dir);
  for (let i = 0; i < 12; i++) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export function readPom(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    // 先去掉 <parent> 块：否则第一个 <artifactId>/<version> 拿到的是父工程的坐标
    const t = raw.replace(/<parent>[\s\S]*?<\/parent>/g, '');
    const pick = (tag) => {
      const m = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(t);
      return m ? m[1].trim() : null;
    };
    const parentBlock = /<parent>[\s\S]*?<\/parent>/.exec(raw)?.[0] || '';
    return {
      artifactId: pick('artifactId'),
      version: pick('version') || (/<version>([^<]*)<\/version>/.exec(parentBlock)?.[1] || null),
      groupId: pick('groupId'),
      packaging: pick('packaging'),
      name: pick('name'),
      parentArtifactId: /<artifactId>([^<]*)<\/artifactId>/.exec(parentBlock)?.[1] || null,
      springBoot: /spring-boot-maven-plugin/.test(raw),
    };
  } catch {
    return null;
  }
}

/** 扫描目录下所有可部署模块（Maven jar / Gradle） */
export function scanModules(root, { maxDepth = 6 } = {}) {
  if (!fs.existsSync(root)) return { modules: [], error: `目录不存在: ${root}`, root, gitRoot: null };
  const found = [];
  const gitRoot = findGitRoot(root);
  const walk = (dir, depth) => {
    if (depth > maxDepth || found.length > 300) return;
    let ents = [];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const pom = ents.find((e) => e.isFile() && e.name === 'pom.xml');
    if (pom) {
      const info = readPom(path.join(dir, 'pom.xml'));
      if (info && info.packaging !== 'pom') {
        found.push({
          path: dir,
          rel: gitRoot ? path.relative(gitRoot, dir) : path.relative(root, dir),
          artifactId: info.artifactId,
          name: info.name || info.artifactId,
          packaging: 'maven',
          springBoot: info.springBoot,
        });
      }
    }
    const gradle = ents.find((e) => e.isFile() && (e.name === 'build.gradle' || e.name === 'build.gradle.kts'));
    if (gradle) {
      found.push({
        path: dir,
        rel: gitRoot ? path.relative(gitRoot, dir) : path.relative(root, dir),
        artifactId: path.basename(dir),
        name: path.basename(dir),
        packaging: 'gradle',
        springBoot: true,
      });
    }
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      if (['node_modules', '.git', 'target', 'build', '.idea', 'out', '.gradle', '.mvn', '.dpdeck', 'src'].includes(e.name)) continue;
      walk(path.join(dir, e.name), depth + 1);
    }
  };
  walk(root, 0);
  return { modules: found, error: null, root, gitRoot };
}

/**
 * 生成构建命令
 * 仓库根有 pom 且模块在仓库内 → mvn -pl <rel> -am；否则 -f <module>/pom.xml
 */
export function buildCommand({ tool = 'maven', args = [], command = '', modulePath, repoRoot }) {
  if (tool === 'custom' && command) return command;
  const list = (args || []).map((a) => String(a).trim()).filter(Boolean);
  // 容错：有人在「构建参数」里贴了整条命令（mvn clean package -DskipTests）。
  // 直接当完整命令用，别再拼成 "mvn ... package mvn clean package"，那是 Unknown lifecycle phase "mvn"。
  const wholeCmd = list.find((a) => /^(\.\/)?(mvnw|mvn|gradlew|gradle)\b/.test(a));
  if (wholeCmd) return wholeCmd;
  const argStr = list.join(' ');
  const rel = repoRoot && modulePath ? path.relative(repoRoot, modulePath) : '';
  if (tool === 'gradle') {
    const g = rel ? `:${rel.split(path.sep).join(':')}` : '';
    return `./gradlew ${g}:bootJar ${argStr}`.trim();
  }
  const rootPom = repoRoot ? path.join(repoRoot, 'pom.xml') : null;
  if (rootPom && fs.existsSync(rootPom) && rel && rel !== '') {
    return `mvn -B -ntp -pl ${rel.split(path.sep).join('/')} -am -DskipTests package ${argStr}`.trim();
  }
  if (modulePath && fs.existsSync(path.join(modulePath, 'pom.xml'))) {
    return `mvn -B -ntp -f ${path.join(modulePath, 'pom.xml')} -DskipTests package ${argStr}`.trim();
  }
  return `mvn -B -ntp package ${argStr}`.trim();
}

/** 找构建产物（取最新修改的那个） */
export function findArtifact(moduleDir, pattern) {
  if (!moduleDir || !fs.existsSync(moduleDir)) return null;
  const files = listFilesRecursive(moduleDir, {
    skipDirs: ['node_modules', '.git', 'src', '.idea', 'out', 'classes', 'test-classes'],
  });
  const hits = files
    .map((f) => path.relative(moduleDir, f))
    .filter((r) => globMatch(pattern || 'target/*.jar', r) && !r.endsWith('.sources.jar') && !r.endsWith('.original'));
  if (!hits.length) return null;
  const withStat = hits.map((r) => ({ r, m: fs.statSync(path.join(moduleDir, r)).mtimeMs }));
  withStat.sort((a, b) => b.m - a.m);
  return path.join(moduleDir, withStat[0].r);
}

/** 校验本地路径：存在 / 是 git 仓库 / 有 pom */
export function inspectPath(p) {
  const info = { path: p, exists: false, isDir: false, gitRoot: null, pom: null, gradle: false };
  if (!p) return info;
  try {
    const st = fs.statSync(p);
    info.exists = true;
    info.isDir = st.isDirectory();
  } catch {
    return info;
  }
  if (!info.isDir) return info;
  info.gitRoot = findGitRoot(p);
  const pom = path.join(p, 'pom.xml');
  if (fs.existsSync(pom)) info.pom = readPom(pom);
  info.gradle = fs.existsSync(path.join(p, 'build.gradle')) || fs.existsSync(path.join(p, 'build.gradle.kts'));
  return info;
}

export function resolveModulePath(modulePath, workspace) {
  if (!modulePath) return '';
  return expandHome(modulePath, workspace || process.cwd());
}
