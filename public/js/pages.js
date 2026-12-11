/* 配置类页面：服务器 / 模块 / 部署关系 / 历史 / AI / 高级 */
import {
  $,
  $$,
  api,
  esc,
  toast,
  openDrawer,
  chooseDir,
  shortPath,
  fmtMs,
  fmtTime,
  STATUS_TEXT,
  STATUS_CLASS,
  SERVER_FIELDS,
  MODULE_FIELDS,
  TARGET_FIELDS,
} from './core.js';
import { S, refresh, servers, modules, targets, serverById, moduleById } from './state.js';

const changed = () => document.dispatchEvent(new Event('dpdeck:changed'));

const emptyCta = (title, sub, steps = []) => `
  <div class="cta-empty">
    <p>${esc(title)}</p>
    <span>${esc(sub)}</span>
    ${steps.length ? `<div class="steps">${steps.map((s) => `<span class="step">${esc(s)}</span>`).join('')}</div>` : ''}
  </div>`;

/* ==================== 服务器 ==================== */
export function renderServersPage() {
  const panel = $('#serverPanel');
  const list = servers();
  if (!list.length) {
    panel.innerHTML = emptyCta('还没有服务器', '先在这里登记你的部署目标机，后面所有模块都复用这台机器的配置。', [
      '1. 点右上角「新增服务器」',
      '2. 填 host / 账号 / 密码',
      '3. 部署根目录填 /data/apps',
    ]);
    return;
  }
  panel.innerHTML = `
    <div class="table-wrap"><table class="table">
      <thead><tr><th>服务器</th><th>地址</th><th>认证</th><th>部署根目录</th><th>部署关系</th><th></th></tr></thead>
      <tbody>
        ${list
          .map(
            (s) => `<tr data-id="${s.id}">
          <td>
            <div class="title-line"><b>${esc(s.label || s.name)}</b>
              <span class="badge ${s.transport === 'local' ? 'warn' : ''}">${esc(s.transport)}</span>
            </div>
            <div class="path">${esc(s.name)}</div>
          </td>
          <td class="mono">${esc(s.user)}@${esc(s.host)}:${esc(s.port)}</td>
          <td>${s.hasPassword ? '<span class="badge ok">密码·已加密</span>' : s.keyPath ? '<span class="badge ok">密钥</span>' : '<span class="badge">agent</span>'}</td>
          <td class="path" title="${esc(s.baseDirResolved || s.baseDir)}">${esc(shortPath(s.baseDirResolved || s.baseDir))}</td>
          <td><span class="badge">${s.targetsCount} 条</span></td>
          <td><div class="row-actions">
            <button class="mini" data-act="probe">探活</button>
            <button class="mini" data-act="edit">编辑</button>
            <button class="mini" data-act="del">删除</button>
          </div></td>
        </tr>`
          )
          .join('')}
      </tbody>
    </table></div>`;

  panel.onclick = async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const id = btn.closest('tr').dataset.id;
    const act = btn.dataset.act;
    if (act === 'edit') return editServer(id);
    if (act === 'del') {
      if (!confirm('删除这台服务器？它下面的部署关系也会一起删除。')) return;
      await api(`/api/servers/${id}`, { method: 'DELETE' });
      toast('服务器已删除', 'ok');
      return changed();
    }
    if (act === 'probe') {
      btn.disabled = true;
      btn.textContent = '探测中';
      try {
        const r = await api(`/api/servers/${id}/probe`);
        if (r.ok) {
          btn.outerHTML = `<span class="badge ok">在线</span>`;
          toast(`${r.label || ''} 在线 · ${r.info.hostname || ''} · ${r.info.java || ''} · ${r.info.disk || ''}`, 'ok');
        } else {
          btn.outerHTML = `<span class="badge err">不可达</span>`;
          toast(`不可达：${r.error || '连接失败'}${r.hint ? ` · ${r.hint}` : ''}`, 'err');
        }
      } catch (err) {
        btn.disabled = false;
        btn.textContent = '探活';
        toast(err.message, 'err');
      }
    }
  };
}

export async function addServer() {
  const v = await openDrawer({
    title: '新增服务器',
    sub: '一台机器配一次',
    fields: SERVER_FIELDS,
    values: { transport: 'ssh', port: 22, user: 'deploy', baseDir: '/data/apps' },
    submitText: '保存',
    onSubmit: async (vals) => {
      await api('/api/servers', { method: 'POST', body: vals });
      toast('服务器已添加', 'ok');
      changed();
    },
  });
  return v;
}

