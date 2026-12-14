/* 公共层：请求、DOM、格式化、抽屉表单引擎 */

export const $ = (sel, el = document) => el.querySelector(sel);
export const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];

export async function api(pathname, opts = {}) {
  const init = { ...opts };
  if (opts.body && typeof opts.body !== 'string') {
    init.body = JSON.stringify(opts.body);
    init.headers = { 'content-type': 'application/json', ...(opts.headers || {}) };
  }
  const r = await fetch(pathname, init);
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

export function toast(msg, kind = '') {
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

export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export const fmtMs = (ms) => {
  if (ms == null) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60000);
  return `${m}m${Math.round((ms % 60000) / 1000)}s`;
};
export const fmtTime = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};
export const stamp = (v) => {
  if (!v) return '';
  if (typeof v === 'string' && v.includes('T')) {
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) {
      const p = (n) => String(n).padStart(2, '0');
      return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    }
  }
  return String(v).slice(-8);
};
export const shortPath = (p) => (p && p.startsWith('/Users/') ? `~/${p.split('/').slice(3).join('/')}` : p || '—');

export const STATUS_TEXT = {
  queued: '排队',
  running: '进行中',
  success: '成功',
  failed: '失败',
  timeout: '超时',
  canceled: '已取消',
  skipped: '跳过',
  interrupted: '已中断',
};
export const STATUS_CLASS = {
  queued: 'idle',
  running: 'run',
  success: 'ok',
  failed: 'err',
  timeout: 'warn',
  canceled: 'idle',
  skipped: 'idle',
  interrupted: 'warn',
};
export const TERMINAL = new Set(['success', 'failed', 'timeout', 'canceled', 'skipped', 'interrupted']);

/* ==================== 分组折叠（状态存 localStorage） ==================== */
const COLLAPSE_KEY = 'dpdeck.collapsed';
let collapsedSet = null;

function collapsed() {
  if (!collapsedSet) {
    try {
      collapsedSet = new Set(JSON.parse(localStorage.getItem(COLLAPSE_KEY) || '[]'));
    } catch {
      collapsedSet = new Set();
    }
  }
  return collapsedSet;
}

function saveCollapsed() {
  try {
    localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...collapsed()]));
  } catch {
    /* 存不了就算了，只影响本次会话 */
  }
}

export const isCollapsed = (key) => collapsed().has(key);

/** 切换某个分组的折叠状态，返回切换后是否折叠 */
export function toggleCollapsed(key) {
  const s = collapsed();
  if (s.has(key)) s.delete(key);
  else s.add(key);
  saveCollapsed();
  return s.has(key);
}

/** 整页一起折叠 / 展开：keys 是这一页所有分组的 key */
export function setCollapsedBulk(keys, wantCollapsed) {
  const s = collapsed();
  for (const k of keys) {
    if (wantCollapsed) s.add(k);
    else s.delete(k);
  }
  saveCollapsed();
}

/* ==================== 抽屉表单 ==================== */

/**
 * 打开抽屉表单
 * @param {{title,sub,fields,values,submitText,onSubmit,onDelete}} opts
 * fields item: {key,label,type,options,placeholder,help,required,full,rows,reflow,default,step,when}
 *   type: text | number | password | select | textarea | kv | list | branch | section
 *   when: (values) => boolean，返回 false 时这一项隐藏（值仍保留，提交时原样带上）
 */
