import fs from 'node:fs';
import path from 'node:path';
import { exec, stripAnsi, which } from './util.js';

const GIT = () => which('git') || 'git';

async function git(workspace, args, opts = {}) {
  return exec(GIT(), args, { cwd: workspace, ...opts });
}

export async function gitInfo(workspace) {
  const out = {
    isRepo: false,
    root: workspace,
    current: null,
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
 * 关键点：如果目标分支 ≠ 当前分支，用 git worktree 单独检出，绝不改动你正在写的工作区。
 */
export async function ensureSource(workspace, branch, { onLine } = {}) {
  const info = await gitInfo(workspace);
  if (!info.isRepo) throw new Error(info.error || '不是 git 仓库');

  const target = !branch || branch === 'auto' ? info.current : branch;
  if (!target) throw new Error('无法确定目标分支');

  if (target === info.current) {
    return { dir: info.root, branch: target, mode: 'workspace', commit: await headCommit(info.root) };
  }

  const wtRoot = path.join(info.root, '.dpdeck', 'worktrees');
  const dirName = target.replace(/[^A-Za-z0-9._-]/g, '__');
  const dir = path.join(wtRoot, dirName);
  fs.mkdirSync(wtRoot, { recursive: true });

  const branches = new Set(info.branches.map((b) => b.name));
  if (!branches.has(target)) {
    onLine?.('info', `本地没有分支 ${target}，从 origin 拉取…`);
    await git(info.root, ['fetch', '--quiet', 'origin', target]);
  }

  if (fs.existsSync(path.join(dir, '.git')) || fs.existsSync(path.join(dir, '.git', 'HEAD'))) {
    onLine?.('info', `复用已有 worktree: ${path.relative(info.root, dir)}`);
  } else {
    onLine?.('info', `创建独立 worktree（不污染当前工作区）: ${path.relative(info.root, dir)}`);
    let r = await git(info.root, ['worktree', 'add', '--force', dir, target]);
    if (r.code !== 0) {
      onLine?.('warn', `worktree add ${target} 失败，尝试以 origin/${target} 检出`);
      r = await git(info.root, ['worktree', 'add', '--force', '--track', '-b', target, dir, `origin/${target}`]);
      if (r.code !== 0) throw new Error(`worktree 创建失败: ${stripAnsi(r.stderr).trim()}`);
    }
  }

  return { dir, branch: target, mode: 'worktree', commit: await headCommit(dir) };
}

async function headCommit(dir) {
  const r = await git(dir, ['rev-parse', '--short', 'HEAD']);
  return stripAnsi(r.stdout).trim() || 'unknown';
}

export async function cleanWorktrees(workspace, { keep } = {}) {
  const info = await gitInfo(workspace);
  if (!info.isRepo) return { removed: [] };
  const r = await git(info.root, ['worktree', 'list', '--porcelain']);
  const entries = stripAnsi(r.stdout)
    .split('\n\n')
    .map((blk) => blk.split('\n').find((l) => l.startsWith('worktree ')))
    .filter(Boolean)
    .map((l) => l.replace('worktree ', '').trim())
    .filter((p) => p.includes(`${path.sep}.dpdeck${path.sep}worktrees`))
    .filter((p) => !keep || !p.endsWith(keep));
  for (const p of entries) {
    await git(info.root, ['worktree', 'remove', '--force', p]);
  }
  return { removed: entries };
}
