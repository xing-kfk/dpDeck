/**
 * 生成演示环境（v2 数据模型）。产物写在 <项目根>/data/demo/，跟其他运行时数据在一起，不进 git。
 * 真实代码在哪跟这里无关 —— 模块路径由数据库（页面「模块」）配置。
 *
 *   node scripts/gen-demo.mjs        # 可用 DPDECK_DEMO_DIR=/path 换位置
 * 产物（整个目录就是一个独立的 data 目录，不会碰正式的 data/db）：
 *  - <demo>/workspace        一个多模块「单仓」：2 个正常服务 + 1 个启动失败的服务
 *  - <demo>/hosts/           模拟服务器目录（transport: local，不需要真 SSH）
 *  - <demo>/config/dpdeck.json 种子数据（三张表），首次启动导入 <demo>/db/dpdeck.db
 *
 * 用它可以在没有任何服务器的情况下完整跑通「打包 → 上传 → 启动 → 看日志 → 关流」。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
// 演示产物 = 一个独立的 data 目录（项目内 data/demo），可用 DPDECK_DEMO_DIR 换位置
const DEMO = process.env.DPDECK_DEMO_DIR
  ? path.resolve(process.env.DPDECK_DEMO_DIR)
  : path.join(ROOT, 'data', 'demo');
const WS = path.join(DEMO, 'workspace');
const HOSTS = path.join(DEMO, 'hosts');
const SEED = path.join(DEMO, 'config', 'dpdeck.json');
const DB_DIR = path.join(DEMO, 'db');

const POM = (artifactId, name, port) => `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <parent>
    <groupId>com.demo</groupId>
    <artifactId>demo-parent</artifactId>
    <version>1.0.0</version>
  </parent>
  <artifactId>${artifactId}</artifactId>
  <name>${name}</name>
  <description>demo module for dpDeck (port ${port})</description>
  <packaging>jar</packaging>
</project>
`;

const START_OK = (appName, label) => `#!/usr/bin/env bash
# 模拟一个 Spring Boot 服务的启动脚本：写日志 + 常驻进程
set -u
mkdir -p logs
echo $$ > logs/app.pid
LOG=logs/app.log
: > "$LOG"
say() { echo "$(date +%H:%M:%S) $*" >> "$LOG"; }
say "[main] Starting ${appName} (label=${label} env=$DPDECK_ENV branch=$DPDECK_BRANCH commit=$DPDECK_COMMIT)"
say "[main] jar = $DPDECK_JAR"
say "[main] The following 1 profile is active: \\"$DPDECK_ENV\\""
sleep 2
say "[main] Tomcat initialized with port(s): $DPDECK_PORT (http)"
sleep 2
say "[main] Tomcat started on port(s): $DPDECK_PORT (http) with context path ''"
say "[main] Started ${appName} in 3.128 seconds (JVM running for 3.9)"
while true; do sleep 10; done
`;

const START_FAIL = (appName) => `#!/usr/bin/env bash
# 模拟一个启动失败的服务：端口占用 → Spring Boot 报错退出
set -u
mkdir -p logs
echo $$ > logs/app.pid
LOG=logs/app.log
: > "$LOG"
say() { echo "$(date +%H:%M:%S) $*" >> "$LOG"; }
say "[main] Starting ${appName} (env=$DPDECK_ENV branch=$DPDECK_BRANCH)"
say "[main] Configuring Tomcat on port $DPDECK_PORT"
sleep 1
say "[main] ***************************"
say "[main] APPLICATION FAILED TO START"
say "[main] ***************************"
say "[main] Web server failed to start. Port $DPDECK_PORT was already in use."
exit 1
`;

function sh(p, content, mode = 0o755) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, { mode });
}

const SERVICES = [
  { dir: 'user-service', label: '用户服务', port: 8081, broken: false },
  { dir: 'order-service', label: '订单服务', port: 8082, broken: false },
  { dir: 'pay-service', label: '支付服务（演示启动失败）', port: 8083, broken: true },
];

const BUILD_CMD = (broken) =>
  broken
    ? "echo '[INFO] compiling {module}...'; mkdir -p {module}/target; echo 'jar' > {module}/target/$(basename {module})-1.0.0.jar; echo '[INFO] BUILD SUCCESS'"
    : "echo '[INFO] compiling {module} on {branch}...'; sleep 1; mkdir -p {module}/target; echo 'jar: {module} {branch}' > {module}/target/$(basename {module})-1.0.0.jar; echo '[INFO] BUILD SUCCESS'";

export function setupDemo({ quiet = false } = {}) {
  fs.mkdirSync(DEMO, { recursive: true });
  fs.rmSync(WS, { recursive: true, force: true });
  fs.rmSync(HOSTS, { recursive: true, force: true });
  // 清掉旧库和旧历史，保证演示从干净状态开始（首次启动会用 JSON 种子导入）
  fs.rmSync(DB_DIR, { recursive: true, force: true });
  fs.rmSync(path.join(DEMO, 'history'), { recursive: true, force: true });
  fs.mkdirSync(WS, { recursive: true });
  fs.mkdirSync(HOSTS, { recursive: true });
  fs.mkdirSync(path.dirname(SEED), { recursive: true });

  fs.writeFileSync(
    path.join(WS, 'pom.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.demo</groupId>
  <artifactId>demo-parent</artifactId>
  <version>1.0.0</version>
  <packaging>pom</packaging>
  <properties><java.version>17</java.version></properties>
</project>
`
  );

  for (const s of SERVICES) {
    const dir = path.join(WS, s.dir);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'pom.xml'), POM(s.dir, s.dir, s.port));
    fs.mkdirSync(path.join(dir, 'src/main/java/com/demo'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src/main/java/com/demo/Application.java'),
      `package com.demo;\n\npublic class Application {\n  public static void main(String[] a) {\n    System.out.println("${s.dir} starting");\n  }\n}\n`
    );
    const pascal = (x) => x.split(/[-_]/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('');
    sh(
      path.join(dir, 'start.sh'),
      s.broken ? START_FAIL(`${pascal(s.dir)}Application`) : START_OK(`${pascal(s.dir)}Application`, s.label)
    );
  }

  const git = (...args) => execFileSync('git', args, { cwd: WS, stdio: 'pipe' }).toString();
  git('init', '-q', '-b', 'develop');
  git('config', 'user.email', 'demo@dpdeck.local');
  git('config', 'user.name', 'dpDeck Demo');
  git('add', '-A');
  git('commit', '-q', '-m', 'feat: demo 多模块仓库');
  git('checkout', '-q', '-b', 'release/1.2');
  fs.appendFileSync(path.join(WS, 'user-service/README.md'), '# release 1.2\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'chore: release 1.2 分支');
  git('checkout', '-q', 'develop');

  const servers = [
    {
      id: 'srv_demo01',
      name: 'demo-01',
      label: '本地演示机 01',
      transport: 'local',
      host: '127.0.0.1',
      port: 22,
      user: 'deploy',
      keyPath: '',
      password: '',
      baseDir: './hosts/demo',
      sshOptions: [],
      javaHome: '',
      note: '演练用：把本机目录当作远端服务器',
    },
    {
      id: 'srv_demo02',
      name: 'demo-02',
      label: '本地演示机 02',
      transport: 'local',
      host: '127.0.0.1',
      port: 22,
      user: 'deploy',
      keyPath: '',
      password: '',
      baseDir: './hosts/demo2',
      sshOptions: [],
      javaHome: '',
      note: '演示同一模块部署到第二台机器、走另一个分支',
    },
  ];

  const modules = SERVICES.map((s) => ({
    id: `mod_${s.dir.replace(/-/g, '_')}`,
    name: s.dir,
    label: s.label,
    path: path.join(WS, s.dir),
    repoRoot: WS,
    build: { tool: 'custom', args: [], command: BUILD_CMD(s.broken) },
    artifact: 'target/*.jar',
    extra: ['start.sh'],
    log: {},
    note: '演示模块：构建命令用 custom 模拟，不真的跑 Maven',
  }));

  const mk = (serverId, moduleId, env, branch, port, dirName, baseDir) => ({
    id: `tgt_${moduleId.replace('mod_', '')}_${env}`,
    serverId,
    moduleId,
    env,
    branch,
    remoteDir: '{baseDir}/{env}/{module}',
    script: './start.sh',
    scriptArgs: '',
    port,
    artifact: '',
    keepReleases: null,
    layout: '',
    variables: { SPRING_PROFILES_ACTIVE: env },
    extra: [],
    log: {},
    note: '',
  });

  const targets = [
    mk('srv_demo01', 'mod_user_service', 'test', 'auto', 8081, 'user-service', './hosts/demo'),
    mk('srv_demo02', 'mod_order_service', 'test', 'auto', 8082, 'order-service', './hosts/demo2'),
    mk('srv_demo01', 'mod_pay_service', 'test', 'auto', 8083, 'pay-service', './hosts/demo'),
    mk('srv_demo02', 'mod_user_service', 'staging', 'release/1.2', 9081, 'user-service', './hosts/demo2'),
  ];

  const config = {
    version: 2,
    workspace: WS,
    defaults: {
      build: { tool: 'maven', args: ['-DskipTests'], command: '' },
      artifact: 'target/*.jar',
      extra: [],
      script: './start.sh',
      keepReleases: 3,
      layout: 'fixed',
      log: {
        path: 'logs/app.log',
        success: 'Started .* in [0-9.]+ seconds|JVM running for',
        failure: 'APPLICATION FAILED TO START|Address already in use',
        timeoutSec: 40,
        graceSec: 3,
        tailLines: 120,
      },
    },
    servers,
    modules,
    targets,
  };

  fs.writeFileSync(SEED, `${JSON.stringify(config, null, 2)}\n`);

  const info = {
    workspace: WS,
    hosts: HOSTS,
    dataDir: DEMO,
    config: SEED,
    branch: git('rev-parse', '--abbrev-ref', 'HEAD').trim(),
    branches: git('for-each-ref', '--format=%(refname:short)', 'refs/heads')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean),
  };
  if (!quiet) {
    console.log('[demo] 已生成演示环境（v2 数据模型）');
    console.log(`  数据目录   ${info.dataDir}`);
    console.log(`  代码目录   ${info.workspace}`);
    console.log(`  配置种子   ${info.config}`);
    console.log(`  服务器     ${servers.map((s) => s.label).join(', ')}`);
    console.log(`  模块       ${modules.map((m) => m.name).join(', ')}`);
    console.log(`  部署关系   ${targets.length} 条（test × 3 + staging × 1）`);
    console.log(`  分支       ${info.branches.join(', ')}（当前 ${info.branch}）`);
    const relDemo = path.relative(ROOT, info.dataDir);
    const demoArg = relDemo.startsWith('..') || path.isAbsolute(relDemo) ? info.dataDir : relDemo;
    console.log(`\n启动: node server.js --data-dir "${demoArg}" --port 7789`);
    console.log('（data/demo/ 不进 git，随时可删可重建；真实代码路径在「模块」页里配）');
  }
  return info;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  setupDemo();
}