export async function editServer(id) {
  const srv = serverById(id);
  if (!srv) return;
  await openDrawer({
    title: '编辑服务器',
    sub: srv.name,
    fields: SERVER_FIELDS,
    values: { ...srv },
    onSubmit: async (vals) => {
      await api(`/api/servers/${id}`, { method: 'PUT', body: vals });
      toast('已保存', 'ok');
      changed();
    },
    onDelete: async () => {
      await api(`/api/servers/${id}`, { method: 'DELETE' });
      toast('已删除', 'ok');
      changed();
    },
  });
}

/* ==================== 模块 ==================== */
export function renderModulesPage() {
  const panel = $('#modulePanel');
  const list = modules();
  // 扫描面板是「活」的：列表重绘后要把它原样放回去，别把用户正在用的扫描结果冲掉
  const scanBox = $('#scanBox', panel);
  if (!list.length) {
    panel.innerHTML = emptyCta('还没有代码模块', '每个后台模块登记一次本地代码路径，dpDeck 才知道去哪里打包。', [
      '1. 点「扫描仓库批量导入」，选一个目录，按聚合工程批量导入',
      '2. 或手动新增，填本地路径',
      '3. 产物 glob 一般填 target/*.jar（多模块工程填 <子模块>/target/xxx-*.jar）',
    ]);
    if (scanBox) panel.prepend(scanBox);
    return;
  }
  panel.innerHTML = `
    <div class="table-wrap"><table class="table">
      <thead><tr><th>模块</th><th>本地代码路径</th><th>构建</th><th>产物</th><th>部署关系</th><th></th></tr></thead>
      <tbody>
        ${list
          .map(
            (m) => `<tr data-id="${m.id}">
          <td>
            <div class="title-line"><b>${esc(m.label || m.name)}</b>
              ${m.exists ? '' : '<span class="badge err">路径不存在</span>'}
              ${m.isRepo ? '' : '<span class="badge warn">非 git</span>'}
            </div>
            <div class="path">${esc(m.name)}</div>
          </td>
          <td class="path wrap" title="${esc(m.absPath)}">${esc(shortPath(m.absPath))}</td>
          <td><span class="badge">${esc(m.build?.tool || 'maven')}</span></td>
          <td class="path">${esc(m.artifact || '')}</td>
          <td><span class="badge">${m.targetsCount} 条</span></td>
          <td><div class="row-actions">
            <button class="mini" data-act="edit">编辑</button>
            <button class="mini" data-act="del">删除</button>
          </div></td>
        </tr>`
          )
          .join('')}
      </tbody>
    </table></div>`;
  if (scanBox) panel.prepend(scanBox);

  panel.onclick = async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const id = btn.closest('tr').dataset.id;
    if (btn.dataset.act === 'edit') return editModule(id);
    if (btn.dataset.act === 'del') {
      if (!confirm('删除这个模块？它关联的部署关系也会一起删除。')) return;
      await api(`/api/modules/${id}`, { method: 'DELETE' });
      toast('模块已删除', 'ok');
      changed();
    }
  };
}

const moduleValues = (m) => ({
  ...m,
  buildTool: m.build?.tool || 'maven',
  buildArgs: m.build?.args || [],
  buildCommand: m.build?.command || '',
  artifact: m.artifact || 'target/*.jar',
  extra: m.extra || [],
});

const moduleBody = (v) => ({
  name: v.name,
  label: v.label,
  path: v.path,
  repoRoot: v.repoRoot,
  artifact: v.artifact,
  extra: v.extra,
  note: v.note,
  build: { tool: v.buildTool, args: v.buildArgs, command: v.buildCommand },
});

export async function addModule() {
  await openDrawer({
    title: '新增模块',
    sub: '本地代码路径 + 构建方式',
    fields: MODULE_FIELDS,
    values: { buildTool: 'maven', artifact: 'target/*.jar', buildArgs: ['-DskipTests'] },
    onSubmit: async (vals) => {
      await api('/api/modules', { method: 'POST', body: moduleBody(vals) });
      toast('模块已添加', 'ok');
      changed();
    },
  });
}

export async function editModule(id) {
  const m = moduleById(id);
  if (!m) return;
  await openDrawer({
    title: '编辑模块',
    sub: m.name,
    fields: MODULE_FIELDS,
    values: moduleValues(m),
    onSubmit: async (vals) => {
      await api(`/api/modules/${id}`, { method: 'PUT', body: moduleBody(vals) });
      toast('已保存', 'ok');
      changed();
    },
    onDelete: async () => {
      await api(`/api/modules/${id}`, { method: 'DELETE' });
      toast('已删除', 'ok');
      changed();
    },
  });
}