export function openDrawer({ title, sub, fields, values = {}, submitText = '保存', onSubmit, onDelete = null }) {
  return new Promise((resolve) => {
    const mask = $('#drawerMask');
    const drawer = $('#drawer');
    let vals = { ...values };
    let closed = false;

    const finish = (result) => {
      if (closed) return;
      closed = true;
      mask.hidden = true;
      drawer.innerHTML = '';
      drawer.onclick = null;
      document.removeEventListener('keydown', onKey);
      mask.onclick = null;
      resolve(result);
    };

    const onKey = (e) => {
      if (e.key === 'Escape') finish(null);
    };

    const showErr = (msg) => {
      const el = $('#formErr', drawer);
      if (el) el.textContent = msg || '';
    };

    const paint = () => {
      drawer.innerHTML = `
        <div class="drawer-head">
          <h3>${esc(title)}</h3>
          ${sub ? `<span class="sub">${esc(sub)}</span>` : ''}
          <button class="x" data-act="close" title="关闭">×</button>
        </div>
        <div class="drawer-body"><div class="form-grid" id="formGrid"></div></div>
        <div class="drawer-foot">
          <span class="err" id="formErr"></span>
          <div class="spacer"></div>
          ${onDelete ? '<button class="btn danger sm" data-act="delete">删除</button>' : ''}
          <button class="btn ghost sm" data-act="close">取消</button>
          <button class="btn primary sm" data-act="submit">${esc(submitText)}</button>
        </div>`;
      const grid = $('#formGrid', drawer);
      // reflow：只按键值收放字段（条件显示的字段靠 when 声明），不重建表单，
      // 否则一切换下拉，抽屉的滚动位置和正在编辑的输入就跳走了
      const refresh = () => {
        vals = collect(fields, grid, vals);
        applyFieldVisibility(grid, fields, vals);
      };
      grid.appendChild(renderFields(fields, vals, refresh, showErr));
      applyFieldVisibility(grid, fields, vals);

      // 部署关系：实时预览最终执行的命令，避免目录/脚本拼错
      if (fields.some((f) => f.key === 'script')) {
        const pv = document.createElement('div');
        pv.className = 'cmd-preview';
        grid.appendChild(pv);
        const upd = () => {
          const g = (k) => String($(`[data-key="${k}"]`, grid)?.value ?? '').trim();
          const dir = g('workDir') || g('remoteDir') || '（jar 目录）';
          const cmd = [g('script') || '…', g('scriptArgs')].filter(Boolean).join(' ');
          pv.innerHTML = `<span class="k">最终命令</span><code>cd ${esc(dir)} &amp;&amp; ${esc(cmd)}</code>`;
        };
        grid.addEventListener('input', upd);
        grid.addEventListener('change', upd);
        upd();
      }
    };

    const doSubmit = async () => {
      const grid = $('#formGrid', drawer);
      vals = collect(fields, grid, vals);
      const missing = fields.filter(
        (f) => f.required && f.type !== 'section' && (vals[f.key] === '' || vals[f.key] == null)
      );
      if (missing.length) return showErr(`请填写：${missing.map((f) => f.label).join('、')}`);
      try {
        const out = await onSubmit(vals);
        finish(out || vals);
      } catch (e) {
        showErr(e.message);
      }
    };

    drawer.onclick = async (e) => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (!act) return;
      if (act === 'close') return finish(null);
      if (act === 'submit') return doSubmit();
      if (act === 'delete' && onDelete) {
        if (!confirm('确认删除？与它相关的引用会一起清理。')) return;
        try {
          await onDelete();
          finish(null);
        } catch (err) {
          showErr(err.message);
        }
      }
    };
    mask.onclick = (e) => {
      if (e.target === mask) finish(null);
    };
    document.addEventListener('keydown', onKey);

    paint();
    mask.hidden = false;
  });
}

/** 把模块仓库的真实分支灌进「分支」下拉，保留当前已选值 */
async function loadBranchOptions(holder, { notify = false } = {}) {
  const sel = $('[data-key="branch"]', holder);
  if (!sel) return;
  const moduleId = $('[data-key="moduleId"]', holder)?.value;
  if (!moduleId) return;
  const curRaw = sel.value;
  const cur = curRaw && curRaw !== 'auto' ? curRaw : '';
  try {
    const r = await api(`/api/modules/${moduleId}/branches`);
    const names = (r.branches || []).map((b) => b.name);
    const opts = [`<option value="">auto（当前 ${esc(r.current || '—')}）</option>`];
    for (const n of names) {
      opts.push(`<option value="${esc(n)}" ${n === cur ? 'selected' : ''}>${esc(n)}</option>`);
    }
    if (cur && !names.includes(cur)) {
      opts.push(`<option value="${esc(cur)}" selected>${esc(cur)}（仓库里没有这个分支）</option>`);
    }
    sel.innerHTML = opts.join('');
    if (r.error) {
      sel.innerHTML = `<option value="">auto（读不到分支：${esc(r.error)}）</option>` +
        (cur ? `<option value="${esc(cur)}" selected>${esc(cur)}</option>` : '');
      if (notify) toast(r.error, 'err');
    } else if (notify) {
      toast(`已读取 ${names.length} 个分支（当前 ${r.current || '—'}）`, 'ok');
    }
  } catch (e) {
    if (notify) toast(`读取分支失败：${e.message}`, 'err');
  }
}

