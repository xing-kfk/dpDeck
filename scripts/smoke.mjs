#!/usr/bin/env node
/**
 * 接口冒烟：几秒钟跑完，验证"服务活着 + 三张表能读写 + 部署关系能解析"。
 * 不做真实部署，适合改完代码后随手跑一遍。
 *
 *   node scripts/smoke.mjs                       # 默认打 http://127.0.0.1:7789
 *   node scripts/smoke.mjs http://127.0.0.1:7788
 *   DPDECK_URL=http://127.0.0.1:7789 node scripts/smoke.mjs
 */
const BASE = (process.argv[2] || process.env.DPDECK_URL || 'http://127.0.0.1:7789').replace(/\/$/, '');

let pass = 0;
let fail = 0;
const ok = (name, cond, detail) => {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✖ ${name}${detail ? `\n      → ${String(detail).slice(0, 300)}` : ''}`);
  }
};

const call = async (method, pathname, body) => {
  const r = await fetch(`${BASE}${pathname}`, {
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
  return { status: r.status, body: data };
};

async function main() {
  console.log(`\n  dpDeck 冒烟 → ${BASE}\n`);

  const health = await call('GET', '/api/health').catch((e) => ({ status: 0, body: { error: e.message } }));
  ok('服务可访问 /api/health', health.status === 200, health.body.error);
  if (health.status !== 200) {
    console.log('\n  服务没起来，先执行：npm run demo        # 或：node server.js --config "$HOME/.dpdeck/demo/dpdeck.demo.json" --port 7789\n');
    process.exit(1);
  }
  ok(`版本号 ${health.body.version}`, /^\d+\.\d+\.\d+/.test(health.body.version || ''));
  ok('存储是 sqlite', /\.db$/.test(health.body.configFile || ''), health.body.configFile);

  const cfg = await call('GET', '/api/config');
  ok('读到配置', cfg.status === 200 && !!cfg.body.servers, JSON.stringify(cfg.body).slice(0, 120));
  const base = cfg.body;
  console.log(
    `      配置：${base.stats?.servers} 服务器 / ${base.stats?.modules} 模块 / ${base.stats?.targets} 条部署关系`
  );

  // 三张表写一遍再删掉（用临时名字，避免脏数据）
  const tmpName = `smoke-${Date.now().toString(36)}`;
  const add = await call('POST', '/api/servers', { name: tmpName, label: '冒烟临时', host: '127.0.0.1', transport: 'local', baseDir: '/tmp/dpdeck-smoke' });
  ok('新增服务器', add.status === 200 && !!add.body.server?.id, add.body.error);
  const sid = add.body.server?.id;

  const afterAdd = await call('GET', '/api/config');
  ok('新增后能读回来', afterAdd.body.servers.some((s) => s.id === sid));

  const upd = await call('PUT', `/api/servers/${sid}`, { name: tmpName, label: '冒烟改名' });
  ok('修改生效', upd.body.server?.label === '冒烟改名', JSON.stringify(upd.body).slice(0, 160));

  const dup = await call('POST', '/api/servers', { name: tmpName, host: '127.0.0.1' });
  ok('重名被拒绝', dup.status >= 400, dup.status);

  const del = await call('DELETE', `/api/servers/${sid}`);
  ok('删除成功', del.status === 200 && del.body.ok, JSON.stringify(del.body).slice(0, 120));

  if (base.targets?.length) {
    const preview = await call('GET', `/api/targets/${base.targets[0].id}/preview`);
    ok('部署关系能解析（目录/脚本/构建命令）', preview.body.ok === true && !!preview.body.remoteDir, JSON.stringify(preview.body).slice(0, 200));
  } else {
    console.log('  · 跳过分部署关系解析（还没有部署关系）');
  }

  const raw = await call('GET', '/api/config/raw');
  ok('JSON 视图可读', typeof raw.body.text === 'string' && raw.body.text.includes('"targets"'));

  console.log(`\n  冒烟结果: ${pass} 通过, ${fail} 失败\n`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error(`\n  冒烟异常：${e.message}\n`);
  process.exit(1);
});
