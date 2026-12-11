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
    if (this.stateDir) fs.mkdirSync(this.stateDir, { recursive: true });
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
  }

  persist(run) {
    if (!this.historyFile) return;
    try {
      const rec = {
        id: run.id,
        groupId: run.groupId,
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
