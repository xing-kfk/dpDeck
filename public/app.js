const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];

const S = {
  version: '',
  config: null,
  git: null,
  env: null,
  view: 'deploy',
  selected: new Set(),
  runs: new Map(),
  streams: new Map(),
  batch: null,
  history: [],
  mcp: null,
};

/* ==================== 基础工具 ==================== */
async function api(pathname, opts = {}) {
  const r = await fetch(pathname, {
    headers: opts.body ? { 'content-type': 'application/json' } : undefined,
    ...opts,
  });
  const text = await r.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!r.ok) throw new Error(data.error || `${r.status} ${r.statusText}`);
  return data;
}

function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toastWrap').appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .25s, transform .25s';
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    setTimeout(() => el.remove(), 260);
  }, 3600);
}

const fmtMs = (ms) => {
  if (ms == null) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60000);
  return `${m}m${Math.round((ms % 60000) / 1000)}s`;
};
const fmtTime = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};
const ago = (iso) => {
  if (!iso) return '—';
  const s = Math.round((Date.now() - new Date(iso)) / 1000);
  if (s < 60) return `${s} 秒前`;
  if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.round(s / 3600)} 小时前`;
  return `${Math.round(s / 86400)} 天前`;
};
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const p2 = (n) => String(n).padStart(2, '0');
/** 日志行时间：支持 ISO(带 T) 与 HH:mm:ss 两种 */
const stamp = (v) => {
  if (!v) return '';
  if (typeof v === 'string' && v.includes('T')) {
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
  }
  return String(v).slice(-8);
};
const shortPath = (p) => {
  if (!p) return '—';
  const home = '/Users/';
  if (p.startsWith(home)) {
    const seg = p.split('/');
    return `~/${seg.slice(3).join('/')}`;
  }
  return p;
};

const STATUS_TEXT = {
  queued: '排队',
  running: '进行中',
  success: '成功',
  failed: '失败',
  timeout: '超时',
  canceled: '已取消',
  skipped: '跳过',
};
const STATUS_CLASS = {
  queued: 'idle',
  running: 'run',
  success: 'ok',
  failed: 'err',
  timeout: 'warn',
  canceled: 'idle',
  skipped: 'idle',
};
const TERMINAL = new Set(['success', 'failed', 'timeout', 'canceled', 'skipped']);

/* ==================== 初始化 ==================== */
async function init() {
  bindNav();
  bindDeploy();
  bindConfig();
  bindMisc();
  await loadBundle();
  pollHealth();
  setInterval(pollHealth, 20000);
  setInterval(tickDurations, 500);
}

async function loadBundle() {
  try {
    const b = await api('/api/bundle');
    S.version = b.version;
    S.config = b.config;
    S.git = b.git;
    S.history = b.history || [];
    S.mcp = b.mcp;
    if (!S.env || !b.config.envs.some((e) => e.name === S.env)) {
      S.env = b.config.envs[0]?.name || null;
    }
    S.selected.clear();
    renderAll();
    restoreRuns(b.runs || []);
    if (b.config.error) toast(`配置有语法错误：${b.config.error}`, 'err');
    if (b.config.workspaceExists === false) toast(`工作区不存在：${b.config.workspace}`, 'err');
  } catch (e) {
    toast(`加载失败：${e.message}`, 'err');
  }
}

async function pollHealth() {
  const el = $('#health');
  try {
    const h = await api('/api/health');
    el.className = 'health ok';
    el.innerHTML = '<i class="dot"></i><span>服务在线</span>';
    $('#ver').textContent = `v${h.version}`;
  } catch {
    el.className = 'health bad';
    el.innerHTML = '<i class="dot"></i><span>服务离线</span>';
  }
}

function renderAll() {
  renderWs();
  renderEnvs();
  renderServices();
  renderDeployBar();
  renderConfigOnce();
  renderAi();
}

/* ==================== 顶栏 / 侧栏 ==================== */
function renderWs() {
  const c = S.config;
  if (!c) return;
  $('#wsPath').textContent = shortPath(c.workspace);
  $('#wsPath').title = c.workspace;
  const chip = $('#branchChip');
  if (S.git && S.git.isRepo) {
    chip.className = `chip ${S.git.dirty ? 'dirty' : ''}`;
    chip.innerHTML = `<i class="dot"></i><span>${esc(S.git.current)}${S.git.dirty ? ' *' : ''}</span>`;
    chip.title = S.git.dirty ? '工作区有未提交改动' : '工作区干净';
  } else {
    chip.className = 'chip';
    chip.innerHTML = '<i class="dot"></i><span>非 git 仓库</span>';
  }
}

function renderEnvs() {
  const box = $('#envTabs');
  box.innerHTML = '';
  for (const e of S.config.envs) {
    const b = document.createElement('button');
    b.className = `env-tab ${e.name === S.env ? 'active' : ''}`;
    b.textContent = e.label;
    b.dataset.env = e.name;
    b.onclick = () => {
      S.env = e.name;
      S.selected.clear();
      renderEnvs();
      renderServices();
      renderDeployBar();
    };
    box.appendChild(b);
  }
}

function envInfo(service) {
  return service.envs.find((x) => x.env === S.env) || service.envs[0] || {};
}

function lastRunOf(serviceName) {
  let best = null;
  for (const r of S.runs.values()) {
    if (r.service === serviceName && r.env === S.env) {
      if (!best || new Date(r.createdAt) > new Date(best.createdAt)) best = r;
    }
  }
  if (best) return best;
  for (const h of S.history) {
    if (h.service === serviceName && h.env === S.env) return h;
  }
  return null;
}

function renderServices() {
  const list = $('#svcList');
  list.innerHTML = '';
  const services = S.config?.services || [];
  $('#svcCount').textContent = String(services.length);

  if (!services.length) {
    list.innerHTML = `<li class="empty" style="border:0;background:none;padding:28px 12px"><span>还没有配置服务<br/>去「配置」页扫描模块并生成</span></li>`;
    return;
  }

  for (const svc of services) {
    const info = envInfo(svc);
    const li = document.createElement('li');
    li.className = `svc-item ${S.selected.has(svc.name) ? 'selected' : ''}`;
    li.dataset.service = svc.name;

    const last = lastRunOf(svc.name);
    const pill = last
      ? `<span class="pill ${STATUS_CLASS[last.status] || 'idle'}">${STATUS_TEXT[last.status] || last.status}</span>`
      : info.warnings?.length
        ? '<span class="pill warn">未就绪</span>'
        : '<span class="pill idle">未部署</span>';

    li.innerHTML = `
      <input class="svc-check" type="checkbox" ${S.selected.has(svc.name) ? 'checked' : ''} />
      <div class="svc-main">
        <div class="svc-name">${esc(svc.label)} ${pill}</div>
        <div class="svc-meta">
          ${esc(info.module || svc.module)}
          <span class="sep">·</span>${esc(info.serverLabel || '无机器')}
          ${info.port ? `<span class="sep">·</span>:${info.port}` : ''}
        </div>
      </div>`;

    const check = $('.svc-check', li);
    const toggle = () => {
      if (S.selected.has(svc.name)) S.selected.delete(svc.name);
      else S.selected.add(svc.name);
      li.classList.toggle('selected', S.selected.has(svc.name));
      check.checked = S.selected.has(svc.name);
      renderDeployBar();
    };
    check.onclick = (e) => {
      e.stopPropagation();
      toggle();
    };
    li.onclick = (e) => {
      if (e.target.closest('.svc-check')) return;
      toggle();
    };
    if (info.warnings?.length) li.title = info.warnings.join('\n');
    list.appendChild(li);
  }
}

/* ==================== 部署工具条 ==================== */
function renderDeployBar() {
  const env = S.config?.envs.find((e) => e.name === S.env);
  $('#dbEnv').textContent = env?.label || S.env || '—';
  $('#dbSel').textContent = `已选 ${S.selected.size} 个服务`;

  const sel = [...S.selected];
  const svcs = (S.config?.services || []).filter((s) => sel.includes(s.name));
  const servers = [...new Set(svcs.map((s) => envInfo(s).serverLabel).filter(Boolean))];
  $('#dbSub').textContent = sel.length
    ? `${svcs.map((s) => envInfo(s).module || s.module).join(' + ')}  →  ${servers.join(', ') || '未指定服务器'}`
    : '选择左侧服务后开始';

  // 分支下拉
  const branchSel = $('#branchSelect');
  const currentBranch = S.git?.current || 'HEAD';
  const envBranch = env?.branch || 'auto';
  const branches = (S.git?.branches || []).map((b) => b.name);
  const opts = [
    {
      value: 'auto',
      label: envBranch === 'auto' ? `auto · 当前 ${currentBranch}` : `auto · 环境默认 ${envBranch}`,
    },
    ...branches.map((b) => ({ value: b, label: `${b}${b === currentBranch ? '（当前）' : ''}` })),
  ];
  const keep = branchSel.value;
  branchSel.innerHTML = opts.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('');
  branchSel.value = opts.some((o) => o.value === keep) ? keep : 'auto';

  $('#btnDeploy').disabled = !S.selected.size;
}

function bindDeploy() {
  $('#btnSelectAll').onclick = () => {
    const all = (S.config?.services || []).map((s) => s.name);
    if (S.selected.size === all.length) S.selected.clear();
    else all.forEach((n) => S.selected.add(n));
    renderServices();
    renderDeployBar();
  };

  $('#btnRefresh').onclick = async () => {
    await loadBundle();
    toast('已刷新配置');
  };

  $('#btnDeploy').onclick = async () => {
    const services = [...S.selected];
    if (!services.length) return;
    const branch = $('#branchSelect').value;
    const mode = $('#modeSelect').value;
    const concurrency = Number($('#concSelect').value);
    const btn = $('#btnDeploy');
    btn.disabled = true;
    try {
      const res = await api('/api/deploy', {
        method: 'POST',
        body: JSON.stringify({ services, env: S.env, branch: branch === 'auto' ? undefined : branch, mode, concurrency }),
      });
      startBatch(res.runIds, res.runs);
    } catch (e) {
      toast(`部署请求失败：${e.message}`, 'err');
    } finally {
      btn.disabled = false;
    }
  };
}

/* ==================== 批次 / 运行卡片 ==================== */
/** 刷新页面后，把最近半小时的任务卡片恢复出来（日志走 SSE snapshot 回放） */
function restoreRuns(runs) {
  const cutoff = Date.now() - 30 * 60 * 1000;
  const recent = runs
    .filter((r) => new Date(r.createdAt).getTime() > cutoff)
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
    .slice(-8);
  if (!recent.length) return;

  const box = $('#runs');
  const empty = $('#deployEmpty');
  if (empty) empty.remove();
  for (const r of recent) {
    if (cardMap.has(r.id)) continue; // 重复刷新不重复建卡
    S.runs.set(r.id, r);
    const card = createRunCard(r);
    box.appendChild(card.root);
    connectStream(r.id);
  }
}

function startBatch(runIds, runs) {
  S.batch = { runIds, startedAt: Date.now(), total: runIds.length };
  const box = $('#runs');
  const empty = $('#deployEmpty');
  if (empty) empty.remove();
  $('#batchSummary').hidden = true;

  for (const r of runs || []) S.runs.set(r.id, r);
  for (const id of runIds) {
    const run = S.runs.get(id) || { id, service: id, label: id, env: S.env, status: 'queued', phases: [] };
    const card = createRunCard(run);
    box.prepend(card.root);
    connectStream(id);
  }
  renderServices();
}

function createRunCard(run) {
  const root = document.createElement('div');
  root.className = 'run-card';
  root.dataset.id = run.id;

  const phaseCount = run.phases?.length || 7;
  root.innerHTML = `
    <div class="rc-head">
      <span class="pill run rc-status">进行中</span>
      <span class="rc-name">${esc(run.label || run.service)}</span>
      <span class="muted mono" style="font-size:10.5px">${esc(run.service)}</span>
      <span class="rc-branch">${esc(run.branch || 'auto')}</span>
      <span class="rc-id">${esc(run.id)}</span>
      <div class="rc-spacer"></div>
      <span class="rc-dur">0.0s</span>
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
    lines: 0,
    startedAt: Date.now(),
    finishedAt: null,
    lastStatus: run.status,
  };

  refs.errors.onchange = () => refs.log.classList.toggle('filter-err', refs.errors.checked);
  refs.cancel.onclick = () => cancelRun(run.id);

  cardMap.set(run.id, { run, refs });
  applyRun(cardMap.get(run.id));
  return { root, refs };
}

