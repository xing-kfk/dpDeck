# dpDeck · 多模块部署控制台

一个人管一堆后台模块：**改完代码 → 打包 → 传服务器 → 跑启动脚本 → 看日志有没有报错**。
dpDeck 把这一串变成一个按钮，并且让 AI 也能直接调用。

- **Web 端**（浏览器打开即用，零依赖、`node server.js` 起一个本地服务）
- **一份配置管全部**：服务写一次，环境/分支/机器只写差异
- **分支不打架**：要打别的分支的包，用 `git worktree` 单独检出，**不动你正在写的工作区**
- **日志自动判活**：tail 日志命中启动成功标志 → 再观察 N 秒 → **自动关闭日志流**；命中异常立即判失败并给出报错摘要
- **MCP 原生**：Claude Code / Cursor / WorkBuddy / Codex 接上就能说「把 user-service 部署到 test，确认启动没问题」

![dpDeck 控制台：批量部署三个服务，两个成功一个失败，每个都有独立的阶段条和日志流](docs-preview.png)

---

## 为什么是 Web 端，而不是 IDEA 插件

| 维度 | IDEA 插件（Alibaba Cloud Toolkit 那类） | dpDeck（Web 端） |
|---|---|---|
| 配置 | 每个模块每次部署配一遍 Run Configuration，几十个模块就是几十份 | 一份 `dpdeck.yaml` 放在仓库里，服务×环境自动成矩阵 |
| 换分支打包 | 通常要先切工作区分支（打断手头的活） | `git worktree` 独立检出，工作区纹丝不动 |
| 批量 | 一个个点 | 勾选多个 → 并发部署，各自独立日志流 |
| 日志判活 | 肉眼看滚动日志 | 正则判定成功/失败 → 自动关流，输出结论 |
| 给 AI 用 | 插件里的能力 AI 拿不到 | stdio MCP server，任何 AI 客户端可调 |
| 换机器/团队共享 | 每人重配 | 配置进仓库，谁拉起服务都是同一套 |

Web 端唯一的额外成本是「服务要跑在一个能访问仓库和机器的环境」——对负责部署的人来说，这台机器就是你自己的开发机。

---

## 快速开始

```bash
# 1. 启动（零 npm 依赖，Node 18.17+ 即可）
node server.js --port 7788
#   →  http://127.0.0.1:7788

# 2. 在没有真实服务器的情况下先跑一遍完整体验（本地 transport 模拟远端）
node demo/setup-demo.mjs
node server.js --config demo/dpdeck.demo.yaml --port 7789

# 3. 自测（29 项流水线断言 + 24 项 MCP 断言，全部离线）
node test/e2e.mjs
node test/mcp-test.mjs
```

第一次打开会看到空配置，三种落地方式：

1. **配置页 → 扫描模块**：自动扫出仓库里所有 Maven/Gradle 可部署模块，点一下生成 `services` 片段；
2. 直接照 `examples/dpdeck.yaml` 改；
3. 让 AI 用 `dpdeck_config` 工具帮你写（见后文）。

---

## 配置：一个服务写一次

`dpdeck.yaml`（放仓库根目录，跟着代码走）：

```yaml
version: 1
workspace: ~/code/backend          # 你的单仓根目录

defaults:
  build:  { tool: maven, args: ["-DskipTests"] }
  deploy: { script: ./bin/start.sh, artifact: target/*.jar, keepReleases: 5 }
  log:
    path: logs/app.log
    success: "Started .* in [0-9.]+ seconds"
    failure: "APPLICATION FAILED TO START|Address already in use"
    timeoutSec: 180
    graceSec: 10                   # 命中成功后继续观察，防「起来又崩」

servers:
  test-01: { host: 10.10.1.11, user: deploy, key: ~/.ssh/id_rsa, baseDir: /data/apps }
  prod-01: { host: 172.20.0.11, user: deploy, baseDir: /opt/apps,
             sshOptions: ["ProxyJump=bastion.corp.local"] }

envs:
  test: { label: 测试环境, branch: develop,      servers: [test-01] }
  pre:  { label: 预发环境, branch: release/1.2,  servers: [pre-01] }
  prod: { label: 生产环境, branch: main,         servers: [prod-01] }

services:
  user-service:
    label: 用户服务
    module: user/user-service       # Maven 模块相对路径
    extra: [start.sh]               # 一起上传到远端目录的文件
    envs:
      test: { port: 8081 }
      prod: { port: 8081, keepReleases: 10 }
```

