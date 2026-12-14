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
  TERMINAL,
  SERVER_FIELDS,
  MODULE_FIELDS,
  TARGET_FIELDS,
  LOG_FIELDS,
  isCollapsed,
  toggleCollapsed,
  setCollapsedBulk,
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
      '1. 点「扫描仓库批量导入」，选一个目录，按聚合工程批量导入（多产物工程按 jar 拆成多个模块）',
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
          title="默认是代码根目录（页头显示的那个）；改完按回车重新扫描" />
        <button class="mini" id="scanPick" title="选一个目录，选完自动扫描">选择…</button>
      </div>
      <button class="mini" id="impClose">收起</button>
    </div>
    <div id="scanResult"><span class="msg muted">扫描中…</span></div>`;
  panel.prepend(box);

  const pathEl = $('#scanPath', box);
  const res = $('#scanResult', box);
  let projs = []; // 最近一次扫描出的工程
  let root = '';
  const justImported = new Set(); // 本次会话里刚导入的（服务端标记要等下次扫描才更新）

  /* ---------- 单位是「产物」：一个工程打 N 个 jar 就拆成 N 个模块 ---------- */
  const keyOf = (p, d) => `${p.path}\n${d.glob}`;
  const isPending = (p, d) => !d.imported && !justImported.has(keyOf(p, d));
  const deployableProjs = () => projs.filter((p) => !p.library && p.deployables.length);
  const pendingUnits = (withMulti) =>
    deployableProjs().flatMap((p) =>
      p.deployables.filter((d) => isPending(p, d) && (withMulti || p.deployables.length === 1)).map((d) => ({ p, d }))
    );

  /** 模块名：单产物用工程 artifactId；多产物用子模块 artifactId，重名就加工程前缀 */
  const pickName = (p, d, taken) => {
    const base = p.deployables.length === 1 ? p.artifactId : d.artifactId;
    const dirName = p.path.split('/').filter(Boolean).pop() || '';
    const cands = [base, `${base}-${dirName}`, `${p.artifactId}-${base}`];
    for (const c of cands) if (!taken.has(c)) return c;
    let i = 2;
    while (taken.has(`${base}-${i}`)) i++;
    return `${base}-${i}`;
  };

  const imp = async (units, btn) => {
    if (!units.length) return;
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = '导入中…';
    const taken = new Set(modules().map((m) => m.name));
    const done = [];
    try {
      for (const { p, d } of units) {
        const name = pickName(p, d, taken);
        taken.add(name);
        const multi = p.deployables.length > 1;
        // 构建参数留空：聚合工程一律在**最外层**整包构建。
        // 用 -pl 只挑子模块时，兄弟模块没进 reactor 会直接报错；产物靠 artifact glob 区分。
        const args = [];
        await api('/api/modules', {
          method: 'POST',
          body: {
            name,
            label: multi ? d.name || d.artifactId : p.name || p.artifactId,
            path: p.path, // 模块路径 = 聚合工程根
            artifact: d.glob, // 产物 glob 相对工程根，已按 finalName 推导
            // 单产物 args 留空：buildCommand 里 maven 分支已经内置 -DskipTests，再填会重复
            build: { tool: p.tool === 'gradle' ? 'gradle' : 'maven', args, command: '' },
          },
        });
        done.push(keyOf(p, d));
      }
    } catch (e) {
      btn.disabled = false;
      btn.textContent = old;
      if (done.length) {
        done.forEach((k) => justImported.add(k));
        paintResult();
        changed();
      }
      return toast(e.message, 'err');
    }
    done.forEach((k) => justImported.add(k));
    toast(`已导入 ${done.length} 个模块`, 'ok');
    paintResult();
    changed(); // 列表重绘时会把这个扫描面板原样放回去
  };

  const paintResult = () => {
    const pendingSingle = pendingUnits(false);
    const pendingAll = pendingUnits(true);
    const singles = deployableProjs().filter((p) => p.deployables.length === 1).length;
    const multis = deployableProjs().filter((p) => p.deployables.length > 1).length;
    const libs = projs.filter((p) => p.library).length;
    const multiPending = pendingAll.length - pendingSingle.length;

    res.innerHTML = `<div class="row">
        <span class="muted">在 ${esc(shortPath(root))} 找到 ${projs.length} 个工程：
          单产物 ${singles} 个${multis ? ` · 多产物 ${multis} 个` : ''}${libs ? ` · 纯库 ${libs} 个` : ''}</span>
        ${pendingSingle.length ? `<button class="btn primary sm" id="impAll">导入 ${pendingSingle.length} 个单产物工程</button>` : ''}
        ${
          multiPending > 0
            ? `<button class="mini" id="impMulti" title="多产物工程的每个 jar 会各建一个模块（共用工程根，产物 glob 已填好，构建时只打对应子模块）">再导入 ${multiPending} 个多产物 jar</button>`
            : ''
        }
      </div>
      <div class="scan-projects">
        ${projs
          .map((p) => {
            const n = p.deployables.length;
            const badge = p.library
              ? '<span class="badge">纯库</span>'
              : n === 1
                ? '<span class="badge ok">1 个产物</span>'
                : `<span class="badge warn">${n} 个产物</span>`;
            const anyPending = p.deployables.some((d) => isPending(p, d));
            const arts = p.library
              ? '<span class="msg muted">没有 spring-boot 可执行 jar（框架/公共库工程）</span>'
              : p.deployables
                  .map((d) => {
                    const done = !isPending(p, d);
                    const others = (d.others || []).filter((o) => o.name);
                    return `<div class="scan-art">
                      <span class="scan-art-mod">${esc(d.rel)}</span>
                      <span class="scan-art-glob" title="相对工程根的产物 glob">${esc(d.glob)}</span>
                      ${d.verified ? '<span class="badge ok" title="target 里已有匹配的 jar">已验证</span>' : ''}
                      ${
                        !done && others.length
                          ? `<span class="badge warn" title="该工程已登记模块 ${esc(
                              others.map((o) => `${o.name}（${o.artifact || '默认 glob'}）`).join('、')
                            )}，产物 glob 与这里推导的不同">已有模块 ${esc(others.map((o) => o.name).join('、'))}</span>`
                          : ''
                      }
                      <span class="grow"></span>
                      ${
                        done
                          ? '<span class="badge">已导入</span>'
                          : `<button class="mini" data-act="imp" data-glob="${esc(d.glob)}" title="导入成独立模块：${esc(
                              p.deployables.length === 1 ? p.artifactId : d.artifactId
                            )}">导入</button>`
                      }
                    </div>`;
                  })
                  .join('');
            const hint =
              !p.library && n > 1
                ? '<span class="msg muted">一个工程打出多个可执行 jar（job / facade / sidecar…）：每个产物单独导入成独立模块，路径都是工程根，只构建对应子模块；发哪个就建哪条部署关系</span>'
                : '';
            return `<div class="scan-proj ${!p.library && !anyPending ? 'imported' : ''}" data-path="${esc(p.path)}">
              <div class="scan-proj-head">
                <b>${esc(p.artifactId)}</b>
                ${badge}
                <span class="path" title="${esc(p.path)}">${esc(p.rel || p.path)}</span>
                <span class="muted">${p.moduleCount} 个子模块</span>
              </div>
              <div class="scan-proj-arts">${arts}</div>
              ${hint}
            </div>`;
          })
          .join('')}
      </div>`;

    const all = $('#impAll', res);
    if (all) all.onclick = () => imp(pendingSingle, all);
    const multiBtn = $('#impMulti', res);
    if (multiBtn) multiBtn.onclick = () => imp(pendingAll, multiBtn);
    $$('.scan-proj', res).forEach((row) => {
      const p = projs.find((x) => x.path === row.dataset.path);
      if (!p) return;
      $$('[data-act="imp"]', row).forEach((btn) => {
        const d = p.deployables.find((x) => x.glob === btn.dataset.glob);
        if (d) btn.onclick = () => imp([{ p, d }], btn);
      });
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
function targetTable(list, { showServer = false, showEnv = true } = {}) {
  return `<div class="table-wrap"><table class="table">
    <thead><tr><th>模块</th>${showServer ? '<th>服务器</th>' : ''}${
      showEnv ? '<th>环境</th>' : ''
    }<th>分支</th><th>jar 目录</th><th>执行命令</th><th>端口</th><th></th></tr></thead>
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
        ${
          showServer
            ? `<td><div class="title-line">${esc(t.serverName)}</div><div class="path">${esc(t.serverHost || '')}</div></td>`
            : ''
        }
        ${showEnv ? `<td><span class="badge">${esc(t.env || '未分组')}</span></td>` : ''}
        <td class="mono">${esc(t.branch || 'auto')}</td>
        <td class="path wrap" title="${esc(t.remoteDirResolved)}">${esc(shortPath(t.remoteDirResolved) || '—')}</td>
        <td class="path wrap" title="${esc(`cd ${t.workDirResolved || ''} && ${t.startCommand || ''}`)}">${esc(
          t.startCommand || '—'
        )}${t.log?.source === 'output' ? ' <span class="badge">输出日志</span>' : ''}${
          t.backup ? ' <span class="badge ok" title="上传前备份到 dpdeck/backup/">备份</span>' : ''
        }</td>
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

  // 默认按环境分组（同一环境一起发），可以切回按服务器
  const mode = localStorage.getItem('dpdeck.targetGroup') === 'server' ? 'server' : 'env';
  const byName = (a, b) => String(a).localeCompare(String(b), 'zh-Hans-CN');
  const sortRows = (rows) =>
    [...rows].sort((a, b) => byName(a.serverName, b.serverName) || byName(a.moduleName, b.moduleName));

  const groups =
    mode === 'env'
      ? [...new Set(list.map((t) => t.env || ''))]
          .sort((a, b) => (a === '' ? 1 : b === '' ? -1 : byName(a, b)))
          .map((env) => ({
            key: env || '__none__',
            name: env || '未分组',
            sub: '',
            rows: sortRows(list.filter((t) => (t.env || '') === env)),
          }))
      : srvList
          .map((srv) => ({
            key: srv.id,
            name: srv.label || srv.name,
            badge: srv.transport,
            sub: `${srv.user}@${srv.host} · ${srv.baseDir}`,
            rows: sortRows(list.filter((t) => t.serverId === srv.id)),
          }))
          .filter((g) => g.rows.length);

  panel.innerHTML = `<div class="row group-toolbar">
      <span class="muted">分组</span>
      <button class="mini ${mode === 'env' ? 'on' : ''}" data-group="env">按环境</button>
      <button class="mini ${mode === 'server' ? 'on' : ''}" data-group="server">按服务器</button>
      <span class="grow"></span>
      <button class="mini" data-fold="all">${groups.every((g) => isCollapsed(groupKeyOf(mode, g))) ? '全部展开' : '全部折叠'}</button>
      <span class="muted">${list.length} 条部署关系 · ${groups.length} 组</span>
    </div>
    ${groups
      .map((g) => {
        const key = groupKeyOf(mode, g);
        return `<div class="group ${isCollapsed(key) ? 'collapsed' : ''}" data-group-key="${esc(key)}">
        <div class="group-head" data-group-toggle="${esc(key)}" title="点击折叠 / 展开">
          <span class="caret">▾</span>
          <span class="group-name">${esc(g.name)}
            ${g.badge ? `<span class="badge ${g.badge === 'local' ? 'warn' : ''}">${esc(g.badge)}</span>` : ''}
          </span>
          ${g.sub ? `<span class="group-host">${esc(g.sub)}</span>` : ''}
          <span class="group-count">${g.rows.length} 条</span>
        </div>
        <div class="group-body">${targetTable(g.rows, { showServer: mode === 'env', showEnv: mode === 'server' })}</div>
      </div>`;
      })
      .join('')}`;

  panel.onclick = async (e) => {
    const gBtn = e.target.closest('[data-group]');
    if (gBtn) {
      localStorage.setItem('dpdeck.targetGroup', gBtn.dataset.group);
      return renderTargetsPage();
    }
    const head = e.target.closest('.group-head[data-group-toggle]');
    if (head) {
      const nowCollapsed = toggleCollapsed(head.dataset.groupToggle);
      head.closest('.group')?.classList.toggle('collapsed', nowCollapsed);
      return;
    }
    const foldBtn = e.target.closest('[data-fold]');
    if (foldBtn) {
      const keys = groups.map((g) => groupKeyOf(mode, g));
      const allFolded = keys.every((k) => isCollapsed(k));
      setCollapsedBulk(keys, !allFolded);
      return renderTargetsPage();
    }
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const id = btn.closest('tr')?.dataset.id;
    if (!id) return;
    if (btn.dataset.act === 'edit') return editTarget(id);
    if (btn.dataset.act === 'del') {
      if (!confirm('删除这条部署关系？')) return;
      await api(`/api/targets/${id}`, { method: 'DELETE' });
      toast('已删除', 'ok');
      changed();
    }
  };
}

const groupKeyOf = (mode, g) => `targets:${mode}:${g.key}`;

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

/** 表单里的 logXxx 字段 → 部署关系的 log 对象（单个新增 / 编辑 / 批量添加共用） */
const logBody = (v) => {
  const log = {};
  if (v.logSource && v.logSource !== 'file') log.source = v.logSource;
  if (v.logPath) log.path = v.logPath;
  if (v.logSuccess) log.success = v.logSuccess;
  if (v.logFailure) log.failure = v.logFailure;
  if (v.logTimeout !== '' && v.logTimeout != null) log.timeoutSec = Number(v.logTimeout);
  if (v.logGrace !== '' && v.logGrace != null) log.graceSec = Number(v.logGrace);
  return log;
};

const targetBody = (v) => {
  const log = logBody(v);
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
    backup: !!v.backup,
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
    values: { script: './start.sh', scriptArgs: '', logSource: 'file', logPath: 'logs/app.log', backup: false, ...preset },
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
        type: 'checklist',
        required: true,
        full: true,
        help: '勾选要挂到这台服务器上的模块；已有同名关系的会自动跳过',
        options: mods.map((m) => ({
          value: m.id,
          label: m.label || m.name,
          sub: m.path ? shortPath(m.path) : '',
          tag: m.artifact && m.artifact !== 'target/*.jar' ? '多模块产物' : '',
        })),
      },
      { key: 'env', label: '环境分组', type: 'text', placeholder: 'test' },
      { key: 'branch', label: '分支', type: 'text', placeholder: 'develop / auto' },
      {
        key: 'remoteDirTemplate',
        label: '远端目录模板',
        type: 'text',
        full: true,
        placeholder: '{baseDir}/{env}/{module}',
        help: '占位符：{baseDir} {env} {module} {branch} {port}；留空用默认。模板会原样保存，部署时才渲染——以后改服务器部署根目录或环境名不用回来逐条改',
      },
      ...LOG_FIELDS,
    ],
    values: { remoteDirTemplate: '{baseDir}/{env}/{module}' },
    submitText: '批量创建',
    onSubmit: async (vals) => {
      if (!vals.moduleIds?.length) throw new Error('至少选一个模块');
      const r = await api('/api/targets/bulk', { method: 'POST', body: { ...vals, log: logBody(vals) } });
      toast(`已创建 ${r.created.length} 条${r.skipped.length ? `，跳过 ${r.skipped.length} 条（已存在）` : ''}`, 'ok');
      changed();
    },
  });
  return v;
}

/* ==================== 历史 ==================== */
let historyTimer = null;

export async function renderHistoryPage() {
  const tbody = $('#historyTable tbody');
  try {
    const [{ history, retentionDays }, { archived }] = await Promise.all([
      api('/api/history?limit=80'),
      api('/api/runs/archived?limit=80').catch(() => ({ archived: [] })),
    ]);
    S.history = history;

    const sub = $('#historySub');
    if (sub) {
      sub.textContent =
        retentionDays > 0
          ? `每次部署的结果都落盘，只保留最近 ${retentionDays} 天，更早的会在服务启动或下次部署结束后清掉。`
          : '每次部署的结果都落盘，便于回溯「昨天到底发了什么」。';
    }

    // 落盘历史（只有摘要）+ 被关掉的进度存档（有完整现场）合并，按 id 去重
    const byId = new Map();
    for (const h of history) {
      const cur = byId.get(h.id);
      // 同一个 run 可能落盘多条，保留更晚的那条
      if (!cur || String(h.finishedAt || h.createdAt || '') >= String(cur.finishedAt || cur.createdAt || '')) {
        byId.set(h.id, { ...h });
      }
    }
    for (const a of archived || []) {
      const cur = byId.get(a.id);
      if (cur) {
        cur.hasDetail = !!a.hasDetail;
        cur.archivedAt = a.archivedAt;
        cur.interrupted = !!a.interrupted;
        // 存档里是实时状态（部署还在后台跑）时，以存档为准，别显示过期的
        if (a.live) {
          cur.status = a.status;
          cur.durationMs = a.durationMs;
          cur.summary = a.result?.summary || cur.summary || '';
        }
      } else {
        byId.set(a.id, {
          id: a.id,
          createdAt: a.createdAt,
          service: a.service,
          env: a.env,
          branch: a.branch,
          status: a.status,
          durationMs: a.durationMs,
          summary: a.result?.summary || a.error || '',
          error: a.error,
          hasDetail: !!a.hasDetail,
          archivedAt: a.archivedAt,
          interrupted: !!a.interrupted,
          live: !!a.live,
        });
      }
    }
    const rows = [...byId.values()].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));

    if (!rows.length) {
      clearTimeout(historyTimer);
      tbody.innerHTML = `<tr class="empty-row"><td colspan="8">还没有部署记录${
        retentionDays > 0 ? `（只保留最近 ${retentionDays} 天）` : ''
      }</td></tr>`;
      return;
    }
    tbody.innerHTML = rows
      .map(
        (h) => `<tr data-id="${esc(h.id || '')}">
        <td class="mono">${esc(fmtTime(h.createdAt))}</td>
        <td>${esc(h.service)}${h.archivedAt ? ' <span class="badge" title="这条进度是在页面上被关掉的">已关闭</span>' : ''}${
          h.live ? ' <span class="badge warn" title="部署仍在后台执行，跑完后这里会自动更新">后台执行中</span>' : ''
        }${h.interrupted ? ' <span class="badge warn" title="服务重启过，这次部署没有继续执行">已中断</span>' : ''}</td>
        <td>${esc(h.env || '—')}</td>
        <td class="mono">${esc(h.branch || '')}</td>
        <td><span class="pill ${STATUS_CLASS[h.status] || 'idle'}">${STATUS_TEXT[h.status] || h.status}</span></td>
        <td class="mono">${fmtMs(h.durationMs)}</td>
        <td class="ellip" title="${esc(h.summary || h.error || '')}">${esc(h.summary || h.error || '')}</td>
        <td>${h.hasDetail ? '<button class="mini" data-act="detail">详情</button>' : ''}</td>
      </tr>`
      )
      .join('');

    // 还有「被关掉但仍在后台跑」的记录时定时刷新，跑完自动变成最终结果。
    // 详情展开中不刷新，免得把展开的日志收掉。
    clearTimeout(historyTimer);
    if (rows.some((r) => !TERMINAL.has(r.status)) && !tbody.querySelector('.detail-row')) {
      historyTimer = setTimeout(() => renderHistoryPage(), 3000);
    }

    tbody.onclick = async (e) => {
      const btn = e.target.closest('[data-act="detail"]');
      if (!btn) return;
      const tr = btn.closest('tr');
      const id = tr.dataset.id;
      const next = tr.nextElementSibling;
      if (next && next.classList.contains('detail-row')) {
        next.remove();
        btn.textContent = '详情';
        return;
      }
      btn.disabled = true;
      btn.textContent = '加载中…';
      try {
        const { run } = await api(`/api/runs/archived/${id}`);
        const detail = document.createElement('tr');
        detail.className = 'detail-row';
        detail.innerHTML = `<td colspan="8">
          <div class="hist-detail">
            <div class="hd-head">
              <span class="mono">${esc(run.id)}</span>
              <span>${esc(run.label || run.service || '')} · ${esc(run.branch || '')}</span>
              <span class="pill ${STATUS_CLASS[run.status] || 'idle'}">${STATUS_TEXT[run.status] || run.status}</span>
              ${run.live ? '<span class="badge warn">后台执行中，日志还在增长</span>' : ''}
              ${run.interrupted ? '<span class="badge warn">服务重启，已中断</span>' : ''}
              <span class="muted">关闭于 ${esc(fmtTime(run.archivedAt))}</span>
            </div>
            <div class="hd-phases">${(run.phases || [])
              .map((p) => `<span class="hd-ph ${esc(p.status)}">${esc(p.label)}${p.detail ? ` · ${esc(p.detail)}` : ''}</span>`)
              .join('')}</div>
            <div class="log">${(run.log || [])
              .map((l) => `<div class="ln lv-${esc(l.level || 'out')}"><span class="t">${esc((l.t || '').slice(11, 19))}</span><span class="tx">${esc(l.text)}</span></div>`)
              .join('')}</div>
          </div>
        </td>`;
        tr.after(detail);
        btn.textContent = '收起';
      } catch (err) {
        toast(`读取详情失败：${err.message}`, 'err');
        btn.textContent = '详情';
      } finally {
        btn.disabled = false;
      }
    };
  } catch (e) {
    clearTimeout(historyTimer);
    tbody.innerHTML = `<tr class="empty-row"><td colspan="8">读取失败：${esc(e.message)}</td></tr>`;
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
