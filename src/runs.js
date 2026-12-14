import fs from 'node:fs';
import path from 'node:path';
import { nowIso, shortId } from './util.js';

const PHASES = [
  { key: 'resolve', label: '解析配置' },
  { key: 'source', label: '检出分支' },
  { key: 'build', label: '打包' },
  { key: 'artifact', label: '校验产物' },
  { key: 'upload', label: '上传' },
  { key: 'start', label: '启动' },
  { key: 'watch', label: '日志看护' },
  { key: 'done', label: '完成' },
];

export const TERMINAL = new Set(['success', 'failed', 'timeout', 'canceled', 'skipped', 'interrupted']);

/** 一条历史/存档的时间戳（毫秒）：优先结束时间，其次创建 / 更新时间；解析不出来返回 0 */
function timeOf(rec) {
  if (!rec || typeof rec !== 'object') return 0;
  for (const k of ['finishedAt', 'createdAt', 'updatedAt', 'archivedAt']) {
    const t = Date.parse(rec[k] || '');
    if (Number.isFinite(t)) return t;
  }
  return 0;
}

export class RunStore {
  constructor({ stateDir, maxRuns = 300, maxLogLines = 8000, retentionDays = 7 } = {}) {
    this.maxRuns = maxRuns;
    this.maxLogLines = maxLogLines;
    /** 历史保留天数：只留最近 N 天的记录与存档；<=0 表示不限制 */
    this.retentionDays = Number(retentionDays) > 0 ? Number(retentionDays) : 0;
    this.lastPruneAt = 0;
    this.runs = new Map();
    this.order = [];
    this.subs = new Map();
    this.stateDir = stateDir;
    this.historyFile = stateDir ? path.join(stateDir, 'history.jsonl') : null;
    this.archiveDir = stateDir ? path.join(stateDir, 'runs') : null;
    /** 在飞任务的流水账：提交就落盘，进程被强杀后重启能把它们标成「已中断」 */
    this.inflightFile = stateDir ? path.join(stateDir, 'inflight.json') : null;
    if (this.stateDir) fs.mkdirSync(this.stateDir, { recursive: true });
    this.sweepStaleArchives();
    // 上一次进程没来得及收尾的部署，先补成 interrupted，别让它们凭空消失
    this.recoveredCount = this.recoverInflight();
    // 启动时清一次；之后每次部署结束再清（内部 10 分钟节流）
    this.pruneHistory({ force: true });
  }

  /* ==================== 在飞任务流水账 ==================== */

  readInflight() {
    if (!this.inflightFile || !fs.existsSync(this.inflightFile)) return {};
    try {
      return JSON.parse(fs.readFileSync(this.inflightFile, 'utf8')) || {};
    } catch {
      return {};
    }
  }