const cardMap = new Map();

function applyRun(c) {
  const { run, refs } = c;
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
  refs.phase.textContent = running ? running.label : '';

  if (run.durationMs != null) refs.dur.textContent = fmtMs(run.durationMs);
  else if (st === 'running' || st === 'queued') refs.dur.textContent = fmtMs(Date.now() - (new Date(run.startedAt || run.createdAt).getTime() || Date.now()));

  // 结果区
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
    refs.finishedAt = refs.finishedAt || Date.now();
    const es = S.streams.get(run.id);
    if (es && run.status !== 'running') {
      // 等最后一批日志渲染完再断开（snapshot 之后服务端不会再推）
      setTimeout(() => {
        es.close();
        S.streams.delete(run.id);
      }, 1200);
    }
    maybeFinishBatch();
    renderServices();
  }
}

function tickDurations() {
  for (const { run, refs } of cardMap.values()) {
    if (run.status === 'running' || run.status === 'queued') {
      const t0 = new Date(run.startedAt || run.createdAt).getTime();
      refs.dur.textContent = fmtMs(Date.now() - t0);
    }
  }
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
  // DOM 上限，防止长时间看护把页面拖死
  while (refs.log.children.length > 2500) refs.log.firstElementChild.remove();
  if (refs.follow.checked) refs.log.scrollTop = refs.log.scrollHeight;
}

