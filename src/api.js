import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanWorkspace } from './config.js';
import { gitInfo } from './git.js';
import { Transport } from './transport.js';
import { TERMINAL } from './runs.js';
import { TOOLS } from '../mcp/tools.js';

const VERSION = '0.1.0';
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

async function readBody(req, limit = 2 * 1024 * 1024) {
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
    const [root, a, b] = parts;

    try {
      // ---------- 基础 ----------
      if (root === 'health') {
        return json(res, 200, {
          ok: true,
          version: VERSION,
          pid: process.pid,
          uptimeSec: Math.round(process.uptime()),
          configFile: config.file,
          workspace: config.workspace,
          workspaceExists: fs.existsSync(config.workspace),
          configError: config.error,
          active: engine.active.size,
        }), true;
      }

      if (root === 'bundle') {
        const info = await gitInfo(config.workspace);
        return json(res, 200, {
          version: VERSION,
          config: config.view(),
          git: info,
          runs: store.list({ limit: 40 }),
          history: store.recentHistory(30),
          mcp: { script: MCP_SCRIPT, tools: TOOLS.map((t) => ({ name: t.name, description: t.description })) },
          serverTime: new Date().toISOString(),
        }), true;
      }

      if (root === 'mcp') {
        return json(res, 200, { script: MCP_SCRIPT, tools: TOOLS }), true;
      }

      // ---------- 配置 ----------
      if (root === 'config' && req.method === 'GET') {
        return json(res, 200, config.view()), true;
      }
      if (root === 'config' && req.method === 'PUT') {
        const body = await readJson(req);
        if (typeof body.text !== 'string') return json(res, 400, { error: '需要 text 字段' }), true;
        config.saveRaw(body.text);
        return json(res, 200, { ok: true, config: config.view() }), true;
      }
      if (root === 'config' && a === 'reload') {
        config.load();
        return json(res, 200, { ok: true, config: config.view() }), true;
      }
      if (root === 'scan') {
        const res1 = scanWorkspace(config.workspace);
        const known = new Set(Object.keys(config.services));
        res1.modules = res1.modules.map((m) => ({ ...m, imported: known.has(m.artifactId) }));
        return json(res, 200, res1), true;
      }

      // ---------- git ----------
      if (root === 'git') {
        return json(res, 200, await gitInfo(config.workspace)), true;
      }

      // ---------- 部署 ----------
      if (root === 'deploy' && req.method === 'POST') {
        const body = await readJson(req);
        const services = Array.isArray(body.services) ? body.services : body.service ? [body.service] : [];
        const env = body.env;
        if (!services.length) return json(res, 400, { error: 'services 不能为空' }), true;
        if (!env) return json(res, 400, { error: 'env 不能为空' }), true;
        const out = await engine.deployBatch({
          services,
          env,
          branch: body.branch && body.branch !== 'auto' ? body.branch : undefined,
          mode: body.mode === 'build' ? 'build' : 'deploy',
          concurrency: body.concurrency,
          note: body.note,
        });
        const runs = out.runIds.map((id) => store.public(store.get(id)));
        return json(res, 200, { ...out, runs }), true;
      }

      if (root === 'runs' && !a) {
        return json(res, 200, { runs: store.list({ limit: Number(searchParams.get('limit') || 40) }) }), true;
      }

      if (root === 'runs' && a) {
        const run = store.get(a);
        if (!run) return json(res, 404, { error: 'run 不存在' }), true;

        if (!b) return json(res, 200, { ...store.public(run), result: run.result, tail: run.log.slice(-200) }), true;

        if (b === 'log') {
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

        if (b === 'cancel') {
          const ok = engine.cancel(a);
          return json(res, 200, { ok }), true;
        }

        if (b === 'stream') {
          return streamRun(res, run, store), true;
        }
      }

      if (root === 'wait' && req.method === 'POST') {
        const body = await readJson(req);
        const ids = body.runIds || (body.runId ? [body.runId] : []);
        const timeoutSec = Number(body.timeoutSec || 300);
        const out = await waitRuns(store, ids, timeoutSec);
        return json(res, 200, out), true;
      }

      if (root === 'history') {
        return json(res, 200, { history: store.recentHistory(Number(searchParams.get('limit') || 40)) }), true;
      }

      // ---------- 服务器 ----------
      if (root === 'servers') {
        if (!a) {
          const list = Object.keys(config.servers).map((n) => {
            const s = config.resolveServer(n);
            return { name: n, label: s.label, transport: s.transport, host: s.host, port: s.port, user: s.user, baseDir: s.baseDir };
          });
          return json(res, 200, { servers: list }), true;
        }
        const server = config.resolveServer(a);
        if (!server) return json(res, 404, { error: `服务器不存在: ${a}` }), true;
        if (b === 'probe') return json(res, 200, await new Transport(server).probe()), true;
        return json(res, 200, server), true;
      }

      return json(res, 404, { error: `未知接口 ${pathname}` }), true;
    } catch (e) {
      return json(res, 500, { error: e.message }), true;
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

  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  // 回放已有日志 + 当前状态，保证「刷新页面不丢日志」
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
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const runs = ids.map((id) => store.get(id)).filter(Boolean);
    if (runs.every((r) => TERMINAL.has(r.status))) {
      return {
        done: true,
        runs: runs.map((r) => ({
          id: r.id,
          service: r.service,
          status: r.status,
          summary: r.result?.summary || null,
          error: r.error,
          pid: r.result?.pid || null,
          branch: r.branch,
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