  writeInflight(all) {
    if (!this.inflightFile) return;
    try {
      const keys = Object.keys(all);
      if (!keys.length) {
        if (fs.existsSync(this.inflightFile)) fs.unlinkSync(this.inflightFile);
        return;
      }
      const tmp = `${this.inflightFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(all, null, 2));
      fs.renameSync(tmp, this.inflightFile);
    } catch {
      /* 流水账写失败不影响部署 */
    }
  }

  /** 记录一条正在跑的部署（提交/换阶段时调用） */
  markInflight(run) {
    if (!this.inflightFile || TERMINAL.has(run.status)) return;
    const all = this.readInflight();
    all[run.id] = {
      id: run.id,
      groupId: run.groupId,
      service: run.service,
      env: run.env,
      branch: run.branch,
      mode: run.mode,
      status: run.status,
      phase: run.phase,
      targetId: run.result?.targetId || null,
      createdAt: run.createdAt,
      startedAt: run.startedAt,
      updatedAt: nowIso(),
    };
    this.writeInflight(all);
  }

  /** 正常收尾：从流水账里摘掉 */
  clearInflight(id) {
    const all = this.readInflight();
    if (!all[id]) return;
    delete all[id];
    this.writeInflight(all);
  }

  /**
   * 启动时调用：流水账里还在的任务 = 进程在上次被强杀/重启时丢掉的，
   * 补一条 interrupted 历史（含死在哪个阶段），这样「历史」里查得到。
   */
  recoverInflight() {
    const all = this.readInflight();
    const ids = Object.keys(all);
    if (!ids.length) return 0;
    let n = 0;
    for (const id of ids) {
      const rec = all[id] || {};
      const phase = rec.phase || 'resolve';
      const finishedAt = nowIso();
      const startedAt = rec.startedAt || rec.createdAt || finishedAt;
      try {
        this.appendHistory({
          id,
          groupId: rec.groupId || id,
          targetId: rec.targetId || null,
          service: rec.service || id,
          env: rec.env || null,
          branch: rec.branch || null,
          mode: rec.mode || 'deploy',
          status: 'interrupted',
          createdAt: rec.createdAt || startedAt,
          finishedAt,
          durationMs: Math.max(0, new Date(finishedAt) - new Date(startedAt)),
          summary: `进程中断：停在「${phase}」阶段，服务重启/被结束，本次部署没有跑完`,
          error: `部署进程中断（阶段 ${phase}）`,
        });
        n++;
      } catch {
        /* 单条失败不影响其它 */
      }
    }
    this.writeInflight({});
    return n;
  }

  /** 只写一条历史记录（不依赖内存中的 run） */
  appendHistory(rec) {
    if (!this.historyFile) return;
    fs.appendFileSync(this.historyFile, `${JSON.stringify(rec)}\n`);
  }

  create(meta) {
    const id = `${new Date().toISOString().slice(5, 19).replace(/[-:T]/g, '')}-${shortId(4)}`;
    const run = {
      id,
      groupId: meta.groupId || id,
      service: meta.service,
      label: meta.label || meta.service,
      env: meta.env,
      envLabel: meta.envLabel || meta.env,
      branch: meta.branch || 'auto',
      requestedBranch: meta.requestedBranch || null,
      mode: meta.mode || 'deploy',
      status: 'queued',
      phase: 'resolve',
      phases: PHASES.map((p) => ({ ...p, status: 'pending', startedAt: null, finishedAt: null, detail: null })),
      createdAt: nowIso(),
      startedAt: null,
      finishedAt: null,
      durationMs: null,
      log: [],
      result: {},
      error: null,
      note: meta.note || null,
    };
    this.runs.set(id, run);
    this.order.push(id);
    this.trim();
    this.markInflight(run);
    this.emit(id, { type: 'run', run: this.public(run) });
    return run;
  }

  trim() {
    while (this.order.length > this.maxRuns) {
      const id = this.order.shift();
      this.runs.delete(id);
      this.subs.delete(id);
    }
  }

  get(id) {
    return this.runs.get(id) || null;
  }

  list({ limit = 60, groupId } = {}) {
    let ids = [...this.order].reverse();
    if (groupId) ids = ids.filter((id) => this.runs.get(id)?.groupId === groupId);
    return ids.slice(0, limit).map((id) => this.public(this.runs.get(id)));
  }

  public(run) {
    if (!run) return null;
    const { log, ...rest } = run;
    return { ...rest, logCount: log.length };
  }

  phaseStart(run, key) {
    const p = run.phases.find((x) => x.key === key);
    if (!p) return;
    p.status = 'running';
    p.startedAt = nowIso();
    run.phase = key;
    if (!run.startedAt) run.startedAt = p.startedAt;
    if (run.status === 'queued') run.status = 'running';
    this.markInflight(run);
    this.emit(run.id, { type: 'phase', phase: p, status: run.status });
  }

  phaseDone(run, key, { status = 'done', detail = null } = {}) {
    const p = run.phases.find((x) => x.key === key);
    if (!p) return;
    p.status = status;
    p.finishedAt = nowIso();
    if (p.startedAt) p.durationMs = new Date(p.finishedAt) - new Date(p.startedAt);
    if (detail) p.detail = detail;
    this.emit(run.id, { type: 'phase', phase: p, status: run.status });
  }

  phaseSkip(run, key, detail) {
    const p = run.phases.find((x) => x.key === key);
    if (!p) return;
    p.status = 'skipped';
    p.detail = detail || '跳过';
    this.emit(run.id, { type: 'phase', phase: p });
  }

  /** 阶段进行中更新 detail（比如上传百分比），走已有的 phase 事件，前端不用改 */
  phaseProgress(run, key, detail) {
    const p = run.phases.find((x) => x.key === key);
    if (!p) return;
    p.detail = detail;
    this.emit(run.id, { type: 'phase', phase: p, status: run.status });
  }

  log(run, phase, level, text) {
    const lines = String(text ?? '').split('\n');
    for (const t of lines) {
      const entry = { t: nowIso(), phase, level, text: t };
      run.log.push(entry);
      if (run.log.length > this.maxLogLines) run.log.splice(0, run.log.length - this.maxLogLines);
      this.emit(run.id, { type: 'log', phase, level, text: t, ts: entry.t });
    }
  }

  finish(run, status, result = {}, error = null) {
    run.status = status;
    run.finishedAt = nowIso();
    if (run.startedAt) run.durationMs = new Date(run.finishedAt) - new Date(run.startedAt);
    run.result = { ...run.result, ...result };
    if (error) run.error = error;
    if (status !== 'running') {
      const last = run.phases.filter((p) => p.status === 'running');
      const phaseStatus = status === 'success' ? 'done' : status === 'canceled' || status === 'interrupted' ? 'skipped' : 'failed';
      for (const p of last) {
        this.phaseDone(run, p.key, {
          status: phaseStatus,
          detail: status === 'canceled' ? '已取消' : status === 'interrupted' ? '已中断' : error?.slice?.(0, 200),
        });
      }
      const donePhase = run.phases.find((p) => p.key === 'done');
      if (donePhase && donePhase.status === 'pending') {
        donePhase.status = status === 'success' ? 'done' : status === 'canceled' || status === 'interrupted' ? 'skipped' : 'failed';
        donePhase.finishedAt = run.finishedAt;
      }
    }
    this.emit(run.id, { type: 'run', run: this.public(run) });
    this.persist(run);
    this.clearInflight(run.id);
    this.refreshArchive(run);
    this.pruneHistory();
  }

  persist(run) {
    if (!this.historyFile) return;
    try {
      const rec = {
        id: run.id,
        groupId: run.groupId,
        // 部署关系 id：部署页的「上次结果」靠它把历史记录对回某一行
        targetId: run.result?.targetId || null,
        service: run.service,
        env: run.env,
        branch: run.branch,
        mode: run.mode,
        status: run.status,
        createdAt: run.createdAt,
        finishedAt: run.finishedAt,
        durationMs: run.durationMs,
        commit: run.result?.commit || null,
        artifact: run.result?.artifactName || null,
        pid: run.result?.pid || null,
        remoteDir: run.result?.remoteDir || null,
        summary: run.result?.summary || null,
        error: run.error || null,
      };
      this.appendHistory(rec);
    } catch {
      /* 历史落盘失败不影响部署 */
    }
  }

  recentHistory(limit = 40) {
    if (!this.historyFile || !fs.existsSync(this.historyFile)) return [];
    const cutoff = this.cutoffTime();
    try {
      const lines = fs.readFileSync(this.historyFile, 'utf8').trim().split('\n').filter(Boolean);
      return lines
        .slice(-limit)
        .reverse()
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        // 兜底过滤：清理没跑成功（比如文件只读）时，页面上也别显示过期记录
        .filter((rec) => rec && (!cutoff || timeOf(rec) >= cutoff));
    } catch {
      return [];
    }
  }

  /* ==================== 保留期清理 ==================== */

  /** 早于这个时间点的历史算过期；0 表示不启用保留期 */
  cutoffTime() {
    return this.retentionDays ? Date.now() - this.retentionDays * 86400_000 : 0;
  }

  /**
   * 清掉超过保留期的历史：history.jsonl 的摘要行 + runs/ 下的存档文件。
   *
   * - 只按时间判断，跑没跑完都一视同仁（jsonl 只在结束时写，出现非终态是异常脏数据）。
   *   仍在内存里跑的 run 对应的存档一律保留。
   * - 摘要行用「临时文件 + rename」重写，中途失败不会把原文件写坏。
   * - 默认 10 分钟节流，避免每次部署结束都扫一遍文件；启动时 force 一次。
   * @returns {{removed:number, removedArchives:number}}
   */
  pruneHistory({ force = false } = {}) {
    const cutoff = this.cutoffTime();
    if (!cutoff) return { removed: 0, removedArchives: 0 };
    const now = Date.now();
    if (!force && now - this.lastPruneAt < 10 * 60 * 1000) return { removed: 0, removedArchives: 0 };
    this.lastPruneAt = now;

    let removed = 0;
    let removedArchives = 0;

    // 1) 摘要行：重写剩下的
    if (this.historyFile && fs.existsSync(this.historyFile)) {
      try {
        const keep = [];
        for (const line of fs.readFileSync(this.historyFile, 'utf8').split('\n')) {
          if (!line.trim()) continue;
          let rec;
          try {
            rec = JSON.parse(line);
          } catch {
            continue; // 坏行（写入时被打断之类）直接丢弃
          }
          const t = timeOf(rec);
          // 时间解析不出来的保留，宁可多留也不误删
          if (!t || t >= cutoff) keep.push(line);
          else removed++;
        }
        if (removed) {
          const tmp = `${this.historyFile}.tmp`;
          fs.writeFileSync(tmp, keep.length ? `${keep.join('\n')}\n` : '');
          fs.renameSync(tmp, this.historyFile);
        }
      } catch {
        /* 清理失败不影响部署，下次再试 */
      }
    }

    // 2) 存档文件
    if (this.archiveDir && fs.existsSync(this.archiveDir)) {
      for (const f of fs.readdirSync(this.archiveDir)) {
        if (!f.endsWith('.json')) continue;
        const id = f.slice(0, -5);
        if (this.runs.has(id)) continue; // 还在跑的不动
        const file = path.join(this.archiveDir, f);
        let t = 0;
        try {
          t = timeOf(JSON.parse(fs.readFileSync(file, 'utf8')));
        } catch {
          /* 坏文件按 mtime 判断 */
        }
        if (!t) {
          try {
            t = fs.statSync(file).mtimeMs;
          } catch {
            t = 0;
          }
        }
        if (!t || t >= cutoff) continue;
        try {
          fs.rmSync(file, { force: true });
          removedArchives++;
        } catch {
          /* 删不掉就留着 */
        }
      }
    }

    return { removed, removedArchives };
  }

  /* ==================== 关闭后的存档 ==================== */

  archiveFile(id) {
    if (!this.archiveDir || !/^[A-Za-z0-9_-]+$/.test(String(id || ''))) return null;
    return path.join(this.archiveDir, `${id}.json`);
  }

  /**
   * 用户在页面上「关闭」某条进度时调用：把这次部署的现场落盘，之后在历史页可以查看。
   * 注意：这只是**关闭那一刻的快照**，部署本身还在后台跑；
   * 跑完后由 refreshArchive() 把最终结果写回去，否则历史页会永远停在「进行中」。
   * @returns {object|null} 存档记录（不含 log）
   */
  archive(run) {
    if (!this.archiveDir || !run) return null;
    fs.mkdirSync(this.archiveDir, { recursive: true });
    const done = run.status === 'success';
    const rec = {
      id: run.id,
      groupId: run.groupId,
      service: run.service,
      label: run.label,
      env: run.env,
      envLabel: run.envLabel,
      branch: run.branch,
      mode: run.mode,
      status: run.status,
      phase: run.phase,
      createdAt: run.createdAt,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      durationMs: run.durationMs,
      phases: run.phases,
      result: run.result,
      error: run.error,
      archivedAt: nowIso(),
      hasDetail: !done,
      logCount: done ? 0 : run.log.length,
      log: done ? [] : run.log.slice(-3000),
    };
    try {
      fs.writeFileSync(this.archiveFile(run.id), JSON.stringify(rec));
    } catch {
      return null;
    }
    const { log, ...rest } = rec;
    return rest;
  }

  /**
   * 部署结束时调用：如果这条 run 被「关闭」过（已有存档），把最终状态写回存档。
   * 没被关掉的不建档 —— 历史页只要一条摘要。
   * 成功的只留摘要（hasDetail=false、不存日志）；其余保留完整现场。
   */
  refreshArchive(run) {
    const file = this.archiveFile(run?.id);
    if (!file || !fs.existsSync(file)) return;
    let prev;
    try {
      prev = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return; // 坏文件别覆盖
    }
    const done = run.status === 'success';
    const rec = {
      ...prev,
      status: run.status,
      phase: run.phase,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      durationMs: run.durationMs,
      phases: run.phases,
      result: run.result,
      error: run.error,
      updatedAt: nowIso(),
      hasDetail: !done,
      logCount: done ? 0 : run.log.length,
      log: done ? [] : run.log.slice(-3000),
    };
    try {
      fs.writeFileSync(file, JSON.stringify(rec));
    } catch {
      /* 存档刷新失败不影响部署 */
    }
  }

  /**
   * 启动时扫一遍存档：还停在「进行中 / 排队」的，是上一个进程留下的。
   * 那个进程没了，部署不可能再继续 —— 标成中断，别在历史页永远显示「进行中」。
   */
  sweepStaleArchives() {
    if (!this.archiveDir || !fs.existsSync(this.archiveDir)) return;
    const finalById = this.readFinalHistory();
    for (const f of fs.readdirSync(this.archiveDir)) {
      if (!f.endsWith('.json')) continue;
      const file = path.join(this.archiveDir, f);
      try {
        const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (TERMINAL.has(rec.status) || this.runs.has(rec.id)) continue;
        const fin = finalById.get(rec.id);
        if (fin) {
          // 上个进程其实跑完了，只是没来得及把结果回写存档 —— 用落盘历史补上
          const done = fin.status === 'success';
          rec.status = fin.status;
          rec.finishedAt = fin.finishedAt || rec.finishedAt;
          rec.durationMs = fin.durationMs ?? rec.durationMs;
          rec.result = {
            ...(rec.result || {}),
            summary: fin.summary || rec.result?.summary || null,
            commit: fin.commit || rec.result?.commit || null,
            artifactName: fin.artifact || rec.result?.artifactName || null,
            pid: fin.pid || rec.result?.pid || null,
            remoteDir: fin.remoteDir || rec.result?.remoteDir || null,
          };
          rec.error = fin.error || null;
          rec.updatedAt = nowIso();
          rec.hasDetail = !done;
          rec.logCount = done ? 0 : rec.logCount;
          rec.log = done ? [] : rec.log;
        } else {
          // 没有任何结束记录：那个进程没了，部署不可能再继续
          rec.status = 'failed';
          rec.error = rec.error || '部署已中断：服务重启，未继续执行';
          rec.result = { ...(rec.result || {}), summary: rec.error };
          rec.finishedAt = rec.finishedAt || rec.archivedAt || nowIso();
          rec.interrupted = true;
          rec.updatedAt = nowIso();
          rec.hasDetail = true;
        }
        fs.writeFileSync(file, JSON.stringify(rec));
      } catch {
        /* 坏文件跳过 */
      }
    }
  }

  /** 落盘历史里每个 run 的最终记录（id → 最后一条） */
  readFinalHistory() {
    const map = new Map();
    if (!this.historyFile || !fs.existsSync(this.historyFile)) return map;
    try {
      for (const l of fs.readFileSync(this.historyFile, 'utf8').split('\n')) {
        if (!l.trim()) continue;
        try {
          const rec = JSON.parse(l);
          if (rec?.id && TERMINAL.has(rec.status)) map.set(rec.id, rec);
        } catch {
          /* 坏行跳过 */
        }
      }
    } catch {
      /* 读不到就当没有 */
    }
    return map;
  }

  /** 存档列表（不含日志），按创建时间倒序；仍在跑的用内存里的实时状态盖一层 */
  listArchived(limit = 80) {
    if (!this.archiveDir || !fs.existsSync(this.archiveDir)) return [];
    const cutoff = this.cutoffTime();
    const out = [];
    for (const f of fs.readdirSync(this.archiveDir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(this.archiveDir, f), 'utf8'));
        const t = timeOf(rec);
        if (cutoff && t && t < cutoff) continue; // 过期存档（清理没跑成功时的兜底）
        const { log, ...rest } = rec;
        out.push(this.overlayLive(rest));
      } catch {
        /* 坏文件跳过 */
      }
    }
    out.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return out.slice(0, limit);
  }

  /** 存档详情（含日志）；部署还在跑就直接给内存里的实时现场，而不是关闭时的快照 */
  getArchived(id) {
    const file = this.archiveFile(id);
    if (!file || !fs.existsSync(file)) return null;
    let rec;
    try {
      rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return null;
    }
    const live = this.runs.get(id);
    if (live && !TERMINAL.has(live.status)) {
      return {
        ...rec,
        status: live.status,
        phase: live.phase,
        startedAt: live.startedAt,
        phases: live.phases,
        result: live.result,
        error: live.error,
        live: true,
        logCount: live.log.length,
        log: live.log.slice(-3000),
      };
    }
    return rec;
  }

  /** 存档是快照：部署还在内存里跑时用实时状态覆盖，免得历史页显示过期状态 */
  overlayLive(rec) {
    const live = this.runs.get(rec.id);
    if (!live) return rec;
    const ended = TERMINAL.has(live.status);
    return {
      ...rec,
      status: live.status,
      phase: live.phase,
      startedAt: live.startedAt,
      finishedAt: live.finishedAt,
      durationMs: live.durationMs,
      result: live.result,
      error: live.error,
      live: !ended,
      hasDetail: ended ? live.status !== 'success' : rec.hasDetail,
      logCount: ended && live.status === 'success' ? 0 : live.log.length,
    };
  }

  subscribe(id, fn) {
    if (!this.subs.has(id)) this.subs.set(id, new Set());
    this.subs.get(id).add(fn);
    return () => this.subs.get(id)?.delete(fn);
  }

  emit(id, event) {
    const set = this.subs.get(id);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(event);
      } catch {
        /* ignore */
      }
    }
  }
}
