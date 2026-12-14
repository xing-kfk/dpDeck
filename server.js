#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from './src/store.js';
import { sqliteAvailable, sqliteHint } from './src/db.js';
import { RunStore, TERMINAL } from './src/runs.js';
import { DeployEngine } from './src/deploy.js';
import { createApi, VERSION } from './src/api.js';
import { ensureLayout, layoutOf, resolveDataDir } from './src/paths.js';
import { setWorktreeRoot } from './src/git.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

/**
 * 常驻服务不能因为「日志写不出去」就崩掉。
 * 从 IDE 终端、nohup、supervisor 的管道里启动时，父进程一退出 stdout 管道就断了，
 * 下一次 console.log 会抛 EPIPE —— Node 默认把它当作未捕获异常，整个进程直接退出。
 * 这里把所有输出流的错误吞掉：最多丢一行日志，服务照跑。
 */
function mutePipeErrors(stream) {
  stream.on('error', () => {
    /* EPIPE / ERR_STREAM_DESTROYED 等，一律忽略 */
  });
}
mutePipeErrors(process.stdout);
mutePipeErrors(process.stderr);

function parseArgs(argv) {
  const out = { port: 7788, host: '127.0.0.1', config: null, workspace: null, dataDir: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' || a === '-p') out.port = Number(argv[++i]);
    else if (a === '--host') out.host = argv[++i];
    else if (a === '--config' || a === '-c') out.config = argv[++i];
    else if (a === '--workspace' || a === '-w') out.workspace = argv[++i];
    else if (a === '--data-dir' || a === '-d') out.dataDir = argv[++i];
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--version' || a === '-v') out.version = true;
  }
  return out;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('forbidden');
    return;
  }
  const target = fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(PUBLIC_DIR, 'index.html');
  try {
    const body = fs.readFileSync(target);
    res.writeHead(200, {
      'content-type': MIME[path.extname(target)] || 'application/octet-stream',
      'content-length': body.length,
      // 开发工具场景：宁可每次重取，也不要让浏览器用到旧的前端代码
      'cache-control': 'no-store, must-revalidate',
    });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end('not found');
  }
}

