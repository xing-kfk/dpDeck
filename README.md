# dpDeck · 多模块部署控制台

一个人管一堆后台模块：**改完代码 → 打包 → 传服务器 → 跑启动脚本 → 看日志有没有报错**。
dpDeck 把这一串变成页面上勾几个框，并且让 AI 也能直接调用。

- **Web 端**：`node server.js` 起服务，浏览器就能用；零 npm 依赖、无构建步骤
- **三张表管全部**：服务器 / 模块 / 部署关系，页面里增删改，落在本地 SQLite
- **分支不打架**：要打别的分支，在 `data/worktrees/` 建独立 worktree，**不动你正在写的工作区**；分支和本地一致时直接用本地，**发版结束即删**
- **聚合工程整包构建**：Maven 一律从最外层打包，构建参数里的 `-pl/-am` 自动剥掉（只挑子模块会因兄弟模块依赖报错）
- **日志自动判活**：tail 命中启动成功标志 → 观察 N 秒 → **自动关闭日志流**；命中异常立即判失败
- **MCP 原生**：Claude Code / Cursor / WorkBuddy / Codex 接上就能说「把 order-service 部署到预发，确认启动没问题」

![dpDeck 部署控制台](docs-preview.png)

---

## 快速开始

```bash
node server.js          # Node 22.5+，用内置 node:sqlite，无需 npm install
#   →  http://127.0.0.1:7788       运行时数据全在 ./data/，不用配任何东西

npm run demo            # 想先空手摸一遍：造演示环境到 data/demo/，起在 7789（不需要真服务器）
npm run smoke           # 秒级冒烟：健康检查 + 三张表读写 + 部署关系解析（改完随手跑）
npm test                # 全量：部署链路 + 启动失败识别 + worktree + MCP（慢，按需跑）
```

> `smoke` 默认打 **7789**（演示端口）。要测 7788 的服务得显式传：`node scripts/smoke.mjs http://127.0.0.1:7788`。

配置不可用（`--config` 指到不支持的文件、SQLite 不可用）时服务直接报错退出，不会带着半截配置跑起来。

第一次打开是空的，三分钟能配完：

```
服务器页 → ＋新增（host / 账号 / 密码 / 部署根目录）
模块页   → 新增 → 选择… 挑目录 → 读取（自动填名字、分支、构建方式、产物）→ 保存
部署关系 → 批量添加 → 选服务器 + 多选模块 → 填环境（test）和分支（develop）
部署页   → 勾选 → 开始部署
```

---

## 数据都在 `data/`

**所有落盘文件只有一个地方**：默认 `<当前目录>/data`，优先级 `--data-dir` > `DPDECK_DATA_DIR` > `<cwd>/data`。整个目录已 gitignore。

```
data/
  db/dpdeck.db            配置库（servers / modules / targets / meta）
  config/dpdeck.json      配置快照：导出的落点，也是库为空时的种子
  history/history.jsonl   部署历史摘要，一行一次
  history/runs/<id>.json  部署详情存档（含日志）
  server.json             当前进程 url/port/pid（MCP 靠它找服务；按数据目录各存一份，多实例不互相覆盖）
  secret.key              密码加密密钥（0600）
  worktrees/<仓库>-<hash>/<分支>  按分支打包的临时检出，用完就删
  mcp-spawn.log           MCP 自动拉起服务时的日志
  demo/                   演示环境（gen-demo 生成，可随时删）
```

**删掉 `data/` = 彻底重来**：配置、密码（密钥在里面）、历史全没，重启后自动重建空库。

`--config` 的三种情况：

| 写法 | 行为 |
|---|---|
| 不给 | 数据库 = `<data>/db/dpdeck.db` |
| `--config /path/x.db` | 这就是数据库文件（`.db` / `.sqlite` / `.sqlite3`），历史仍写 `<data>/history` |
| `--config /path/x.json` | 当 v2 种子，库落 `<data>/db/x.db`（库名跟着种子走，不覆盖 `dpdeck.db`） |

其它后缀直接报错。**只认 v2 JSON 种子**；v1 的 YAML（`services × envs`）已不支持，代码已删。

表结构（`sqlite3 data/db/dpdeck.db '.tables'`）：

