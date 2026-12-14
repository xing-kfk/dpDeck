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
  backup: false,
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

/** pom 里的 <finalName>（决定打出来的 jar 叫什么） */
function readFinalName(pomFile) {
  try {
    const t = fs.readFileSync(pomFile, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
    const m = /<finalName>([^<]*)<\/finalName>/.exec(t);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

const isJarName = (f) => f.endsWith('.jar') && !f.endsWith('.original') && !f.endsWith('-sources.jar');

/**
 * 推导「某个可部署模块打出来的 jar」相对工程根的 glob。
 *
 * 优先用 <finalName>（driverCenter-${project.version} → driverCenter-*.jar），
 * 没写就用 Maven 默认的 ${artifactId}-${version}.jar。属性占位符一律换成 *。
 * 如果 target/ 里现成就有 jar，就顺手验证一下；推导的 pattern 对不上就退回 *.jar。
 */
function deriveJarGlob(moduleAbs, projectAbs, info) {
  const rel = path.relative(projectAbs, moduleAbs).split(path.sep).join('/');
  const prefix = rel ? `${rel}/target/` : 'target/';
  const finalName = readFinalName(path.join(moduleAbs, 'pom.xml'));
  let pattern;
  if (finalName) {
    pattern = finalName
      .replace(/\$\{\s*parent\.artifactId\s*\}/g, info?.parentArtifactId || '*')
      .replace(/\$\{[^}]*\}/g, '*');
    if (!pattern.endsWith('.jar')) pattern += '.jar';
  } else {
    pattern = `${info?.artifactId || path.basename(moduleAbs)}-*.jar`;
  }

  let verified = false;
  let existing = [];
  try {
    existing = fs.readdirSync(path.join(moduleAbs, 'target')).filter(isJarName);
  } catch {
    /* 还没构建过，正常 */
  }
  if (existing.length) {
    verified = existing.some((j) => globMatch(pattern, j));
    if (!verified) {
      pattern = '*.jar'; // 推导错了，退回宽匹配（findArtifact 会排除 .original / -sources）
      verified = true;
    }
  }
  return { glob: `${prefix}${pattern}`, verified, existingJars: existing };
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
  'data',
  '.dpdeck',
  'dist',
  '.next',
  'src',
]);

/**
 * 扫描目录下的**聚合工程** —— 选择粒度是「一个工程」，不是「一个子模块」。
 *
 * 每个工程根（有 pom/settings 的那一层）按 <modules> 声明递归展开（支持 ../ 跨目录声明），
 * 磁盘上没被声明的目录一律不算（.dpdeck/worktrees、agent/skills 下的模板 pom 不会混进来）。
 * 产物只认该工程里打了 spring-boot 可执行 jar 的模块；一个都没有时退回列出普通 jar 模块。
 *
 * 返回：
 *   projects[]  工程列表，每项含 deployables[]（该工程能打出来、可部署的 jar）
 *   modules[]   扁平子模块列表（兼容旧接口 / e2e）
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

  const addModule = (abs, info, packaging, project) => {
    if (seenModules.has(abs) || found.length >= maxModules) return;
    seenModules.add(abs);
    const mod = {
      path: abs,
      rel: relOf(abs),
      artifactId: info.artifactId,
      name: info.name || info.artifactId,
      packaging,
      springBoot: !!info.springBoot,
      project: project ? project.path : null,
    };
    found.push(mod);
    if (project) project.modules.push(mod);
  };

  /** 展开一个工程根：跟着声明走，不再扫描未声明的目录 */
  const expand = (dir, depth, project) => {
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
            project?.missing.push(relOf(sub) || sub);
            continue;
          }
          expand(sub, depth + 1, project);
        }
        return;
      }
      const info = readPom(pomFile);
      if (info && info.artifactId && info.packaging !== 'pom') {
        addModule(abs, info, 'maven', project);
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
          project?.missing.push(relOf(sub) || sub);
          continue;
        }
        addModule(sub, { artifactId: path.basename(sub), name: path.basename(sub), springBoot: true }, 'gradle', project);
      }
      return;
    }
    if (fs.existsSync(path.join(abs, 'build.gradle')) || fs.existsSync(path.join(abs, 'build.gradle.kts'))) {
      addModule(abs, { artifactId: path.basename(abs), name: path.basename(abs), springBoot: true }, 'gradle', project);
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

  /** 建一个工程条目（读根 pom 的坐标，失败就用目录名） */
  const newProject = (dir) => {
    const abs = path.resolve(dir);
    const pomFile = path.join(abs, 'pom.xml');
    const info = fs.existsSync(pomFile) ? readPom(pomFile) : null;
    const proj = {
      path: abs,
      rel: relOf(abs),
      name: info?.name || info?.artifactId || path.basename(abs),
      artifactId: info?.artifactId || path.basename(abs),
      packaging: info?.packaging || (fs.existsSync(pomFile) ? 'jar' : 'gradle'),
      tool: fs.existsSync(pomFile) ? 'maven' : 'gradle',
      modules: [],
      deployables: [],
      missing: [],
    };
    projects.push(proj);
    return proj;
  };

  /** 找工程根：这一层有 pom/settings 就当工程根，不再往下走 */
  const findProjects = (dir, depth) => {
    if (depth > maxDepth || found.length >= maxModules) return;
    const ents = readEnts(dir);
    if (hasMarker(ents)) {
      expand(dir, 0, newProject(dir));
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
        expand(sub, 0, newProject(sub));
      } else {
        walkChildren(sub, depth + 1);
      }
    }
  };

  findProjects(rootAbs, 0);

  // 每个工程算出「能打出来、可部署的 jar」
  // 没展开出任何模块的（packaging=pom 又没声明 modules 的容器）不算工程，直接剔掉
  const realProjects = projects.filter((p) => p.modules.length);
  projects.length = 0;
  projects.push(...realProjects);

  for (const proj of projects) {
    const boots = proj.modules.filter((m) => m.springBoot);
    const picks = boots.length ? boots : proj.modules.filter((m) => m.packaging !== 'pom');
    proj.deployables = picks.map((m) => {
      const info = m.packaging === 'maven' ? readPom(path.join(m.path, 'pom.xml')) : null;
      const { glob, verified, existingJars } =
        m.packaging === 'maven'
          ? deriveJarGlob(m.path, proj.path, info)
          : { glob: `${path.relative(proj.path, m.path).split(path.sep).join('/') || '.'}/build/libs/*.jar`, verified: false, existingJars: [] };
      return {
        path: m.path,
        rel: path.relative(proj.path, m.path).split(path.sep).join('/') || '.',
        artifactId: m.artifactId,
        name: m.name,
        boot: !!m.springBoot,
        finalName: m.packaging === 'maven' ? readFinalName(path.join(m.path, 'pom.xml')) : null,
        glob,
        verified,
        existingJars,
      };
    });
    proj.moduleCount = proj.modules.length;
    proj.hasBoot = boots.length > 0;
    // 一个可执行 jar 都没有、又是多个模块 = 纯库/框架工程（framework-develop 那种），
    // 分不清该发哪个，不该被「导入全部」带进去；单模块的普通 jar 工程仍按可部署处理
    proj.library = boots.length === 0 && proj.modules.length > 1;
    delete proj.modules; // 前端只要数量和产物，扁平列表在 modules 里
  }

  return { modules: found, error: null, root: rootAbs, gitRoot, projects, missing };
}