function renderFields(fields, vals, reflow, showErr) {
  const holder = document.createElement('div');
  holder.style.display = 'contents';
  const frag = document.createDocumentFragment();
  let sectionIdx = -1;

  for (const f of fields) {
    if (f.type === 'section') {
      const s = document.createElement('div');
      s.className = 'form-section';
      s.textContent = f.label;
      s.dataset.sec = String(++sectionIdx);
      frag.appendChild(s);
      continue;
    }
    const wrap = document.createElement('div');
    wrap.className = `fg ${f.full ? 'full' : ''}`;
    wrap.dataset.fg = f.key;
    // when: 由其它字段的值决定这一项显不显示（比如日志来源=启动输出时不需要日志路径）
    if (f.when && !f.when(vals)) wrap.hidden = true;
    const v = vals[f.key] ?? f.default ?? '';
    const label = `<label>${esc(f.label)}${f.required ? '<span class="req">*</span>' : ''}</label>`;
    let input = '';

    if (f.type === 'select') {
      input = `<select data-key="${f.key}" ${f.reflow ? 'data-reflow="1"' : ''}>${(f.options || [])
        .map((o) => `<option value="${esc(o.value)}" ${String(o.value) === String(v) ? 'selected' : ''}>${esc(o.label)}</option>`)
        .join('')}</select>`;
    } else if (f.type === 'textarea' || f.type === 'kv' || f.type === 'list') {
      const text = f.type === 'kv' ? kvToText(v) : f.type === 'list' ? (Array.isArray(v) ? v.join(', ') : v || '') : v;
      input = `<textarea data-key="${f.key}" rows="${f.rows || 3}" placeholder="${esc(f.placeholder || '')}">${esc(text)}</textarea>`;
    } else if (f.type === 'switch') {
      input = `<label class="toggle sw"><input type="checkbox" data-key="${f.key}" ${v ? 'checked' : ''} /><span>${esc(
        f.text || '开启'
      )}</span></label>`;
    } else if (f.type === 'checkboxes') {
      const sel = new Set(Array.isArray(v) ? v : []);
      input = `<div class="cb-list">${(f.options || [])
        .map(
          (o) =>
            `<label class="cb-item"><input type="checkbox" data-key="${f.key}" value="${esc(o.value)}" ${
              sel.has(o.value) ? 'checked' : ''
            } /><span>${esc(o.label)}</span></label>`
        )
        .join('')}</div>`;
    } else if (f.type === 'checklist') {
      // 列表型多选：选项多的时候比一排 chips 好认，带全选 / 清空 / 筛选
      const sel = new Set(Array.isArray(v) ? v : []);
      const opts = f.options || [];
      input = `<div class="cl" data-cl="${f.key}">
        <div class="cl-head">
          <label class="cl-all"><input type="checkbox" data-cl-all="${f.key}" /> 全选</label>
          <span class="cl-count" data-cl-count="${f.key}">已选 ${sel.size} / ${opts.length}</span>
          ${opts.length > 6 ? `<input type="search" class="cl-search" data-cl-search="${f.key}" placeholder="筛选…" />` : ''}
        </div>
        <div class="cl-list">
          ${opts
            .map(
              (o) => `<label class="cl-item" data-text="${esc(`${o.label} ${o.sub || ''}`.toLowerCase())}">
                <input type="checkbox" data-key="${f.key}" value="${esc(o.value)}" ${sel.has(o.value) ? 'checked' : ''} />
                <span class="cl-name">${esc(o.label)}</span>
                ${o.sub ? `<span class="cl-sub" title="${esc(o.sub)}">${esc(o.sub)}</span>` : ''}
                ${o.tag ? `<span class="badge">${esc(o.tag)}</span>` : ''}
              </label>`
            )
            .join('')}
        </div>
      </div>`;
    } else if (f.type === 'path' || f.picker) {
      input = `<div class="path-row">
        <input type="text" data-key="${f.key}" value="${esc(v)}" placeholder="${esc(f.placeholder || '/path/to/code')}"
          title="选完或输入后回车即读取" />
        <button type="button" class="mini" data-act="pickdir" title="选一个目录，选完自动读取">选择…</button>
      </div>
      <div class="inspect-box" data-inspect="${f.key}" hidden></div>`;
    } else if (f.type === 'branch') {
      const preset = v && String(v) !== 'auto' ? v : '';
      input = `<div class="path-row">
        <select data-key="${f.key}" class="branch-pick">
          <option value="">auto（仓库当前分支）</option>
          ${preset ? `<option value="${esc(preset)}" selected>${esc(preset)}</option>` : ''}
        </select>
        <button type="button" class="mini" data-act="loadbranches" title="从模块所在仓库读取分支列表">刷新</button>
      </div>`;
    } else {
      const type = f.type === 'number' ? 'number' : f.type === 'password' ? 'password' : 'text';
      input = `<input type="${type}" data-key="${f.key}" value="${esc(v)}" placeholder="${esc(f.placeholder || '')}" ${
        f.step ? `step="${f.step}"` : ''
      } />`;
    }
    wrap.innerHTML = `${label}${input}${f.help ? `<div class="help" data-help="${f.key}">${f.help}</div>` : ''}`;
    frag.appendChild(wrap);
  }
  holder.appendChild(frag);

  // 有分支字段就先把真实分支灌进下拉
  if (fields.some((f) => f.type === 'branch')) setTimeout(() => loadBranchOptions(holder), 0);

  // 路径字段：选完目录已经自动读；手填路径按回车也读一次（值没变就不重复请求）
  const readPath = async (input) => {
    const dir = String(input?.value || '').trim();
    if (!dir || dir === input.dataset.readDir) return;
    const ok = await fillFromInspect(holder, dir, showErr);
    if (ok) input.dataset.readDir = dir; // 只在拿到结果后记住，失败还能重试
  };
  $$('.path-row input[data-key]', holder).forEach((input) => {
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      readPath(input);
    });
  });

  /** 列表型多选：刷新「已选 n / N」和全选框状态（只看没被筛选隐藏的） */
  const syncChecklist = (key) => {
    const box = $(`[data-cl="${key}"]`, holder);
    if (!box) return;
    const items = $$('.cl-item', box).filter((el) => !el.hidden);
    const boxes = items.map((el) => $('input[type="checkbox"]', el)).filter(Boolean);
    const checked = boxes.filter((c) => c.checked).length;
    const all = $(`[data-cl-all="${key}"]`, box);
    if (all) {
      all.checked = boxes.length > 0 && checked === boxes.length;
      all.indeterminate = checked > 0 && checked < boxes.length;
    }
    const count = $(`[data-cl-count="${key}"]`, box);
    if (count) {
      const total = $$('.cl-item', box).length;
      count.textContent = `已选 ${$$('input[type="checkbox"][data-key]', box).filter((c) => c.checked).length} / ${total}${
        items.length !== total ? `（筛选出 ${items.length}）` : ''
      }`;
    }
  };

  holder.addEventListener('change', (e) => {
    const allKey = e.target.dataset.clAll;
    if (allKey) {
      // 全选 / 取消全选：只作用于当前筛选出来的项
      const box = $(`[data-cl="${allKey}"]`, holder);
      $$('.cl-item', box)
        .filter((el) => !el.hidden)
        .forEach((el) => {
          const c = $('input[type="checkbox"]', el);
          if (c) c.checked = e.target.checked;
        });
      syncChecklist(allKey);
      return;
    }
    const key = e.target.dataset.key;
    if (key && e.target.closest('[data-cl]')) syncChecklist(key);
    const field = fields.find((f) => f.key === key);
    // 选了模块：分支下拉跟着换（模块可能在不同仓库）
    if (key === 'moduleId' && fields.some((f) => f.type === 'branch')) {
      loadBranchOptions(holder);
    }
    if (field?.reflow) reflow();
  });

  holder.addEventListener('input', (e) => {
    const key = e.target.dataset.clSearch;
    if (!key) return;
    const q = String(e.target.value || '').trim().toLowerCase();
    const box = $(`[data-cl="${key}"]`, holder);
    $$('.cl-item', box).forEach((el) => {
      el.hidden = !!q && !el.dataset.text.includes(q);
    });
    syncChecklist(key);
  });

  holder.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    if (act === 'loadbranches') {
      await loadBranchOptions(holder, { notify: true });
    }
    if (act === 'pickdir') {
      const btn = e.target.closest('[data-act]');
      const input = btn?.parentElement?.querySelector('input[data-key]') || $('[data-key="path"]', holder);
      const dir = await chooseDir({
        start: input?.value || window.__dpdeck?.config?.workspace || '',
        btn,
      });
      if (!dir) return;
      if (input) input.value = dir;
      const ok = await fillFromInspect(holder, dir, showErr);
      if (ok && input) input.dataset.readDir = dir;
      return;
    }
  });

  return holder;
}

