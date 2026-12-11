/* 壳层：路由、启动、全局刷新 */
import { $, $$, api, esc, toast } from './core.js';
import { S, refresh } from './state.js';
import { renderDeployPage, bindDeployPage, tickDurations, restoreRuns, startRunWatcher } from './deploy.js';
import * as pages from './pages.js';

let booted = false;

async function boot() {
  bindNav();
  bindDeployPage();
  pages.bindAdvanced();
  bindButtons();

  document.addEventListener('dpdeck:changed', async () => {
    try {
      await load({ keepRuns: true });
    } catch (e) {
      toast(`刷新失败：${e.message}`, 'err');
    }
  });
  document.addEventListener('dpdeck:edit-target', (e) => pages.editTarget(e.detail));

  await load({ first: true });
  // 支持 #servers 这样的深链，刷新后停在原页面
  const hash = location.hash.replace('#', '');
  if (hash && document.getElementById(`view-${hash}`)) go(hash);
  pollHealth();
  setInterval(pollHealth, 20000);
  setInterval(tickDurations, 500);
  // AI / MCP / 别的标签页发起的部署：轮询接进来，卡片自带 SSE 实时日志
  startRunWatcher();
}

function bindButtons() {
  $('#btnAddServer').onclick = () => pages.addServer().catch((e) => toast(e.message, 'err'));
  $('#btnAddModule').onclick = () => pages.addModule().catch((e) => toast(e.message, 'err'));
  $('#btnScanModules').onclick = () => pages.scanCode().catch((e) => toast(e.message, 'err'));
  $('#btnAddTarget').onclick = () => pages.addTarget().catch((e) => toast(e.message, 'err'));
  $('#btnBulkTarget').onclick = () => pages.bulkTarget().catch((e) => toast(e.message, 'err'));
  $('#btnHistoryRefresh').onclick = () => pages.renderHistoryPage();

  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-copy]');
    if (!btn) return;
    const src = $(`#${btn.dataset.copy}`);
    if (!src) return;
    try {
      await navigator.clipboard.writeText(src.textContent);
      toast('已复制', 'ok');
    } catch {
      toast('复制失败，请手动选中', 'err');
    }
  });
}

function bindNav() {
  window.addEventListener('hashchange', () => {
    const v = location.hash.replace('#', '');
    if (v && v !== S.view && document.getElementById(`view-${v}`)) go(v);
  });
  $('#nav').addEventListener('click', (e) => {
    const btn = e.target.closest('.nav-btn');
    if (!btn) return;
    go(btn.dataset.view);
  });
}

function go(view) {
  S.view = view;
  $$('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  $$('.view').forEach((v) => (v.hidden = v.id !== `view-${view}`));
  renderCurrent();
  if (location.hash !== `#${view}`) history.replaceState(null, '', `#${view}`);
  $('#main').scrollTop = 0;
}

async function load({ first = false, keepRuns = false } = {}) {
  const b = await refresh();
  renderTop();
  renderCurrent({ fresh: !keepRuns });
  if (first) restoreRuns(b.runs, { onlyRunning: true });
}

function renderTop() {
  const c = S.config;
  if (!c) return;
  $('#ver').textContent = `v${S.version}`;
  const chip = $('#cfgChip');
  const stats = c.stats || {};
  chip.className = `chip ${c.error ? 'dirty' : ''}`;
  chip.innerHTML = `<i class="dot"></i><span>${stats.servers || 0} 台服务器 · ${stats.modules || 0} 个模块 · ${
    stats.targets || 0
  } 条部署关系</span>`;
  chip.title = c.file || '';
}

function renderCurrent({ fresh = false } = {}) {
  switch (S.view) {
    case 'deploy':
      renderDeployPage();
      break;
    case 'servers':
      pages.renderServersPage();
      break;
    case 'modules':
      pages.renderModulesPage();
      break;
    case 'targets':
      pages.renderTargetsPage();
      break;
    case 'history':
      pages.renderHistoryPage();
      break;
    case 'ai':
      pages.renderAiPage();
      break;
    case 'advanced':
      pages.renderAdvancedPage({ force: fresh && !$('#cfgEditor')?.dataset.dirty });
      break;
    default:
      break;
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

// 便于在控制台/自动化里排查状态
window.__dpdeck = S;

boot().catch((e) => {
  document.body.insertAdjacentHTML(
    'afterbegin',
    `<div style="padding:16px;color:#ff6b6b;font-family:monospace">启动失败：${esc(e.message)}</div>`
  );
});