export async function scanCode() {
  const panel = $('#modulePanel');
  const opened = $('#scanBox', panel);
  if (opened) {
    opened.scrollIntoView({ block: 'nearest' });
    $('#scanPath', opened)?.focus();
    return;
  }

  const def = S.config?.workspace || '';
  const box = document.createElement('div');
  box.className = 'scan-box';
  box.id = 'scanBox';
  box.innerHTML = `<div class="row">
      <span class="muted">扫描目录</span>
      <div class="path-row">
        <input type="text" id="scanPath" value="${esc(def)}" placeholder="要扫描的目录绝对路径（可以是一堆仓库的父目录）"
          title="默认是代码根目录（页头显示的那个），可以改成任意目录" />
        <button class="mini" id="scanPick" title="调起系统自带的文件夹选择框">选择…</button>
      </div>
      <button class="btn primary sm" id="scanGo">扫描</button>
      <button class="mini" id="impClose">收起</button>
    </div>
    <div id="scanResult"><span class="msg muted">扫描中…</span></div>`;
  panel.prepend(box);

  const pathEl = $('#scanPath', box);
  const res = $('#scanResult', box);
  let projs = []; // 最近一次扫描出的工程
  let root = '';
  const justImported = new Set(); // 本次会话里刚导入的（服务端标记要等下次扫描才更新）

  const isPending = (p) => !p.imported && !justImported.has(p.path);
  /** 只有「单产物」工程能一键导入；多产物要选发哪个（方案待定），纯库没有可执行 jar */
  const importable = (p) => !p.library && p.deployables.length === 1;
  const pendingImportable = () => projs.filter((p) => isPending(p) && importable(p));

  const imp = async (list, btn) => {
    if (!list.length) return;
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = '导入中…';
    try {
      for (const p of list) {
        const d = p.deployables[0];
        await api('/api/modules', {
          method: 'POST',
          body: {
            name: p.artifactId,
            label: p.name || p.artifactId,
            path: p.path, // 模块路径 = 聚合工程根，构建时整工程打包
            artifact: d.glob, // 产物 glob 相对工程根，已按 finalName 推导
            // args 留空：buildCommand 里 maven 分支已经内置 -DskipTests，再填会重复
            build: { tool: p.tool === 'gradle' ? 'gradle' : 'maven', args: [], command: '' },
          },
        });
      }
    } catch (e) {
      btn.disabled = false;
      btn.textContent = old;
      return toast(e.message, 'err');
    }
    list.forEach((p) => justImported.add(p.path));
    toast(`已导入 ${list.length} 个工程`, 'ok');
    paintResult();
    changed(); // 列表重绘时会把这个扫描面板原样放回去
  };

  const paintResult = () => {
    const pending = pendingImportable();
    const singles = projs.filter((p) => importable(p)).length;
    const multis = projs.filter((p) => !p.library && p.deployables.length > 1).length;
    const libs = projs.filter((p) => p.library).length;

    res.innerHTML = `<div class="row">
        <span class="muted">在 ${esc(shortPath(root))} 找到 ${projs.length} 个工程：
          单产物 ${singles} 个${multis ? ` · 多产物 ${multis} 个` : ''}${libs ? ` · 纯库 ${libs} 个` : ''}</span>
        ${pending.length ? `<button class="btn primary sm" id="impAll">导入 ${pending.length} 个单产物工程</button>` : ''}
      </div>
      <div class="scan-projects">
        ${projs
          .map((p) => {
            const done = !isPending(p);
            const n = p.deployables.length;
            const badge = p.library
              ? '<span class="badge">纯库</span>'
              : n === 1
                ? '<span class="badge ok">1 个产物</span>'
                : `<span class="badge warn">${n} 个产物</span>`;
            const btn =
              p.library || n !== 1
                ? ''
                : done
                  ? '<span class="badge">已导入</span>'
                  : '<button class="mini" data-act="imp">导入</button>';
            const arts = p.library
              ? '<span class="msg muted">没有 spring-boot 可执行 jar（框架/公共库工程）</span>'
              : p.deployables
                  .map(
                    (d) => `<div class="scan-art">
                      <span class="scan-art-mod">${esc(d.rel)}</span>
                      <span class="scan-art-glob" title="相对工程根的产物 glob">${esc(d.glob)}</span>
                      ${d.verified ? '<span class="badge ok" title="target 里已有匹配的 jar">已验证</span>' : ''}
                    </div>`
                  )
                  .join('');
            const hint =
              !p.library && n > 1
                ? '<span class="msg muted">一个工程打出多个可执行 jar（job / facade / sidecar…），发哪个需要选——方案待定，暂不能一键导入</span>'
                : '';
            return `<div class="scan-proj ${done ? 'imported' : ''}" data-path="${esc(p.path)}">
              <div class="scan-proj-head">
                <b>${esc(p.artifactId)}</b>
                ${badge}
                <span class="path" title="${esc(p.path)}">${esc(p.rel || p.path)}</span>
                <span class="muted">${p.moduleCount} 个子模块</span>
                <span class="grow"></span>
                ${btn}
              </div>
              <div class="scan-proj-arts">${arts}</div>
              ${hint}
            </div>`;
          })
          .join('')}
      </div>`;

    const all = $('#impAll', res);
    if (all) all.onclick = () => imp(pending, all);
    $$('.scan-proj', res).forEach((row) => {
      const btn = $('[data-act="imp"]', row);
      if (!btn) return;
      const p = projs.find((x) => x.path === row.dataset.path);
      if (p) btn.onclick = () => imp([p], btn);
    });
  };

  const run = async (dir) => {
    if (!dir) {
      res.innerHTML = '<span class="msg muted">先填或选一个目录</span>';
      return;
    }
    res.innerHTML = '<span class="msg muted">扫描中…</span>';
    let r;
    try {
      r = await api(`/api/scan?path=${encodeURIComponent(dir)}`);
    } catch (e) {
      res.innerHTML = `<span class="msg bad">${esc(e.message)}</span>`;
      return;
    }
    if (r.error) {
      res.innerHTML = `<span class="msg bad">${esc(r.error)}</span>`;
      return;
    }
    if (!r.projects?.length) {
      res.innerHTML = `<span class="msg muted">${esc(shortPath(r.root || dir))} 下没找到 Maven/Gradle 工程</span>`;
      return;
    }
    projs = r.projects;
    root = r.root || dir;
    justImported.clear();
    paintResult();
  };

  $('#impClose', box).onclick = () => box.remove();
  $('#scanGo', box).onclick = () => run(pathEl.value.trim());
  pathEl.onkeydown = (e) => {
    if (e.key === 'Enter') run(pathEl.value.trim());
  };
  $('#scanPick', box).onclick = async (e) => {
    const dir = await chooseDir({ start: pathEl.value.trim() || def, btn: e.currentTarget });
    if (!dir) return;
    pathEl.value = dir;
    await run(dir);
  };

  await run(def);
}