/**
 * 按当前值收放「有 when 条件的字段」，顺便把整组都隐掉的小标题也收起。
 * 只切 hidden，不重建 DOM —— 切换下拉时滚动位置和光标都留在原地，不会跳。
 */
function applyFieldVisibility(box, fields, vals) {
  const visible = new Map();
  for (const f of fields) {
    if (f.type === 'section') continue;
    const el = box.querySelector(`[data-fg="${f.key}"]`);
    const show = !f.when || !!f.when(vals);
    if (el) el.hidden = !show;
    visible.set(f.key, show);
  }
  let idx = -1;
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (f.type !== 'section') continue;
    idx++;
    let any = false;
    for (let j = i + 1; j < fields.length && fields[j].type !== 'section'; j++) {
      if (fields[j].type !== 'section' && visible.get(fields[j].key)) {
        any = true;
        break;
      }
    }
    const el = box.querySelector(`[data-sec="${idx}"]`);
    if (el) el.hidden = !any;
  }
}

function collect(fields, grid, base) {
  const out = { ...base };
  for (const f of fields) {
    if (f.type === 'section') continue;
    const el = $(`[data-key="${f.key}"]`, grid);
    if (!el) continue;
    const raw = el.value;
    if (f.type === 'checkboxes' || f.type === 'checklist') {
      out[f.key] = $$('input[type="checkbox"]', grid)
        .filter((c) => c.dataset.key === f.key && c.checked)
        .map((c) => c.value);
    } else if (f.type === 'switch') out[f.key] = !!el.checked;
    else if (f.type === 'number') out[f.key] = raw === '' ? null : Number(raw);
    else if (f.type === 'kv') out[f.key] = textToKv(raw);
    else if (f.type === 'list') out[f.key] = raw.split(',').map((s) => s.trim()).filter(Boolean);
    else out[f.key] = raw;
  }
  return out;
}