**关键点**：`services.<name>.envs.<env>` 只写差异字段，其余自动继承 `defaults` 和 service 级配置。
新增一个后台模块 = 加 8 行；新增一个环境 = 加 1 行；新增一台机器 = 加 1 行。这就是「不用配很多次」。

### 字段速查

| 位置 | 字段 | 说明 |
|---|---|---|
| 顶层 | `workspace` | 单仓根目录，支持 `~`、相对路径、`${ENV}` |
| `defaults.build` | `tool` | `maven` / `gradle` / `custom` |
| | `args` | 追加参数，如 `["-Pprod","-DskipTests"]` |
| | `command` | 完全自定义命令，支持 `{module} {service} {env} {branch} {commit} {port}` |
| | `cwd` | 构建目录（默认仓库根；`-pl` 需要根目录） |
| `defaults.deploy` | `script` | 远端启动命令（相对 `remoteDir`） |
| | `extra` | 需要随包上传的文件（模块目录或仓库根下） |
| | `artifact` | 产物 glob，默认 `target/*.jar` |
| | `keepReleases` | 覆盖旧包时保留几个备份 |
| | `layout` | `fixed`（固定 jar 路径，兼容老脚本）/ `timestamped`（releases/时间戳/） |
| | `remoteDir` | 远端目录，默认 `{baseDir}/{env}/{service}` |
| `defaults.log` | `path` | 日志路径（相对 `remoteDir` 或绝对路径） |
| | `success` / `failure` | 启动判定正则（**大小写不敏感**） |
| | `timeoutSec` | 最长看护时间 |
| | `graceSec` | 命中成功后继续观察多久才关流 |
| | `tailLines` | 从日志尾部回溯多少行 |
| `servers` | `transport` | `ssh`（默认）/ `local`（本机目录，用于 Demo 或本机同机部署） |
| | `key` / `password` / `sshOptions` | 密钥路径 / 密码 / 任意 `ssh -o` 参数（跳板机、端口转发都走这里） |
| `envs` | `branch` | 环境默认分支；`auto` = 用工作区当前分支 |
| | `variables` | 注入到构建与启动的环境变量（如 `SPRING_PROFILES_ACTIVE`、`JAVA_OPTS`） |
| `services` | `module` | Maven 模块路径（`-pl` 用） |
| | `port` | 传给启动脚本的 `DPDECK_PORT` |

启动脚本会拿到这些环境变量：

```
DPDECK_SERVICE  DPDECK_ENV  DPDECK_BRANCH  DPDECK_COMMIT
DPDECK_JAR      DPDECK_ARTIFACT  DPDECK_REMOTE_DIR  DPDECK_PORT
+ envs.<env>.variables 里的全部变量
```

---

## 部署一次，到底发生了什么

```
解析配置 → 检出分支 → Maven 打包 → 校验产物 → 上传 → 启动 → 日志看护 → 完成
```

1. **解析配置**：`service × env` 合并成一份最终配置，顺手 ping 一下目标机（失败立刻报错，不会走到一半才炸）。
2. **检出分支**：目标分支 == 当前分支 → 直接用工作区；否则 `git worktree add .dpdeck/worktrees/<branch>`，**独立目录检出，不切你的分支、不 stash、不动工作区**。
3. **打包**：`mvn -B -ntp -pl <module> -am -DskipTests package`（无父 pom 时自动换 `-f <module>/pom.xml`）。
4. **校验产物**：按 glob 找最新 jar，排除 `*.sources.jar`。
5. **上传**：走系统 `ssh`（天然支持 `~/.ssh/config`、跳板机、密钥），流式上传 + 字节数校验，先备份旧包再原子替换。
6. **启动**：远端 `nohup setsid bash -lc ./start.sh`，`setsid` 保证进程脱离 SSH 会话；脚本写 `logs/app.pid` 的话会读回来当 pid。
7. **日志看护**：`tail -F` 跟踪日志 → 命中 `failure` 立即失败 / 命中 `success` 后观察 `graceSec` 秒 → **关闭日志流**，写结论。进程若在命中前退出，5s 一次的存活探测会提前判死并抓 60 行日志回来。

失败时会把关键结论放进 `run.error` / `run.result.summary`，AI 拿到的是「为什么失败」，不是一堆原始日志。

---

## 界面

