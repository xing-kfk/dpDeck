/**
 * 目录探测：给「模块」表单用 —— 选一个目录，就把能读到的东西一次读全。
 *
 *   listDir(dir)        目录浏览（选择器用），只返回子目录 + 是否像工程
 *   inspectProject(dir) 读工程信息：git 分支/提交/远端、pom 坐标与子模块、构建方式与产物、
 *                       并给出可直接填进表单的建议值
 *
 * 全部只读，不写任何文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { findGitRoot, readPom } from './config.js';
import { gitInfo } from './git.js';
import { exec, stripAnsi, which } from './util.js';

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'target',
  'build',
  'out',
  '.idea',
  '.gradle',
  '.mvn',
  'data',
  '.dpdeck',
  'dist',
  '.next',
]);

const isDir = (p) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

const hasPom = (d) => fs.existsSync(path.join(d, 'pom.xml'));
const hasGradle = (d) =>
  fs.existsSync(path.join(d, 'build.gradle')) || fs.existsSync(path.join(d, 'build.gradle.kts'));

/** 读 pom 里的 <modules><module>…</module></modules> */
function readMavenModules(pomFile) {
  try {
    const t = fs.readFileSync(pomFile, 'utf8');
    const block = /<modules>([\s\S]*?)<\/modules>/.exec(t);
    if (!block) return [];
    return [...block[1].matchAll(/<module>\s*([^<\s][^<]*?)\s*<\/module>/g)].map((m) => m[1].trim());
  } catch {
    return [];
  }
}

/** 读 gradle settings 里的 include ':a', ':b' */
function readGradleModules(dir) {
  for (const f of ['settings.gradle', 'settings.gradle.kts']) {
    const p = path.join(dir, f);
    if (!fs.existsSync(p)) continue;
    try {
      const t = fs.readFileSync(p, 'utf8');
      const out = [];
      for (const m of t.matchAll(/include\s*\(?\s*([^\n)]+)/g)) {
        for (const piece of m[1].split(',')) {
          const name = piece.replace(/["':\s]/g, '');
          if (name) out.push(name);
        }
      }
      return out;
    } catch {
      return [];
    }
  }
  return [];
}

/** 目录浏览：给选择器用，只返回子目录 */
export function listDir(dir) {
  const target = path.resolve(dir || process.cwd());
  const out = {
    path: target,
    parent: path.dirname(target) === target ? null : path.dirname(target),
    exists: isDir(target),
    dirs: [],
    error: null,
  };
  if (!out.exists) {
    out.error = `目录不存在：${target}`;
    return out;
  }
  try {
    const ents = fs.readdirSync(target, { withFileTypes: true });
    out.dirs = ents
      .filter((e) => e.isDirectory() && !SKIP_DIRS.has(e.name))
      .filter((e) => !e.name.startsWith('.'))
      .map((e) => {
        const abs = path.join(target, e.name);
        const pom = hasPom(abs);
        const gradle = hasGradle(abs);
        const pomInfo = pom ? readPom(path.join(abs, 'pom.xml')) : null;
        return {
          name: e.name,
          path: abs,
          kind: pom ? 'maven' : gradle ? 'gradle' : null,
          artifactId: pomInfo?.artifactId || null,
          isGit: fs.existsSync(path.join(abs, '.git')),
        };
      })
      .sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind ? -1 : 1));
  } catch (e) {
    out.error = e.message;
  }
  return out;
}

/** 找随包文件（启动脚本之类），返回存在的相对路径 */
function detectExtras(dir) {
  const candidates = ['start.sh', 'bin/start.sh', 'deploy/start.sh', 'run.sh', 'conf/application.yml'];
  return candidates.filter((rel) => fs.existsSync(path.join(dir, rel)));
}

/**
 * 读一个目录的工程信息。
 * @returns {Promise<object>} 见文件头说明；suggestion 可直接填进模块表单
 */