function kvToText(obj) {
  if (!obj || typeof obj !== 'object') return '';
  return Object.entries(obj).map(([k, v]) => `${k}=${v}`).join('\n');
}
function textToKv(text) {
  const out = {};
  for (const line of String(text || '').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i < 0) out[t] = '';
    else out[t.slice(0, i).trim()] = t.slice(i + 1).trim();
  }
  return out;
}

/* ==================== 字段模板 ==================== */
export const SERVER_FIELDS = [
  { type: 'section', label: '基本信息' },
  { key: 'name', label: '名称（唯一）', type: 'text', required: true, placeholder: 'test-01', help: '用于在部署关系里引用' },
  { key: 'label', label: '显示名', type: 'text', placeholder: '测试环境-01' },
  {
    key: 'transport',
    label: '连接方式',
    type: 'select',
    reflow: true,
    options: [
      { value: 'ssh', label: 'SSH 远程' },
      { value: 'local', label: '本机目录（演练用）' },
    ],
  },
  { key: 'host', label: '主机地址', type: 'text', placeholder: '10.10.1.11', help: '可填 IP 或 ~/.ssh/config 里的 Host 别名' },
  { key: 'port', label: '端口', type: 'number', default: 22 },
  { key: 'user', label: '登录用户', type: 'text', default: 'deploy' },
  { type: 'section', label: '认证' },
  {
    key: 'password',
    label: '登录密码',
    type: 'password',
    full: true,
    placeholder: '已保存则留空（留空＝不修改）',
    help: '直接输入账号密码即可登录。密码用 AES-256-GCM 加密后存在本机数据库，接口不回传明文。',
  },
  { key: 'keyPath', label: '私钥路径（可选）', type: 'text', placeholder: '~/.ssh/id_rsa', help: '填了密码走密码登录；都不填则用 ssh-agent / ~/.ssh/config' },
  {
    key: 'clearPassword',
    label: '已存密码',
    type: 'select',
    options: [
      { value: '', label: '保留（默认）' },
      { value: 'true', label: '清除已保存的密码' },
    ],
    help: '想改回私钥 / agent 登录时选「清除」',
  },
  { type: 'section', label: '部署位置' },
  {
    key: 'baseDir',
    label: '部署根目录',
    type: 'text',
    required: true,
    placeholder: '/data/apps',
    help: '每个模块的远端目录默认由它派生：{baseDir}/{环境}/{模块}',
  },
  { key: 'sshOptions', label: '额外 ssh 参数', type: 'list', full: true, placeholder: 'ProxyJump=bastion.corp.local, -o ConnectTimeout=20', help: '逗号分隔，跳板机/端口转发都写这里' },
  { key: 'note', label: '备注', type: 'text', full: true },
];

export const MODULE_FIELDS = [
  { type: 'section', label: '基本信息' },
  { key: 'name', label: '模块名（唯一）', type: 'text', required: true, placeholder: 'user-service' },
  { key: 'label', label: '显示名', type: 'text', placeholder: '用户服务' },
  {
    key: 'path',
    label: '本地代码路径',
    type: 'path',
    required: true,
    full: true,
    picker: true,
    placeholder: '/Users/you/code/backend/user/user-service',
    help: '点「选择…」选目录，选完自动带出模块名、git 分支、构建方式；也可以直接填路径后按回车读取',
  },
  { key: 'repoRoot', label: 'git 仓库根', type: 'text', full: true, placeholder: '留空自动探测（向上找 .git）' },
  { type: 'section', label: '构建' },
  {
    key: 'buildTool',
    label: '构建方式',
    type: 'select',
    reflow: true,
    options: [
      { value: 'maven', label: 'Maven' },
      { value: 'gradle', label: 'Gradle' },
      { value: 'custom', label: '自定义命令' },
    ],
  },
  { key: 'artifact', label: '产物 glob', type: 'text', default: 'target/*.jar', help: '相对模块目录；多模块工程用 **/target/*.jar（支持 **）' },
  { key: 'buildArgs', label: '构建参数', type: 'list', full: true, placeholder: '-DskipTests, -Pprod', help: '只填参数，逗号分隔；不要贴整条 mvn 命令（要整条命令请把构建方式选「自定义命令」）' },
  {
    key: 'buildCommand',
    label: '自定义构建命令',
    type: 'textarea',
    full: true,
    rows: 2,
    placeholder: 'mvn -B -pl {module} -am clean package',
    help: '仅自定义方式使用。可用占位符 {module} {branch} {commit} {service} {env}',
  },
  { type: 'section', label: '其他' },
  { key: 'extra', label: '随包上传的文件', type: 'list', full: true, placeholder: 'start.sh, conf/app.yml', help: '相对模块目录或仓库根，会放到远端目录下' },
  { key: 'note', label: '备注', type: 'text', full: true },
];