/* ==================== 部署关系 ==================== */
function targetTable(list) {
  return `<div class="table-wrap"><table class="table">
    <thead><tr><th>模块</th><th>环境</th><th>分支</th><th>jar 目录</th><th>执行命令</th><th>端口</th><th></th></tr></thead>
    <tbody>
      ${list
        .map(
          (t) => `<tr data-id="${t.id}">
        <td>
          <div class="title-line"><b>${esc(t.moduleName)}</b>
            ${t.error ? `<span class="badge err" title="${esc(t.error)}">异常</span>` : ''}
          </div>
          <div class="path">${esc(t.modulePath ? shortPath(t.modulePath) : '')}</div>
        </td>
        <td><span class="badge">${esc(t.env || '未分组')}</span></td>
        <td class="mono">${esc(t.branch || 'auto')}</td>
        <td class="path wrap" title="${esc(t.remoteDirResolved)}">${esc(shortPath(t.remoteDirResolved) || '—')}</td>
        <td class="path wrap" title="${esc(`cd ${t.workDirResolved || ''} && ${t.startCommand || ''}`)}">${esc(
          t.startCommand || '—'
        )}${t.log?.source === 'output' ? ' <span class="badge">输出日志</span>' : ''}</td>
        <td class="mono">${t.port == null ? '—' : esc(t.port)}</td>
        <td><div class="row-actions">
          <button class="mini" data-act="edit">编辑</button>
          <button class="mini" data-act="del">删除</button>
        </div></td>
      </tr>`
        )
        .join('')}
    </tbody>
  </table></div>`;
}

