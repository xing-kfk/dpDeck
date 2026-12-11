/* 部署页：部署关系列表 + 批量部署 + 实时日志 */
import {
  $,
  $$,
  api,
  esc,
  toast,
  shortPath,
  fmtMs,
  stamp,
  STATUS_TEXT,
  STATUS_CLASS,
  TERMINAL,
  isCollapsed,
  toggleCollapsed,
  setCollapsedBulk,
} from './core.js';
import { S, targets, serverById, moduleById, envList } from './state.js';

const branchCache = new Map(); // moduleId -> {branches, current}
let refreshTimer = null;

/** 这么久的 run 才值得恢复到页面上（跟历史保留期无关，纯页面显示窗口） */
const RESTORE_WINDOW_MS = 30 * 60 * 1000;
/** 发包详情结束后的自动关闭时间：成功留 10s，失败留 1min */
const SUCCESS_CLOSE_MS = 10 * 1000;
const FAIL_CLOSE_MS = 60 * 1000;

/* ==================== 列表 ==================== */
export function renderDeployPage() {
  renderFilters();
  renderTargetRows();
  renderActionBar();
}

function renderFilters() {
  const box = $('#envFilter');
  const envs = envList();
  const total = targets().length;
  if (!total) {
    box.innerHTML = '';
    return;
  }
  const items = [{ name: 'ALL', count: total }, ...envs];
  box.innerHTML = items
    .map(
      (e) =>
        `<button class="filter-chip ${S.envFilter === e.name ? 'active' : ''}" data-env="${esc(e.name)}">${
          e.name === 'ALL' ? '全部' : esc(e.name)
        }<span class="n">${e.count}</span></button>`
    )
    .join('');
  box.onclick = (e) => {
    const chip = e.target.closest('.filter-chip');
    if (!chip) return;
    S.envFilter = chip.dataset.env;
    renderDeployPage();
  };
}

function visibleTargets() {
  const list = targets();
  return S.envFilter === 'ALL' ? list : list.filter((t) => (t.env || '未分组') === S.envFilter);
}

function lastRunOfTarget(id) {
  let best = null;
  for (const r of S.runs.values()) {
    if (r.result?.targetId !== id) continue;
    if (!best || new Date(r.createdAt) > new Date(best.createdAt)) best = r;
  }
  if (best) return best;
  for (const h of S.history) {
    if (h.targetId === id) return h;
  }
  return null;
}

function renderTargetRows() {
  const box = $('#targetList');
  const list = visibleTargets();
  if (!targets().length) {
    box.innerHTML = `<div class="panel"><div class="cta-empty">
      <p>还没有部署关系</p>
      <span>先到「服务器」登记机器、到「模块」登记代码路径，然后在「部署关系」把他们挂起来。挂好之后这里就能一键部署。</span>
      <div class="steps"><span class="step">服务器 → 新增</span><span class="step">模块 → 扫描导入</span><span class="step">部署关系 → 批量添加</span></div>
    </div></div>`;
    return;
  }

  // 按服务器分组，因为「这台机器上有哪些模块」是最常用的视角
  const groups = new Map();
  for (const t of list) {
    const key = t.serverId || 'unknown';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }

  box.innerHTML = [...groups.entries()]
    .map(([serverId, rows]) => {
      const srv = serverById(serverId);
      const key = `deploy:${serverId}`;
      return `<div class="group ${isCollapsed(key) ? 'collapsed' : ''}" data-group-key="${esc(key)}">
        <div class="group-head" data-group-toggle="${esc(key)}" title="点击折叠 / 展开">
          <span class="caret">▾</span>
          <span class="group-name">${esc(srv?.label || srv?.name || '服务器已删除')}
            ${srv ? `<span class="badge ${srv.transport === 'local' ? 'warn' : ''}">${esc(srv.transport)}</span>` : ''}
          </span>
          <span class="group-host">${srv ? `${esc(srv.user)}@${esc(srv.host)}` : ''}</span>
          <span class="group-host" title="${esc(srv?.baseDirResolved || srv?.baseDir || '')}">${esc(
            shortPath(srv?.baseDirResolved || srv?.baseDir || '')
          )}</span>
          <span class="group-count">${rows.length} 个模块</span>
        </div>
        <div class="group-body">${rows.map((t) => rowHtml(t)).join('')}</div>
      </div>`;
    })
    .join('');

  box.onclick = onRowClick;
  box.onchange = onRowChange;
  $$('.branch-select', box).forEach((sel) => fillBranches(sel, sel.dataset.module));

  const foldBtn = $('#btnFoldDeploy');
  if (foldBtn) {
    const keys = [...groups.keys()].map((id) => `deploy:${id}`);
    foldBtn.textContent = keys.length && keys.every((k) => isCollapsed(k)) ? '全部展开' : '全部折叠';
  }
}