/** 日志判定字段：单个新增 / 编辑 / 批量添加共用，默认值必须保持一致 */
export const LOG_FIELDS = [
  { type: 'section', label: '日志判定' },
  {
    key: 'logSource',
    label: '日志来源',
    type: 'select',
    reflow: true,
    default: 'file',
    options: [
      { value: 'file', label: '应用日志文件' },
      { value: 'output', label: '启动命令的输出' },
    ],
    help: '应用自己写日志选「文件」；像 restart log 这种脚本直接吐日志到终端的选「输出」',
  },
  {
    key: 'logPath',
    label: '日志路径',
    type: 'text',
    default: 'logs/app.log',
    // 跟启动命令输出时，日志是 dpDeck 自己接的 .out，用不到路径
    when: (v) => (v.logSource || 'file') === 'file',
    help: '相对 jar 目录，或绝对路径（日志来源=文件 时用）',
  },
  {
    key: 'logSuccess',
    label: '启动成功标志',
    type: 'text',
    full: true,
    default: 'Started .* in [0-9.]+ seconds',
    help: '正则，命中即视为启动成功',
  },
  {
    key: 'logFailure',
    label: '启动失败标志',
    type: 'text',
    full: true,
    default: 'APPLICATION FAILED TO START|Address already in use',
    help: '正则，命中立即判失败，不用等超时',
  },
  { key: 'logTimeout', label: '看护超时(秒)', type: 'number', default: 180 },
  { key: 'logGrace', label: '成功后观察(秒)', type: 'number', default: 10 },
];

export function TARGET_FIELDS({ servers, modules }) {
  return [
    { type: 'section', label: '部署到哪' },
    {
      key: 'serverId',
      label: '服务器',
      type: 'select',
      required: true,
      options: servers.map((s) => ({ value: s.id, label: `${s.label || s.name}（${s.user}@${s.host}）` })),
    },
    {
      key: 'moduleId',
      label: '模块',
      type: 'select',
      required: true,
      options: modules.map((m) => ({ value: m.id, label: `${m.label || m.name}（${shortPath(m.path)}）` })),
    },
    { key: 'env', label: '环境分组', type: 'text', placeholder: 'test / staging / prod', help: '用来分组和过滤，也参与默认远端目录' },
    {
      key: 'branch',
      label: '分支',
      type: 'branch',
      help: '下拉里是模块所在仓库的真实分支；选 auto = 用仓库当前分支',
    },
    { key: 'port', label: '服务端口', type: 'number', placeholder: '8081', help: '会通过 DPDECK_PORT 传给启动脚本' },
    { type: 'section', label: '放到哪、怎么起' },
    {
      key: 'remoteDir',
      label: 'jar 上传目录',
      type: 'text',
      full: true,
      placeholder: '/opt/app/bin/jar',
      help: '打好的 jar 传到这里；留空则用 {baseDir}/{env}/{module}，支持 {baseDir} {env} {module} 占位符',
    },
    {
      key: 'workDir',
      label: '命令执行目录',
      type: 'text',
      full: true,
      placeholder: '../  或  /opt/app/bin',
      help: '在哪执行启动脚本。留空=jar 目录本身；写 ../ 表示 jar 目录的上一级；也支持绝对路径',
    },
    { key: 'script', label: '启动脚本', type: 'text', placeholder: './38020_terminalCenter.sh', help: '相对命令执行目录，或绝对路径' },
    { key: 'scriptArgs', label: '脚本参数', type: 'text', placeholder: 'restart log', help: '按空格拼在脚本后面' },
    { key: 'keepReleases', label: '保留备份数', type: 'number', placeholder: '1', help: '开了备份才生效：dpdeck/backup/ 里只留最近 N 份，默认 1' },
    {
      key: 'backup',
      label: '覆盖前备份旧包',
      type: 'switch',
      text: '开启（备份到 dpdeck/backup/）',
      help: '默认关闭。开启后每次上传前把目标机上现有的同名 jar 复制一份，按「保留备份数」自动清旧份',
    },
    ...LOG_FIELDS,
    { type: 'section', label: '环境变量' },
    { key: 'variables', label: '注入变量', type: 'kv', full: true, rows: 3, placeholder: 'SPRING_PROFILES_ACTIVE=test\nJAVA_OPTS=-Xmx1g' },
  ];
}

/* ==================== 目录选择器 / 工程探测 ==================== */

/** 读一个目录的工程信息，写进表单：自动填「空着的」字段，并把 git/pom 信息显示出来。
 *  返回是否拿到了服务端结果（网络失败返回 false，方便调用方决定要不要重试） */