```
servers   服务器    id/name/host/port/user/key_path/base_dir/ssh_options…
modules   模块      id/name/path/repo_root/build/artifact/extra/log…
targets   部署关系  server_id/module_id/env/branch/remote_dir/work_dir/script/port/variables/log…
meta      workspace / defaults / version
```

几条规则：

- 每次页面增删改 = 一个事务（`BEGIN IMMEDIATE … COMMIT`），WAL、`foreign_keys=ON`，删服务器/模块会**级联**删它的部署关系
- 种子（`<data>/config/dpdeck.json`，兼容 `<data>/dpdeck.json`、`<项目>/dpdeck.json`）**只在库为空时导入一次**，之后不再读，原文件不动
- 给团队共享 / 进 git：**高级页 → 导出 JSON**，默认写 `data/config/dpdeck.json`，拷出去提交即可
- 代码放哪由库里的 `modules.path` 决定（绝对路径或相对 `workspace`），不要求代码在项目目录下

<details>
<summary>配置结构（导出 JSON / 种子文件的形态）</summary>

```jsonc
{
  "version": 2,
  "workspace": "~/code/backend",          // 代码根目录（模块可用绝对路径覆盖）

  "servers": [{
    "id": "srv_test01", "name": "test-01", "label": "测试环境-01",
    "transport": "ssh",                    // ssh | local（local = 本机目录，演练用）
    "host": "10.10.1.11", "port": 22, "user": "deploy",
    "password": "",                        // 页面填明文，落库前 AES-256-GCM 加密
    "keyPath": "~/.ssh/id_rsa",            // 可选；不填密码时用私钥 / ssh-agent
    "baseDir": "/data/apps",               // 部署根目录
    "sshOptions": ["ProxyJump=bastion.corp.local"]
  }],

  "modules": [{
    "id": "mod_user", "name": "user-service", "label": "用户服务",
    "path": "user/user-service",           // 本地代码路径（相对 workspace 或绝对）
    "repoRoot": "",                        // 留空自动向上找 .git
    "build": { "tool": "maven", "args": ["-DskipTests"], "command": "" },
    "artifact": "target/*.jar",
    "extra": ["start.sh"],                 // 随包上传的文件
    "log": {}                              // 该模块的默认日志判定，可被部署关系覆盖
  }],

  "targets": [{                            // 部署关系 = 服务器 × 模块
    "id": "tgt_user_test",
    "serverId": "srv_test01", "moduleId": "mod_user",
    "env": "test",                         // 环境分组（用于过滤和默认目录）
    "branch": "develop",                   // 留空/auto = 用仓库当前分支
    "remoteDir": "/opt/app/bin/jar",       // jar 传到这（支持 {baseDir}/{env}/{module}）
    "workDir": "../",                      // 脚本执行目录（留空=jar 目录）
    "script": "./38020_terminalCenter.sh", "scriptArgs": "restart log",
    "port": 8081,
    "variables": { "SPRING_PROFILES_ACTIVE": "test" },
    "log": { "source": "output", "timeoutSec": 180, "graceSec": 10 }  // output = 跟踪命令输出
  }]
}
```

</details>

`defaults` 放公共构建参数、日志正则、启动脚本名，模块和部署关系只覆盖差异。
`remoteDir` / `workDir` / 自定义构建命令支持占位符：`{baseDir} {env} {module} {branch} {commit} {service} {port}`。
最终执行的就是一条命令：`cd <workDir> && <script> <scriptArgs>`，表单里有实时预览。

---

## 部署一次，到底发生了什么

```
解析配置 → 检出分支 → 打包 → 校验产物 → 上传 → 启动 → 日志看护 → 完成
```

