/**
 * MCP 通道自测（v2）：模拟 AI 客户端的真实调用顺序
 * initialize → tools/list → list_targets → git → probe → upsert_* → deploy(等待) → get_logs
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupDemo } from '../scripts/gen-demo.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = 7822;
const BASE = `http://127.0.0.1:${PORT}`;

let pass = 0;
let fail = 0;
const out = [];
const ok = (name, cond, detail) => {
  if (cond) {
    pass++;
    out.push(`  ✓ ${name}`);
  } else {
    fail++;
    out.push(`  ✖ ${name}${detail ? `\n      → ${String(detail).slice(0, 600)}` : ''}`);
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHealth(deadline = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < deadline) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return true;
    } catch {
      /* retry */
    }
    await sleep(200);
  }
  return false;
}

function mcpClient() {
  const child = spawn(process.execPath, [path.join(ROOT, 'mcp', 'dpdeck-mcp.js')], {
    cwd: ROOT,
    env: { ...process.env, DPDECK_URL: BASE },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id != null && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  let seq = 1;
  const req = (method, params) =>
    new Promise((resolve) => {
      const id = seq++;
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          resolve({ error: { message: 'timeout' } });
        }
      }, 180000);
    });
  const notify = (method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  const call = async (name, args = {}) => {
    const r = await req('tools/call', { name, arguments: args });
    return { text: r.result?.content?.[0]?.text || '', isError: r.result?.isError, raw: r };
  };
  return { child, req, notify, call };
}

