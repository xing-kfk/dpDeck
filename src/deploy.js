import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec, fmtMs, stripAnsi } from './util.js';
import { Transport } from './transport.js';
import { ensureSource, removeWorktree } from './git.js';
import { findArtifact, template } from './config.js';

/** 单引号包裹，安全传给远端 shell */
const shq = (v) => `'${String(v).replace(/'/g, "'\\''")}'`;

/**
 * 远端放「dpDeck 自己的东西」的目录名（启动输出 .out + 日志流 pidfile）。
 * 特意用 dpdeck 前缀而不是通用名：业务自己的 logs/ 里可能有日志轮转、清理脚本，
 * 混进去容易被当成自家文件删掉或归档；也不用点开头的隐藏目录，方便直接 ls 看。
 */
const DP_LOG_DIR = 'dpdeck';

/**
 * 从产物名推出「同一服务」的 jar 前缀：
 * driverCenter-5.2.2-SNAPSHOT.jar → driverCenter，log-center.jar → log-center。
 * 启动脚本一般会把 <前缀>-<版本>.jar 改名为 <前缀>.jar，备份要按前缀找。
 */
const jarPrefix = (name) => {
  const base = String(name || '').replace(/\.jar$/i, '');
  const m = base.match(/^(.+?)(?=-\d)/);
  return m ? m[1] : base;
};

/**
 * 把刚打好的产物定格成一份快照。
 *
 * 同一个 worktree 上并发部署时，排在后面的那条一出构建锁就会重新打包、覆盖 target/；
 * 前面那条如果直接读原文件上传，可能拿到写了一半的 jar。所以构建一结束就复制出来，
 * 上传用副本。（同分支同提交时两条产物内容一致，但「一致」救不了「读到一半」）
 *
 * 复制失败退回原路径：宁可接受极小概率的不一致，也不要因此发不了版。
 */
function snapshotArtifact(moduleDir, pattern, runId, log) {
  const hit = findArtifact(moduleDir, pattern);
  if (!hit) return null;
  const size = fs.statSync(hit).size;
  const tmp = path.join(os.tmpdir(), `dpdeck-${runId}${path.extname(hit) || '.jar'}`);
  try {
    fs.copyFileSync(hit, tmp);
    return { file: tmp, source: hit, size };
  } catch (e) {
    log?.('build', 'warn', `产物快照失败，改用原文件上传：${e.message}`);
    return { file: hit, source: hit, size };
  }
}

export class DeployEngine {
  constructor({ config, store }) {
    this.config = config;
    this.store = store;
    this.active = new Map(); // runId -> {abort, tail}
    this.buildLocks = new Map(); // 构建目录 -> 排队链
    this.worktreeUsers = new Map(); // worktree 目录 -> {count, repoRoot}，用完就删
  }

  /** 记一条部署正在用这个 worktree */
  acquireWorktree(dir, repoRoot) {
    const cur = this.worktreeUsers.get(dir);
    if (cur) cur.count += 1;
    else this.worktreeUsers.set(dir, { count: 1, repoRoot });
  }

  /** 归还；返回还在用的部署条数（0 = 可以删了） */
  releaseWorktree(dir) {
    const cur = this.worktreeUsers.get(dir);
    if (!cur) return 0;
    cur.count -= 1;
    if (cur.count <= 0) {
      this.worktreeUsers.delete(dir);
      return 0;
    }
    return cur.count;
  }

  /** 发版结束（成功/失败/取消都一样）后删除 worktree，不做保留 */
  async cleanupWorktree(run, src) {
    if (!src?.worktree) return;
    const store = this.store;
    try {
      await this.withBuildLock(`wt:${src.repoRoot}`, async () => {
        const left = this.releaseWorktree(src.dir);
        if (left > 0) {
          store.log(run, 'done', 'info', `worktree 还被另外 ${left} 条部署用着，等它们结束再删`);
          return;
        }
        // 再等一下这个目录上的构建锁：被取消的构建可能还在收尾，别把目录从它脚下抽走
        await this.withBuildLock(src.dir, async () => {
          await removeWorktree(src.repoRoot, src.dir, { onLine: (lvl, t) => store.log(run, 'done', lvl, t) });
        });
      });
    } catch (e) {
      store.log(run, 'done', 'warn', `删除 worktree 失败：${e.message}`);
    }
    // 被「关闭」过的进度：把清理这段也写回存档，历史页才看得到
    store.refreshArchive(run);
  }