1. **解析**：服务器 + 模块 + 部署关系合成最终配置，生成构建命令（`mvn -B -ntp -f pom.xml -DskipTests package`），顺手 ping 目标机，失败立刻停。
2. **检出分支**：目标分支 == 当前分支，或目标分支提交 == 本地当前提交 → 直接用工作区；不同才在 `<data>/worktrees/<仓库>-<hash>/<分支>` 建独立 worktree（不进业务仓库、不切你的分支、不 stash），**发版结束立刻删**。不在 git 仓库里也能跑（跳过并提示）。
3. **打包**：仓库根整包，`-pl/-am/--also-make` 自动剥掉；Gradle 用 `./gradlew bootJar`；也可贴整条自定义命令（按完整命令执行，不二次拼接）。同一工程目录串行构建，facade + job 一起发不会互踩 `target/`。
4. **校验产物**：按 glob 找最新 jar（排除 `*.sources.jar`）。
5. **上传**：走系统 `ssh`（天然支持 `~/.ssh/config`、跳板机、密钥），流式上传 + 字节校验 + 百分比进度，覆盖前先备份到 `.backup/`。
6. **启动**：`workDir` 下 `nohup setsid bash -lc "<script> <args>"`，输出进 `<jar 目录>/logs/boot.out`，注入 `DPDECK_SERVICE / ENV / BRANCH / COMMIT / JAR / PORT / REMOTE_DIR` + 你配的变量；脚本写了 `logs/app.pid` 会读回来当 pid。
7. **日志看护**：启动前先把旧日志归档成 `app.log.<时间戳>`（否则 tail 会读到上次的 `Started ...` 误判成功），再 `tail -F`：命中 `failure` 立即失败 / 命中 `success` 观察 `graceSec` 后**关闭日志流**写结论；进程提前退出由 5s 存活探测抓出并回捞 60 行日志。

失败时 `run.error` 是一句「为什么失败」的结论，AI 拿到的就是它。

**日志两种来源**：`file`（默认，跟踪应用写的日志文件）、`output`（跟踪启动命令自己的输出，适合 `xxx.sh restart log` 这类把日志吐到终端的脚本）。

---

## 界面速查

| 页面 | 要点 |
|---|---|
| **部署** | 三段式：部署关系列表（固定高度、按服务器分组、可折叠、行内切分支即存）/ 操作条（模式、并发 1-5）/ 发包详情（7 段阶段条 + 独立日志流 + 远端路径 pid 耗时）。点卡片头部收起，**关闭卡片部署照常跑完**（结果在历史）。刷新能恢复 30 分钟内的任务与日志 |
| **服务器** | 表格维护多台；探活看主机名、内核、JDK、磁盘 |
| **模块** | 「选择…」调系统原生文件夹框（远程访问/无图形会话自动退回页内目录树）；「读取」一次带出 git 根/分支/最近提交/未提交改动、Maven 坐标、Gradle include、随包文件；聚合工程会列出子模块；「扫描仓库批量导入」按 `<modules>` 声明递归，纯库工程不导入 |
| **部署关系** | 默认按环境分组（可切按服务器，记在浏览器）；远端目录模板 `{baseDir}/{env}/{module}` **原样保存、部署时才渲染**（否则改环境名要逐条回来改） |
| **历史** | 读 `<data>/history/`；服务重启会把还停在「进行中」的存档标成「已中断」 |
| **AI / MCP** | 页面里直接给出接入配置、示例提问、工具清单 |
| **高级**（菜单隐藏，`#advanced` 打开） | 数据库 JSON 视图（整体替换、带语法校验）、一键导出 `dpdeck.json` |

---

## 让 AI 帮你部署（MCP）

自带零依赖 stdio MCP server，11 个工具：

| 工具 | 用途 |
|---|---|
| `dpdeck_list_targets` | 列出服务器 / 模块 / 部署关系 |
| `dpdeck_deploy` | 部署（传 `targetIds`，或 `modules` + `env` 自动匹配） |
| `dpdeck_get_run` / `dpdeck_wait_run` / `dpdeck_cancel_run` | 查阶段耗时 / 等结束 / 取消 |
| `dpdeck_get_logs` | 读日志，可按阶段过滤 |
| `dpdeck_probe_server` | 服务器探活 |
| `dpdeck_git` | 某模块仓库的分支 / 是否有未提交改动 |
| `dpdeck_upsert_server` / `_module` / `_target` | 让 AI 直接增改配置（target 可用名字引用服务器和模块） |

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

```bash
claude mcp add dpdeck -- node /绝对路径/dpDeck/mcp/dpdeck-mcp.js
```