export function createServer({ config, store, engine }) {
  const api = createApi({ config, store, engine });
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    try {
      if (url.pathname.startsWith('/api/')) {
        const handled = await api(req, res, url);
        if (!handled) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'not found' }));
        }
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405);
        res.end('method not allowed');
        return;
      }
      serveStatic(req, res, url.pathname);
    } catch (e) {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    }
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`dpDeck ${VERSION}

用法: node server.js [--port 7788] [--host 127.0.0.1] [--data-dir ./data] [--config dpdeck.db|dpdeck.json] [--workspace /path/to/repo]

  --data-dir  运行时数据根目录（默认 ./data），库/历史/密钥/worktree 都在它下面
              不给   <当前目录>/data
                data/
                  db/dpdeck.db            配置库
                  config/dpdeck.json      配置快照（也是空库时的种子）
                  history/history.jsonl   部署历史
                  history/runs/           部署详情
                  server.json / secret.key / worktrees/
  --config  .db   直接当数据库用
             .json 当种子（只在库为空时导入一次），数据库落在 <data>/db/<同名>.db
  --workspace 代码根目录（默认取库里保存的值）

环境变量: DPDECK_DATA_DIR 数据目录 / DPDECK_CONFIG 配置文件 / DPDECK_PORT 端口`);
    process.exit(0);
  }
  if (args.version) {
    console.log(VERSION);
    process.exit(0);
  }

  if (!sqliteAvailable()) {
    console.error(`\n  ✖ ${sqliteHint()}\n`);
    process.exit(1);
  }

  const cwd = process.cwd();
  const configFile = args.config || process.env.DPDECK_CONFIG || undefined;
  // 所有运行时数据（库/历史/密钥/worktree/server.json）统一在 data 目录下
  const dataDir = resolveDataDir({ dataDir: args.dataDir, baseDir: cwd });
  const layout = ensureLayout(layoutOf(dataDir));
  const config = new Store({ file: configFile, baseDir: cwd, dataDir });
  if (!config.db) {
    console.error(`\n  ✖ 配置不可用：${config.error}\n`);
    process.exit(1);
  }
  if (args.workspace) config.data.workspace = args.workspace;

  setWorktreeRoot(layout.worktreeDir);
  // 历史只留最近 N 天（默认 7）；DPDECK_HISTORY_DAYS=0 表示不清理
  const retentionDays = Number(process.env.DPDECK_HISTORY_DAYS ?? 7);
  const runs = new RunStore({ stateDir: layout.historyDir, retentionDays });
  if (runs.recoveredCount) {
    console.log(`\n  ⚠ 上次进程退出时还有 ${runs.recoveredCount} 条部署没跑完，已在「历史」里标为「已中断」`);
  }
  const engine = new DeployEngine({ config, store: runs });

  const server = createServer({ config, store: runs, engine });
  const port = Number(args.port || process.env.DPDECK_PORT || 7788);

  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      console.error(`\n  端口 ${port} 已被占用。换个端口：node server.js --port 7790\n`);
      process.exit(1);
    }
    throw e;
  });

  server.listen(port, args.host, () => {
    const url = `http://${args.host === '0.0.0.0' ? '127.0.0.1' : args.host}:${port}`;
    try {
      fs.writeFileSync(
        layout.serverFile,
        JSON.stringify({ url, port, pid: process.pid, configFile: config.file, dataDir, workspace: config.data.workspace, version: VERSION, startedAt: new Date().toISOString() }, null, 2)
      );
    } catch {
      /* ignore */
    }
    console.log(`
  dpDeck ${VERSION}  ·  ${url}
  ────────────────────────────────────────────
  数据目录   ${dataDir}
    ├ db       ${path.relative(dataDir, config.dbFile)}${config.seededFrom ? `  （已从 ${path.basename(config.seededFrom)} 导入种子）` : ''}
    ├ history  ${path.relative(dataDir, layout.historyDir)}/${runs.retentionDays ? `  （只保留最近 ${runs.retentionDays} 天）` : '  （不清理）'}
    ├ worktree ${path.relative(dataDir, layout.worktreeDir)}/
    └ secret   ${path.relative(dataDir, layout.secretFile)}
  代码根目录 ${config.data.workspace}${fs.existsSync(config.data.workspace) ? '' : '  ⚠ 目录不存在'}
  配置       ${config.data.servers.length} 台服务器 · ${config.data.modules.length} 个模块 · ${config.data.targets.length} 条部署关系
  ────────────────────────────────────────────
  MCP:  node mcp/dpdeck-mcp.js   （stdio，可直接配到 Claude Code / Cursor / WorkBuddy）
`);
  });

  const shutdown = () => {
    console.log('\n  正在关闭…');
    for (const id of [...engine.active.keys()]) engine.cancel(id);
    // 还没到终态的，一律标成「已中断」并落历史，别让它们重启后凭空消失
    for (const [, run] of [...runs.runs]) {
      if (TERMINAL.has(run.status)) continue;
      try {
        runs.finish(run, 'interrupted', {}, `服务关闭时该部署还在「${run.phase}」阶段，已中止`);
      } catch {
        /* 单条失败不影响退出 */
      }
    }
    config.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGHUP', shutdown);
  // 崩溃也要留下痕迹：不然只有“服务没了”，没有任何线索
  process.on('unhandledRejection', (reason) => {
    console.error(`\n  ✖ 未处理的 Promise 拒绝：${reason?.stack || reason}`);
    console.error('  进程退出，交由 launchd/手动重启（在飞任务会被标成「已中断」）');
  });
  process.on('uncaughtException', (err) => {
    console.error(`\n  ✖ 未捕获异常：${err?.stack || err}`);
    process.exitCode = 1;
    setTimeout(() => process.exit(1), 200);
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main();
}

export { main };