export async function inspectProject(input) {
  const abs = path.resolve(input || process.cwd());
  const out = {
    path: abs,
    exists: false,
    isDir: false,
    parent: path.dirname(abs) === abs ? null : path.dirname(abs),
    git: null,
    maven: null,
    gradle: null,
    tool: null,
    subModules: [],
    extras: [],
    suggestion: null,
    warnings: [],
  };

  if (!isDir(abs)) {
    out.exists = fs.existsSync(abs);
    return out;
  }
  out.exists = true;
  out.isDir = true;

  // ---- git ----
  const gitRoot = findGitRoot(abs);
  if (gitRoot) {
    const g = await gitInfo(gitRoot);
    out.git = {
      root: gitRoot,
      relToRoot: path.relative(gitRoot, abs) || '.',
      current: g.current,
      branches: (g.branches || []).map((b) => b.name),
      remote: g.remote,
      dirty: g.dirty,
      commit: await headCommit(g.root),
      error: g.error,
    };
  } else {
    out.warnings.push('不是 git 仓库：无法按分支打包，只能部署固定产物');
  }

  // ---- maven ----
  const pomFile = path.join(abs, 'pom.xml');
  if (fs.existsSync(pomFile)) {
    const pom = readPom(pomFile) || {};
    const declared = readMavenModules(pomFile);
    out.maven = {
      ...pom,
      modules: declared,
    };
    out.tool = 'maven';
    // 聚合工程：把子模块列出来，方便直接选一个当模块
    out.subModules = declared
      .map((rel) => {
        const dir = path.resolve(abs, rel);
        const info = hasPom(dir) ? readPom(path.join(dir, 'pom.xml')) : null;
        return {
          rel: path.relative(abs, dir),
          path: dir,
          artifactId: info?.artifactId || path.basename(dir),
          packaging: info?.packaging || 'jar',
          springBoot: !!info?.springBoot,
          exists: isDir(dir),
        };
      })
      .filter((m) => m.exists && m.packaging !== 'pom');
    if (!declared.length) {
      // 聚合 pom 没写 <modules>（或干脆是单模块）：扫一层子目录，把像模块的列出来
      try {
        const kids = fs.readdirSync(abs, { withFileTypes: true }).filter((e) => e.isDirectory() && !SKIP_DIRS.has(e.name) && !e.name.startsWith('.'));
        const found = [];
        for (const e of kids) {
          const dir = path.join(abs, e.name);
          if (!hasPom(dir) && !hasGradle(dir)) continue;
          const info = hasPom(dir) ? readPom(path.join(dir, 'pom.xml')) : null;
          if (info?.packaging === 'pom') continue;
          found.push({
            rel: e.name,
            path: dir,
            artifactId: info?.artifactId || e.name,
            packaging: info?.packaging || (hasGradle(dir) ? 'gradle' : 'jar'),
            springBoot: !!info?.springBoot,
            exists: true,
          });
        }
        out.subModules = found;
        if (pom.packaging === 'pom' && !found.length) {
          out.warnings.push('聚合 pom 下没找到子模块（子模块可能不在这层目录）');
        }
      } catch {
        /* 读不到就算了 */
      }
    }
  }

  // ---- gradle ----
  if (hasGradle(abs)) {
    const declared = readGradleModules(abs);
    out.gradle = {
      modules: declared,
      wrapper: fs.existsSync(path.join(abs, 'gradlew')),
    };
    if (!out.tool) out.tool = 'gradle';
  }

  if (!out.tool) out.warnings.push('目录里没有 pom.xml / build.gradle，构建方式需要手工选');
  if (out.tool === 'maven' && out.maven && out.maven.packaging === 'pom' && !out.subModules.length) {
    out.warnings.push('这是一个聚合 pom，本身没有可部署产物；请选它下面的子模块');
  }

  // ---- 随包文件 ----
  out.extras = detectExtras(abs);

  // ---- 建议值（直接对应模块表单字段） ----
  const baseName = path.basename(abs);
  const name = out.maven?.artifactId || baseName;
  out.suggestion = {
    name,
    label: out.maven?.name || baseName,
    path: abs,
    repoRoot: gitRoot || '',
    buildTool: out.tool || 'maven',
    buildArgs: ['-DskipTests'],
    artifact: out.tool === 'gradle' ? 'build/libs/*.jar' : 'target/*.jar',
    extra: out.extras.length ? out.extras : ['start.sh'],
    logPath: 'logs/app.log',
  };
  return out;
}

/** 目录快捷入口：代码根目录、家目录、当前项目 */
/** 最近一次提交（短 hash + 标题），失败返回 null */
async function headCommit(root) {
  try {
    const r = await exec(which('git') || 'git', ['-C', root, 'log', '-1', '--format=%h %s']);
    return stripAnsi(r.stdout).trim() || null;
  } catch {
    return null;
  }
}

export function fsShortcuts(workspace) {
  const home = process.env.HOME || process.env.USERPROFILE || '/';
  const list = [{ label: '代码根目录', path: workspace }];
  if (home) list.push({ label: '家目录', path: home });
  list.push({ label: '当前项目', path: process.cwd() });
  return list.filter((s) => s.path && isDir(s.path));
}
