import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { exec, stripAnsi, which } from './util.js';

const GIT = () => which('git') || 'git';

/** dpDeck 项目根（src/ 的上一级） */
const PROJECT_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

/**
 * worktree 统一放在数据目录下（<data>/worktrees），绝不往业务仓库里塞东西。
 * 优先级：DPDECK_WORKTREE_ROOT 环境变量 > setWorktreeRoot() > 老的「项目同级」位置。
 */
let overrideRoot = null;

export function setWorktreeRoot(dir) {
  overrideRoot = dir ? path.resolve(dir) : null;
  return worktreeRoot();
}

function worktreeRoot() {
  const env = process.env.DPDECK_WORKTREE_ROOT;
  if (env) return path.resolve(env);
  if (overrideRoot) return overrideRoot;
  // 没人显式设置时也落回项目数据目录，不再往项目同级建目录
  return path.join(PROJECT_ROOT, 'data', 'worktrees');
}

/** 仓库根 → 唯一子目录名（仓库名 + 路径哈希，避免同名仓库撞车） */
function repoKey(repoRoot) {
  const hash = crypto.createHash('sha1').update(path.resolve(repoRoot)).digest('hex').slice(0, 8);
  return `${path.basename(repoRoot).replace(/[^A-Za-z0-9._-]/g, '_')}-${hash}`;
}

/** 某个仓库某个分支的 worktree 目录 */
export function worktreeDir(repoRoot, branch) {
  return path.join(worktreeRoot(), repoKey(repoRoot), String(branch).replace(/[^A-Za-z0-9._-]/g, '__'));
}

/** 这个目录是不是我们托管的 worktree（删除前必须确认，别误删用户目录） */
function isManaged(dir) {
  const root = path.resolve(worktreeRoot());
  const target = path.resolve(dir);
  return target.startsWith(root + path.sep);
}

/**
 * 删完 worktree 后顺手收掉 `<root>/<仓库>` 这层空壳。
 * rmdir 只在目录为空时成功，所以还在用（同仓库别的分支）时不会被删。
 */
function pruneEmptyRepoDir(dir) {
  const parent = path.dirname(path.resolve(dir));
  if (parent === path.resolve(worktreeRoot())) return;
  try {
    fs.rmdirSync(parent);
  } catch {
    /* 非空 / 不存在，都无所谓 */
  }
}

async function git(workspace, args, opts = {}) {
  return exec(GIT(), args, { cwd: workspace, ...opts });
}

async function revParse(dir, ref) {
  const r = await git(dir, ['rev-parse', ref]);
  return r.code === 0 ? stripAnsi(r.stdout).trim() || null : null;
}

export async function gitInfo(workspace) {
  const out = {
    isRepo: false,
    root: workspace,
    current: null,
    head: null,
    branches: [],
    dirty: false,
    remote: null,
    error: null,
  };
  if (!fs.existsSync(workspace)) {
    out.error = `工作区不存在: ${workspace}`;
    return out;
  }
  const top = await git(workspace, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0) {
    out.error = stripAnsi(top.stderr).trim() || '不是 git 仓库';
    return out;
  }
  out.isRepo = true;
  out.root = stripAnsi(top.stdout).trim();

  const br = await git(out.root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  out.current = stripAnsi(br.stdout).trim() || null;
  out.head = await revParse(out.root, 'HEAD');

  const list = await git(out.root, ['for-each-ref', '--format=%(refname:short)\t%(upstream:short)\t%(committerdate:relative)', 'refs/heads']);
  out.branches = stripAnsi(list.stdout)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [name, upstream, date] = l.split('\t');
      return { name, upstream: upstream || null, date: date || null, current: name === out.current };
    });

  const remote = await git(out.root, ['remote']);
  out.remote = stripAnsi(remote.stdout).split('\n').map((s) => s.trim()).filter(Boolean)[0] || null;

  const st = await git(out.root, ['status', '--porcelain']);
  out.dirty = stripAnsi(st.stdout).trim().length > 0;
  return out;
}

/**
 * 拿到要打包的源码目录。
 * 规则（按顺序）：
 *   1. 目标分支 == 当前分支            → 直接用工作区
 *   2. 目标分支的提交 == 本地当前提交   → 直接用工作区（版本一样，没必要另开 worktree）
 *   3. 版本不同                        → 在 dpDeck 同级目录建独立 worktree，绝不动你正在写的工作区
 *
 * inUse(dir) 用来问「这个目录是不是正被另一条部署用着」。并发部署同一个模块、同一个分支时，
 * 后一条必须**复用**前一条的 worktree，而不能当成「上次残留」删掉 —— 那会把前一条的构建目录抽走。
 * @returns {{dir:string, branch:string, mode:string, commit:string, worktree:boolean}}
 */
