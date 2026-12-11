/**
 * MCP 通道自测：模拟 AI 客户端的真实调用顺序
 * initialize → tools/list → list_profiles → deploy(等待) → get_logs
 * 顺带验证 SSE 日志流能否推送事件。
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupDemo } from '../demo/setup-demo.mjs';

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

/** 极简 MCP 客户端：按行写 JSON-RPC，按行读回包 */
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
    new Promise((resolve, reject) => {
      const id = seq++;
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          resolve({ error: { message: 'timeout' } });
        }
      }, 180000);
      child.on('exit', () => reject(new Error('mcp exited')));
    });
  const notify = (method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  return { child, req, notify };
}

async function main() {
  setupDemo({ quiet: true });
  const server = spawn(process.execPath, ['server.js', '--config', 'demo/dpdeck.demo.yaml', '--port', String(PORT)], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let slog = '';
  server.stdout.on('data', (d) => (slog += d));
  server.stderr.on('data', (d) => (slog += d));

  const client = mcpClient();
  const mcpErr = [];
  client.child.stderr.setEncoding('utf8');
  client.child.stderr.on('data', (d) => mcpErr.push(d));

  const spawnedPids = [];
  try {
    ok('后端服务可访问', await waitHealth(), slog.slice(-400));

    // 1. 握手
    const init = await client.req('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'e2e-test', version: '0' },
    });
    ok('initialize 返回协议版本', init.result?.protocolVersion === '2024-11-05', JSON.stringify(init).slice(0, 300));
    ok('initialize 声明 tools 能力', !!init.result?.capabilities?.tools, JSON.stringify(init.result?.capabilities));
    client.notify('notifications/initialized');

    // 2. 工具清单
    const list = await client.req('tools/list', {});
    const names = (list.result?.tools || []).map((t) => t.name);
    ok('tools/list 返回 9 个工具', names.length === 9, names.join(','));
    for (const must of ['dpdeck_deploy', 'dpdeck_get_logs', 'dpdeck_wait_run', 'dpdeck_list_profiles']) {
      ok(`包含工具 ${must}`, names.includes(must));
    }
    ok('每个工具都有 inputSchema', (list.result?.tools || []).every((t) => t.inputSchema?.type === 'object'));

    // 3. 列档位
    const profiles = await client.req('tools/call', { name: 'dpdeck_list_profiles', arguments: {} });
    const pText = profiles.result?.content?.[0]?.text || '';
    ok('list_profiles 输出了服务矩阵', /user-service \[test\]/.test(pText), pText.slice(0, 400));
    ok('list_profiles 输出了分支信息', /分支=auto|分支=release/.test(pText), pText.slice(0, 400));
    ok('list_profiles 返回结构化数据', !!profiles.result?.structuredContent?.services);

    // 4. git
    const git = await client.req('tools/call', { name: 'dpdeck_git', arguments: {} });
    ok('git 工具返回当前分支', /当前分支: develop/.test(git.result?.content?.[0]?.text || ''), git.result?.content?.[0]?.text);

    // 5. 真正部署（AI 最核心的调用）
    console.log('  ▸ MCP: dpdeck_deploy user-service → test（等待结果）\n');
    const dep = await client.req('tools/call', {
      name: 'dpdeck_deploy',
      arguments: { services: ['user-service'], env: 'test', waitSec: 120 },
    });
    const dText = dep.result?.content?.[0]?.text || '';
    ok('deploy 工具成功返回', dep.result?.isError === false, JSON.stringify(dep).slice(0, 500));
    ok('deploy 结果里是成功状态', /\[成功\] user-service/.test(dText), dText.slice(0, 500));
    const runId = dep.result?.structuredContent?.runs?.[0]?.id;
    ok('deploy 返回 runId', !!runId, JSON.stringify(dep.result?.structuredContent));
    const pid = dep.result?.structuredContent?.runs?.[0]?.pid;
    if (pid) spawnedPids.push(pid);

    // 6. 读日志
    const logs = await client.req('tools/call', { name: 'dpdeck_get_logs', arguments: { runId, lines: 60 } });
    const lText = logs.result?.content?.[0]?.text || '';
    ok('get_logs 返回启动成功日志', /Started UserServiceApplication/.test(lText), lText.slice(-400));
    ok('get_logs 标记了日志流已关闭', /日志流已关闭/.test(lText), lText.slice(-300));

    const watchOnly = await client.req('tools/call', { name: 'dpdeck_get_logs', arguments: { runId, phase: 'watch', lines: 30 } });
    ok('get_logs 支持 phase 过滤', /阶段=watch/.test(watchOnly.result?.content?.[0]?.text || ''), String(watchOnly.result?.content?.[0]?.text || '').slice(0, 200));

    // 7. 状态查询
    const st = await client.req('tools/call', { name: 'dpdeck_get_run', arguments: { runId } });
    ok('get_run 返回阶段链路', /解析配置:done/.test(st.result?.content?.[0]?.text || ''), st.result?.content?.[0]?.text);

    // 8. 失败服务 → 错误必须可读
    const bad = await client.req('tools/call', {
      name: 'dpdeck_deploy',
      arguments: { services: ['pay-service'], env: 'test', waitSec: 120 },
    });
    const bText = bad.result?.content?.[0]?.text || '';
    ok('失败部署把失败详情带回来了', /启动失败|APPLICATION FAILED TO START/.test(bText), bText.slice(0, 600));

    // 9. SSE 日志流
    const runIdForSse = runId;
    const sseRes = await fetch(`${BASE}/api/runs/${runIdForSse}/stream`);
    ok('SSE 返回 event-stream', (sseRes.headers.get('content-type') || '').includes('text/event-stream'), sseRes.headers.get('content-type'));
    const reader = sseRes.body.getReader();
    const chunk = await Promise.race([reader.read(), sleep(4000).then(() => ({ value: null }))]);
    const sseText = chunk.value ? new TextDecoder().decode(chunk.value) : '';
    ok('SSE 推送了 snapshot 事件', /event: snapshot/.test(sseText), sseText.slice(0, 200));
    reader.cancel().catch(() => {});

    // 10. 未知工具
    const unknown = await client.req('tools/call', { name: 'not_exist', arguments: {} });
    ok('未知工具返回 -32602', unknown.error?.code === -32602, JSON.stringify(unknown));
  } catch (e) {
    fail++;
    out.push(`  ✖ 测试异常: ${e.message}`);
    if (slog) out.push(`    server: ${slog.slice(-600)}`);
    if (mcpErr.length) out.push(`    mcp: ${mcpErr.join('').slice(-600)}`);
  } finally {
    for (const pid of spawnedPids) {
      try {
        process.kill(pid, 'SIGKILL');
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
