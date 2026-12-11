import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectPath, scanModules } from './config.js';
import { fsShortcuts, inspectProject, listDir } from './inspect.js';
import { nativePickerBackend, pickDirectory } from './picker.js';
import { gitInfo } from './git.js';
import { Transport } from './transport.js';
import { TERMINAL } from './runs.js';
import { readFileSync } from 'node:fs';
import { TOOLS } from '../mcp/tools.js';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_SCRIPT = path.join(ROOT, 'mcp', 'dpdeck-mcp.js');

function json(res, code, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': buf.length,
    'cache-control': 'no-store',
  });
  res.end(buf);
}

async function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const text = await readBody(req);
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`请求体不是合法 JSON: ${e.message}`);
  }
}

function absPath(input, base) {
  const raw = String(input || '');
  if (!raw) return '';
  if (raw.startsWith('~')) return path.join(process.env.HOME || '', raw.slice(1));
  return path.resolve(base || process.cwd(), raw);
}

export function createApi({ config, store, engine }) {
  return async function handle(req, res, url) {
    const { pathname, searchParams } = url;
    if (!pathname.startsWith('/api/')) return false;

    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'content-type');
    res.setHeader('access-control-allow-methods', 'GET,POST,PUT,DELETE,OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return true;
    }

    const parts = pathname.replace(/^\/api\//, '').split('/').filter(Boolean);
    const [root, id, action] = parts;
    const m = req.method;
    const base = config.data.workspace || process.cwd();

    try {
      /* ==================== 基础 ==================== */
      if (root === 'health') {
        return json(res, 200, {
          ok: true,
          version: VERSION,
          pid: process.pid,
          uptimeSec: Math.round(process.uptime()),
          configFile: config.file,
          legacyFile: config.legacyFile,
          workspace: config.data.workspace,
          configError: config.error,
          active: engine.active.size,
          nativePicker: nativePickerBackend()?.tool || null,
        }), true;
      }

      if (root === 'bundle') {
        return json(res, 200, {
          version: VERSION,
          config: config.view(),
          runs: store.list({ limit: 40 }),
          history: store.recentHistory(30),
          mcp: { script: MCP_SCRIPT, tools: TOOLS.map((t) => ({ name: t.name, title: t.title, description: t.description })) },
          serverTime: new Date().toISOString(),
        }), true;
      }

      /* ==================== 配置读取 ==================== */
      if (root === 'config' && !id && m === 'GET') return json(res, 200, config.view()), true;

      /* ==================== 原始 JSON（高级编辑） ==================== */
      if (root === 'config' && id === 'raw') {
        if (m === 'GET') {
          return json(res, 200, {
            text: config.rawJson(),
            file: config.dbFile,
            dbFile: config.dbFile,
            seedFile: config.seedFile,
            storage: 'sqlite',
          }), true;
        }
        if (m === 'PUT') {
          const body = await readJson(req);
          if (typeof body.text !== 'string') return json(res, 400, { error: '需要 text 字段' }), true;
          const file = config.saveRawJson(body.text);
          return json(res, 200, { ok: true, file, config: config.view() }), true;
        }
      }
      if (root === 'config' && id === 'export' && m === 'POST') {
        const body = await readJson(req).catch(() => ({}));
        const file = config.exportJson(body.file);
        return json(res, 200, { ok: true, file }), true;
      }
      if (root === 'config' && id === 'reload') {
        config.load();
        return json(res, 200, { ok: true, config: config.view() }), true;
      }

      /* ==================== 服务器 ==================== */
      if (root === 'servers') {
        if (!id && m === 'GET') return json(res, 200, { servers: config.view().servers }), true;
        if (!id && m === 'POST') {
          const body = await readJson(req);
          const srv = config.upsertServer(body);
          return json(res, 200, { ok: true, server: config.publicServer(srv), config: config.view() }), true;
        }
        if (id && m === 'PUT') {
          const body = await readJson(req);
          const srv = config.upsertServer({ ...body, id });
          return json(res, 200, { ok: true, server: config.publicServer(srv), config: config.view() }), true;
        }
        if (id && m === 'DELETE') {
          const r = config.deleteServer(id);
          return json(res, 200, { ok: true, ...r, config: config.view() }), true;
        }
        if (id && m === 'GET' && !action) {
          const srv = config.server(id);
          if (!srv) return json(res, 404, { error: '服务器不存在' }), true;
          return json(res, 200, { server: config.publicServer(srv) }), true;
        }
        if (id && (action === 'probe' || action === 'test')) {
          const srv = config.server(id);
          if (!srv) return json(res, 404, { error: '服务器不存在' }), true;
          const probe = await new Transport(config.resolveServer(srv)).probe();
          return json(res, 200, { name: srv.name, label: srv.label || srv.name, ...probe }), true;
        }
      }

      /* ==================== 目录浏览 / 工程探测 ==================== */
      if (root === 'fs' && !id && m === 'GET') {
        const p = absPath(new URL(req.url, 'http://x').searchParams.get('path') || config.data.workspace || '.', base);
        const r = listDir(p);
        return json(res, 200, { ...r, shortcuts: fsShortcuts(config.data.workspace) }), true;
      }
      /* 系统原生「选择文件夹」：只给本机、同源的页面用 */
      if (root === 'pick-dir' && !id && m === 'POST') {
        const remote = req.socket?.remoteAddress || '';
        const isLocal = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
        if (!isLocal) {
          return json(res, 200, {
            ok: false,
            supported: false,
            reason: '不是从本机访问，系统选择框会开在服务器上，没法用',
          }), true;
        }
        const origin = req.headers.origin;
        if (origin) {
          let originHost = '';
          try {
            originHost = new URL(origin).host;
          } catch {
            /* 非法 Origin，当作跨站 */
          }
          if (originHost !== req.headers.host) {
            return json(res, 200, { ok: false, supported: false, reason: '跨站请求已拒绝' }), true;
          }
        }
        const body = await readJson(req);
        const start = body.start ? absPath(body.start, base) : config.data.workspace || '';
        const timeoutSec = Math.min(900, Math.max(5, Number(body.timeoutSec) || 300));
        const r = await pickDirectory({ start, title: body.title || '选择代码目录', timeoutSec });
        return json(res, 200, r), true;
      }
      if (root === 'inspect' && !id && m === 'POST') {
        const body = await readJson(req);
        const p = absPath(body.path || config.data.workspace || '.', base);
        const r = await inspectProject(p);
        return json(res, 200, r), true;
      }

      /* ==================== 模块 ==================== */
      if (root === 'modules') {
        if (!id && m === 'GET') return json(res, 200, { modules: config.view().modules }), true;
        if (!id && m === 'POST') {
          const body = await readJson(req);
          const mod = config.upsertModule(body);
          return json(res, 200, { ok: true, module: mod, config: config.view() }), true;
        }
        if (id === 'inspect' && m === 'POST') {
          const body = await readJson(req);
          const abs = absPath(body.path, base);
          return json(res, 200, { ...inspectPath(abs), absPath: abs }), true;
        }
        if (id && m === 'PUT') {
          const body = await readJson(req);
          const mod = config.upsertModule({ ...body, id });
          return json(res, 200, { ok: true, module: mod, config: config.view() }), true;
        }
        if (id && m === 'DELETE') {
          const r = config.deleteModule(id);
          return json(res, 200, { ok: true, ...r, config: config.view() }), true;
        }
        if (id && action === 'branches') {
          const mod = config.module(id);
          if (!mod) return json(res, 404, { error: '模块不存在' }), true;
          const { repoRoot } = config.moduleResolved(mod);
          if (!repoRoot) return json(res, 200, { branches: [], current: null, error: '不是 git 仓库' }), true;
          const g = await gitInfo(repoRoot);
          return json(res, 200, { branches: g.branches, current: g.current, repoRoot, dirty: g.dirty }), true;
        }
      }

      /* ==================== 部署关系 ==================== */
      if (root === 'targets') {
        if (!id && m === 'GET') return json(res, 200, { targets: config.view().targets }), true;
        if (!id && m === 'POST') {
          const body = await readJson(req);
          const tgt = config.upsertTarget(body);
          return json(res, 200, { ok: true, target: tgt, config: config.view() }), true;
        }
        if (id === 'bulk' && m === 'POST') {
          const body = await readJson(req);
          const r = config.bulkTargets(body);
          return json(res, 200, { ok: true, ...r, config: config.view() }), true;
        }
        if (id && m === 'PUT') {
          const body = await readJson(req);
          const tgt = config.upsertTarget({ ...body, id });
          return json(res, 200, { ok: true, target: tgt, config: config.view() }), true;
        }
        if (id && m === 'DELETE') {
          const r = config.deleteTarget(id);
          return json(res, 200, { ok: true, ...r, config: config.view() }), true;
        }
        if (id && action === 'preview') {
          try {
            const p = config.resolveTarget(id);
            return json(res, 200, {
              ok: true,
              remoteDir: p.remoteDir,
              workDir: p.workDir,
              script: p.script,
              scriptArgs: p.scriptArgs,
              startCommand: p.startCommand,
              buildCommand: p.buildCommand,
              log: p.log,
              warnings: p.warnings,
              server: p.server ? p.server.label : null,
              moduleDir: p.moduleDir,
            }), true;
          } catch (e) {
            return json(res, 200, { ok: false, error: e.message }), true;
          }
        }
      }

      /* ==================== 扫描 / git ==================== */
      if (root === 'scan') {
        const abs = absPath(searchParams.get('path') || '', base) || base;
        const r = scanModules(abs);
        const existing = new Set(config.data.modules.map((x) => x.path));
        // 产物粒度：一个工程打多个 jar 时，每个产物会拆成独立模块（path 相同、artifact 不同），
        // 所以「已导入」要按「工程根 + 产物 glob」判，不能只看工程根
        const existingArt = new Set(config.data.modules.map((x) => `${x.path}\n${x.artifact || ''}`));
        const byPath = new Map();
        for (const x of config.data.modules) {
          if (!byPath.has(x.path)) byPath.set(x.path, []);
          byPath.get(x.path).push(x);
        }
        r.projects = (r.projects || []).map((p) => ({
          ...p,
          imported: existing.has(p.path),
          deployables: (p.deployables || []).map((d) => ({
            ...d,
            imported: existingArt.has(`${p.path}\n${d.glob}`),
            // 同一个工程根已经登记了模块、但产物 glob 不是这个：多半是手工改过 glob，
            // 告诉前端「已有模块 xxx」，别让人以为完全没配过
            others: (byPath.get(p.path) || [])
              .filter((x) => (x.artifact || '') !== d.glob)
              .map((x) => ({ name: x.name, artifact: x.artifact || '' })),
          })),
        }));
        const importedProjects = new Set(r.projects.filter((p) => p.imported).map((p) => p.path));
        r.modules = r.modules.map((mm) => ({
          ...mm,
          // 子模块本身被登记过，或者它所属的工程根已被导入，都算已导入
          imported: existing.has(mm.path) || (!!mm.project && importedProjects.has(mm.project)),
        }));
        return json(res, 200, r), true;
      }

      if (root === 'git') {
        const abs = absPath(searchParams.get('path') || '', base) || base;
        return json(res, 200, await gitInfo(abs)), true;
      }

      /* ==================== 部署 ==================== */
      if (root === 'deploy' && m === 'POST') {
        const body = await readJson(req);
        const targets = Array.isArray(body.targets)
          ? body.targets
          : Array.isArray(body.targetIds)
            ? body.targetIds
            : [];
        if (!targets.length) return json(res, 400, { error: 'targets 不能为空' }), true;
        const out = await engine.deployBatch({
          targets,
          branch: body.branch && body.branch !== 'auto' ? body.branch : undefined,
          mode: body.mode === 'build' ? 'build' : 'deploy',
          concurrency: body.concurrency,
          note: body.note,
        });
        const runs = out.runIds.map((rid) => store.public(store.get(rid)));
        return json(res, 200, { ...out, runs }), true;
      }

      if (root === 'runs' && !id) {
        return json(res, 200, { runs: store.list({ limit: Number(searchParams.get('limit') || 40) }) }), true;
      }

      if (root === 'runs' && id === 'archived') {
        // /api/runs/archived        → 存档列表
        // /api/runs/archived/<id>   → 某条存档的完整现场（含日志）
        if (action) {
          const rec = store.getArchived(action);
          if (!rec) return json(res, 404, { error: '没有这条存档' }), true;
          return json(res, 200, { run: rec }), true;
        }
        return json(res, 200, { archived: store.listArchived(Number(searchParams.get('limit') || 80)) }), true;
      }

      if (root === 'runs' && id) {
        const run = store.get(id);
        if (!run) return json(res, 404, { error: 'run 不存在' }), true;
        if (!action) return json(res, 200, { ...store.public(run), result: run.result, tail: run.log.slice(-200) }), true;

        if (action === 'close' && m === 'POST') {
          // 关闭 ≠ 取消：部署照常在后台跑完，只是页面上不再跟踪
          const rec = store.archive(run);
          return json(res, 200, { ok: true, archived: rec, hasDetail: !!rec?.hasDetail }), true;
        }
        if (action === 'log') {
          const phase = searchParams.get('phase');
          const lines = Number(searchParams.get('lines') || 0);
          let logs = run.log;
          if (phase) logs = logs.filter((l) => l.phase === phase);
          if (lines > 0) logs = logs.slice(-lines);
          return json(res, 200, {
            id: run.id,
            status: run.status,
            log: logs.map((l) => ({ ...l, t: l.t.slice(11, 19) })),
            text: logs.map((l) => l.text).join('\n'),
          }), true;
        }
        if (action === 'cancel') return json(res, 200, { ok: engine.cancel(id) }), true;
        if (action === 'stream') return streamRun(res, run, store), true;
      }

      if (root === 'wait' && m === 'POST') {
        const body = await readJson(req);
        const ids = body.runIds || (body.runId ? [body.runId] : []);
        return json(res, 200, await waitRuns(store, ids, Number(body.timeoutSec || 300))), true;
      }

      if (root === 'history') {
        return json(res, 200, { history: store.recentHistory(Number(searchParams.get('limit') || 40)) }), true;
      }

      if (root === 'mcp') {
        return json(res, 200, { script: MCP_SCRIPT, url: 'http://127.0.0.1:7788', tools: TOOLS }), true;
      }

      return json(res, 404, { error: `未知接口 ${pathname}` }), true;
    } catch (e) {
      return json(res, 400, { error: e.message }), true;
    }
  };
}

