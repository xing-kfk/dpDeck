/**
 * 端到端自测（v2 数据模型）：不依赖真实服务器、不联网、不跑 Maven。
 * 覆盖：按部署关系批量部署 / 启动失败识别 / 独立 worktree 切分支 / 仅打包 / 三张表 CRUD / 扫描
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupDemo } from '../scripts/gen-demo.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const PORT = 7821;
const BASE = `http://127.0.0.1:${PORT}`;

let pass = 0;
let fail = 0;
const results = [];

function ok(name, cond, detail) {
  if (cond) {
    pass++;
    results.push(`  ✓ ${name}`);
  } else {
    fail++;
    results.push(`  ✖ ${name}${detail ? `\n      → ${String(detail).slice(0, 500)}` : ''}`);
  }
}

const api = async (p, opts) => {
  const r = await fetch(`${BASE}${p}`, opts);
  const text = await r.text();
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = text;
  }
  return { status: r.status, body };
};
const post = (p, body) => api(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const put = (p, body) => api(p, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const del = (p) => api(p, { method: 'DELETE' });

async function waitHealth(deadlineMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < deadlineMs) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return true;
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function main() {
  const info = setupDemo({ quiet: true });
  console.log(`\n  dpDeck E2E (v2) · 演示目录 ${info.workspace}\n`);

  const child = spawn(
    'node',
    ['server.js', '--data-dir', info.dataDir, '--config', info.config, '--port', String(PORT)],
    {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  let serverLog = '';
  child.stdout.on('data', (d) => (serverLog += d));
  child.stderr.on('data', (d) => (serverLog += d));

  const spawnedPids = [];
  const findT = (cfg, name) => cfg.targets.find((t) => t.moduleKey === name && t.env === 'test');

  try {
    const up = await waitHealth();
    ok('服务启动并可访问 /api/health', up, serverLog.slice(-500));
    if (!up) throw new Error('服务未能启动');

    const health = await api('/api/health');
    ok(`健康检查版本号与 package.json 一致（${PKG_VERSION}）`, health.body.version === PKG_VERSION, health.body.version);

    // ---------- 三张表 ----------
    const b = await api('/api/bundle');
    const cfg = b.body.config;
    ok('解析出 2 台服务器', cfg.servers.length === 2, JSON.stringify(cfg.servers.map((s) => s.name)));
    ok('解析出 3 个模块', cfg.modules.length === 3, JSON.stringify(cfg.modules.map((m) => m.name)));
    ok('解析出 4 条部署关系', cfg.targets.length === 4, JSON.stringify(cfg.targets.map((t) => t.id)));
    ok(
      '模块路径都解析成功',
      cfg.modules.every((m) => m.exists && m.isRepo),
      JSON.stringify(cfg.modules.map((m) => `${m.name}:${m.exists}/${m.isRepo}`))
    );
    ok('部署关系都无解析错误', cfg.targets.every((t) => !t.error), JSON.stringify(cfg.targets.filter((t) => t.error)));
    ok('服务器统计了部署关系数', cfg.servers.every((s) => s.targetsCount > 0), JSON.stringify(cfg.servers.map((s) => s.targetsCount)));

    // ---------- 1. 批量部署（成功链路）----------
    console.log('  ▸ 第一批：user-service + order-service → test\n');
    const tUser = findT(cfg, 'user-service');
    const tOrder = findT(cfg, 'order-service');
    const tPay = findT(cfg, 'pay-service');
    ok('取到 user/order/pay 三条部署关系', !!(tUser && tOrder && tPay));

    const d1 = await post('/api/deploy', { targets: [tUser.id, tOrder.id], concurrency: 2 });
    ok('POST /api/deploy 返回 runIds', Array.isArray(d1.body.runIds) && d1.body.runIds.length === 2, JSON.stringify(d1.body));
    const w1 = await post('/api/wait', { runIds: d1.body.runIds, timeoutSec: 90 });
    for (const r of w1.body.runs || []) {
      ok(`${r.label || r.service} 部署成功`, r.status === 'success', `${r.status} · ${r.error || r.summary}`);
    }

    const detail = await api(`/api/runs/${d1.body.runIds[0]}`);
    ok(
      '状态机走完全部阶段',
      detail.body.phases?.every((p) => p.status === 'done' || p.status === 'skipped'),
      JSON.stringify(detail.body.phases?.map((p) => `${p.key}:${p.status}`))
    );
    ok('记录了产物与远端路径', !!detail.body.result?.artifactName && !!detail.body.result?.remoteFile);
    ok('拿到了进程 pid', !!detail.body.result?.pid, String(detail.body.result?.pid));
    ok('结果里带部署关系 id', detail.body.result?.targetId === tUser.id, detail.body.result?.targetId);
    if (detail.body.result?.pid) spawnedPids.push(detail.body.result.pid);

    const logs = await api(`/api/runs/${d1.body.runIds[0]}/log`);
    ok('日志出现启动成功标志', /Started \w+Application in [0-9.]+ seconds/.test(logs.body.text), logs.body.text.slice(-200));
    ok('命中标志后主动关闭日志流', /日志流已关闭/.test(logs.body.text));
    ok('注入了环境与分支变量', /env=test branch=develop/.test(logs.body.text), logs.body.text.slice(0, 300));
    ok('jar 确实上传到远端目录', fs.existsSync(detail.body.result.remoteFile), detail.body.result.remoteFile);
    ok('start.sh 一并上传', fs.existsSync(path.join(path.dirname(detail.body.result.remoteFile), 'start.sh')));

    // ---------- 2. 启动失败识别 ----------
    console.log('  ▸ 第二批：pay-service（启动失败）\n');
    const d2 = await post('/api/deploy', { targets: [tPay.id] });
    const w2 = await post('/api/wait', { runIds: d2.body.runIds, timeoutSec: 90 });
    ok('启动失败判定为 failed', w2.body.runs?.[0]?.status === 'failed', `${w2.body.runs?.[0]?.status} · ${w2.body.runs?.[0]?.error}`);
    const d2log = await api(`/api/runs/${d2.body.runIds[0]}/log`);
    ok('失败原因可读', /APPLICATION FAILED TO START/.test(d2log.body.text) || /启动失败/.test(d2log.body.text));

    // ---------- 3. 不同分支 → worktree ----------
    console.log('  ▸ 第三批：staging（release/1.2，独立 worktree）\n');
    const tStaging = cfg.targets.find((t) => t.env === 'staging');
    ok('找到 staging 部署关系', !!tStaging);
    const d3 = await post('/api/deploy', { targets: [tStaging.id] });
    const w3 = await post('/api/wait', { runIds: d3.body.runIds, timeoutSec: 90 });
    ok('staging 部署成功', w3.body.runs?.[0]?.status === 'success', w3.body.runs?.[0]?.error);
    const d3run = await api(`/api/runs/${d3.body.runIds[0]}`);
    ok('实际使用分支 release/1.2', d3run.body.branch === 'release/1.2', d3run.body.branch);
    const d3log = await api(`/api/runs/${d3.body.runIds[0]}/log`);
    ok('走了独立 worktree', /worktree/.test(d3log.body.text));
    const gAfter = await api(`/api/git?path=${encodeURIComponent(info.workspace)}`);
    ok('工作区仍停在 develop', gAfter.body.current === 'develop', gAfter.body.current);
    if (d3run.body.result?.pid) spawnedPids.push(d3run.body.result.pid);

    // ---------- 4. 仅打包 ----------
    const d4 = await post('/api/deploy', { targets: [tOrder.id], mode: 'build' });
    const w4 = await post('/api/wait', { runIds: d4.body.runIds, timeoutSec: 60 });
    ok('仅打包模式成功并跳过上传/启动', w4.body.runs?.[0]?.status === 'success', JSON.stringify(w4.body.runs?.[0]));

    // ---------- 5. 历史 ----------
    const hist = await api('/api/history');
    ok('历史已落盘（≥4 条）', (hist.body.history || []).length >= 4, String((hist.body.history || []).length));

    // ---------- 6. 三张表 CRUD ----------
    console.log('  ▸ 第四批：配置 CRUD\n');
    const s1 = await post('/api/servers', { name: 'e2e-srv', label: 'E2E 临时机', host: '10.9.9.9', user: 'deploy', baseDir: '/data/e2e' });
    ok('新增服务器', !!s1.body.server?.id, JSON.stringify(s1.body));
    const sid = s1.body.server?.id;
    ok('重名被拒绝', (await post('/api/servers', { name: 'e2e-srv', host: '1.1.1.1' })).status >= 400);
    ok('缺 host 被拒绝', (await post('/api/servers', { name: 'e2e-nohost' })).status >= 400);

    const s2 = await put(`/api/servers/${sid}`, { name: 'e2e-srv', label: '改过的名字' });
    ok('修改服务器标签', s2.body.server?.label === '改过的名字', s2.body.server?.label);

    const bulk = await post('/api/targets/bulk', {
      serverId: sid,
      moduleIds: [tUser.moduleId],
      env: 'e2e',
      branch: 'develop',
      remoteDirTemplate: '{baseDir}/{env}/{module}',
    });
    ok('批量添加部署关系', bulk.body.created?.length === 1, JSON.stringify(bulk.body));
    // 模板必须原样入库：现在渲染掉的话，以后改服务器 baseDir / 改环境名就得逐条手改
    ok(
      '远端目录模板原样保存（不提前渲染）',
      bulk.body.created?.[0]?.remoteDir === '{baseDir}/{env}/{module}',
      bulk.body.created?.[0]?.remoteDir
    );
    const bulk2 = await post('/api/targets/bulk', { serverId: sid, moduleIds: [tUser.moduleId], env: 'e2e' });
    ok('重复挂载被跳过', bulk2.body.created?.length === 0 && bulk2.body.skipped?.length === 1, JSON.stringify(bulk2.body));

    const newTgt = bulk.body.created?.[0];
    const preview = await api(`/api/targets/${newTgt.id}/preview`);
    ok(
      '预览把模板渲染成完整目录',
      preview.body.ok === true && preview.body.remoteDir === '/data/e2e/e2e/user-service',
      JSON.stringify(preview.body)
    );

    const tUpd = await put(`/api/targets/${newTgt.id}`, { branch: 'main', port: 9999 });
    ok('修改部署关系分支/端口', tUpd.body.target?.branch === 'main' && tUpd.body.target?.port === 9999);

    const dDel = await del(`/api/servers/${sid}`);
    ok('删除服务器级联删除关系', dDel.body.removedTargets === 1, JSON.stringify(dDel.body));
    ok('服务器已消失', !(dDel.body.config?.servers || []).some((s) => s.id === sid));

    // ---------- 7. 扫描 ----------
    const scan = await api(`/api/scan?path=${encodeURIComponent(info.workspace)}`);
    ok(
      '扫描出 3 个模块且标记已导入',
      scan.body.modules?.length === 3 && scan.body.modules.every((m) => m.imported),
      JSON.stringify(scan.body.modules?.map((m) => `${m.artifactId}:${m.imported}`))
    );

    // ---------- 8. 原始 JSON ----------
    const raw = await api('/api/config/raw');
    ok('能读出原始 JSON', String(raw.body.text || '').includes('"targets"'), String(raw.body.text).slice(0, 60));
    ok('写入非法 JSON 被拒绝', (await put('/api/config/raw', { text: '{bad' })).status >= 400);
  } catch (e) {
    fail++;
    results.push(`  ✖ 测试异常中断: ${e.message}`);
    if (serverLog) results.push(`    server log:\n${serverLog.slice(-800)}`);
  } finally {
    for (const pid of spawnedPids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* 已退出 */
      }
    }
    child.kill('SIGKILL');
  }

  console.log(results.join('\n'));
  console.log(`\n  结果: ${pass} 通过, ${fail} 失败\n`);
  process.exit(fail ? 1 : 0);
}

main();
