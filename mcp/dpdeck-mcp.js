#!/usr/bin/env node
/**
 * dpDeck MCP server（stdio，零依赖）
 *
 * 让 AI 直接完成：查档位 → 打包 → 上传 → 启动 → 看日志 → 报告结果。
 * 传输：stdio + 换行分隔的 JSON-RPC 2.0（MCP 标准）。
 * 后端：优先连本机已经在跑的 dpDeck 服务；没有就自己拉一个。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TOOLS } from './tools.js';
import { layoutOf, resolveDataDir } from '../src/paths.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const PROTOCOL = '2024-11-05';

// 数据目录跟服务端同一套解析规则：DPDECK_DATA_DIR > <项目>/data
const HOME = process.env.DPDECK_HOME || ROOT;
const LAYOUT = layoutOf(resolveDataDir({ baseDir: HOME }));

const log = (...a) => process.stderr.write(`[dpdeck-mcp] ${a.join(' ')}\n`);

/* ==================== 后端连接 ==================== */
let backendUrl = null;

function readRuntime() {
  try {
    return JSON.parse(fs.readFileSync(LAYOUT.serverFile, 'utf8'));
  } catch {
    return null;
  }
}

async function health(url, timeoutMs = 1200) {
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    const r = await fetch(`${url}/api/health`, { signal: ctl.signal });
    clearTimeout(t);
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

async function ensureBackend() {
  if (backendUrl && (await health(backendUrl))) return backendUrl;

  const candidates = [];
  if (process.env.DPDECK_URL) candidates.push(process.env.DPDECK_URL.replace(/\/$/, ''));
  const rt = readRuntime();
  if (rt?.url) candidates.push(rt.url);
  candidates.push('http://127.0.0.1:7788');

  for (const url of candidates) {
    if (await health(url)) {
      backendUrl = url;
      log(`使用已有服务 ${url}`);
      return url;
    }
  }

  // 自己拉一个（端口来自 DPDECK_URL 或默认 7788）
  const target = candidates[0];
  const port = new URL(target).port || '7788';
  const args = [path.join(ROOT, 'server.js'), '--port', String(port), '--data-dir', LAYOUT.root];
  if (process.env.DPDECK_CONFIG) args.push('--config', process.env.DPDECK_CONFIG);
  const logFile = LAYOUT.mcpLogFile;
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const out = fs.openSync(logFile, 'a');
  log(`未发现运行中的服务，启动 ${path.basename(args[0])} :${port}（日志 ${logFile}）`);
  const child = spawn(process.execPath, args, {
    cwd: HOME,
    detached: true,
    stdio: ['ignore', out, out],
    env: process.env,
  });
  child.unref();

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (await health(target)) {
      backendUrl = target;
      log(`服务已就绪 ${target}`);
      return target;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`无法启动 dpDeck 服务（${target}），请手动运行：node server.js --port ${port}`);
}

async function call(method, pathname, body) {
  const base = await ensureBackend();
  const r = await fetch(`${base}${pathname}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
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

/* ==================== 工具实现 ==================== */
const STATUS_TEXT = {
  queued: '排队',
  running: '进行中',
  success: '成功',
  failed: '失败',
  timeout: '超时',
  canceled: '已取消',
};

async function loadConfig() {
  const cfg = await call('GET', '/api/config');
  if (cfg.error) throw new Error(`配置有语法错误: ${cfg.error}`);
  return cfg;
}

const one = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);

async function toolListTargets(args = {}) {
  const cfg = await loadConfig();
  const lines = [`代码根目录: ${cfg.workspace}`, `配置文件: ${cfg.file}`, ''];

  lines.push(`服务器 (${cfg.servers.length})`);
  for (const s of cfg.servers) {
    lines.push(
      `- ${s.name}${s.label && s.label !== s.name ? `（${s.label}）` : ''} = ${s.user}@${s.host}:${s.port} · 部署根目录 ${s.baseDirResolved || s.baseDir} · ${s.targetsCount} 条部署关系`
    );
  }

  lines.push('', `模块 (${cfg.modules.length})`);
  for (const m of cfg.modules) {
    lines.push(
      `- ${m.name}${m.label && m.label !== m.name ? `（${m.label}）` : ''} · 路径 ${m.absPath} · 构建 ${m.build?.tool || 'maven'} · 产物 ${m.artifact || ''}${
        m.exists ? '' : '  ⚠ 路径不存在'
      }`
    );
  }

  const filtered = cfg.targets.filter(
    (t) =>
      (!args.env || t.env === args.env) &&
      (!args.server || t.serverKey === args.server || t.serverName === args.server || t.serverId === args.server)
  );
  lines.push('', `部署关系 (${filtered.length}/${cfg.targets.length})`);
  for (const t of filtered) {
    lines.push(
      `- [${t.id}] ${t.moduleKey} → ${t.serverKey} · 环境=${t.env || '未分组'} · 分支=${t.branch || 'auto'} · 目录=${t.remoteDirResolved} · 脚本=${t.scriptResolved} · 端口=${
        t.port ?? '-'
      }${t.error ? `  ⚠ ${t.error}` : ''}`
    );
  }
  return {
    text: lines.join('\n'),
    structured: { workspace: cfg.workspace, servers: cfg.servers, modules: cfg.modules, targets: filtered },
  };
}

async function resolveTargetIds(args) {
  const direct = one(args.targetIds).filter(Boolean);
  if (direct.length) return direct;
  const mods = one(args.modules).map((m) => String(m).toLowerCase());
  if (!mods.length) throw new Error('targetIds 或 modules 至少给一个');
  const cfg = await loadConfig();
  const hits = cfg.targets.filter(
    (t) =>
      (mods.includes(String(t.moduleKey).toLowerCase()) || mods.includes(String(t.id).toLowerCase())) &&
      (!args.env || t.env === args.env)
  );
  if (!hits.length) {
    throw new Error(`没有匹配的部署关系：modules=${mods.join(',')}${args.env ? ` env=${args.env}` : ''}。先用 dpdeck_list_targets 看看有哪些。`);
  }
  return hits.map((t) => t.id);
}

async function toolDeploy(args = {}) {
  const ids = await resolveTargetIds(args);
  const res = await call('POST', '/api/deploy', {
    targets: ids,
    branch: args.branch,
    mode: args.mode === 'build' ? 'build' : 'deploy',
    concurrency: args.concurrency,
  });

  const waitSec = args.waitSec === 0 ? 0 : Number(args.waitSec || 300);
  if (!waitSec) {
    return {
      text: [
        `已提交 ${ids.length} 条部署任务。`,
        `runIds: ${res.runIds.join(', ')}`,
        '用 dpdeck_wait_run 等待结果，或 dpdeck_get_logs 查看实时日志。',
      ].join('\n'),
      structured: { runIds: res.runIds, targets: ids },
    };
  }

  const w = await call('POST', '/api/wait', { runIds: res.runIds, timeoutSec: waitSec });
  const lines = [`部署 ${ids.length} 条：${w.done ? '已全部结束' : '等待超时（仍在执行）'}`];
  for (const r of w.runs || []) {
    lines.push(
      `- [${STATUS_TEXT[r.status] || r.status}] ${r.label || r.service}${r.env ? ` @ ${r.env}` : ''}${
        r.branch ? ` 分支=${r.branch}` : ''
      } · ${r.summary || r.error || ''}${r.pid ? ` · pid ${r.pid}` : ''}`
    );
  }
  // 取消/跳过不算失败，不再往「失败详情」里塞日志
  const failed = (w.runs || []).filter((r) => r.status !== 'success' && r.status !== 'canceled' && r.status !== 'skipped');
  if (failed.length) {
    lines.push('', '失败详情（最后 18 行）：');
    for (const r of failed) {
      const lg = await call('GET', `/api/runs/${r.id}/log?lines=18`);
      lines.push(`--- ${r.label || r.service} (${r.id}) ---`, lg.text);
    }
  }
  return { text: lines.join('\n'), structured: w };
}

async function toolGetRun(args = {}) {
  if (!args.runId) throw new Error('runId 不能为空');
  const run = await call('GET', `/api/runs/${args.runId}`);
  const lines = [
    `${run.label || run.service} @ ${run.env} · ${run.branch} · ${STATUS_TEXT[run.status] || run.status}`,
    `阶段: ${(run.phases || []).map((p) => `${p.label}:${p.status}`).join(' → ')}`,
    `摘要: ${run.result?.summary || run.error || '-'}`,
  ];
  if (run.result?.remoteFile) lines.push(`远端: ${run.result.remoteFile}`);
  if (run.result?.pid) lines.push(`pid: ${run.result.pid}`);
  if (run.result?.commit) lines.push(`commit: ${run.result.commit}`);
  if (run.durationMs) lines.push(`耗时: ${(run.durationMs / 1000).toFixed(1)}s`);
  if (args.includeLog) {
    const lg = await call('GET', `/api/runs/${args.runId}/log?lines=80`);
    lines.push('', '最后 80 行日志：', lg.text);
  }
  return { text: lines.join('\n'), structured: run };
}

async function toolGetLogs(args = {}) {
  if (!args.runId) throw new Error('runId 不能为空');
  const q = new URLSearchParams({ lines: String(Number(args.lines || 100)) });
  if (args.phase) q.set('phase', args.phase);
  const lg = await call('GET', `/api/runs/${args.runId}/log?${q}`);
  const run = await call('GET', `/api/runs/${args.runId}`);
  const abnormal = lg.log.filter((l) => l.level === 'error' || l.level === 'warn').length;
  const head =
    `# ${run.label || run.service} @ ${run.env} · ${run.branch} · ${STATUS_TEXT[run.status] || run.status}` +
    `${args.phase ? ` · 阶段=${args.phase}` : ''} · 共 ${lg.log.length} 行（异常/告警 ${abnormal} 行）`;
  return {
    text: `${head}\n\n${lg.text || '(暂无日志)'}`,
    structured: { runId: args.runId, status: run.status, abnormal, lines: lg.log.length },
  };
}

async function toolWaitRun(args = {}) {
  const ids = args.runIds || (args.runId ? [args.runId] : []);
  if (!ids.length) throw new Error('runIds 不能为空');
  const w = await call('POST', '/api/wait', { runIds: ids, timeoutSec: Number(args.timeoutSec || 300) });
  const lines = [w.done ? '全部结束' : '等待超时（仍在执行）'];
  for (const r of w.runs || []) {
    lines.push(`- [${STATUS_TEXT[r.status] || r.status}] ${r.label || r.service}${r.phase ? ` (${r.phase})` : ''} · ${r.summary || r.error || ''}`);
  }
  return { text: lines.join('\n'), structured: w };
}

async function toolCancelRun(args = {}) {
  if (!args.runId) throw new Error('runId 不能为空');
  const r = await call('POST', `/api/runs/${args.runId}/cancel`);
  return { text: r.ok ? `已取消 ${args.runId}` : `${args.runId} 不存在或已结束`, structured: r };
}

async function toolProbeServer(args = {}) {
  const cfg = await loadConfig();
  const list = args.name ? cfg.servers.filter((s) => s.name === args.name || s.id === args.name || s.label === args.name) : cfg.servers;
  if (!list.length) throw new Error(`没有找到服务器: ${args.name || '(未配置任何服务器)'}`);
  const out = [];
  for (const s of list) {
    const p = await call('GET', `/api/servers/${s.id}/probe`).catch((e) => ({ ok: false, error: e.message }));
    out.push({
      name: s.name,
      ok: p.ok,
      text: p.ok
        ? `${s.name}（${s.user}@${s.host}）在线 · ${p.info.hostname} · ${p.info.java} · 磁盘 ${p.info.disk}`
        : `${s.name}（${s.user}@${s.host}）不可达 —— ${p.error || ''}`,
    });
  }
  return { text: out.map((o) => o.text).join('\n'), structured: { servers: out } };
}

async function toolGit(args = {}) {
  const cfg = await loadConfig();
  let target = cfg.workspace;
  if (args.module) {
    const m = cfg.modules.find((x) => x.name === args.module || x.id === args.module || x.label === args.module);
    if (!m) throw new Error(`模块不存在: ${args.module}`);
    target = m.gitRoot || m.absPath || m.path;
  }
  const g = await call('GET', `/api/git?path=${encodeURIComponent(target)}`);
  if (!g.isRepo) return { text: `不是 git 仓库（${target}）：${g.error || ''}`, structured: g };
  return {
    text: [
      `目录: ${target}`,
      `当前分支: ${g.current}${g.dirty ? '（有未提交改动）' : '（工作区干净）'}`,
      `本地分支: ${g.branches.map((b) => b.name).join(', ')}`,
      `远端: ${g.remote || '无'}`,
    ].join('\n'),
    structured: g,
  };
}

async function toolUpsertServer(args = {}) {
  const body = { ...args };
  const r = body.id
    ? await call('PUT', `/api/servers/${body.id}`, body)
    : await call('POST', '/api/servers', body);
  const s = r.server;
  return {
    text: `已保存服务器 ${s.name}（${s.id}）：${s.user}@${s.host}:${s.port} · 部署根目录 ${s.baseDir}`,
    structured: s,
  };
}

async function toolUpsertModule(args = {}) {
  const body = { ...args };
  const r = body.id ? await call('PUT', `/api/modules/${body.id}`, body) : await call('POST', '/api/modules', body);
  const m = r.module;
  return {
    text: `已保存模块 ${m.name}（${m.id}）：路径 ${m.path} · 构建 ${m.build?.tool} · 产物 ${m.artifact}`,
    structured: m,
  };
}

async function toolUpsertTarget(args = {}) {
  const cfg = await loadConfig();
  const findBy = (list, v) => list.find((x) => x.id === v || x.name === v || x.label === v);
  const srv = findBy(cfg.servers, args.serverId);
  const mod = findBy(cfg.modules, args.moduleId);
  if (!srv) throw new Error(`服务器不存在: ${args.serverId}`);
  if (!mod) throw new Error(`模块不存在: ${args.moduleId}`);

  const body = { ...args, serverId: srv.id, moduleId: mod.id };
  const r = body.id ? await call('PUT', `/api/targets/${body.id}`, body) : await call('POST', '/api/targets', body);
  const t = r.target;
  const preview = await call('GET', `/api/targets/${t.id}/preview`).catch(() => ({}));
  return {
    text: [
      `已保存部署关系 [${t.id}]：${mod.name} → ${srv.name}`,
      `环境=${t.env || '未分组'} · 分支=${t.branch || 'auto'} · 端口=${t.port ?? '-'}`,
      `远端目录=${preview.remoteDir || t.remoteDir || '(默认)'} · 启动脚本=${preview.script || t.script || './start.sh'}`,
      preview.buildCommand ? `构建命令=${preview.buildCommand}` : '',
      (preview.warnings || []).length ? `⚠ ${preview.warnings.join('；')}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
    structured: t,
  };
}

const HANDLERS = {
  dpdeck_list_targets: toolListTargets,
  dpdeck_deploy: toolDeploy,
  dpdeck_get_run: toolGetRun,
  dpdeck_get_logs: toolGetLogs,
  dpdeck_wait_run: toolWaitRun,
  dpdeck_cancel_run: toolCancelRun,
  dpdeck_probe_server: toolProbeServer,
  dpdeck_git: toolGit,
  dpdeck_upsert_server: toolUpsertServer,
  dpdeck_upsert_module: toolUpsertModule,
  dpdeck_upsert_target: toolUpsertTarget,
};

/* ==================== JSON-RPC ==================== */
function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}
function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handle(msg) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  try {
    switch (method) {
      case 'initialize':
        return reply(id, {
          protocolVersion: params?.protocolVersion && /^\d{4}-\d{2}-\d{2}$/.test(params.protocolVersion) ? params.protocolVersion : PROTOCOL,
          capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
          serverInfo: { name: 'dpdeck', version: VERSION, title: 'dpDeck 部署控制台' },
          instructions:
            'dpDeck 负责多模块后台服务的打包与部署。典型流程：dpdeck_list_targets 看清服务器/模块/部署关系 → dpdeck_git 确认分支 → dpdeck_deploy(targetIds 或 modules+env) 打包并部署（内部会检出分支、打包、上传、执行启动脚本、tail 日志判定启动是否正常，命中成功标志后自动关闭日志流）→ 失败用 dpdeck_get_logs 查 watch/build 阶段日志定位原因。要改配置用 dpdeck_upsert_server / dpdeck_upsert_module / dpdeck_upsert_target。',
        });

      case 'notifications/initialized':
      case 'notifications/cancelled':
      case 'initialized':
        return;

      case 'ping':
        return reply(id, {});

      case 'tools/list':
        return reply(id, { tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: { title: t.title, readOnlyHint: /list|get|git|probe/.test(t.name) } })) });

      case 'tools/call': {
        const name = params?.name;
        const fn = HANDLERS[name];
        if (!fn) return replyError(id, -32602, `未知工具: ${name}`);
        try {
          const out = await fn(params?.arguments || {});
          const content = [{ type: 'text', text: out.text || '' }];
          const result = { content, isError: false };
          if (out.structured !== undefined) result.structuredContent = out.structured;
          return reply(id, result);
        } catch (e) {
          return reply(id, { content: [{ type: 'text', text: `执行失败：${e.message}` }], isError: true });
        }
      }

      case 'resources/list':
        return reply(id, { resources: [] });
      case 'prompts/list':
        return reply(id, { prompts: [] });

      default:
        if (isNotification) return;
        return replyError(id, -32601, `不支持的方法: ${method}`);
    }
  } catch (e) {
    if (!isNotification) replyError(id, -32603, e.message);
  }
}

/* ==================== 启动 ==================== */
function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stderr.write(`dpDeck MCP server ${VERSION}

stdio 模式的 MCP server，供 Claude Code / Cursor / WorkBuddy / Codex 等客户端调用。

用法:
  node mcp/dpdeck-mcp.js                 # 标准 stdio 模式
  DPDECK_URL=http://127.0.0.1:7788 ...   # 指定后端
  DPDECK_CONFIG=/path/dpdeck.db ...      # 后端自启时使用的配置（.db 或 .json 种子）

工具: ${TOOLS.map((t) => t.name).join(', ')}
`);
    process.exit(0);
  }
  if (argv.includes('--list-tools')) {
    process.stdout.write(`${TOOLS.map((t) => `${t.name}\t${t.title}`).join('\n')}\n`);
    process.exit(0);
  }

  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        log(`收到非法 JSON: ${line.slice(0, 120)}`);
        continue;
      }
      handle(msg);
    }
  });
  process.stdin.on('end', () => process.exit(0));
  process.on('uncaughtException', (e) => log(`未捕获异常: ${e.message}`));
  log(`已启动 (pid ${process.pid})，等待客户端消息…`);
}

main();
