/**
 * 运行时数据目录：dpDeck 的所有落盘文件都放在**一个地方**，不再散落在家目录。
 *
 * 优先级：--data-dir > DPDECK_DATA_DIR > <当前目录>/data
 *
 * 布局（以默认 <项目>/data 为例）：
 *   data/db/dpdeck.db            配置库（servers / modules / targets / meta）
 *   data/config/dpdeck.json      配置快照：导出的落点，也是库为空时的种子
 *   data/history/history.jsonl   部署历史摘要，一行一次
 *   data/history/runs/<id>.json  部署详情存档（含日志）
 *   data/server.json             当前进程 url/port/pid，MCP 靠它找服务
 *   data/secret.key              密码加密密钥（0600，不进 git）
 *   data/worktrees/<仓库>/<分支>  按分支打包用的临时 worktree，用完就删
 *   data/mcp-spawn.log           MCP 自动拉起服务时的日志
 *   data/demo/                   演示环境（gen-demo 生成，可随时删）
 */
import fs from 'node:fs';
import path from 'node:path';
import { expandHome } from './util.js';

/** 默认数据目录名（在 --data-dir 未指定时使用） */
export const DATA_DIR_NAME = 'data';

/** 数据库文件名 */
export const DB_FILE = 'dpdeck.db';

/**
 * 解析数据根目录的绝对路径。
 * @param {{dataDir?:string, baseDir?:string}} opts
 */
export function resolveDataDir({ dataDir, baseDir } = {}) {
  const base = baseDir || process.cwd();
  const raw = dataDir || process.env.DPDECK_DATA_DIR || '';
  const abs = raw ? expandHome(raw, base) : path.join(base, DATA_DIR_NAME);
  return path.resolve(abs);
}

/**
 * 数据目录下的固定布局。所有模块都从这里取路径，别再自己拼。
 * @param {string} dataDir 绝对路径
 */
export function layoutOf(dataDir) {
  const root = path.resolve(dataDir);
  return {
    root,
    dbDir: path.join(root, 'db'),
    dbFile: path.join(root, 'db', DB_FILE),
    configDir: path.join(root, 'config'),
    configFile: path.join(root, 'config', 'dpdeck.json'),
    historyDir: path.join(root, 'history'),
    historyFile: path.join(root, 'history', 'history.jsonl'),
    runsDir: path.join(root, 'history', 'runs'),
    serverFile: path.join(root, 'server.json'),
    secretFile: path.join(root, 'secret.key'),
    worktreeDir: path.join(root, 'worktrees'),
    mcpLogFile: path.join(root, 'mcp-spawn.log'),
    demoDir: path.join(root, 'demo'),
  };
}

/**
 * 库为空时自动找种子文件。统一优先 data/config/dpdeck.json，
 * 其次兼容项目根的 dpdeck.json（老习惯：放仓库里一起进 git）。
 * @returns {string|null}
 */
export function findSeed(layout, baseDir) {
  const candidates = [
    layout.configFile,
    path.join(layout.root, 'dpdeck.json'),
    path.join(baseDir || process.cwd(), 'dpdeck.json'),
  ];
  return candidates.find((f) => fs.existsSync(f)) || null;
}

/** 把布局里该建的目录建好（db / config / history / runs / worktrees） */
export function ensureLayout(layout, { demo = false } = {}) {
  for (const dir of [layout.dbDir, layout.configDir, layout.historyDir, layout.runsDir, layout.worktreeDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (demo) fs.mkdirSync(layout.demoDir, { recursive: true });
  return layout;
}
