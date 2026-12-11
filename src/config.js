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

/** pom 里声明的 <module>（含 profile 里的 <modules> 块），按声明顺序返回 */
function readMavenModuleDecls(pomFile) {
  try {
    const t = fs.readFileSync(pomFile, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
    const out = [];
    for (const block of t.matchAll(/<modules>([\s\S]*?)<\/modules>/g)) {
      for (const m of block[1].matchAll(/<module>\s*([^<\s][^<]*?)\s*<\/module>/g)) out.push(m[1].trim());
    }
    return out;
  } catch {
    return [];
  }
}

/** gradle settings 里 include 的子工程 → 相对目录（":a:b" → "a/b"） */
function readGradleIncludeDirs(dir) {
  for (const f of ['settings.gradle', 'settings.gradle.kts']) {
    const p = path.join(dir, f);
    if (!fs.existsSync(p)) continue;
    try {
      const t = fs.readFileSync(p, 'utf8');
      const out = [];
      for (const m of t.matchAll(/include\s*\(?\s*([^\n)]+)/g)) {
        for (const piece of m[1].split(',')) {
          const name = piece.replace(/["'\s]/g, '');
          if (name.startsWith(':')) out.push(name.slice(1).split(':').join(path.sep));
        }
      }
      return out;
    } catch {
      return [];
    }
  }
  return [];
}

const PROJECT_MARKERS = ['pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'];
const SCAN_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'target',
  'build',
  '.idea',
  'out',
  '.gradle',
  '.mvn',
  '.dpdeck',
  'dist',
  '.next',
  'src',
]);

/**
 * 扫描目录下的可部署模块 —— 只认「工程自己声明的子模块」。
 *
 * 聚合工程（packaging=pom）按 <modules> 递归展开（含 ../ 这种跨目录声明）；
 * 磁盘上没被声明的目录一律不算，所以 agent/skills 下的 references 模板、.dpdeck/worktrees
 * 这类东西不会再混进来。选中的目录本身不是工程时（比如放了一堆仓库的目录），
 * 逐层往下找到工程根就停，不往工程里乱走。
 */
export function scanModules(root, { maxDepth = 4, maxModules = 300 } = {}) {
  const rootAbs = path.resolve(root);
  if (!fs.existsSync(rootAbs)) {
    return { modules: [], error: `目录不存在: ${rootAbs}`, root: rootAbs, gitRoot: null, projects: [], missing: [] };
  }
  const gitRoot = findGitRoot(rootAbs);
  const found = [];
  const seenModules = new Set();
  const seenProjects = new Set();
  const projects = [];
  const missing = [];

  const relOf = (abs) => {
    const r = path.relative(rootAbs, abs);
    return r && r !== '.' ? r : '';
  };

  const addModule = (abs, info, packaging) => {
    if (seenModules.has(abs) || found.length >= maxModules) return;
    seenModules.add(abs);
    found.push({
      path: abs,
      rel: relOf(abs),
      artifactId: info.artifactId,
      name: info.name || info.artifactId,
      packaging,
      springBoot: !!info.springBoot,
    });
  };

  /** 展开一个工程根：跟着声明走，不再扫描未声明的目录 */
  const expand = (dir, depth) => {
    const abs = path.resolve(dir);
    if (depth > 16 || found.length >= maxModules || seenProjects.has(abs)) return;
    seenProjects.add(abs);

    const pomFile = path.join(abs, 'pom.xml');
    if (fs.existsSync(pomFile)) {
      const decls = readMavenModuleDecls(pomFile);
      if (decls.length) {
        for (const decl of decls) {
          const sub = path.resolve(abs, decl.replace(/[\\/]?pom\.xml$/i, ''));
          if (!fs.existsSync(path.join(sub, 'pom.xml'))) {
            missing.push(relOf(sub) || sub);
            continue;
          }
          expand(sub, depth + 1);
        }
        return;
      }
      const info = readPom(pomFile);
      if (info && info.artifactId && info.packaging !== 'pom') {
        addModule(abs, info, 'maven');
        return;
      }
      // packaging=pom 却没声明任何 <module>：只能退回按目录找子工程，否则什么都扫不到
      walkChildren(abs, 0);
      return;
    }

    const includes = readGradleIncludeDirs(abs);
    if (includes.length) {
      for (const rel of includes) {
        const sub = path.join(abs, rel);
        if (!fs.existsSync(sub)) {
          missing.push(relOf(sub) || sub);
          continue;
        }
        addModule(sub, { artifactId: path.basename(sub), name: path.basename(sub), springBoot: true }, 'gradle');
      }
      return;
    }
    if (fs.existsSync(path.join(abs, 'build.gradle')) || fs.existsSync(path.join(abs, 'build.gradle.kts'))) {
      addModule(abs, { artifactId: path.basename(abs), name: path.basename(abs), springBoot: true }, 'gradle');
    }
  };

  const readEnts = (dir) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
  };
  const hasMarker = (ents) => ents.some((e) => e.isFile() && PROJECT_MARKERS.includes(e.name));

  /** 找工程根：这一层有 pom/settings 就当工程根，不再往下走 */
  const findProjects = (dir, depth) => {
    if (depth > maxDepth || found.length >= maxModules) return;
    const ents = readEnts(dir);
    if (hasMarker(ents)) {
      projects.push(path.resolve(dir));
      expand(dir, 0);
      return;
    }
    for (const e of ents) {
      if (!e.isDirectory() || SCAN_SKIP_DIRS.has(e.name)) continue;
      findProjects(path.join(dir, e.name), depth + 1);
    }
  };

  /** 只看子目录（不把当前目录当工程），给「没声明 modules 的聚合工程」兜底用 */
  const walkChildren = (dir, depth) => {
    if (depth > maxDepth || found.length >= maxModules) return;
    for (const e of readEnts(dir)) {
      if (!e.isDirectory() || SCAN_SKIP_DIRS.has(e.name)) continue;
      const sub = path.join(dir, e.name);
      if (hasMarker(readEnts(sub))) {
        projects.push(path.resolve(sub));
        expand(sub, 0);
      } else {
        walkChildren(sub, depth + 1);
      }
    }
  };

  findProjects(rootAbs, 0);
  return { modules: found, error: null, root: rootAbs, gitRoot, projects, missing };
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
