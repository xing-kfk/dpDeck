#!/usr/bin/env node
/**
 * dpDeck MCP server（stdio，零依赖）
 *
 * 让 AI 直接完成：查档位 → 打包 → 上传 → 启动 → 看日志 → 报告结果。
 * 传输：stdio + 换行分隔的 JSON-RPC 2.0（MCP 标准）。
 * 后端：优先连本机已经在跑的 dpDeck 服务；没有就自己拉一个。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TOOLS } from './tools.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const VERSION = '0.1.0';
const PROTOCOL = '2024-11-05';

const log = (...a) => process.stderr.write(`[dpdeck-mcp] ${a.join(' ')}\n`);

/* ==================== 后端连接 ==================== */
let backendUrl = null;

function readRuntime() {
  try {
    return JSON.parse(fs.readFileSync(path.join(os.homedir(), '.dpdeck', 'server.json'), 'utf8'));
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
  const args = [path.join(ROOT, 'server.js'), '--port', String(port)];
  if (process.env.DPDECK_CONFIG) args.push('--config', process.env.DPDECK_CONFIG);
  const logFile = path.join(os.homedir(), '.dpdeck', 'mcp-spawn.log');
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const out = fs.openSync(logFile, 'a');
  log(`未发现运行中的服务，启动 ${path.basename(args[0])} :${port}（日志 ${logFile}）`);
  const child = spawn(process.execPath, args, {
    cwd: process.env.DPDECK_HOME || ROOT,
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

async function toolListProfiles(args = {}) {
  const cfg = await call('GET', '/api/config');
  if (cfg.error) throw new Error(`配置有语法错误: ${cfg.error}`);
  const envs = args.env ? cfg.envs.filter((e) => e.name === args.env) : cfg.envs;
  const services = args.service ? cfg.services.filter((s) => s.name === args.service) : cfg.services;

  const lines = [`工作区: ${cfg.workspace}`, `配置文件: ${cfg.file || '(未创建)'}`, ''];
  lines.push(`环境: ${cfg.envs.map((e) => `${e.name}(${e.label})`).join(' · ')}`);
  lines.push(`服务器: ${cfg.servers.map((s) => `${s.name}=${s.user}@${s.host}:${s.port}/${s.baseDir}`).join(' · ') || '无'}`);
  lines.push('', '服务 × 环境：');
  for (const s of services) {
    for (const e of envs) {
      const info = s.envs.find((x) => x.env === e.name);
      if (!info) continue;
      lines.push(
        `- ${s.name} [${e.name}] 模块=${info.module} 机器=${info.serverLabel || '未指定'} 分支=${info.branch} 端口=${info.port || '-'}` +
          (info.warnings && info.warnings.length ? `  ⚠ ${info.warnings.join(';')}` : '')
      );
    }
  }
  return {
    text: lines.join('\n'),
    structured: { workspace: cfg.workspace, envs: cfg.envs, services: cfg.services, servers: cfg.servers },
  };
}

async function toolDeploy(args = {}) {
  const services = Array.isArray(args.services) ? args.services : args.services ? [args.services] : [];
  if (!services.length) throw new Error('services 不能为空');
  if (!args.env) throw new Error('env 不能为空');

  const res = await call('POST', '/api/deploy', {
    services,
    env: args.env,
    branch: args.branch,
    mode: args.mode === 'build' ? 'build' : 'deploy',
    concurrency: args.concurrency,
  });

  const waitSec = args.waitSec === 0 ? 0 : Number(args.waitSec || 300);
  const ids = res.runIds;
  if (!waitSec) {
    return {
      text: [
        `已提交 ${services.length} 个服务的部署任务（env=${args.env}${args.branch ? `, branch=${args.branch}` : ''}）。`,
        `runIds: ${ids.join(', ')}`,
        '用 dpdeck_wait_run 等待结果，或 dpdeck_get_logs 查看实时日志。',
      ].join('\n'),
      structured: { runIds: ids },
    };
  }

  const w = await call('POST', '/api/wait', { runIds: ids, timeoutSec: waitSec });
  const lines = [`部署 ${args.env}${args.branch ? ` @ ${args.branch}` : ''}：${w.done ? '已全部结束' : '等待超时（仍在执行）'}`];
  for (const r of w.runs || []) {
    lines.push(`- [${STATUS_TEXT[r.status] || r.status}] ${r.service}${r.branch ? ` @ ${r.branch}` : ''} · ${r.summary || r.error || ''}` + (r.pid ? ` · pid ${r.pid}` : ''));
  }
  const failed = (w.runs || []).filter((r) => r.status !== 'success');
  if (failed.length) {
    lines.push('', '失败详情：');
    for (const r of failed) {
      const lg = await call('GET', `/api/runs/${r.id}/log?lines=18`);
      lines.push(`--- ${r.service} (${r.id}) ---`);
      lines.push(lg.text);
    }
  }
  return { text: lines.join('\n'), structured: w };
}

async function toolGetRun(args = {}) {
  if (!args.runId) throw new Error('runId 不能为空');
  const run = await call('GET', `/api/runs/${args.runId}`);
  const lines = [
    `${run.service} @ ${run.env} · ${run.branch} · ${STATUS_TEXT[run.status] || run.status}`,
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
  const lines = Number(args.lines || 100);
  const q = new URLSearchParams({ lines: String(lines) });
  if (args.phase) q.set('phase', args.phase);
  const lg = await call('GET', `/api/runs/${args.runId}/log?${q}`);
  const run = await call('GET', `/api/runs/${args.runId}`);
  const abnormal = lg.log.filter((l) => l.level === 'error' || l.level === 'warn').length;
  const head = `# ${run.service} @ ${run.env} · ${run.branch} · ${STATUS_TEXT[run.status] || run.status}` +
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
    lines.push(`- [${STATUS_TEXT[r.status] || r.status}] ${r.service}${r.phase ? ` (${r.phase})` : ''} · ${r.summary || r.error || ''}`);
  }
  return { text: lines.join('\n'), structured: w };
}

async function toolCancelRun(args = {}) {
  if (!args.runId) throw new Error('runId 不能为空');
  const r = await call('POST', `/api/runs/${args.runId}/cancel`);
  return { text: r.ok ? `已取消 ${args.runId}` : `${args.runId} 不存在或已结束`, structured: r };
}

async function toolProbeServer(args = {}) {
  if (args.name) {
    const p = await call('GET', `/api/servers/${encodeURIComponent(args.name)}/probe`);
    return {
      text: p.ok
        ? `${args.name}: 在线 ${p.info.hostname} · ${p.info.kernel} · ${p.info.java} · disk ${p.info.disk} · ${p.info.mvn}`
        : `${args.name}: 不可达 —— ${p.error || '未知错误'}`,
      structured: p,
    };
  }
  const { servers } = await call('GET', '/api/servers');
  const out = [];
  for (const s of servers) {
    const p = await call('GET', `/api/servers/${encodeURIComponent(s.name)}/probe`).catch((e) => ({ ok: false, error: e.message }));
    out.push({
      name: s.name,
      ok: p.ok,
      text: p.ok
        ? `${s.name} (${s.user}@${s.host}): 在线 · ${p.info.hostname} · ${p.info.java} · disk ${p.info.disk}`
        : `${s.name} (${s.user}@${s.host}): 不可达 —— ${p.error || ''}`,
    });
  }
  return { text: out.map((o) => o.text).join('\n'), structured: { servers: out } };
}

async function toolGit() {
  const g = await call('GET', '/api/git');
  if (!g.isRepo) return { text: `不是 git 仓库：${g.error || ''}`, structured: g };
  const lines = [
    `当前分支: ${g.current}${g.dirty ? '（有未提交改动）' : '（工作区干净）'}`,
    `本地分支: ${g.branches.map((b) => b.name).join(', ')}`,
    `远端: ${g.remote || '无'}`,
  ];
  return { text: lines.join('\n'), structured: g };
}

async function toolConfig(args = {}) {
  if ((args.action || 'get') === 'get') {
    const cfg = await call('GET', '/api/config');
    return { text: cfg.raw || '', structured: { file: cfg.file, workspace: cfg.workspace } };
  }
  if (!args.text) throw new Error('action=set 需要 text');
  const r = await call('PUT', '/api/config', { text: args.text });
  return {
    text: `配置已写入 ${r.config.file}：${r.config.services.length} 个服务 · ${r.config.envs.length} 个环境 · ${r.config.servers.length} 台服务器`,
    structured: r.config,
  };
}

const HANDLERS = {
  dpdeck_list_profiles: toolListProfiles,
  dpdeck_deploy: toolDeploy,
  dpdeck_get_run: toolGetRun,
  dpdeck_get_logs: toolGetLogs,
  dpdeck_wait_run: toolWaitRun,
  dpdeck_cancel_run: toolCancelRun,
  dpdeck_probe_server: toolProbeServer,
  dpdeck_git: toolGit,
  dpdeck_config: toolConfig,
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
            'dpDeck 负责多模块后台服务的打包与部署。典型流程：dpdeck_list_profiles 确认服务与环境 → dpdeck_git 确认分支 → dpdeck_deploy(services, env, branch?) 打包并部署（内部会检出分支、Maven 打包、上传、执行启动脚本、tail 日志判定启动是否正常，命中成功标志后自动关闭日志流）→ 若失败用 dpdeck_get_logs 查 watch/build 阶段日志定位原因。',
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
  DPDECK_CONFIG=/path/dpdeck.yaml ...    # 后端自启时使用的配置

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