- **左侧**：环境切换 + 服务列表（模块、目标机、端口、上次结果），勾选即可多选
- **部署条**：分支下拉（`auto` = 环境默认/当前分支，也可临时指定）· 部署模式（打包并部署 / 仅打包）· 并发数
- **运行卡片**：7 段阶段条实时推进、独立日志控制台（自动滚动 / 只看异常 / 取消）、结果摘要（产物路径、pid、耗时）
- **批次摘要**：`n/m 成功`、总耗时、一键关闭全部日志流
- **历史 / 服务器 / 配置 / AI-MCP**：历史落盘在 `~/.dpdeck/state/<repo>/history.jsonl`，服务器页可一键探活（主机名、内核、JDK、磁盘），配置页可直接改 YAML 保存（带语法校验）并扫描模块。

刷新页面会恢复最近 30 分钟的任务卡片和日志，不会丢现场。

---

## 让 AI 帮你部署（MCP）

dpDeck 自带零依赖 stdio MCP server，暴露 9 个工具：

| 工具 | 用途 |
|---|---|
| `dpdeck_list_profiles` | 列出所有「服务×环境」：模块、机器、分支、目录 |
| `dpdeck_deploy` | 打包并部署（可批量、可指定分支），内部完成全流程并等结果 |
| `dpdeck_get_run` | 查阶段/耗时/摘要/pid |
| `dpdeck_get_logs` | 读日志，支持按阶段过滤 |
| `dpdeck_wait_run` | 等一批任务结束 |
| `dpdeck_cancel_run` | 取消进行中的部署 |
| `dpdeck_probe_server` | 服务器探活 |
| `dpdeck_git` | 当前分支 / 分支列表 / 是否有未提交改动 |
| `dpdeck_config` | 读写 `dpdeck.yaml` |

接入（Claude Code / Cursor / WorkBuddy / Codex 通用，都是 stdio）：

```json
{
  "mcpServers": {
    "dpdeck": {
      "command": "node",
      "args": ["/绝对路径/dpDeck/mcp/dpdeck-mcp.js"],
      "env": { "DPDECK_URL": "http://127.0.0.1:7788" }
    }
  }
}
```

Claude Code 也可以：

```bash
claude mcp add dpdeck -- node /绝对路径/dpDeck/mcp/dpdeck-mcp.js
```

**后端没起也不用手动开**：MCP server 会读 `~/.dpdeck/server.json` 找正在跑的服务，找不到就自己拉一个（日志在 `~/.dpdeck/mcp-spawn.log`），最多等 20 秒。

然后就能这么说：

> - 「看下现在有哪些服务，分别部署到哪台机器」
> - 「把 order-service 用 release/1.2 部署到预发，启动成功了再告诉我」
> - 「user-service 的 watch 阶段日志贴给我，有异常吗」
> - 「这三个模块批量部到测试环境，失败的把报错摘要列出来」

---

## 安全与边界

- 服务默认只监听 `127.0.0.1`，没有鉴权 —— **不要 `--host 0.0.0.0` 暴露到公网**，这是个能登服务器的工具。
- 密码不进配置文件：用 `key`（推荐）或让 `~/.ssh/config` / ssh-agent 处理；真要写密码，用 `${SSH_PASS}` 引用环境变量。
- 生产环境建议在 `envs.prod` 上给 `script` 换成需要二次确认的包装脚本，或把 `prod` 的部署权限限定到特定人员（配置文件进仓库后可用 CODEOWNERS 控制）。
- `git worktree` 目录在 `<repo>/.dpdeck/worktrees/`，建议加进 `.gitignore`，并定期 `git worktree prune`。

## 已知限制

- 构建在**本机**跑，需要本机能 `mvn`（或 `gradle`）、能 `ssh`、有仓库代码。
- 上传走 `cat > file` 管道而不是 SFTP：兼容性最好，但没有断点续传；超大包（>1G）建议改用制品库。
- 一次部署只看一个日志文件；多实例（同一服务多机）目前是「每台机器各自一个 run」。
- Windows 需要 Git Bash / WSL 提供 `bash`/`ssh`（服务器端逻辑全在远端，不受影响）。

## 目录结构

```
server.js              HTTP 服务入口（静态资源 + API）
src/config.js          配置解析 / 档位矩阵 / 模块扫描
src/yaml.js            零依赖 YAML 子集解析
src/git.js             git 信息 + worktree 检出
src/transport.js       ssh / local 传输：上传、启动、tail、探活
src/deploy.js          7 阶段流水线 + 日志看护状态机
src/runs.js            运行状态、日志缓冲、SSE 订阅、历史落盘
src/api.js              REST + SSE
public/                前端（原生 ESM，无构建步骤）
mcp/dpdeck-mcp.js      MCP stdio server
mcp/tools.js           工具定义（Web 与 MCP 共用一份）
demo/                  离线演示环境生成器
test/                  e2e + MCP 自测
examples/dpdeck.yaml   真实场景配置示例
```
