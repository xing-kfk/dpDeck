import fs from 'node:fs';
import path from 'node:path';
import { nowIso, shortId } from './util.js';

export const PHASES = [
  { key: 'resolve', label: '解析配置' },
  { key: 'source', label: '检出分支' },
  { key: 'build', label: '打包' },
  { key: 'artifact', label: '校验产物' },
  { key: 'upload', label: '上传' },
  { key: 'start', label: '启动' },
  { key: 'watch', label: '日志看护' },
  { key: 'done', label: '完成' },
];

export const TERMINAL = new Set(['success', 'failed', 'timeout', 'canceled', 'skipped']);

export class RunStore {
  constructor({ stateDir, maxRuns = 300, maxLogLines = 8000 } = {}) {
    this.maxRuns = maxRuns;
    this.maxLogLines = maxLogLines;
    this.runs = new Map();
    this.order = [];
    this.subs = new Map();
    this.stateDir = stateDir;
    this.historyFile = stateDir ? path.join(stateDir, 'history.jsonl') : null;
    this.archiveDir = stateDir ? path.join(stateDir, 'runs') : null;
    if (this.stateDir) fs.mkdirSync(this.stateDir, { recursive: true });
    this.sweepStaleArchives();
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
      for (const p of last) this.phaseDone(run, p.key, { status: status === 'success' ? 'done' : 'failed', detail: error?.slice?.(0, 200) });
      const donePhase = run.phases.find((p) => p.key === 'done');
      if (donePhase && donePhase.status === 'pending') {
        donePhase.status = status === 'success' ? 'done' : status === 'canceled' ? 'skipped' : 'failed';
        donePhase.finishedAt = run.finishedAt;
      }
    }
    this.emit(run.id, { type: 'run', run: this.public(run) });
    this.persist(run);
    this.refreshArchive(run);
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
      fs.appendFileSync(this.historyFile, `${JSON.stringify(rec)}\n`);
    } catch {
      /* 历史落盘失败不影响部署 */
    }
  }

  recentHistory(limit = 40) {
    if (!this.historyFile || !fs.existsSync(this.historyFile)) return [];
    try {
      const lines = fs.readFileSync(this.historyFile, 'utf8').trim().split('\n').filter(Boolean);
      return lines.slice(-limit).reverse().map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      }).filter(Boolean);
    } catch {
      return [];
    }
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
    const out = [];
    for (const f of fs.readdirSync(this.archiveDir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(this.archiveDir, f), 'utf8'));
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