function streamRun(res, run, store) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  send('snapshot', { run: store.public(run), log: run.log.slice(-300) });
  if (TERMINAL.has(run.status)) {
    send('run', { run: store.public(run) });
    setTimeout(() => {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }, 80);
    return;
  }
  const unsub = store.subscribe(run.id, (ev) => send(ev.type, ev));
  const hb = setInterval(() => {
    try {
      res.write(': hb\n\n');
    } catch {
      /* ignore */
    }
  }, 15000);
  const close = () => {
    clearInterval(hb);
    unsub();
    try {
      res.end();
    } catch {
      /* ignore */
    }
  };
  res.on('close', close);
}

async function waitRuns(store, ids, timeoutSec) {
  const deadline = Date.now() + timeoutSec * 1000;
  for (;;) {
    const runs = ids.map((id) => store.get(id)).filter(Boolean);
    if (runs.every((r) => TERMINAL.has(r.status))) {
      return {
        done: true,
        runs: runs.map((r) => ({
          id: r.id,
          service: r.service,
          label: r.label,
          env: r.env,
          status: r.status,
          summary: r.result?.summary || null,
          error: r.error,
          pid: r.result?.pid || null,
          branch: r.branch,
          remoteDir: r.result?.remoteDir || null,
          durationMs: r.durationMs,
        })),
      };
    }
    if (Date.now() > deadline) {
      return {
        done: false,
        runs: runs.map((r) => ({
          id: r.id,
          service: r.service,
          label: r.label,
          status: r.status,
          phase: r.phase,
          summary: r.result?.summary || null,
        })),
        message: `等待超时（${timeoutSec}s），部署仍在进行`,
      };
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

export { json, readJson, VERSION };