function connectStream(runId) {
  if (S.streams.has(runId)) return;
  const es = new EventSource(`/api/runs/${runId}/stream`);
  S.streams.set(runId, es);

  es.addEventListener('snapshot', (ev) => {
    const d = JSON.parse(ev.data);
    const c = cardMap.get(runId);
    if (!c) return;
    c.run = { ...c.run, ...d.run };
    applyRun(c);
    if (!c.snapshotDone && d.log?.length) {
      c.snapshotDone = true;
      appendLog(c, d.log);
    }
  });

  es.addEventListener('log', (ev) => {
    const d = JSON.parse(ev.data);
    const c = cardMap.get(runId);
    if (c) appendLog(c, [d]);
  });

  es.addEventListener('phase', (ev) => {
    const d = JSON.parse(ev.data);
    const c = cardMap.get(runId);
    if (!c) return;
    const idx = c.run.phases.findIndex((p) => p.key === d.phase.key);
    if (idx >= 0) c.run.phases[idx] = d.phase;
    applyRun(c);
  });

  es.addEventListener('run', (ev) => {
    const d = JSON.parse(ev.data);
    const c = cardMap.get(runId);
    if (!c) return;
    c.run = { ...c.run, ...d.run };
    applyRun(c);
  });

  es.onerror = () => {
    const c = cardMap.get(runId);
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

function maybeFinishBatch() {
  if (!S.batch) return;
  const runs = S.batch.runIds.map((id) => cardMap.get(id)?.run).filter(Boolean);
  if (!runs.length || !runs.every((r) => TERMINAL.has(r.status))) return;
  if (S.batch.finished) return;
  S.batch.finished = true;

  const okCount = runs.filter((r) => r.status === 'success').length;
  const badCount = runs.length - okCount;
  const total = runs.reduce((a, r) => a + (r.durationMs || 0), 0);
  const el = $('#batchSummary');
  el.hidden = false;
  el.className = `batch-summary ${badCount ? 'bad' : 'ok'}`;
  el.innerHTML = `
    <span class="bs-title">${badCount ? '⚠ 部分失败' : '✓ 全部成功'}</span>
    <span>${okCount} / ${runs.length} 个服务部署完成</span>
    <span class="bs-meta">总耗时 ${fmtMs(total)}</span>
    <span class="bs-meta">${runs.map((r) => `${r.service}:${STATUS_TEXT[r.status]}`).join('  ')}</span>
    <div class="rc-spacer"></div>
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

/* ==================== 导航 ==================== */
function bindNav() {
  $('#nav').addEventListener('click', (e) => {
    const btn = e.target.closest('.nav-btn');
    if (!btn) return;
    $$('.nav-btn').forEach((b) => b.classList.toggle('active', b === btn));
    S.view = btn.dataset.view;
    $$('.view').forEach((v) => (v.hidden = v.id !== `view-${S.view}`));
    if (S.view === 'history') renderHistory();
    if (S.view === 'servers') renderServers();
    if (S.view === 'ai') renderAi();
  });
}

/* ==================== 历史 ==================== */
async function renderHistory() {
  const tbody = $('#historyTable tbody');
  try {
    const { history } = await api('/api/history?limit=80');
    S.history = history;
    if (!history.length) {
      tbody.innerHTML = '<tr class="empty-row"><td colspan="7">还没有部署记录</td></tr>';
      return;
    }
    tbody.innerHTML = history
      .map(
        (h) => `<tr>
          <td class="mono">${esc(fmtTime(h.createdAt))}</td>
          <td>${esc(h.service)}</td>
          <td>${esc(h.env)}</td>
          <td class="mono">${esc(h.branch || '')}</td>
          <td><span class="pill ${STATUS_CLASS[h.status] || 'idle'}">${STATUS_TEXT[h.status] || h.status}</span></td>
          <td class="mono">${fmtMs(h.durationMs)}</td>
          <td class="ellip" title="${esc(h.summary || h.error || '')}">${esc(h.summary || h.error || '')}</td>
        </tr>`
      )
      .join('');
  } catch (e) {
    tbody.innerHTML = `<tr class="empty-row"><td colspan="7">读取失败：${esc(e.message)}</td></tr>`;
  }
}

/* ==================== 服务器 ==================== */
async function renderServers() {
  const grid = $('#serverGrid');
  try {
    const { servers } = await api('/api/servers');
    if (!servers.length) {
      grid.innerHTML = '<div class="empty" style="grid-column:1/-1"><p>还没有配置服务器</p><span>在配置页的 servers 下添加</span></div>';
      return;
    }
    grid.innerHTML = servers
      .map(
        (s) => `<div class="server-card" data-name="${esc(s.name)}">
          <div class="sc-head">
            <span class="sc-name">${esc(s.label)}</span>
            <span class="pill idle">${esc(s.transport)}</span>
            <div class="rc-spacer" style="flex:1"></div>
            <button class="mini sc-probe">探活</button>
          </div>
          <div class="sc-host">${esc(s.user)}@${esc(s.host)}:${esc(s.port)}</div>
          <div class="sc-body"><span><span class="k">部署目录</span>${esc(s.baseDir)}</span><span class="k">状态</span><span class="sc-state">未探测</span></div>
        </div>`
      )
      .join('');
    $$('.sc-probe', grid).forEach((b) => {
      b.onclick = () => probeServer(b.closest('.server-card'));
    });
  } catch (e) {
    grid.innerHTML = `<div class="empty" style="grid-column:1/-1"><p>读取失败</p><span>${esc(e.message)}</span></div>`;
  }
}

async function probeServer(card) {
  const name = card.dataset.name;
  const state = $('.sc-state', card);
  state.textContent = '探测中…';
  try {
    const p = await api(`/api/servers/${encodeURIComponent(name)}/probe`);
    if (p.ok) {
      state.innerHTML = `<span class="pill ok">在线</span> ${esc(p.info.hostname)} · ${esc(p.info.java)} · ${esc(p.info.disk)}`;
    } else {
      state.innerHTML = `<span class="pill err">不可达</span> ${esc(p.error || '')}`;
    }
  } catch (e) {
    state.innerHTML = `<span class="pill err">失败</span> ${esc(e.message)}`;
  }
}

function bindMisc() {
  $('#btnHistoryRefresh').onclick = renderHistory;
  $('#btnProbeAll').onclick = () => $$('.sc-probe').forEach((b) => b.click());
}

/* ==================== 配置 ==================== */
function renderConfigOnce() {
  const c = S.config;
  if (!c) return;
  $('#cfgPath').textContent = c.file || '(未创建，保存后生成 dpdeck.yaml)';
  const ed = $('#cfgEditor');
  if (!ed.value || !ed.dataset.dirty) ed.value = c.raw || '';
  const hint = $('#cfgHint');
  if (c.error) {
    hint.className = 'cfg-hint err';
    hint.textContent = `语法错误：${c.error}`;
  } else {
    hint.className = 'cfg-hint';
    hint.textContent = `工作区 ${c.workspace} · ${c.envs.length} 个环境 · ${c.services.length} 个服务 · ${c.servers.length} 台服务器`;
  }
}

function bindConfig() {
  const ed = $('#cfgEditor');
  ed.addEventListener('input', () => {
    ed.dataset.dirty = '1';
    $('#saveState').textContent = '未保存';
  });

  $('#btnSaveCfg').onclick = async () => {
    try {
      const res = await api('/api/config', { method: 'PUT', body: JSON.stringify({ text: ed.value }) });
      S.config = res.config;
      ed.dataset.dirty = '';
      $('#saveState').textContent = '已保存 ✓';
      renderAll();
      toast('配置已保存并生效', 'ok');
    } catch (e) {
      $('#saveState').textContent = '保存失败';
      toast(`保存失败：${e.message}`, 'err');
    }
  };

  $('#btnScan').onclick = async () => {
    const box = $('#scanResult');
    box.hidden = false;
    box.innerHTML = '<span class="muted">扫描中…</span>';
    try {
      const r = await api('/api/scan');
      if (r.error) throw new Error(r.error);
      if (!r.modules.length) {
        box.innerHTML = '<span class="muted">没有找到 Maven/Gradle 模块</span>';
        return;
      }
      const pending = r.modules.filter((m) => !m.imported);
      const blockOf = (m) =>
        `\n  ${m.artifactId}:\n    label: ${m.name || m.artifactId}\n    module: ${m.module}\n    extra: [start.sh]\n    build:\n      tool: ${m.packaging === 'gradle' ? 'gradle' : 'maven'}\n      args: ["-DskipTests"]\n    envs:\n      ${S.env || 'test'}:\n        port: 8080\n`;

      box.innerHTML = `<div class="row" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <span class="muted">在 ${esc(shortPath(r.workspace))} 找到 ${r.modules.length} 个模块，点单个生成，或一键全部追加：</span>
          ${pending.length ? `<button class="btn primary sm" id="btnImportAll">追加 ${pending.length} 个</button>` : ''}
        </div>
        <div class="scan-list">${r.modules
          .map(
            (m) =>
              `<span class="scan-item ${m.imported ? 'imported' : ''}" data-module="${esc(m.module)}" data-id="${esc(m.artifactId)}" data-name="${esc(m.name || m.artifactId)}" data-pk="${esc(m.packaging || 'jar')}">${esc(m.module)}${m.imported ? ' · 已配置' : ''}</span>`
          )
          .join('')}</div>`;

      const importBtn = $('#btnImportAll', box);
      if (importBtn) {
        importBtn.onclick = () => {
          ed.value += pending.map(blockOf).join('');
          ed.dataset.dirty = '1';
          $('#saveState').textContent = '未保存';
          importBtn.disabled = true;
          importBtn.textContent = '已追加，改完端口记得保存';
          toast(`已追加 ${pending.length} 个服务，请调整 port 后保存`, 'ok');
        };
      }

      $$('.scan-item', box).forEach((chip) => {
        if (chip.classList.contains('imported')) return;
        chip.onclick = () => {
          const block = blockOf({
            artifactId: chip.dataset.id,
            name: chip.dataset.name,
            module: chip.dataset.module,
            packaging: chip.dataset.pk,
          });
          ed.value += block;
          ed.dataset.dirty = '1';
          $('#saveState').textContent = '未保存';
          toast(`已追加 ${chip.dataset.id}，记得改 port 后保存`, 'ok');
        };
      });
    } catch (e) {
      box.innerHTML = `<span class="pill err">扫描失败</span> ${esc(e.message)}`;
    }
  };
}

/* ==================== AI / MCP ==================== */
function renderAi() {
  if (!S.mcp) return;
  const url = `${location.protocol}//${location.host}`;
  const snippet = {
    mcpServers: {
      dpdeck: {
        command: 'node',
        args: [S.mcp.script],
        env: { DPDECK_URL: url },
      },
    },
  };
  $('#mcpSnippet').textContent = JSON.stringify(snippet, null, 2);

  const tools = S.mcp.tools || [];
  $('#mcpTools').innerHTML = tools
    .map((t) => `<li>${esc(t.name)}<small>${esc(firstSentence(t.description))}</small></li>`)
    .join('');

  const copyBtn = $('.copy[data-copy="mcpSnippet"]');
  if (copyBtn && !copyBtn.dataset.bound) {
    copyBtn.dataset.bound = '1';
    copyBtn.onclick = async () => {
      try {
        await navigator.clipboard.writeText($('#mcpSnippet').textContent);
        toast('已复制 MCP 配置', 'ok');
      } catch {
        toast('复制失败，请手动选中复制', 'err');
      }
    };
  }
}

function firstSentence(s) {
  const t = String(s || '');
  const i = t.search(/[。.；;]/);
  return i > 0 ? t.slice(0, i) : t.slice(0, 60);
}

init();