  /**
   * 同一个构建目录串行执行（聚合工程整包构建时，facade/job 并发会互相污染 target/）
   * 排队没有超时上限：前一条跑多久就等多久，绝不为了「等太久」去中断它。
   * onWait 在真正需要排队时回调一次，用于在日志里说明「在等什么」。
   */
  async withBuildLock(key, fn, { onWait } = {}) {
    const prev = this.buildLocks.get(key);
    let release;
    const gate = new Promise((r) => (release = r));
    const chain = (prev || Promise.resolve()).then(() => gate);
    this.buildLocks.set(key, chain);
    if (prev) {
      onWait?.();
      await prev;
    }
    try {
      return await fn();
    } finally {
      release();
      if (this.buildLocks.get(key) === chain) this.buildLocks.delete(key);
    }
  }

  /**
   * 批量部署：一条「部署关系」= 一次 run
   * @param {{targets:string[], branch?:string, mode?:string, concurrency?:number, note?:string}} p
   */
  async deployBatch({ targets, branch, mode = 'deploy', concurrency = 3, note } = {}) {
    const list = (targets || []).filter(Boolean);
    if (!list.length) throw new Error('未选择要部署的部署关系');
    const groupId = `g${Date.now().toString(36)}`;
    const items = list.map((targetId) => {
      const t = this.config.target(targetId);
      const mod = t ? this.config.module(t.moduleId) : null;
      const meta = {
        service: mod ? mod.name : targetId,
        label: null,
        env: t?.env || '',
        envLabel: t?.env || '未分组',
        branch: t?.branch || 'auto',
        mode,
        note,
        groupId,
        targetId,
      };
      try {
        const p = this.config.resolveTarget(targetId, { branch });
        meta.label = p.label;
        meta.envLabel = p.envLabel;
        meta.branch = p.branch;
      } catch (e) {
        meta.label = meta.service;
        meta.error = e.message;
      }
      const run = this.store.create(meta);
      run.result.targetId = targetId;
      return { run, targetId, profileError: meta.error };
    });

    const limit = Math.max(1, Math.min(6, Number(concurrency) || 3));
    const queue = [...items];
    const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
      while (queue.length) {
        const item = queue.shift();
        if (item.profileError) {
          this.store.log(item.run, 'resolve', 'error', item.profileError);
          this.store.finish(item.run, 'failed', {}, item.profileError);
          continue;
        }
        await this.runOne(item.run, { targetId: item.targetId, branch, mode });
      }
    });
    // 关键：不 await。部署是长任务，接口要立刻返回 runIds，
    // 前端通过 SSE 实时看进度；CLI/MCP 用 /api/wait 等结果。
    Promise.all(workers).catch((e) => {
      for (const item of items) {
        const run = this.store.get(item.run.id);
        if (run && run.status === 'running') {
          this.store.log(run, run.phase, 'error', `✖ 内部异常：${e.message}`);
          this.store.finish(run, 'failed', {}, e.message);
        }
      }
    });
    return { groupId, runIds: items.map((r) => r.run.id) };
  }

  cancel(runId) {
    const h = this.active.get(runId);
    if (!h) return false;
    h.abort?.abort();
    h.tail?.stop?.();
    return true;
  }

  async runOne(run, { targetId, branch, mode }) {
    const store = this.store;
    const abort = new AbortController();
    const handle = { abort, tail: null };
    this.active.set(run.id, handle);
    const signal = abort.signal;
    let profile = null;
    let transport = null;
    let src = null;
    /** 产物快照：同 worktree 并发时，后面那条会重新打包覆盖 target/，上传必须用定格下来的那份 */
    let builtArtifact = null;
    // output 型日志源：pidfile 用来收掉脚本侧的 tail，out 文件跑完就删（内容已进本次 run 的日志）
    let logStreamPidFile = null;
    let logStreamFile = null;
    let logStreamExpect = '';

    const log = (phase, level, text) => store.log(run, phase, level, text);
    const onCmdLine = (phase) => (stream, line) => log(phase, stream === 'stderr' ? 'warn' : 'out', stripAnsi(line));

    try {
      // ---------- 1. 解析配置 ----------
      store.phaseStart(run, 'resolve');
      profile = this.config.resolveTarget(targetId, { branch });
      run.label = profile.label;
      run.service = profile.service;
      run.envLabel = profile.envLabel;
      run.branch = profile.branch;
      transport = new Transport(profile.server || { transport: 'local', name: 'local', baseDir: '.' });

      log('resolve', 'info', `模块 ${profile.label}（${profile.service}）· 环境 ${profile.envLabel}`);
      log('resolve', 'info', `代码路径 ${profile.moduleAbs}`);
      log('resolve', 'info', `分支 ${profile.branch === 'auto' ? 'auto（仓库当前分支）' : profile.branch}`);
      if (profile.server) {
        log('resolve', 'info', `目标机 ${profile.server.label}（${profile.server.transport}://${profile.server.user}@${profile.server.host}:${profile.server.port}）· 目录 ${profile.remoteDir}`);
      }
      log('resolve', 'info', `构建命令 ${profile.buildCommand}`);
      for (const w of profile.warnings) log('resolve', 'warn', `⚠ ${w}`);
      if (!profile.server) throw new Error('该部署关系没有可用服务器，请到「部署关系」页检查');
      if (!profile.buildCommand) throw new Error('未生成构建命令，请在模块里配置构建方式');

      // 快速探活，避免走到一半才失败
      if (profile.server.transport === 'local') {
        fs.mkdirSync(profile.server.baseDir, { recursive: true });
      }
      const pre = await transport.run('echo DPDECK_PREFLIGHT_OK', { signal });
      if (pre.code !== 0 || !stripAnsi(pre.stdout).includes('OK')) {
        throw new Error(`目标机不可达：${stripAnsi(pre.stderr).trim() || 'ssh 连接失败'}`);
      }
      store.phaseDone(run, 'resolve', { detail: `${profile.server.label} · ${profile.remoteDir}` });

      // ---------- 2. 检出分支（worktree，不动工作区） ----------
      store.phaseStart(run, 'source');
      const isRepo = profile.workspace && fs.existsSync(path.join(profile.workspace, '.git'));
      if (!isRepo) {
        src = { dir: profile.moduleAbs, branch: '工作区', mode: 'direct', commit: '-', worktree: false };
        log('source', 'warn', '代码目录不是 git 仓库，跳过分支检出，直接使用当前目录');
      } else {
        // 同一个仓库的 worktree 创建/删除串行，避免两条部署同时建/删同一个目录。
        // inUse：同分支的另一条部署正在用它时，复用而不是当残留删掉。
        src = await this.withBuildLock(
          `wt:${profile.workspace}`,
          async () => {
            const s = await ensureSource(profile.workspace, profile.branch, {
              onLine: onCmdLine('source'),
              inUse: (dir) => this.worktreeUsers.has(dir),
            });
            if (s.worktree) this.acquireWorktree(s.dir, s.repoRoot);
            return s;
          },
          { onWait: () => log('source', 'info', '同仓库有另一条部署正在创建/清理 worktree，排队等它完成…') }
        );
        log('source', 'ok', src.mode === 'worktree'
          ? `已用独立 worktree 检出 ${src.branch} @ ${src.commit}（当前工作区未被切换，发版结束后删除）`
          : `直接使用工作区 ${src.branch} @ ${src.commit}（未建 worktree）`);
      }
      run.branch = src.branch;
      run.result.commit = src.commit;
      store.phaseDone(run, 'source', { detail: `${src.branch} @ ${src.commit}` });

      const moduleDir = src.mode === 'direct' ? profile.moduleAbs : path.resolve(src.dir, profile.module);
      // 构建一律在「仓库根」执行：命令里的 -f 用的是相对路径（pom.xml），
      // worktree 检出时必须落在 worktree 里，不能打回原工作区。
      const buildCwd = src.mode === 'direct' ? profile.workspace || profile.moduleAbs : src.dir;

      // ---------- 3. 打包 ----------
      store.phaseStart(run, 'build');
      const buildEnv = {
        ...process.env,
        ...(profile.variables || {}),
        DPDECK_SERVICE: profile.service,
        DPDECK_ENV: profile.env,
        DPDECK_BRANCH: src.branch,
        DPDECK_COMMIT: src.commit,
      };
      // 构建命令里的 {branch}/{commit} 用真实检出到的分支重新渲染
      const buildCmd = template(profile.buildCommandRaw || profile.buildCommand, {
        branch: src.branch,
        commit: src.commit,
        env: profile.env,
        service: profile.service,
        module: profile.module,
      });
      profile.buildCommand = buildCmd;
      log('build', 'info', `执行: ${buildCmd}`);
      // 同一个工程目录（同一 worktree）同时只允许一个构建：
      // 聚合工程现在整包构建，facade + job 两条关系一起部署时并发写 target/ 会互相踩。
      // 排队时间不设上限 —— 前一条打包要 3 分钟就等 3 分钟，宁可慢也不能把它中断。
      let waitedSince = 0;
      let buildMs = 0; // 只算真正在打包的时间，不含排队
      const b = await this.withBuildLock(
        buildCwd,
        async () => {
          if (waitedSince) {
            log('build', 'info', `排到构建了，等了 ${fmtMs(Date.now() - waitedSince)}`);
            store.phaseProgress(run, 'build', '打包中…');
          }
          if (signal.aborted) throw new Error('已取消');
          const t0 = Date.now();
          const r = await exec('bash', ['-lc', buildCmd], {
            cwd: buildCwd,
            env: buildEnv,
            onLine: onCmdLine('build'),
            signal,
          });
          buildMs = Date.now() - t0;
          // 一出锁，排队的部署就会开始重新打包同一个 target/ —— 产物必须当场定格。
          // 否则这条上传时读到的可能是正在被改写一半的 jar。
          if (r.code === 0) builtArtifact = snapshotArtifact(moduleDir, profile.artifactPattern, run.id, log);
          return r;
        },
        {
          onWait: () => {
            waitedSince = Date.now();
            log('build', 'info', `同一构建目录还有另一条部署在打包，排队等它完成后再开始（不会中断它）: ${buildCwd}`);
            store.phaseProgress(run, 'build', '排队中（同一目录还有一条在打包）');
          },
        }
      );
      if (signal.aborted) throw new Error('已取消');
      if (b.code !== 0) {
        const tail = stripAnsi(b.stdout + '\n' + b.stderr).split('\n').filter(Boolean).slice(-15);
        throw new Error(`构建失败（exit ${b.code}）：${tail.slice(-3).join(' | ')}`);
      }
      log('build', 'ok', `构建完成，用时 ${fmtMs(buildMs)}${waitedSince ? `（另外排队 ${fmtMs(Date.now() - waitedSince - buildMs)}）` : ''}`);
      store.phaseDone(run, 'build', { detail: fmtMs(buildMs) });

      // ---------- 4. 校验产物 ----------
      store.phaseStart(run, 'artifact');
      if (!builtArtifact) {
        const found = findArtifact(moduleDir, profile.artifactPattern);
        if (!found) throw new Error(`没有找到构建产物（${profile.module}/${profile.artifactPattern}），请检查 artifact 配置或打包是否跳过`);
        builtArtifact = { file: found, source: found, size: fs.statSync(found).size };
      }
      const artifact = builtArtifact.file;
      const size = builtArtifact.size;
      const artifactName = path.basename(builtArtifact.source);
      run.result.artifactName = artifactName;
      run.result.artifactPath = builtArtifact.source;
      log('artifact', 'ok', `产物 ${artifactName} · ${(size / 1048576).toFixed(2)}MB`);
      store.phaseDone(run, 'artifact', { detail: artifactName });

      if (mode === 'build') {
        store.phaseSkip(run, 'upload', '仅打包模式');
        store.phaseSkip(run, 'start', '仅打包模式');
        store.phaseSkip(run, 'watch', '仅打包模式');
        return store.finish(run, 'success', {
          summary: `打包成功：${artifactName}（${src.branch} @ ${src.commit}，${fmtMs(buildMs)}）`,
          buildMs,
        });
      }

      // ---------- 5. 上传 ----------
      store.phaseStart(run, 'upload');
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const remoteDir = profile.remoteDir;
      const remoteFile = profile.layout === 'timestamped'
        ? path.posix.join(remoteDir, 'releases', stamp, artifactName)
        : path.posix.join(remoteDir, artifactName);

      if (profile.layout !== 'timestamped' && profile.backup) {
        // 备份目录用可见名（dpdeckbackup），跟业务自己的 bak/backup 区分开。
        // 注意不能只判断「带版本号的文件名」在不在：启动脚本通常会把 driverCenter-<版本>.jar
        // mv 成 driverCenter.jar，带版本号的那个上传前并不存在。所以按「前缀」把目录里
        // 同一服务的 jar 都备一份（driverCenter.jar、残留的 driverCenter-<旧版本>.jar）。
        const backupDir = path.posix.join(remoteDir, 'dpdeckbackup');
        const prefix = jarPrefix(artifactName).replace(/[^\w.@-]+/g, '');
        // 备份名用本地时间（stamp 是 UTC，给人看的时间还是本地直观）
        const backupStamp = new Date().toLocaleString('sv-SE').replace(/[-: ]/g, '');
        const cmd =
          `mkdir -p ${shq(backupDir)}; cd ${shq(remoteDir)} 2>/dev/null || exit 0; n=0; ` +
          // 这里不能给 glob 加引号，加了就不展开（会去匹配字面量 driverCenter*.jar）
          `for f in ${prefix}*.jar; do [ -f "$f" ] || continue; ` +
          `cp -f -- "$f" ${shq(`${backupDir}/`)}"$f.${backupStamp}" && n=$((n+1)); done; echo "BACKED=$n"`;
        const r = await transport.run(cmd, { signal }).catch(() => ({ stdout: '' }));
        const n = Number((stripAnsi(r.stdout || '').match(/BACKED=(\d+)/) || [])[1] || 0);
        if (n > 0) log('upload', 'info', `已备份 ${n} 个旧包 → ${backupDir}/（${prefix}*.jar.${backupStamp}）`);
        else log('upload', 'info', '目标机上没有可备份的旧 jar（首次部署）');
        // 按「保留备份数」清旧份，避免备份目录无限长
        const keep = Number(profile.keepReleases) || 0;
        if (n > 0 && keep > 0) {
          await transport
            .run(
              `cd ${shq(backupDir)} 2>/dev/null && ls -1t 2>/dev/null | tail -n +${keep + 1} | while read -r f; do rm -f -- "$f"; done || true`,
              { signal }
            )
            .catch(() => {});
        }
      }

      let lastPct = -1;
      const up = await transport.upload(artifact, remoteFile, {
        signal,
        onLine: (lvl, t) => log('upload', lvl === 'warn' ? 'warn' : 'info', t),
        onProgress: ({ sent, total, pct }) => {
          if (pct === lastPct) return;
          lastPct = pct;
          const detail = `上传中 ${pct}%（${(sent / 1048576).toFixed(1)}/${(total / 1048576).toFixed(1)}MB）`;
          store.phaseProgress(run, 'upload', detail);
          // 每 10% 留一行日志，百分比本身走 SSE 实时刷新
          if (pct % 10 === 0) log('upload', 'info', detail);
        },
      });
      run.result.remoteFile = remoteFile;
      run.result.remoteDir = remoteDir;
      run.result.artifactBytes = up.size;

      // 附带文件（如启动脚本、配置文件）：先找模块目录，再找仓库根目录
      const extras = Array.isArray(profile.extra) ? profile.extra : [];
      for (const rel of extras) {
        const candidates = [path.resolve(moduleDir, rel), path.resolve(src.dir, rel)];
        const localExtra = candidates.find((p) => fs.existsSync(p));
        if (!localExtra) {
          log('upload', 'warn', `附带文件不存在，跳过：${rel}`);
          continue;
        }
        const target = path.posix.join(remoteDir, path.basename(rel));
        await transport.upload(localExtra, target, { signal });
        if (path.basename(rel) === path.basename(profile.script)) {
          await transport.run(`chmod +x ${shq(target)} 2>/dev/null || true`, { signal });
        }
        log('upload', 'info', `附带文件 → ${target}`);
      }
      store.phaseDone(run, 'upload', { detail: `${remoteFile} (${(up.size / 1048576).toFixed(1)}MB)` });

      // ---------- 6. 启动 ----------
      store.phaseStart(run, 'start');
      const command = profile.startCommand || [profile.script, profile.scriptArgs].filter(Boolean).join(' ').trim();
      const workDir = profile.workDir || remoteDir;
      // 启动输出/pid 都按「模块名」落盘：同一个 remoteDir 下可能同时部署好几个模块，
      // 共用 logs/boot.out 会互相串台（A 的启动日志里冒出 B 的日志、还互相清空）。
      const svc = String(profile.service || 'app').replace(/[^\w.@-]+/g, '-').replace(/^-+|-+$/g, '') || 'app';
      // 专用目录名：绝不和业务自己的 logs/ 混在一起（免得被日志轮转、清理脚本当自家文件处理）
      const bootLog = path.posix.join(remoteDir, DP_LOG_DIR, `dpdeck-${svc}.out`);
      const launcherPidFile = path.posix.join(remoteDir, DP_LOG_DIR, `dpdeck-${svc}.launcher.pid`);
      logStreamPidFile = launcherPidFile;
      const startEnv = {
        ...(profile.variables || {}),
        DPDECK_SERVICE: profile.service,
        DPDECK_ENV: profile.env,
        DPDECK_BRANCH: src.branch,
        DPDECK_COMMIT: src.commit,
        DPDECK_JAR: remoteFile,
        DPDECK_ARTIFACT: artifactName,
        DPDECK_REMOTE_DIR: remoteDir,
        DPDECK_PORT: profile.port || '',
      };
      // 日志来源：
      //   file   —— 跟踪应用自己的日志文件（应用自己写文件，如 logs/app.log）
      //   output —— 跟踪启动命令自己的输出（脚本 restart/log 那种，输出进 dpdeck-<服务>.out）
      const logSource = profile.log.source === 'output' ? 'output' : 'file';
      const logPath =
        logSource === 'output'
          ? bootLog
          : profile.log.path.startsWith('/')
            ? profile.log.path
            : path.posix.join(remoteDir, profile.log.path);

      if (logSource === 'output') {
        logStreamFile = bootLog;
        logStreamExpect = path.posix.basename(profile.script || '') || '';
        // 老位置顺手收一次：v0.9 之前是 logs/，中间短暂用过隐藏目录 .dpdeck/
        for (const dir of ['logs', '.dpdeck']) {
          const oldPid = path.posix.join(remoteDir, dir, `dpdeck-${svc}.launcher.pid`);
          const oldOut = path.posix.join(remoteDir, dir, `dpdeck-${svc}.out`);
          const stopped = await transport
            .stopLogStream(oldPid, { signal, expect: logStreamExpect })
            .catch(() => false);
          await transport.run(`rm -f ${shq(oldPid)} ${shq(oldOut)} 2>/dev/null || true`, { signal }).catch(() => {});
          if (stopped) log('start', 'info', `已收掉老位置 ${dir}/ 下遗留的日志流`);
        }
        // 上一个日志流还挂着的话先收掉：脚本的 log 模式是个常驻 tail，
        // 不收掉就每部署一次多一个写手（日志按份数重复），换服务还会串台。
        const stopped = await transport
          .stopLogStream(launcherPidFile, { signal, expect: logStreamExpect })
          .catch(() => false);
        if (stopped) log('start', 'info', `已关闭上一次的日志流（${path.posix.basename(launcherPidFile)}）`);
        await transport.run(
          `mkdir -p ${shq(path.posix.dirname(bootLog))} && : > ${shq(bootLog)} 2>/dev/null || true`,
          { signal }
        );
      } else {
        // 归档旧日志：否则 tail 会立刻读到上次的 "Started ..." 误判成功
        const rotated = await transport.rotateLog(logPath);
        if (rotated) log('start', 'info', `旧日志已归档 → ${path.posix.basename(rotated)}`);
      }

      log('start', 'info', `执行 ${command}（工作目录 ${workDir}）`);
      if (workDir !== remoteDir) log('start', 'info', `jar 目录 ${remoteDir} · 命令目录 ${workDir}`);
      const st = await transport.start(workDir, command, {
        env: startEnv,
        signal,
        bootLog,
        pidFile: launcherPidFile,
      });
      // 启动脚本若写了 logs/app.pid，优先用它（比 $! 更准）
      const pidFromFile = await transport.readPidFile(path.posix.join(remoteDir, 'logs', 'app.pid'));
      const pid = pidFromFile || st.pid;
      run.result.pid = pid;
      log('start', 'ok', pid ? `已拉起进程 pid=${pid}` : `启动命令已下发（未取到 pid）`);
      store.phaseDone(run, 'start', { detail: pid ? `pid ${pid}` : '已下发' });

      // ---------- 7. 日志看护：日志没问题就关闭日志流 ----------
      store.phaseStart(run, 'watch');
      log('watch', 'info', `${logSource === 'output' ? '跟踪命令输出' : '跟踪日志文件'} ${logPath} · 成功判定 /${profile.log.success}/ · 超时 ${profile.log.timeoutSec}s`);
      run.result.logPath = logPath;

      // 进程存活探测只能盯「应用自身」的 pid。
      // 通过 .sh 启动脚本拉起应用时，$! 拿到的是脚本 pid，脚本 restart 完就正常退出，
      // 拿它判活会在应用真正打印 Started 之前误判「进程已退出」。
      // 应用自己写了 logs/app.pid（pidFromFile）时以它为准；脚本型启动一律改由日志信号判定。
      const scriptLike = /\.(sh|bash)\b|\b(bash|sh)\s+-c\b/i.test(profile.startCommand || profile.script || '');
      const checkAlive = !!pid && (!!pidFromFile || !scriptLike);
      if (pid && !checkAlive) {
        log('start', 'info', '脚本型启动：launcher 退出属正常，改由日志信号判定启动结果（不做 pid 存活探测）');
      }

      const watch = await this.watchStartup({
        transport,
        run,
        logPath,
        profile,
        signal,
        pid: checkAlive ? pid : null,
        handle,
      });

      if (watch.status === 'success') {
        store.phaseDone(run, 'watch', { detail: '启动信号匹配，日志流已关闭' });
        const dur = Date.now() - new Date(run.startedAt).getTime();
        return store.finish(run, 'success', {
          summary: `${watch.matched || '命中启动标志'}，日志流已关闭，总耗时 ${fmtMs(dur)}`,
          matched: watch.matched,
          buildMs,
          logClosed: true,
        });
      }
      if (watch.status === 'timeout') {
        throw new Error(`启动超时：${profile.log.timeoutSec}s 内未出现成功标志（最后一行：${watch.lastLine || '无'}）`);
      }
      throw new Error(`启动失败：${watch.failure || watch.lastLine || '日志出现异常'}`);
    } catch (e) {
      const msg = e?.message || String(e);
      // 用户点了取消：状态、摘要、日志都不能再显示成「启动失败」
      const canceled = abort.signal.aborted;
      const phaseLabel = run.phases.find((p) => p.key === run.phase)?.label || '';
      const summary = canceled ? `已取消${phaseLabel ? `（${phaseLabel}阶段）` : ''}` : msg;
      store.log(run, run.phase, canceled ? 'warn' : 'error', `✖ ${summary}`);
      const status = canceled ? 'canceled' : /超时/.test(msg) ? 'timeout' : 'failed';
      const lastLines = run.log.slice(-25).map((l) => l.text);
      store.finish(run, status, { summary, tail: lastLines, pid: run.result.pid || null }, canceled ? null : msg);
    } finally {
      handle.tail?.stop?.();
      // 看护结束就把脚本那边的 tail 收掉，别让它一直挂着往 dpdeck-<服务>.out 里写
      if (logStreamPidFile) {
        // 先把脚本那边的 tail 收掉，再删 out 文件：否则删了它还在往（已删除的）inode 写
        await transport?.stopLogStream(logStreamPidFile, { expect: logStreamExpect }).catch(() => false);
        // pidfile 只服务于本次看护，收尾就删，别在远端攒一堆过期 pid
        await transport?.run(`rm -f ${shq(logStreamPidFile)} 2>/dev/null || true`).catch(() => {});
      }
      if (logStreamFile) {
        // 判定结果已经落到本次 run 的日志里了，远端这个 .out 不留，免得一天下来堆一地
        await transport?.run(`rm -f ${shq(logStreamFile)} 2>/dev/null || true`).catch(() => {});
      }
      this.active.delete(run.id);
      // 产物快照用完就删（不是原文件才删）
      if (builtArtifact && builtArtifact.file !== builtArtifact.source) {
        try {
          fs.rmSync(builtArtifact.file, { force: true });
        } catch {
          /* 删不掉留给系统清 tmp */
        }
      }
      // 发版结束就把 worktree 删掉，不做保留
      await this.cleanupWorktree(run, src);
    }
  }

  /**
   * 启动看护：tail 日志 → 命中成功标志则（可选）再观察 graceSec → 关闭日志流
   */
  async watchStartup({ transport, run, logPath, profile, signal, pid, handle }) {
    const store = this.store;
    const { success, failure, timeoutSec, graceSec, tailLines } = profile.log;
    let successRe = null;
    let failureRe = null;
    try {
      successRe = new RegExp(success, 'i');
    } catch {
      throw new Error(`log.success 正则非法: ${success}`);
    }
    try {
      failureRe = failure ? new RegExp(failure, 'i') : null;
    } catch {
      failureRe = null;
    }

    let resolveDone;
    const donePromise = new Promise((r) => (resolveDone = r));
    let settled = false;
    let state = 'watching'; // watching → grace → done
    let matchedText = null;
    let failureText = null;
    let lastLine = null;
    let graceTimer = null;

    const settle = (status) => {
      if (settled) return;
      settled = true;
      resolveDone(status);
    };

    const tail = transport.tail(logPath, {
      lines: tailLines,
      follow: true,
      onLine: (lvl, line) => {
        lastLine = line;
        store.log(run, 'watch', lvl === 'warn' ? 'warn' : 'log', line);
        if (state === 'done') return;
        if (failureRe && failureRe.test(line)) {
          failureText = line;
          state = 'done';
          settle('failed');
          return;
        }
        if (state === 'watching' && successRe.test(line)) {
          matchedText = line.trim();
          if (graceSec > 0) {
            state = 'grace';
            store.log(run, 'watch', 'info', `✓ 命中启动标志，继续观察 ${graceSec}s，确认不会起来又崩…`);
            graceTimer = setTimeout(() => {
              state = 'done';
              settle('success');
            }, graceSec * 1000);
          } else {
            state = 'done';
            settle('success');
          }
        }
      },
    });
    handle.tail = tail;

    const timeoutMs = Math.max(5, timeoutSec) * 1000;
    const timer = setTimeout(() => {
      if (state === 'grace') return; // 已启动，等观察期结束
      state = 'done';
      settle('timeout');
    }, timeoutMs);

    // 进程存活看护：匹配成功前进程就没了 → 提前判失败
    const aliveTimer = setInterval(async () => {
      if (settled || state !== 'watching' || !pid) return;
      try {
        const r = await transport.run(`kill -0 ${Number(pid)} 2>/dev/null && echo ALIVE || echo DEAD`);
        if (stripAnsi(r.stdout).includes('DEAD')) {
          state = 'done';
          settle('dead');
        }
      } catch {
        /* 忽略探测失败 */
      }
    }, 5000);

    const onAbort = () => {
      state = 'done';
      settle('canceled');
    };
    signal.addEventListener('abort', onAbort, { once: true });

    const status = await donePromise;
    clearTimeout(timer);
    clearInterval(aliveTimer);
    if (graceTimer) clearTimeout(graceTimer);
    signal.removeEventListener('abort', onAbort);

    // 关闭日志流 —— 需求里的「日志没问题就关闭日志流」
    tail.stop();
    handle.tail = null;

    if (status === 'success') {
      store.log(run, 'watch', 'ok', `✓ 日志流已关闭（命中启动标志，观察 ${graceSec}s 无异常）`);
      return { status: 'success', matched: matchedText };
    }
    if (status === 'dead') {
      // 进程已退出，抓一次完整日志尾部帮助排查
      const r = await transport.run(`tail -n 60 ${shq(logPath)} 2>/dev/null || true`);
      const text = stripAnsi(r.stdout);
      if (text) store.log(run, 'watch', 'error', text);
      return { status: 'failed', failure: `进程 pid=${pid} 已退出`, lastLine };
    }
    store.log(run, 'watch', 'warn', `日志流已关闭（${status}）`);
    return { status, failure: failureText, matched: matchedText, lastLine };
  }
}