async function fillFromInspect(holder, dir, showErr) {
  const box = $('[data-inspect="path"]', holder);
  const help = $('[data-help="path"]', holder);
  const setHelp = (cls, text) => {
    if (!help) return;
    help.className = `help ${cls}`;
    help.textContent = text;
  };
  box.hidden = false;
  box.innerHTML = '<span class="muted">读取中…</span>';

  let r;
  try {
    r = await api('/api/inspect', { method: 'POST', body: { path: dir } });
  } catch (e) {
    box.innerHTML = '';
    box.hidden = true;
    setHelp('bad', `读取失败：${e.message}`);
    return false;
  }

  if (!r.exists) {
    box.innerHTML = '';
    box.hidden = true;
    setHelp('bad', `路径不存在：${r.path}`);
    return true;
  }

  /** 只在字段为空时填，避免覆盖用户已经改过的值 */
  const fill = (key, value, { force = false } = {}) => {
    if (value == null || value === '') return;
    const el = $(`[data-key="${key}"]`, holder);
    if (!el) return;
    const cur = String(el.value ?? '').trim();
    if (!force && cur) return;
    el.value = Array.isArray(value) ? value.join(', ') : value;
  };

  const sug = r.suggestion || {};
  fill('name', sug.name);
  fill('label', sug.label);
  fill('repoRoot', sug.repoRoot, { force: !$('[data-key="repoRoot"]', holder)?.value });
  fill('buildArgs', sug.buildArgs);
  fill('artifact', sug.artifact, { force: !$('[data-key="artifact"]', holder)?.value });
  fill('extra', sug.extra, { force: !$('[data-key="extra"]', holder)?.value });
  const toolEl = $('[data-key="buildTool"]', holder);
  if (toolEl && sug.buildTool && (!toolEl.value || toolEl.value === 'maven')) toolEl.value = sug.buildTool;

  // ---- 信息面板 ----
  const g = r.git;
  const mv = r.maven;
  const rows = [];
  if (g) {
    rows.push(
      `<div class="ib-row"><span class="k">git</span><span class="v">${esc(shortPath(g.root))}${
        g.relToRoot && g.relToRoot !== '.' ? ` / ${esc(g.relToRoot)}` : ''
      }</span></div>`,
      `<div class="ib-row"><span class="k">分支</span><span class="v mono">${esc(g.current || '—')}${
        g.dirty ? ' <span class="badge warn">有未提交改动</span>' : ''
      }</span></div>`,
      `<div class="ib-row"><span class="k">提交</span><span class="v mono">${esc(g.commit || '—')}</span></div>`
    );
  } else {
    rows.push(`<div class="ib-row"><span class="k">git</span><span class="v muted">不是 git 仓库</span></div>`);
  }
  if (mv) {
    rows.push(
      `<div class="ib-row"><span class="k">Maven</span><span class="v mono">${esc(mv.groupId || '')}:${esc(
        mv.artifactId || ''
      )}${mv.version ? ':' + esc(mv.version) : ''}</span></div>`,
      `<div class="ib-row"><span class="k">打包</span><span class="v mono">${esc(mv.packaging || 'jar')}${
        mv.springBoot ? ' · spring-boot' : ''
      }</span></div>`
    );
  } else if (r.gradle) {
    rows.push(`<div class="ib-row"><span class="k">Gradle</span><span class="v mono">${esc(
      (r.gradle.modules || []).join(', ') || '单工程'
    )}</span></div>`);
  } else {
    rows.push(`<div class="ib-row"><span class="k">构建</span><span class="v muted">没找到 pom.xml / build.gradle</span></div>`);
  }
  if (r.extras?.length) {
    rows.push(`<div class="ib-row"><span class="k">随包</span><span class="v mono">${esc(r.extras.join(', '))}</span></div>`);
  }

  const subs = r.subModules || [];
  const subHtml = subs.length
    ? `<div class="ib-sub"><span class="muted">这个目录下的模块，点一个直接用它：</span>
        <div class="ib-chips">${subs
          .map(
            (m) =>
              `<button type="button" class="ib-chip" data-sub="${esc(m.path)}"><b>${esc(
                m.artifactId
              )}</b><i>${esc(m.rel)}</i>${m.springBoot ? '<span class="badge ok">boot</span>' : ''}</button>`
          )
          .join('')}</div></div>`
    : '';

  box.innerHTML = `${rows.join('')}${subHtml}${
    r.warnings?.length ? `<div class="ib-warn">${r.warnings.map((w) => `⚠ ${esc(w)}`).join('<br/>')}</div>` : ''
  }`;

  box.onclick = async (e) => {
    const chip = e.target.closest('[data-sub]');
    if (!chip) return;
    const p = chip.dataset.sub;
    const input = $('[data-key="path"]', holder);
    if (input) input.value = p;
    await fillFromInspect(holder, p, showErr);
  };

  setHelp('ok', `已读取：${shortPath(r.path)}${g ? ` · ${g.current}` : ''}${mv ? ` · ${mv.artifactId}` : ''}`);
  return true;
}