function rowHtml(t) {
  const mod = moduleById(t.moduleId);
  const last = lastRunOfTarget(t.id);
  const pill = last
    ? `<span class="pill ${STATUS_CLASS[last.status] || 'idle'}">${STATUS_TEXT[last.status] || last.status}</span>`
    : '<span class="pill idle">未部署</span>';
  const cached = branchCache.get(t.moduleId);
  const cur = t.branch || 'auto';
  const opts = [{ name: 'auto', label: 'auto（当前分支）' }, ...(cached?.branches || []).map((b) => ({ name: b.name, label: b.name }))];
  const has = opts.some((o) => o.name === cur);
  if (!has) opts.push({ name: cur, label: cur });

  return `<div class="trow ${S.selected.has(t.id) ? 'selected' : ''} ${t.error ? 'disabled' : ''}" data-id="${t.id}">
    <input class="svc-check" type="checkbox" ${S.selected.has(t.id) ? 'checked' : ''} ${t.error ? 'disabled' : ''} />
    <div>
      <div class="t-name"><span>${esc(t.moduleName)}</span>${t.error ? '<span class="badge err">配置异常</span>' : ''}</div>
      <div class="t-sub">${esc(t.env || '未分组')} · ${t.port ? `:${esc(t.port)}` : '无端口'} · ${esc(mod?.build?.tool || '')}</div>
    </div>
    <div>
      <div class="t-name"><span>${esc(t.serverName)}</span></div>
      <div class="t-sub">${esc(t.serverHost || '')}</div>
    </div>
    <div>
      <select class="branch-select" data-module="${t.moduleId}" data-id="${t.id}" title="切换分支（立即保存到部署关系）">
        ${opts.map((o) => `<option value="${esc(o.name)}" ${o.name === cur ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}
      </select>
    </div>
    <div class="t-dir" title="cd ${esc(t.workDirResolved || '')} && ${esc(t.startCommand || '')}">${esc(
      shortPath(t.remoteDirResolved)
    )}</div>
    <div>${pill}</div>
    <div class="t-actions">
      <button class="mini" data-act="deploy" title="只部署这一条">部署</button>
      <button class="mini" data-act="edit" title="编辑部署关系">编辑</button>
    </div>
  </div>`;
}

async function fillBranches(sel, moduleId) {
  if (!moduleId || branchCache.has(moduleId)) return;
  try {
    const r = await api(`/api/modules/${moduleId}/branches`);
    if (r.error) return;
    branchCache.set(moduleId, r);
    const cur = sel.value;
    const opts = [{ name: 'auto', label: 'auto（当前分支）' }, ...(r.branches || []).map((b) => ({ name: b.name, label: b.name }))];
    if (!opts.some((o) => o.name === cur)) opts.push({ name: cur, label: cur });
    sel.innerHTML = opts
      .map((o) => `<option value="${esc(o.name)}" ${o.name === cur ? 'selected' : ''}>${esc(o.label)}</option>`)
      .join('');
  } catch {
    /* 静默：读不到分支就保持文本框 */
  }
}

function onRowClick(e) {
  // 分组头：折叠 / 展开
  const head = e.target.closest('.group-head[data-group-toggle]');
  if (head) {
    const key = head.dataset.groupToggle;
    const nowCollapsed = toggleCollapsed(key);
    head.closest('.group')?.classList.toggle('collapsed', nowCollapsed);
    return;
  }

  const row = e.target.closest('.trow');
  if (!row) return;
  const id = row.dataset.id;
  const act = e.target.closest('[data-act]')?.dataset.act;

  if (act === 'deploy') {
    deployTargets([id]);
    return;
  }
  if (act === 'edit') {
    document.dispatchEvent(new CustomEvent('dpdeck:edit-target', { detail: id }));
    return;
  }
  // 点其它地方 = 切换勾选
  if (S.selected.has(id)) S.selected.delete(id);
  else S.selected.add(id);
  row.classList.toggle('selected', S.selected.has(id));
  const cb = $('.svc-check', row);
  if (cb) cb.checked = S.selected.has(id);
  renderActionBar();
}

async function onRowChange(e) {
  const sel = e.target.closest('.branch-select');
  if (!sel) return;
  const id = sel.dataset.id;
  const branch = sel.value;
  try {
    await api(`/api/targets/${id}`, { method: 'PUT', body: { branch: branch === 'auto' ? '' : branch } });
    const t = targets().find((x) => x.id === id);
    if (t) t.branch = branch === 'auto' ? '' : branch;
    toast(`分支已改为 ${branch}`, 'ok');
  } catch (err) {
    toast(`保存分支失败：${err.message}`, 'err');
  }
}

function renderActionBar() {
  const n = S.selected.size;
  const srv = new Set([...S.selected].map((id) => targets().find((t) => t.id === id)?.serverName).filter(Boolean));
  $('#abCount').textContent = n ? `已选 ${n} 条 · ${[...srv].join(', ')}` : '已选 0 条';
  $('#btnDeploy').disabled = !n;
}

/* ==================== 部署 ==================== */
export async function deployTargets(ids) {
  const list = ids && ids.length ? ids : [...S.selected];
  if (!list.length) return toast('先勾选部署关系', 'err');
  const btn = $('#btnDeploy');
  btn.disabled = true;
  try {
    const res = await api('/api/deploy', {
      method: 'POST',
      body: {
        targets: list,
        mode: $('#modeSelect').value,
        concurrency: Number($('#concSelect').value),
      },
    });
    startBatch(res.runIds, res.runs);
    if (S.selected.size) {
      S.selected.clear();
      renderDeployPage();
    }
  } catch (e) {
    toast(`部署请求失败：${e.message}`, 'err');
  } finally {
    btn.disabled = false;
  }
}

export function startBatch(runIds, runs) {
  S.batch = { runIds, startedAt: Date.now(), total: runIds.length, finished: false };
  const box = $('#runs');
  $('#batchSummary').hidden = true;
  for (const r of runs || []) S.runs.set(r.id, r);
  for (const id of runIds) {
    const run = S.runs.get(id) || { id, service: id, label: id, status: 'queued', phases: [] };
    const { root } = createRunCard(run);
    box.prepend(root);
    connectStream(id);
  }
  // 一次发太多条时，自动把进度收起，别把页面撑满
  if (runIds.length > 3) {
    runsDockOpen = false;
    toast(`已把 ${runIds.length} 条部署进度收起，点操作条上的「展开进度」查看`);
  } else {
    runsDockOpen = true;
  }
  updateRunsDock();
  box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

/**
 * 把还没上过页面的 run 接成进度卡片（带 SSE 实时日志）。
 * - 首次进入页面：只接「还在跑」的（onlyRunning），已完成的不再翻出来 —— 那是「历史」页的事
 * - 轮询器也用它：AI / MCP / 另一个标签页发起的部署，这里能自动「长」出卡片（since = 打开页面的时刻，
 *   只收之后新建的 run，不会把开页前那半小时的旧卡又铺一遍）
 * 返回本轮新增的 run 列表（已存在的、被手动关掉的都跳过）。
 */
export function restoreRuns(runs, { limit = 8, onlyRunning = false, since = 0 } = {}) {
  // 首屏只看「还在跑」，跑多久都该接上；轮询/恢复历史才受 30 分钟窗口限制
  const cutoff = onlyRunning ? 0 : Date.now() - RESTORE_WINDOW_MS;
  const recent = (runs || [])
    .filter((r) => r && r.id && !S.cardMap.has(r.id) && !S.dismissed.has(r.id))
    .filter((r) => {
      const t = new Date(r.createdAt || r.startedAt || 0).getTime();
      if (!(t > cutoff)) return false;
      if (since && !(t > since)) return false;
      return onlyRunning ? !TERMINAL.has(r.status) : true;
    })
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt || a.startedAt))
    .slice(-limit);
  const box = $('#runs');
  if (!recent.length || !box) return [];
  for (const r of recent) {
    S.runs.set(r.id, r);
    const { root } = createRunCard(r);
    box.appendChild(root);
    connectStream(r.id);
  }
  updateRunsDock();
  return recent;
}

/* ==================== 外部发起的部署：轮询接入 ==================== */
let watchTimer = null;
let watchBusy = false;

/**
 * 页面自己发起的部署会走 startBatch 立刻出卡片，但 AI / MCP / 别的标签页
 * 直接打 /api/deploy 时，这条 run 页面完全不知道 —— 这里每 5s 轻量拉一次
 * /api/runs，发现新面孔就用 restoreRuns 接进来（SSE 负责后续实时日志）。
 */
export function startRunWatcher(intervalMs = 5000) {
  if (watchTimer) return watchTimer;
  // 以「页面打开的时刻」为界：只接这时候之后新建的 run，开页前的旧卡不再翻出来
  const since = Date.now();
  const tick = async () => {
    if (document.hidden || watchBusy) return; // 后台标签页不打扰服务
    watchBusy = true;
    try {
      const { runs } = await api('/api/runs?limit=20');
      const added = restoreRuns(runs, { since });
      if (added.length) {
        const who = added.map((r) => `${r.label || r.service} @ ${r.envLabel || r.env || '-'}`).join('、');
        toast(`发现 ${added.length} 条外部发起的部署，已接入实时日志：${who}`, 'ok');
        // 让「上次结果」那列也跟上
        renderTargetRows();
      }
    } catch {
      /* 服务抖动/重启期间失败就算了，下一轮自然补上 */
    } finally {
      watchBusy = false;
    }
  };
  watchTimer = setInterval(tick, intervalMs);
  // 切回前台立刻补一次，别等下一个 5s
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) tick();
  });
  return watchTimer;
}

export function stopRunWatcher() {
  if (watchTimer) clearInterval(watchTimer);
  watchTimer = null;
}

function createRunCard(run) {
  const root = document.createElement('div');
  root.className = 'run-card';
  root.dataset.id = run.id;
  const phaseCount = run.phases?.length || 8;
  root.innerHTML = `
    <div class="rc-head" title="点击收起 / 展开这条进度">
      <span class="rc-caret">▾</span>
      <span class="pill run rc-status">进行中</span>
      <span class="rc-name">${esc(run.label || run.service)}</span>
      <span class="muted mono" style="font-size:10.5px">${esc(run.service)}</span>
      <span class="rc-branch">${esc(run.branch || 'auto')}</span>
      <span class="rc-id">${esc(run.id)}</span>
      <div class="rc-spacer"></div>
      <span class="rc-dur">0.0s</span>
      <button class="mini btn-close" title="关闭这条进度（部署照常跑完，可在「历史」页查看详情）">关闭</button>
    </div>
    <div class="rc-phases">${Array.from({ length: phaseCount }, () => '<i class="ph pending"></i>').join('')}</div>
    <div class="ph-labels">${(run.phases || []).map((p) => `<span>${esc(p.label)}</span>`).join('')}</div>
    <div class="rc-result"></div>
    <div class="log-wrap">
      <div class="log-bar">
        <span class="lb-title">console</span>
        <label class="toggle"><input type="checkbox" class="cb-follow" checked />自动滚动</label>
        <label class="toggle"><input type="checkbox" class="cb-errors" />只看异常</label>
        <div class="lb-spacer"></div>
        <span class="lb-phase"></span>
        <button class="mini btn-cancel">取消</button>
      </div>
      <div class="log"><div class="log-empty">等待日志…</div></div>
    </div>`;

  const refs = {
    root,
    status: $('.rc-status', root),
    dur: $('.rc-dur', root),
    branch: $('.rc-branch', root),
    bars: $$('.ph', root),
    labels: $$('.ph-labels span', root),
    result: $('.rc-result', root),
    log: $('.log', root),
    follow: $('.cb-follow', root),
    errors: $('.cb-errors', root),
    phase: $('.lb-phase', root),
    cancel: $('.btn-cancel', root),
    head: $('.rc-head', root),
    caret: $('.rc-caret', root),
    close: $('.btn-close', root),
    lines: 0,
    snapshotDone: false,
    folded: false,
  };
  refs.errors.onchange = () => refs.log.classList.toggle('filter-err', refs.errors.checked);
  refs.cancel.onclick = () => cancelRun(run.id);
  // 点卡片头部任意位置即可收起 / 展开；头部里只剩「关闭」一个按钮
  refs.head.onclick = (e) => {
    if (e.target.closest('button')) return;
    refs.folded = !refs.folded;
    refs.root.classList.toggle('folded', refs.folded);
    refs.caret.textContent = refs.folded ? '▸' : '▾';
  };
  refs.close.onclick = (e) => {
    e.stopPropagation();
    closeRun(run.id);
  };

  const card = { run, refs };
  S.cardMap.set(run.id, card);
  applyRun(card);
  return { root, refs };
}

function applyRun(c) {
  const { run, refs } = c;
  S.runs.set(run.id, run); // 让列表里的「上次结果」用最新状态
  const st = run.status;
  refs.status.className = `pill ${STATUS_CLASS[st] || 'idle'} rc-status`;
  refs.status.textContent = STATUS_TEXT[st] || st;
  refs.root.classList.toggle('ok', st === 'success');
  refs.root.classList.toggle('err', st === 'failed' || st === 'timeout');
  refs.branch.textContent = run.branch || 'auto';

  for (const [i, p] of (run.phases || []).entries()) {
    if (refs.bars[i]) refs.bars[i].className = `ph ${p.status || 'pending'}`;
    if (refs.labels[i]) {
      refs.labels[i].className = p.status === 'running' ? 'active' : p.status === 'done' ? 'done' : p.status === 'failed' ? 'failed' : '';
      refs.labels[i].title = `${p.label}${p.detail ? ` · ${p.detail}` : ''}`;
    }
  }
  const running = (run.phases || []).find((p) => p.status === 'running');
  refs.phase.textContent = running ? (running.detail ? `${running.label} · ${running.detail}` : running.label) : '';

  if (run.durationMs != null) refs.dur.textContent = fmtMs(run.durationMs);
  else refs.dur.textContent = fmtMs(Date.now() - (new Date(run.startedAt || run.createdAt).getTime() || Date.now()));

  if (st === 'success') {
    const r = run.result || {};
    refs.result.innerHTML = `
      <span class="pill ok">启动正常</span>
      <span>${esc(r.summary || '')}</span>
      ${r.remoteFile ? `<span class="path">${esc(r.remoteFile)}</span>` : ''}
      ${r.pid ? `<span class="path">pid ${esc(r.pid)}</span>` : ''}`;
    refs.cancel.disabled = true;
    refs.cancel.textContent = '已完成';
  } else if (TERMINAL.has(st)) {
    refs.result.innerHTML = `
      <span class="pill ${STATUS_CLASS[st]}">${STATUS_TEXT[st]}</span>
      <span>${esc(run.error || run.result?.summary || '')}</span>
      ${run.result?.pid ? `<span class="path">pid ${esc(run.result.pid)}</span>` : ''}`;
    refs.cancel.disabled = true;
    refs.cancel.textContent = '已结束';
  } else {
    refs.result.innerHTML = `<span class="muted">${esc((run.phases || []).find((p) => p.status === 'running')?.detail || '正在执行…')}</span>`;
  }

  if (TERMINAL.has(st)) {
    // 行内的「上次结果」徽标跟着刷新
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => renderTargetRows(), 400);
    const es = S.streams.get(run.id);
    if (es) {
      setTimeout(() => {
        es.close();
        S.streams.delete(run.id);
      }, 1200);
    }
    // 发包详情自动收起：成功 10s、失败（含超时/取消）1min，给用户看一眼结果的时间
    if (!c.autoCloseTimer) {
      const delay = st === 'success' ? SUCCESS_CLOSE_MS : FAIL_CLOSE_MS;
      c.autoCloseTimer = setTimeout(() => closeRun(run.id, { auto: true }), delay);
    }
    maybeFinishBatch();
  }
}

export function tickDurations() {
  for (const { run, refs } of S.cardMap.values()) {
    if (run.status === 'running' || run.status === 'queued') {
      const t0 = new Date(run.startedAt || run.createdAt).getTime();
      refs.dur.textContent = fmtMs(Date.now() - t0);
    }
  }
  updateRunsDock();
}

/* ==================== 进度收纳（收进操作条） ==================== */
let runsDockOpen = true;
let dockText = '';

function updateRunsDock() {
  const btn = $('#btnRunsToggle');
  if (!btn) return;
  const cards = [...S.cardMap.values()];
  if (!cards.length) {
    btn.hidden = true;
    $('#view-deploy')?.classList.remove('runs-folded');
    return;
  }
  btn.hidden = false;
  const running = cards.filter((c) => !TERMINAL.has(c.run.status)).length;
  const done = cards.length - running;
  const text = running ? `${running} 进行中 · ${done} 已结束` : `${done} 已结束`;
  if (text !== dockText) {
    dockText = text;
    $('#runsCount').textContent = text;
  }
  btn.classList.toggle('on', runsDockOpen);
  $('#runsToggleLabel').textContent = runsDockOpen ? '收起进度' : '展开进度';
  $('#view-deploy')?.classList.toggle('runs-folded', !runsDockOpen);
}

function appendLog(c, entries) {
  const { refs } = c;
  const emptyEl = $('.log-empty', refs.log);
  if (emptyEl) emptyEl.remove();
  const atBottom = refs.log.scrollHeight - refs.log.scrollTop - refs.log.clientHeight < 40;
  const frag = document.createDocumentFragment();
  for (const e of entries) {
    const ln = document.createElement('div');
    ln.className = `ln lv-${e.level || 'out'}`;
    const t = document.createElement('span');
    t.className = 't';
    t.textContent = stamp(e.t || e.ts);
    const tx = document.createElement('span');
    tx.className = 'tx';
    tx.textContent = e.text;
    ln.append(t, tx);
    frag.appendChild(ln);
    refs.lines++;
  }
  refs.log.appendChild(frag);
  while (refs.log.children.length > 2500) refs.log.firstElementChild.remove();
  if (refs.follow.checked && (atBottom || refs.lines < 40)) refs.log.scrollTop = refs.log.scrollHeight;
}

function connectStream(runId) {
  if (S.streams.has(runId)) return;
  const es = new EventSource(`/api/runs/${runId}/stream`);
  S.streams.set(runId, es);

  es.addEventListener('snapshot', (ev) => {
    const d = JSON.parse(ev.data);
    const c = S.cardMap.get(runId);
    if (!c) return;
    c.run = { ...c.run, ...d.run };
    applyRun(c);
    if (!c.refs.snapshotDone && d.log?.length) {
      c.refs.snapshotDone = true;
      appendLog(c, d.log);
    }
  });
  es.addEventListener('log', (ev) => {
    const d = JSON.parse(ev.data);
    const c = S.cardMap.get(runId);
    if (c) appendLog(c, [d]);
  });
  es.addEventListener('phase', (ev) => {
    const d = JSON.parse(ev.data);
    const c = S.cardMap.get(runId);
    if (!c) return;
    const idx = c.run.phases.findIndex((p) => p.key === d.phase.key);
    if (idx >= 0) c.run.phases[idx] = d.phase;
    applyRun(c);
  });
  es.addEventListener('run', (ev) => {
    const d = JSON.parse(ev.data);
    const c = S.cardMap.get(runId);
    if (!c) return;
    c.run = { ...c.run, ...d.run };
    applyRun(c);
  });
  es.onerror = () => {
    const c = S.cardMap.get(runId);
    if (c && !TERMINAL.has(c.run.status)) {
      setTimeout(() => {
        if (!TERMINAL.has(c.run.status)) {
          es.close();
          S.streams.delete(runId);
          connectStream(runId);
        }
      }, 2000);
    } else {
      es.close();
      S.streams.delete(runId);
    }
  };
}

async function cancelRun(runId) {
  try {
    await api(`/api/runs/${runId}/cancel`, { method: 'POST' });
    toast('已发送取消请求');
  } catch (e) {
    toast(`取消失败：${e.message}`, 'err');
  }
}

/**
 * 关闭一条进度卡片：部署在后台照常跑完，只是页面上不再跟踪。
 * 关闭前把现场存档，之后在「历史」页可以详细查看（已成功的只留一条摘要）。
 * auto=true 是「结束后自动收起」，不弹提示（多张卡一起收时就太吵了）。
 */
async function closeRun(runId, { auto = false } = {}) {
  const card = S.cardMap.get(runId);
  if (!card) return;
  clearTimeout(card.autoCloseTimer);
  try {
    const r = await api(`/api/runs/${runId}/close`, { method: 'POST' });
    const es = S.streams.get(runId);
    if (es) {
      es.close();
      S.streams.delete(runId);
    }
    card.refs.root.remove();
    S.cardMap.delete(runId);
    S.dismissed.add(runId); // 关掉就是不要了，轮询别再捞回来
    updateRunsDock();
    if (auto) return;
    toast(r.hasDetail ? '已关闭，可在「历史」页查看详细日志' : '已关闭（已完成，只留一条摘要）', 'ok');
  } catch (e) {
    if (!auto) toast(`关闭失败：${e.message}`, 'err');
  }
}

function maybeFinishBatch() {
  if (!S.batch || S.batch.finished) return;
  // 用 S.runs 判断（卡片可能被关掉，但 run 状态还在）
  const runs = S.batch.runIds.map((id) => S.runs.get(id)).filter(Boolean);
  if (runs.length < S.batch.runIds.length) return;
  if (!runs.every((r) => TERMINAL.has(r.status))) return;
  S.batch.finished = true;

  const ok = runs.filter((r) => r.status === 'success').length;
  const bad = runs.length - ok;
  const total = runs.reduce((a, r) => a + (r.durationMs || 0), 0);
  const el = $('#batchSummary');
  el.hidden = false;
  el.className = `batch-summary ${bad ? 'bad' : 'ok'}`;
  el.innerHTML = `
    <span class="bs-title">${bad ? '⚠ 部分失败' : '✓ 全部成功'}</span>
    <span>${ok} / ${runs.length} 条部署完成</span>
    <span class="bs-meta">总耗时 ${fmtMs(total)}</span>
    <span class="bs-meta">${runs.map((r) => `${r.service}:${STATUS_TEXT[r.status]}`).join('  ')}</span>
    <div class="rc-spacer" style="flex:1"></div>
    <button class="btn ghost sm" id="btnCloseLogs">关闭全部日志流</button>`;
  const btn = $('#btnCloseLogs', el);
  if (btn) {
    btn.onclick = () => {
      for (const [id, es] of S.streams) {
        es.close();
        S.streams.delete(id);
      }
      btn.textContent = '日志流已关闭';
      btn.disabled = true;
    };
  }
}

export function bindDeployPage() {
  $('#btnDeploy').onclick = () => deployTargets();
  $('#btnRefreshDeploy').onclick = () => document.dispatchEvent(new Event('dpdeck:changed'));
  const toggle = $('#btnRunsToggle');
  if (toggle) {
    toggle.onclick = () => {
      runsDockOpen = !runsDockOpen;
      updateRunsDock();
    };
  }
  const foldAll = $('#btnFoldDeploy');
  if (foldAll) {
    foldAll.onclick = () => {
      const keys = [...document.querySelectorAll('#targetList .group[data-group-key]')].map((g) => g.dataset.groupKey);
      const allFolded = keys.length > 0 && keys.every((k) => isCollapsed(k));
      setCollapsedBulk(keys, !allFolded);
      renderDeployPage();
    };
  }
}