async function main() {
  const info = setupDemo({ quiet: true });
  const server = spawn(
    process.execPath,
    ['server.js', '--data-dir', info.dataDir, '--config', info.config, '--port', String(PORT)],
    {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  let slog = '';
  server.stdout.on('data', (d) => (slog += d));
  server.stderr.on('data', (d) => (slog += d));

  const client = mcpClient();
  const mcpErr = [];
  client.child.stderr.setEncoding('utf8');
  client.child.stderr.on('data', (d) => mcpErr.push(d));
  const pids = [];

  try {
    ok('后端服务可访问', await waitHealth(), slog.slice(-400));

    const init = await client.req('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'e2e-test', version: '0' },
    });
    ok('initialize 返回协议版本', init.result?.protocolVersion === '2024-11-05', JSON.stringify(init).slice(0, 200));
    ok('initialize 声明 tools 能力', !!init.result?.capabilities?.tools);
    client.notify('notifications/initialized');

    const list = await client.req('tools/list', {});
    const names = (list.result?.tools || []).map((t) => t.name);
    ok('tools/list 返回 11 个工具', names.length === 11, names.join(','));
    for (const must of ['dpdeck_list_targets', 'dpdeck_deploy', 'dpdeck_upsert_target', 'dpdeck_probe_server']) {
      ok(`包含工具 ${must}`, names.includes(must));
    }

    // 1. 列配置
    const cfgText = await client.call('dpdeck_list_targets', {});
    ok('list_targets 列出服务器', /服务器 \(2\)/.test(cfgText.text), cfgText.text.slice(0, 300));
    ok('list_targets 列出模块', /模块 \(3\)/.test(cfgText.text));
    ok('list_targets 列出部署关系', /部署关系 \(4\/4\)/.test(cfgText.text), cfgText.text.slice(-300));
    ok('list_targets 带结构化数据', !!cfgText.raw.result?.structuredContent?.targets);
    const sc = cfgText.raw.result?.structuredContent?.targets || [];
    ok(
      '结构化数据里能取到 user-service/test',
      sc.some((t) => t.moduleKey === 'user-service' && t.env === 'test'),
      JSON.stringify(sc.map((t) => `${t.moduleKey}:${t.env}`))
    );

    // 2. git
    const git = await client.call('dpdeck_git', { module: 'user-service' });
    ok('git 工具返回当前分支', /当前分支: develop/.test(git.text), git.text);
    ok('git 工具列出分支', /release\/1\.2/.test(git.text), git.text);

    // 3. 探活
    const probe = await client.call('dpdeck_probe_server', { name: 'demo-01' });
    ok('probe_server 返回在线', /在线/.test(probe.text), probe.text);

    // 4. 用模块名 + 环境部署
    console.log('  ▸ MCP: dpdeck_deploy modules=[user-service] env=test\n');
    const dep = await client.call('dpdeck_deploy', { modules: ['user-service'], env: 'test', waitSec: 120 });
    ok('deploy 未报错', dep.isError === false, dep.text.slice(0, 400));
    ok('deploy 结果成功', /\[成功\]/.test(dep.text), dep.text.slice(0, 400));
    const runId = dep.raw.result?.structuredContent?.runs?.[0]?.id;
    ok('deploy 返回 runId', !!runId);
    const pid = dep.raw.result?.structuredContent?.runs?.[0]?.pid;
    if (pid) pids.push(pid);

    // 5. 日志
    const logs = await client.call('dpdeck_get_logs', { runId, lines: 60 });
    ok('get_logs 返回启动日志', /Started UserServiceApplication/.test(logs.text), logs.text.slice(-300));
    ok('get_logs 标注日志流已关闭', /日志流已关闭/.test(logs.text));
    const watchOnly = await client.call('dpdeck_get_logs', { runId, phase: 'watch', lines: 20 });
    ok('get_logs 支持 phase 过滤', /阶段=watch/.test(watchOnly.text), watchOnly.text.slice(0, 160));

    const st = await client.call('dpdeck_get_run', { runId });
    ok('get_run 返回阶段链路', /解析配置:done/.test(st.text), st.text.slice(0, 200));

    // 6. 失败场景
    const bad = await client.call('dpdeck_deploy', { modules: ['pay-service'], env: 'test', waitSec: 120 });
    ok('失败部署回传失败详情', /启动失败|APPLICATION FAILED TO START/.test(bad.text), bad.text.slice(0, 500));

    // 7. 用 MCP 改配置
    console.log('  ▸ MCP: upsert_server / upsert_target\n');
    const addSrv = await client.call('dpdeck_upsert_server', {
      name: 'mcp-srv',
      label: 'MCP 加的机器',
      host: '10.8.8.8',
      user: 'deploy',
      baseDir: '/data/mcp',
    });
    ok('upsert_server 新建成功', /已保存服务器 mcp-srv/.test(addSrv.text), addSrv.text.slice(0, 200));
    const srvId = addSrv.raw.result?.structuredContent?.id;

    const addTgt = await client.call('dpdeck_upsert_target', {
      serverId: 'mcp-srv',
      moduleId: 'user-service',
      env: 'mcp',
      branch: 'release/1.2',
      port: 7001,
    });
    ok('upsert_target 支持用名称引用', /已保存部署关系/.test(addTgt.text), addTgt.text.slice(0, 300));
    ok('upsert_target 回显远端目录/脚本', /远端目录=.*user-service/.test(addTgt.text), addTgt.text);

    const afterAdd = await client.call('dpdeck_list_targets', { env: 'mcp' });
    ok('新部署关系能在列表里看到', /user-service → mcp-srv/.test(afterAdd.text), afterAdd.text.slice(-300));

    const delSrv = await fetch(`${BASE}/api/servers/${srvId}`, { method: 'DELETE' }).then((r) => r.json());
    ok('删除服务器级联清理部署关系', delSrv.removedTargets === 1, JSON.stringify(delSrv));

    // 8. SSE
    const sse = await fetch(`${BASE}/api/runs/${runId}/stream`);
    ok('SSE 返回 event-stream', (sse.headers.get('content-type') || '').includes('text/event-stream'));
    const reader = sse.body.getReader();
    const chunk = await Promise.race([reader.read(), sleep(4000).then(() => ({ value: null }))]);
    ok('SSE 推送 snapshot', /event: snapshot/.test(chunk.value ? new TextDecoder().decode(chunk.value) : ''));
    reader.cancel().catch(() => {});

    // 9. 未知工具
    const unknown = await client.req('tools/call', { name: 'not_exist', arguments: {} });
    ok('未知工具返回 -32602', unknown.error?.code === -32602, JSON.stringify(unknown));
  } catch (e) {
    fail++;
    out.push(`  ✖ 测试异常: ${e.message}`);
    if (slog) out.push(`    server: ${slog.slice(-600)}`);
    if (mcpErr.length) out.push(`    mcp: ${mcpErr.join('').slice(-600)}`);
  } finally {
    for (const p of pids) {
      try {
        process.kill(p, 'SIGKILL');
      } catch {
        /* ignore */
      }
    }
    client.child.kill('SIGKILL');
    server.kill('SIGKILL');
  }

  console.log(out.join('\n'));
  console.log(`\n  MCP 结果: ${pass} 通过, ${fail} 失败\n`);
  process.exit(fail ? 1 : 0);
}

main();