后端没起也不用手动开：MCP 会读 `<data>/server.json` 找正在跑的服务，找不到就自己拉一个（日志在 `<data>/mcp-spawn.log`）；自启用哪份配置由 `DPDECK_CONFIG`（`.db` 或 `.json` 种子）指定。

可以这么说：

> - 「看下现在有哪些服务器，每台机器上放了哪些模块」
> - 「把 order-service 用 release/1.2 部署到预发，启动成功了再告诉我」
> - 「user-service 的 watch 阶段日志贴给我，有异常吗」
> - 「给 prod-01 加一条 gateway 的部署关系，用 main 分支，放到 /opt/apps/gateway」

---

## 安全与边界

- 默认只监听 `127.0.0.1` 且无鉴权 —— **不要 `--host 0.0.0.0` 暴露到公网**，这是能登服务器的工具。
- **不做开放 CORS**：带 `Origin` 的请求只认同源，跨站 403；`curl` / MCP / `node fetch` 不带 `Origin`，照常放行。
- **密码**用 AES-256-GCM 加密后存进 `db/dpdeck.db`，密钥 `<data>/secret.key`（0600，不随 `data/` 进 git）；接口只回 `hasPassword`，导出 JSON 里也是密文。
  - 也支持私钥（`keyPath`）或 ssh-agent，优先级：密码 > 私钥 > agent；密码登录要求目标机没关 `PasswordAuthentication`。
  - 认证走 `SSH_ASKPASS`（OpenSSH ≥ 8.4，macOS 自带够用），老版本自动退回 `sshpass`；密码只在 ssh 子进程的环境变量里，`ps` 看不到，也不写日志。
  - 密钥可用 `DPDECK_SECRET_KEY`（32 字节 base64 / 64 位 hex）外部注入，方便容器；**换机器或删了 secret.key，旧密文解不开，重填一次密码即可**。
- `git worktree` 在 `<data>/worktrees/`（不进业务仓库），可用 `DPDECK_WORKTREE_ROOT` 改；发版结束就删，异常残留下次部署自动清理。
- 生产建议把 `script` 换成需要二次确认的包装脚本。

## 已知限制

- 构建在**本机**跑：本机要能 `mvn`/`gradle`、能 `ssh`、有仓库代码；Windows 需 Git Bash / WSL 提供 `bash`/`ssh`。
- 上传走 `cat > file` 管道而非 SFTP：兼容性最好，但没有断点续传，超大包（>1G）建议走制品库。
- 一次部署对应一个日志文件；同模块多机部署 = 多条部署关系，各自独立 run。
- 「保留备份数」(`keepReleases`) 目前只存不用，`.backup/` 不会自动清理。

## 目录结构

```
server.js              HTTP 入口（静态资源 + API + 启动参数）
src/paths.js           数据目录布局（所有落盘路径只从这里取）
src/db.js              SQLite 建表/读写（node:sqlite，WAL + 外键级联）
src/store.js           v2 三张表：CRUD / 解析 / JSON 种子导入
src/config.js          模块扫描、git 根探测、构建命令生成、产物查找
src/inspect.js         目录浏览 + 工程信息读取（「模块」表单用）
src/picker.js          调起系统原生「选择文件夹」
src/secret.js          密码保险箱（AES-256-GCM，密钥 data/secret.key）
src/git.js             git 信息 + worktree 检出/回收
src/transport.js       ssh / local：上传、启动、tail、探活
src/deploy.js          7 阶段流水线 + 日志看护状态机
src/runs.js            运行状态、日志缓冲、SSE 订阅、历史与存档
src/api.js             REST + SSE（同源校验在入口）
src/util.js            通用小工具
public/js/             core（表单引擎）/ state / deploy / pages / app
mcp/                   MCP stdio server + 工具定义（Web 与 MCP 共用）
scripts/gen-demo.mjs   生成演示环境到 data/demo/（可 DPDECK_DEMO_DIR 改位置）
scripts/smoke.mjs      秒级接口冒烟
test/                  e2e + MCP 自测
```

版本策略：**1.0 为正式版**。0.x 期间不按单次改动升号，改动攒在 `CHANGELOG.md` 的 `Unreleased` 下，到里程碑再统一挪到对应版本。
