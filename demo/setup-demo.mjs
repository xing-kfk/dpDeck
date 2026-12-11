/**
 * 生成一个可完全离线运行的演示环境：
 *  - demo/workspace   一个多模块「单仓」，2 个正常服务 + 1 个启动失败的服务
 *  - demo/hosts/demo  模拟服务器目录（transport: local，不需要真 SSH）
 *  - demo/dpdeck.demo.yaml
 * 用它可以在没有任何服务器的情况下完整跑通「打包 → 上传 → 启动 → 看日志 → 关流」。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WS = path.join(__dirname, 'workspace');
const HOSTS = path.join(__dirname, 'hosts');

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
# 常驻，模拟真实服务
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
  { dir: 'user-service', artifactId: 'user-service', name: '用户服务', port: 8081, broken: false },
  { dir: 'order-service', artifactId: 'order-service', name: '订单服务', port: 8082, broken: false },
  { dir: 'pay-service', artifactId: 'pay-service', name: '支付服务', port: 8083, broken: true },
];

export function setupDemo({ quiet = false } = {}) {
  fs.rmSync(WS, { recursive: true, force: true });
  fs.rmSync(HOSTS, { recursive: true, force: true });
  fs.mkdirSync(WS, { recursive: true });
  fs.mkdirSync(HOSTS, { recursive: true });

  // 父 pom，让「Maven 多模块」的场景看起来真实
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
    fs.writeFileSync(path.join(dir, 'pom.xml'), POM(s.artifactId, s.name, s.port));
    fs.mkdirSync(path.join(dir, 'src/main/java/com/demo'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src/main/java/com/demo/Application.java'),
      `package com.demo;\n\npublic class Application {\n  public static void main(String[] a) {\n    System.out.println("${s.name} starting");\n  }\n}\n`
    );
    const pascal = (s) => s.split(/[-_]/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('');
    sh(
      path.join(dir, 'start.sh'),
      s.broken ? START_FAIL(s.artifactId) : START_OK(`${pascal(s.artifactId)}Application`, s.name)
    );
  }

  // git 仓库：主分支 develop（模拟测试环境分支）+ release/1.2（模拟预发）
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

  const yaml = `# dpDeck 演示配置（transport: local，不需要真实服务器）
version: 1
workspace: ./workspace

defaults:
  build:
    tool: custom
  deploy:
    script: ./start.sh
    artifact: target/*.jar
    keepReleases: 3
  log:
    path: logs/app.log
    success: "Started .* in [0-9.]+ seconds"
    failure: "APPLICATION FAILED TO START|Address already in use"
    timeoutSec: 40
    graceSec: 3
    tailLines: 120

servers:
  local-demo:
    transport: local
    baseDir: ./hosts/demo

envs:
  test:
    label: 测试环境
    branch: auto
    servers: [local-demo]
  staging:
    label: 预发环境
    branch: release/1.2
    servers: [local-demo]

services:
  user-service:
    label: 用户服务
    module: user-service
    extra: [start.sh]
    build:
      command: "echo '[INFO] compiling {service} on {branch}...'; sleep 1; mkdir -p {module}/target; echo 'jar: {service} {branch}' > {module}/target/{service}-1.0.0.jar; echo '[INFO] BUILD SUCCESS'"
    envs:
      test:    { port: 8081 }
      staging: { port: 9081 }

  order-service:
    label: 订单服务
    module: order-service
    extra: [start.sh]
    build:
      command: "echo '[INFO] compiling {service} on {branch}...'; sleep 1; mkdir -p {module}/target; echo 'jar: {service} {branch}' > {module}/target/{service}-1.0.0.jar; echo '[INFO] BUILD SUCCESS'"
    envs:
      test:    { port: 8082 }
      staging: { port: 9082 }

  pay-service:
    label: 支付服务（演示启动失败）
    module: pay-service
    extra: [start.sh]
    build:
      command: "echo '[INFO] compiling {service}...'; mkdir -p {module}/target; echo 'jar' > {module}/target/{service}-1.0.0.jar; echo '[INFO] BUILD SUCCESS'"
    envs:
      test: { port: 8083 }
`;

  fs.writeFileSync(path.join(__dirname, 'dpdeck.demo.yaml'), yaml);

  const info = {
    workspace: WS,
    hosts: HOSTS,
    config: path.join(__dirname, 'dpdeck.demo.yaml'),
    branch: git('rev-parse', '--abbrev-ref', 'HEAD').trim(),
    branches: git('for-each-ref', '--format=%(refname:short)', 'refs/heads')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean),
  };
  if (!quiet) {
    console.log('[demo] 已生成演示环境');
    console.log(`  工作区   ${info.workspace}`);
    console.log(`  配置     ${info.config}`);
    console.log(`  分支     ${info.branches.join(', ')}（当前 ${info.branch}）`);
    console.log('\n启动: node server.js --config demo/dpdeck.demo.yaml --port 7789');
  }
  return info;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  setupDemo();
}
