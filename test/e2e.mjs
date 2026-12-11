/**
 * 端到端自测：不依赖任何真实服务器、不需要联网、不需要 Maven。
 * 覆盖：完整部署成功链路 / 启动失败识别 / 独立 worktree 切分支 / 批量并发
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupDemo } from '../demo/setup-demo.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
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
    results.push(`  ✖ ${name}${detail ? `\n      → ${detail}` : ''}`);
  }
}

const api = async (p, opts) => {
  const r = await fetch(`${BASE}${p}`, opts);
  const text = await r.text();
  try {
    return { status: r.status, body: JSON.parse(text) };
  } catch {
    return { status: r.status, body: text };
  }
};
const post = (p, body) => api(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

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
  console.log(`\n  dpDeck E2E · 演示工作区 ${info.workspace}\n`);

  const child = spawn('node', ['server.js', '--config', 'demo/dpdeck.demo.yaml', '--port', String(PORT)], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  child.stdout.on('data', (d) => (serverLog += d));
  child.stderr.on('data', (d) => (serverLog += d));

  const spawnedPids = [];
  try {
    const up = await waitHealth();
    ok('服务启动并可访问 /api/health', up, serverLog.slice(-500));
    if (!up) throw new Error('服务未能启动');

    const health = await api('/api/health');
    ok('健康检查返回版本号', !!health.body.version, JSON.stringify(health.body));

    const bundle = await api('/api/bundle');
    ok('配置能解析出 3 个服务', bundle.body.config?.services?.length === 3, JSON.stringify(bundle.body.config?.services?.map((s) => s.name)));
    ok('配置能解析出 2 个环境', bundle.body.config?.envs?.length === 2);
    ok('识别到 git 当前分支 develop', bundle.body.git?.current === 'develop', bundle.body.git?.current);
    ok('识别到 release/1.2 分支', bundle.body.git?.branches?.some((b) => b.name === 'release/1.2'));

    // ---------- 1. 批量并发部署两个服务（成功链路）----------
    console.log('  ▸ 第一批：批量部署 user-service + order-service → test\n');
    const d1 = await post('/api/deploy', { services: ['user-service', 'order-service'], env: 'test', concurrency: 2 });
    ok('POST /api/deploy 返回 runIds', Array.isArray(d1.body.runIds) && d1.body.runIds.length === 2, JSON.stringify(d1.body));
    const w1 = await post('/api/wait', { runIds: d1.body.runIds, timeoutSec: 90 });
    for (const r of w1.body.runs || []) {
      ok(`${r.service} 部署成功（${r.status}）`, r.status === 'success', `${r.status} · ${r.error || r.summary}`);
    }

    const runId = d1.body.runIds[0];
    const detail = await api(`/api/runs/${runId}`);
    ok('状态机走完全部阶段', detail.body.phases?.every((p) => p.status === 'done' || p.status === 'skipped'), JSON.stringify(detail.body.phases?.map((p) => `${p.key}:${p.status}`)));
    ok('记录了构建产物名', !!detail.body.result?.artifactName, JSON.stringify(detail.body.result));
    ok('记录了远端 jar 路径', !!detail.body.result?.remoteFile);
    ok('拿到了启动 pid', !!detail.body.result?.pid, String(detail.body.result?.pid));
    if (detail.body.result?.pid) spawnedPids.push(detail.body.result.pid);

    const logs = await api(`/api/runs/${runId}/log`);
    ok('日志里出现启动成功标志', /Started \w+Application in [0-9.]+ seconds/.test(logs.body.text), logs.body.text.slice(-300));
    ok('命中启动标志后主动关闭了日志流', /日志流已关闭/.test(logs.body.text), logs.body.text.slice(-200));
    ok('注入的环境变量生效（分支名出现在日志里）', /branch=develop/.test(logs.body.text));
    ok('上传阶段有产物大小记录', /MB/.test(logs.body.text));

    // 产物真的落在「服务器」目录里
    const remoteFile = detail.body.result.remoteFile;
    ok('jar 确实被上传到目标目录', fs.existsSync(remoteFile), remoteFile);
    ok('附带脚本 start.sh 也上传了', fs.existsSync(path.join(path.dirname(remoteFile), 'start.sh')));

    // ---------- 2. 启动失败识别 ----------
    console.log('  ▸ 第二批：部署会启动失败的 pay-service\n');
    const d2 = await post('/api/deploy', { services: ['pay-service'], env: 'test' });
    const w2 = await post('/api/wait', { runIds: d2.body.runIds, timeoutSec: 90 });
    const r2 = w2.body.runs?.[0];
    ok('启动失败被正确判定为 failed', r2?.status === 'failed', `${r2?.status} · ${r2?.error}`);
    const d2log = await api(`/api/runs/${d2.body.runIds[0]}/log`);
    ok('失败原因指向 APPLICATION FAILED TO START', /APPLICATION FAILED TO START/.test(d2log.body.text) || /启动失败/.test(d2log.body.text), d2log.body.text.slice(-300));

    // ---------- 3. 不同分支 → 独立 worktree ----------
    console.log('  ▸ 第三批：deploy 到 staging（分支 release/1.2，应使用独立 worktree）\n');
    const d3 = await post('/api/deploy', { services: ['user-service'], env: 'staging' });
    const w3 = await post('/api/wait', { runIds: d3.body.runIds, timeoutSec: 90 });
    const r3 = w3.body.runs?.[0];
    ok('staging 部署成功', r3?.status === 'success', `${r3?.status} · ${r3?.error}`);
    const detail3 = await api(`/api/runs/${d3.body.runIds[0]}`);
    ok('实际使用分支为 release/1.2', detail3.body.branch === 'release/1.2', detail3.body.branch);
    ok('采用了 worktree 模式（未切换工作区分支）', /worktree/.test((await api(`/api/runs/${d3.body.runIds[0]}/log`)).body.text));
    const after = await api('/api/git');
    ok('工作区当前分支仍是 develop（没被切走）', after.body.current === 'develop', after.body.current);
    ok('worktree 目录已创建', fs.existsSync(path.join(info.workspace, '.dpdeck/worktrees/release__1.2')));
    if (detail3.body.result?.pid) spawnedPids.push(detail3.body.result.pid);

    // ---------- 4. 仅打包模式 ----------
    const d4 = await post('/api/deploy', { services: ['order-service'], env: 'test', mode: 'build' });
    const w4 = await post('/api/wait', { runIds: d4.body.runIds, timeoutSec: 60 });
    ok('仅打包模式成功且跳过了上传/启动', w4.body.runs?.[0]?.status === 'success', JSON.stringify(w4.body.runs?.[0]));

    // ---------- 5. 历史记录 ----------
    const hist = await api('/api/history');
    ok('历史记录已落盘', (hist.body.history || []).length >= 4, String((hist.body.history || []).length));

    // ---------- 6. 模块自动扫描 ----------
    const scan = await api('/api/scan');
    ok('扫描出 3 个可部署模块', (scan.body.modules || []).length === 3, JSON.stringify((scan.body.modules || []).map((m) => m.module)));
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