/**
 * 剥掉 Maven 的 reactor 选择器（-pl/--projects/-am/--also-make/-amd）。
 *
 * 聚合工程必须从**最外层**整包构建：只挑子模块（-pl xxx -am）时，
 * 兄弟模块没进 reactor、或者依赖的是仓库里没声明的模块，就会直接报错。
 * 整包构建慢一点，但不会因为模块间依赖而失败。
 *
 * @returns {{args:string[], ignored:string[]}}
 */
export function stripReactorSelectors(list) {
  const out = [];
  const ignored = [];
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (/^(-pl|--projects)$/.test(a)) {
      ignored.push(a);
      const next = list[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        ignored.push(next);
        i++;
      }
      continue;
    }
    if (/^(-pl|--projects)=/.test(a) || /^(-am|--also-make|-amd|--also-make-dependents)$/.test(a)) {
      ignored.push(a);
      continue;
    }
    out.push(a);
  }
  return { args: out, ignored };
}

/**
 * 生成构建命令
 *
 * 一律在**仓库根（最外层）**执行：
 *   - Maven：mvn -B -ntp -f pom.xml -DskipTests package，-f 用相对路径，
 *     这样 worktree 检出时打的是 worktree 里的代码，而不是原工作区。
 *   - Gradle：./gradlew bootJar（聚合工程同样整包）。
 * 构建参数里的 -pl/-am 会被剥掉（见 stripReactorSelectors）。
 */
export function buildCommand({ tool = 'maven', args = [], command = '', modulePath, repoRoot }) {
  if (tool === 'custom' && command) return command;
  const list = (args || []).map((a) => String(a).trim()).filter(Boolean);
  // 容错：有人在「构建参数」里贴了整条命令（mvn clean package -DskipTests）。
  // 直接当完整命令用，别再拼成 "mvn ... package mvn clean package"，那是 Unknown lifecycle phase "mvn"。
  const wholeCmd = list.find((a) => /^(\.\/)?(mvnw|mvn|gradlew|gradle)\b/.test(a));
  if (wholeCmd) return wholeCmd;
  const { args: kept } = stripReactorSelectors(list);
  const argStr = kept.join(' ');
  const rel = repoRoot && modulePath ? path.relative(repoRoot, modulePath) : '';
  const inRepo = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  const relPosix = inRepo ? rel.split(path.sep).join('/') : '';

  if (tool === 'gradle') {
    // 同样最外层整包；不指定 :module:bootJar
    return `./gradlew bootJar ${argStr}`.trim();
  }

  // 仓库根就有 pom：最外层整包构建（-f 用相对路径，跟着 cwd 走）
  if (repoRoot && inRepo && fs.existsSync(path.join(repoRoot, 'pom.xml'))) {
    return `mvn -B -ntp -f pom.xml -DskipTests package ${argStr}`.trim();
  }
  // 仓库根没有 pom，但模块在仓库里：退到模块自己的 pom（仍用相对路径）
  if (repoRoot && inRepo && relPosix && fs.existsSync(path.join(modulePath, 'pom.xml'))) {
    return `mvn -B -ntp -f ${relPosix}/pom.xml -DskipTests package ${argStr}`.trim();
  }
  // 不在仓库里 / 没有仓库根：只能用绝对路径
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