/** 服务器侧目录浏览弹窗（浏览器拿不到本地绝对路径，所以自己列目录） */
function openDirPicker({ start = '', onPick, onClose } = {}) {
  const mask = document.createElement('div');
  mask.className = 'picker-mask';
  let cur = start || '';
  let shortcuts = [];

  const paint = async (dir) => {
    mask.innerHTML = `<div class="picker">
      <div class="picker-head"><h3>选择代码目录</h3><button class="x" data-act="close">×</button></div>
      <div class="picker-path"><input type="text" id="pkPath" value="${esc(dir || '')}" placeholder="直接粘贴路径也行" /></div>
      <div class="picker-shortcuts" id="pkShort"></div>
      <div class="picker-list" id="pkList"><span class="muted">读取中…</span></div>
      <div class="picker-foot">
        <span class="muted" id="pkHint"></span>
        <div class="spacer"></div>
        <button class="btn ghost sm" data-act="close">取消</button>
        <button class="btn primary sm" data-act="use">使用此目录</button>
      </div>
    </div>`;
    bind();
    await load(dir);
  };

  const load = async (dir) => {
    const list = $('#pkList', mask);
    try {
      const r = await api(`/api/fs?path=${encodeURIComponent(dir || '')}`);
      cur = r.path;
      shortcuts = r.shortcuts || [];
      $('#pkPath', mask).value = r.path;
      $('#pkShort', mask).innerHTML = shortcuts
        .map((x) => `<button type="button" class="ib-chip sm" data-go="${esc(x.path)}">${esc(x.label)}</button>`)
        .join('');
      if (!r.exists) {
        list.innerHTML = `<span class="muted">${esc(r.error || '目录不存在')}</span>`;
        return;
      }
      const rows = [];
      if (r.parent) {
        rows.push(`<button type="button" class="pk-row up" data-go="${esc(r.parent)}"><span class="ic">↑</span><span class="nm">上一级</span></button>`);
      }
      for (const d of r.dirs) {
        rows.push(`<button type="button" class="pk-row" data-go="${esc(d.path)}">
          <span class="ic">${d.kind ? '▣' : '▸'}</span>
          <span class="nm">${esc(d.name)}</span>
          ${d.kind ? `<span class="badge">${esc(d.kind)}${d.artifactId ? ' · ' + esc(d.artifactId) : ''}</span>` : ''}
          ${d.isGit ? '<span class="badge ok">git</span>' : ''}
        </button>`);
      }
      list.innerHTML = rows.length ? rows.join('') : '<span class="muted">没有子目录</span>';
      $('#pkHint', mask).textContent = r.path;
    } catch (e) {
      list.innerHTML = `<span class="muted">${esc(e.message)}</span>`;
    }
  };

  const close = (picked = false) => {
    mask.remove();
    document.removeEventListener('keydown', onKey);
    if (!picked) onClose?.();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') close();
  };

  const bind = () => {
    mask.onclick = async (e) => {
      if (e.target === mask) return close();
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'close') return close();
      if (act === 'use') {
        const v = $('#pkPath', mask).value.trim();
        close(true);
        onPick?.(v);
        return;
      }
      const go = e.target.closest('[data-go]')?.dataset.go;
      if (go) return load(go);
    };
    const input = $('#pkPath', mask);
    input.onkeydown = (e) => {
      if (e.key === 'Enter') load(input.value.trim());
    };
  };

  document.addEventListener('keydown', onKey);
  document.body.appendChild(mask);
  paint(start || window.__dpdeck?.config?.workspace || '');
}

/**
 * 选一个目录：优先系统原生文件夹选择框，不可用（非本机访问 / 没有图形会话 / 没装对话框工具）时
 * 自动退回网页目录树。返回选中的目录；用户取消或已有弹窗时返回 null。
 */
export function chooseDir({ start = '', btn = null } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };

    if (btn) {
      btn.disabled = true;
      btn.setAttribute('aria-busy', 'true');
    }
    toast('已打开系统文件夹选择框，请在弹窗里选目录');

    (async () => {
      let r;
      try {
        r = await api('/api/pick-dir', { method: 'POST', body: { start } });
      } catch (err) {
        r = { ok: false, supported: false, reason: err.message };
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.removeAttribute('aria-busy');
        }
      }
      if (r.ok && r.path) return done(r.path);
      if (r.canceled) return done(null);
      if (r.busy) {
        toast(r.error || '已经有一个选择框开着', 'err');
        return done(null);
      }
      toast(`系统选择框用不了（${r.reason || r.error || '未知原因'}），改用网页浏览`, 'warn');
      openDirPicker({ start, onPick: (dir) => done(dir || null), onClose: () => done(null) });
    })();
  });
}