export function renderTargetsPage() {
  const panel = $('#targetPanel');
  const list = targets();
  const srvList = servers();
  if (!srvList.length) {
    panel.innerHTML = emptyCta('先去配置服务器', '部署关系是「服务器 × 模块」，所以要先有服务器和模块。', ['服务器页 → 新增服务器']);
    return;
  }
  if (!modules().length) {
    panel.innerHTML = emptyCta('先去配置模块', '部署关系需要知道代码在哪。', ['模块页 → 扫描代码目录']);
    return;
  }
  if (!list.length) {
    panel.innerHTML = emptyCta('还没有部署关系', '把模块挂到服务器上：选服务器 + 模块，填 jar 目录、执行目录、启动脚本和参数。', [
      '点「批量添加」可以一次挂多个模块',
      '分支从下拉里选（auto = 跟仓库当前分支）',
    ]);
    return;
  }

  panel.innerHTML = srvList
    .map((srv) => {
      const rows = list.filter((t) => t.serverId === srv.id);
      if (!rows.length) return '';
      return `<div class="group">
        <div class="group-head">
          <span class="group-name">${esc(srv.label || srv.name)}
            <span class="badge ${srv.transport === 'local' ? 'warn' : ''}">${esc(srv.transport)}</span>
          </span>
          <span class="group-host">${esc(srv.user)}@${esc(srv.host)} · ${esc(srv.baseDir)}</span>
          <span class="group-count">${rows.length} 个模块</span>
        </div>
        ${targetTable(rows)}
      </div>`;
    })
    .join('');

  panel.onclick = async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const id = btn.closest('tr').dataset.id;
    if (btn.dataset.act === 'edit') return editTarget(id);
    if (btn.dataset.act === 'del') {
      if (!confirm('删除这条部署关系？')) return;
      await api(`/api/targets/${id}`, { method: 'DELETE' });
      toast('已删除', 'ok');
      changed();
    }
  };
}

const targetValues = (t) => ({
  ...t,
  logSource: t.log?.source || 'file',
  logPath: t.log?.path || '',
  logSuccess: t.log?.success || '',
  logFailure: t.log?.failure || '',
  logTimeout: t.log?.timeoutSec ?? '',
  logGrace: t.log?.graceSec ?? '',
  variables: t.variables || {},
});

const targetBody = (v) => {
  const log = {};
  if (v.logSource && v.logSource !== 'file') log.source = v.logSource;
  if (v.logPath) log.path = v.logPath;
  if (v.logSuccess) log.success = v.logSuccess;
  if (v.logFailure) log.failure = v.logFailure;
  if (v.logTimeout !== '' && v.logTimeout != null) log.timeoutSec = Number(v.logTimeout);
  if (v.logGrace !== '' && v.logGrace != null) log.graceSec = Number(v.logGrace);
  return {
    serverId: v.serverId,
    moduleId: v.moduleId,
    env: v.env,
    branch: v.branch,
    port: v.port,
    remoteDir: v.remoteDir,
    workDir: v.workDir,
    script: v.script,
    scriptArgs: v.scriptArgs,
    keepReleases: v.keepReleases,
    variables: v.variables,
    log,
  };
};

export async function addTarget(preset = {}) {
  const list = servers();
  const mods = modules();
  if (!list.length) return toast('先配置服务器', 'err');
  if (!mods.length) return toast('先配置模块', 'err');
  await openDrawer({
    title: '新增部署关系',
    sub: '服务器 × 模块',
    fields: TARGET_FIELDS({ servers: list, modules: mods }),
    values: { script: './start.sh', scriptArgs: '', logSource: 'file', logPath: 'logs/app.log', ...preset },
    onSubmit: async (vals) => {
      await api('/api/targets', { method: 'POST', body: targetBody(vals) });
      toast('部署关系已添加', 'ok');
      changed();
    },
  });
}

export async function editTarget(id) {
  const t = targets().find((x) => x.id === id);
  if (!t) return;
  await openDrawer({
    title: '编辑部署关系',
    sub: `${t.moduleName} @ ${t.serverName}`,
    fields: TARGET_FIELDS({ servers: servers(), modules: modules() }),
    values: targetValues(t),
    onSubmit: async (vals) => {
      await api(`/api/targets/${id}`, { method: 'PUT', body: targetBody(vals) });
      toast('已保存', 'ok');
      changed();
    },
    onDelete: async () => {
      await api(`/api/targets/${id}`, { method: 'DELETE' });
      toast('已删除', 'ok');
      changed();
    },
  });
}