export async function ensureSource(workspace, branch, { onLine, inUse } = {}) {
  const info = await gitInfo(workspace);
  if (!info.isRepo) throw new Error(info.error || '不是 git 仓库');

  const target = !branch || branch === 'auto' ? info.current : branch;
  if (!target) throw new Error('无法确定目标分支');

  const useWorkspace = (why) => {
    if (info.dirty) onLine?.('warn', '本地工作区有未提交的改动，打出来的是含这些改动的代码');
    onLine?.('info', why);
    return { dir: info.root, branch: target, mode: 'workspace', commit: shortHead, repoRoot: info.root, worktree: false };
  };
  const shortHead = info.head ? info.head.slice(0, 7) : await headCommit(info.root);

  if (target === info.current) {
    return useWorkspace(`目标分支就是当前分支 ${target}，直接用工作区`);
  }

  // 目标分支的提交：本地有就用本地引用，没有才从 origin 拉
  const branches = new Set(info.branches.map((b) => b.name));
  let targetCommit = branches.has(target) ? await revParse(info.root, target) : null;
  if (!targetCommit) {
    onLine?.('info', `本地没有分支 ${target}，从 origin 拉取…`);
    const f = await git(info.root, ['fetch', '--quiet', 'origin', target]);
    if (f.code !== 0) onLine?.('warn', `fetch origin ${target} 失败：${stripAnsi(f.stderr).trim()}`);
    targetCommit = (await revParse(info.root, `origin/${target}`)) || (await revParse(info.root, 'FETCH_HEAD'));
  }

  // 版本一致就别折腾 worktree
  if (targetCommit && info.head && targetCommit === info.head) {
    return useWorkspace(
      `${target} 与本地当前版本一致（${shortHead}），直接用工作区，不建 worktree`
    );
  }

  const dir = worktreeDir(info.root, target);
  fs.mkdirSync(path.dirname(dir), { recursive: true });

  // 同一个分支正被另一条部署用着 → 直接复用，绝不能删。
  // 两条部署共用同一个 worktree 是安全的：内容同分支同提交，
  // 构建由 deploy.js 的构建锁串行（后一条等前一条打完再开始）。
  if (fs.existsSync(dir) && inUse?.(dir)) {
    onLine?.('info', `复用正在使用的 worktree（同分支并发，构建会排队，不会中断前一条）: ${dir}`);
    return { dir, branch: target, mode: 'worktree', commit: await headCommit(dir), repoRoot: info.root, worktree: true };
  }

  // 上次异常退出可能留下残留目录/登记，先清干净再重建（用完就删，不做保留）
  if (fs.existsSync(dir)) {
    onLine?.('info', `清理上次残留的 worktree: ${dir}`);
    await removeWorktree(info.root, dir, { onLine, silent: true });
  } else {
    await git(info.root, ['worktree', 'prune']);
  }

  onLine?.('info', `版本不同，创建独立 worktree（不污染当前工作区）: ${dir}`);
  let r = await git(info.root, ['worktree', 'add', '--force', dir, target]);
  if (r.code !== 0) {
    onLine?.('warn', `worktree add ${target} 失败，尝试以 origin/${target} 检出`);
    r = await git(info.root, ['worktree', 'add', '--force', '--track', '-b', target, dir, `origin/${target}`]);
    if (r.code !== 0) throw new Error(`worktree 创建失败: ${stripAnsi(r.stderr).trim()}`);
  }

  return { dir, branch: target, mode: 'worktree', commit: await headCommit(dir), repoRoot: info.root, worktree: true };
}

async function headCommit(dir) {
  const r = await git(dir, ['rev-parse', '--short', 'HEAD']);
  return r.code === 0 ? stripAnsi(r.stdout).trim() || 'unknown' : 'unknown';
}

/**
 * 删除 worktree：连目录带 git 里的登记一起清掉，不做保留。
 * 只删我们托管目录下的，别的路径一律不动。
 */
export async function removeWorktree(repoRoot, dir, { onLine, silent } = {}) {
  if (!repoRoot || !dir) return false;
  if (!isManaged(dir)) {
    onLine?.('warn', `worktree 不在托管目录内，跳过删除: ${dir}`);
    return false;
  }
  const r = await git(repoRoot, ['worktree', 'remove', '--force', dir]);
  if (r.code !== 0 && fs.existsSync(dir)) {
    // 登记已经坏了（目录被手删过一半）时兜底删目录
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 删不掉就留着，下次 ensureSource 会再清 */
    }
  }
  await git(repoRoot, ['worktree', 'prune']);
  // 目录确实没了才收空壳，删不掉（还在被 build 占用）就留着下次再清
  if (!fs.existsSync(dir)) pruneEmptyRepoDir(dir);
  if (!silent) onLine?.('info', `已删除 worktree: ${dir}`);
  return true;
}