export async function bulkTarget() {
  const srvList = servers();
  const mods = modules();
  if (!srvList.length) return toast('先配置服务器', 'err');
  if (!mods.length) return toast('先配置模块', 'err');
  const v = await openDrawer({
    title: '批量添加部署关系',
    sub: '选一台服务器 + 多个模块',
    fields: [
      {
        key: 'serverId',
        label: '服务器',
        type: 'select',
        required: true,
        full: true,
        options: srvList.map((s) => ({ value: s.id, label: `${s.label || s.name}（${s.user}@${s.host}）` })),
      },
      {
        key: 'moduleIds',
        label: '模块（可多选）',
        type: 'checkboxes',
        required: true,
        full: true,
        options: mods.map((m) => ({ value: m.id, label: m.label || m.name })),
      },
      { key: 'env', label: '环境分组', type: 'text', placeholder: 'test' },
      { key: 'branch', label: '分支', type: 'text', placeholder: 'develop / auto' },
      {
        key: 'remoteDirTemplate',
        label: '远端目录模板',
        type: 'text',
        full: true,
        placeholder: '{baseDir}/{env}/{module}',
        help: '占位符：{baseDir} {env} {module}；留空用默认',
      },
    ],
    values: { remoteDirTemplate: '{baseDir}/{env}/{module}' },
    submitText: '批量创建',
    onSubmit: async (vals) => {
      if (!vals.moduleIds?.length) throw new Error('至少选一个模块');
      const r = await api('/api/targets/bulk', { method: 'POST', body: vals });
      toast(`已创建 ${r.created.length} 条${r.skipped.length ? `，跳过 ${r.skipped.length} 条（已存在）` : ''}`, 'ok');
      changed();
    },
  });
  return v;
}

/* ==================== 历史 ==================== */
export async function renderHistoryPage() {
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
        <td>${esc(h.env || '—')}</td>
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

/* ==================== AI / MCP ==================== */
export function renderAiPage() {
  if (!S.mcp) return;
  const url = `${location.protocol}//${location.host}`;
  const snippet = {
    mcpServers: {
      dpdeck: { command: 'node', args: [S.mcp.script], env: { DPDECK_URL: url, DPDECK_CONFIG: S.config?.file || '' } },
    },
  };
  $('#mcpSnippet').textContent = JSON.stringify(snippet, null, 2);
  $('#mcpTools').innerHTML = (S.mcp.tools || [])
    .map((t) => `<li>${esc(t.name)}<small>${esc(t.title || '')} · ${esc(String(t.description || '').slice(0, 46))}…</small></li>`)
    .join('');
}

/* ==================== 高级 ==================== */
export async function renderAdvancedPage({ force = false } = {}) {
  const ed = $('#cfgEditor');
  if (!force && ed.value && !ed.dataset.dirty) {
    // 保留用户正在编辑的内容
  } else {
    const r = await api('/api/config/raw');
    ed.value = r.text;
    ed.dataset.dirty = '';
    $('#cfgHint').className = 'cfg-hint';
    $('#cfgHint').textContent = `数据库 ${shortPath(r.dbFile || r.file)}${
      r.seedFile ? `（种子 ${shortPath(r.seedFile)}）` : ''
    } · servers ${S.config?.stats?.servers ?? 0} · modules ${S.config?.stats?.modules ?? 0} · targets ${
      S.config?.stats?.targets ?? 0
    }`;
  }
}

export function bindAdvanced() {
  const ed = $('#cfgEditor');
  ed.addEventListener('input', () => {
    ed.dataset.dirty = '1';
    $('#saveState').textContent = '未保存';
  });
  $('#btnSaveCfg').onclick = async () => {
    try {
      await api('/api/config/raw', { method: 'PUT', body: { text: ed.value } });
      ed.dataset.dirty = '';
      $('#saveState').textContent = '已保存 ✓';
      toast('配置已保存', 'ok');
      changed();
      await renderAdvancedPage({ force: true });
    } catch (e) {
      $('#saveState').textContent = '保存失败';
      $('#cfgHint').className = 'cfg-hint err';
      $('#cfgHint').textContent = e.message;
      toast(`保存失败：${e.message}`, 'err');
    }
  };
  $('#btnExportJson').onclick = async () => {
    try {
      const r = await api('/api/config/export', { method: 'POST', body: {} });
      toast(`已导出到 ${shortPath(r.file)}`, 'ok');
    } catch (e) {
      toast(`导出失败：${e.message}`, 'err');
    }
  };
  $('#btnReloadCfg').onclick = async () => {
    ed.dataset.dirty = '';
    await refresh();
    await renderAdvancedPage({ force: true });
    toast('已重新载入');
  };
}
