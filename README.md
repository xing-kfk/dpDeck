# dpDeck · 多模块部署控制台

一个人管一堆后台模块：**改完代码 → 打包 → 传服务器 → 跑启动脚本 → 看日志有没有报错**。
dpDeck 把这一串变成页面上勾几个框，并且让 AI 也能直接调用。

- **Web 端**：`node server.js` 就行；零 npm 依赖、无构建步骤
- **三张表管全部**：服务器 / 模块 / 部署关系，页面里增删改，落本地 SQLite
- **分支不打架**：要打别的分支，在 `data/worktrees/` 建独立 worktree，不动你正在写的工作区；分支和本地一致时直接用本地，**发版结束即删**
- **聚合工程整包构建**：Maven 一律从最外层打包，`-pl/-am` 自动剥掉（只挑子模块会因兄弟模块依赖报错）
- **日志自动判活**：tail 命中启动成功标志 → 观察 N 秒 → **自动关闭日志流**；命中异常立即判失败
- **MCP 原生**：Claude Code / Cursor / WorkBuddy / Codex 接上就能说「把 order-service 部署到预发，确认启动没问题」

![dpDeck 部署控制台](docs-preview.png)

---

## 快速开始

```bash
node server.js      # Node 22.5+，内置 node:sqlite，无需 npm install
#   →  http://127.0.0.1:7788
#   运行时数据全在 ./data/，不用配任何东西

npm run smoke       # 秒级冒烟：健康检查 + 三张表读写 + 部署关系解析
npm test            # 全量：部署链路 + 启动失败识别 + worktree + MCP（慢，按需跑）
```

`smoke` 默认打 **7789**（演示端口），测 7788 要传地址：`node scripts/smoke.mjs http://127.0.0.1:7788`。

想空手摸一遍：`npm run demo` 会造一套离线演示（假服务器、假仓库，不需要真机）并起在 7789。
它是**另一套独立数据目录** `data/demo/`，跟正式实例互不干扰，`rm -rf data/demo` 即可清掉。

配置不可用（`--config` 指到不支持的文件、SQLite 不可用）时服务直接报错退出，不会带着半截配置跑。

第一次打开是空的，三分钟能配完：

```
服务器页 → ＋新增（host / 账号 / 密码 / 部署根目录）
模块页   → 新增 → 选择… 挑目录（自动读取，填好名字、分支、构建方式、产物）→ 保存
部署关系 → 批量添加 → 选服务器 + 多选模块 → 填环境（test）和分支（develop）
部署页   → 勾选 → 开始部署
```

---

## 数据都在 `data/`

默认 `<当前目录>/data`，优先级 `--data-dir` > `DPDECK_DATA_DIR` > `<cwd>/data`。整个目录已 gitignore。

```
data/
  db/dpdeck.db            配置库（servers / modules / targets / meta）
  config/dpdeck.json      配置快照：导出的落点，也是库为空时的种子
  history/history.jsonl   部署历史摘要，一行一次（只保留最近 7 天）
  history/runs/<id>.json  部署详情存档（含日志，同样只留 7 天）
  history/inflight.json   在飞任务流水账：提交即落盘，进程被强杀后重启会补一条「已中断」
  server.json             进程 url/port/pid（MCP 靠它找服务；按数据目录各一份，多实例不覆盖）
  secret.key              密码加密密钥（0600）
  worktrees/<仓库>-<hash>/<分支>  按分支打包的临时检出，用完就删
  mcp-spawn.log           MCP 自动拉起服务时的日志
```

**删掉 `data/` = 彻底重来**（配置、密码、历史全没，重启自动重建空库）。

历史按保留期自动清理：服务启动时清一次，之后每次部署结束再清（10 分钟内不重复扫）。默认保留 **7 天**，用 `DPDECK_HISTORY_DAYS=30` 改天数，`=0` 关闭清理。

`--config` 三种写法：

| 参数 | 结果 |
|---|---|
| 不给 | `<data>/db/dpdeck.db` |
| `.db` / `.sqlite` / `.sqlite3` | 就用这个库文件，历史仍写 `<data>/history` |
| `.json` | 当 v2 种子导入，库落 `<data>/db/<同名>.db` |

其它后缀直接报错；**只认 v2 JSON**（v1 的 YAML 已删）。

表结构（`sqlite3 data/db/dpdeck.db '.tables'`）：

```
servers   服务器    id/name/host/port/user/key_path/base_dir/ssh_options…
modules   模块      id/name/path/repo_root/build/artifact/extra/log…
targets   部署关系  server_id/module_id/env/branch/remote_dir/work_dir/script/port/variables/log…
meta      workspace / defaults / version
```

- 每次页面增删改 = 一个事务（`BEGIN IMMEDIATE`），WAL、`foreign_keys=ON`，删服务器/模块会**级联**删部署关系
- 种子（`<data>/config/dpdeck.json`，兼容 `<data>/dpdeck.json`、`<项目>/dpdeck.json`）**只在库为空时导入一次**
- 给团队共享 / 进 git：**高级页 → 导出 JSON**，写 `data/config/dpdeck.json`，拷出去提交即可

<details>
<summary>配置结构（导出 JSON 的形态）</summary>

```jsonc
{
  "version": 2,
  "workspace": "~/code/backend",        // 代码根（模块可写绝对路径覆盖）
  "defaults": { "build": {}, "log": {} },   // 公共参数，实体只覆盖差异

  "servers": [{
    "name": "test-01", "transport": "ssh",   // ssh | local（本机目录，演练用）
    "host": "10.10.1.11", "port": 22, "user": "deploy",
    "password": "", "keyPath": "~/.ssh/id_rsa",  // 密码加密存，不填则用私钥/agent
    "baseDir": "/data/apps",                  // 部署根目录
    "sshOptions": ["ProxyJump=bastion"]       // 跳板机等
  }],

  "modules": [{
    "name": "user-service", "path": "user/user-service",  // 相对 workspace 或绝对
    "build": { "tool": "maven", "args": ["-DskipTests"], "command": "" },
    "artifact": "target/*.jar", "extra": ["start.sh"], "log": {}
  }],

  "targets": [{                          // 部署关系 = 服务器 × 模块
    "serverId": "srv_test01", "moduleId": "mod_user",
    "env": "test", "branch": "develop",
    "remoteDir": "/opt/app/bin/jar",      // 支持 {baseDir}/{env}/{module}
    "workDir": "../",                     // 脚本执行目录，留空 = jar 目录
    "script": "./start.sh", "scriptArgs": "restart log", "port": 8081,
    "variables": { "SPRING_PROFILES_ACTIVE": "test" },
    "log": { "source": "output" }         // output = 跟启动命令输出
  }]
}
```

</details>

占位符：`{baseDir} {env} {module} {branch} {commit} {service} {port}`。
最终执行的就是 `cd <workDir> && <script> <scriptArgs>`，表单里有实时预览。

---

## 部署一次，到底发生了什么

```
解析配置 → 检出分支 → 打包 → 校验产物 → 上传 → 启动 → 日志看护 → 完成
```

1. **解析**：三张表合成最终配置，生成构建命令，顺手 ping 目标机，失败立刻停。
2. **检出分支**：分支或提交号一致 → 直接用工作区；不同才在 `data/worktrees/` 建 worktree，**发版结束立刻删**。不在 git 仓库里也能跑（跳过并提示）。
3. **打包**：仓库根整包，`-pl/-am` 自动剥掉；Gradle 用 `./gradlew bootJar`；也可贴整条自定义命令。同一工程目录串行构建，facade + job 一起发不互踩 `target/`；**同模块并发时后面那条会排队等前面打完（不设上限，不会中断它）**，产物打完即定格快照，上传不受后续构建影响。
4. **校验产物**：按 glob 找最新 jar（排除 `*.sources.jar`）。
5. **上传**：走系统 `ssh`（天然支持 `~/.ssh/config`、跳板机、密钥），流式上传 + 字节校验 + 进度，覆盖前备份到 `.backup/`。
6. **启动**：`workDir` 下 `nohup setsid bash -lc "<script> <args>"`，输出进 `.dpdeck/dpdeck-<模块名>.out`（专用目录，绝不碰业务自己的 `logs/`；按模块分开，同目录多模块部署不互相覆盖；判定完结果就删，内容已进本次部署日志），注入 `DPDECK_SERVICE / ENV / BRANCH / COMMIT / JAR / PORT / REMOTE_DIR` + 你配的变量；脚本写了 `logs/app.pid` 会读回来当 pid。
7. **日志看护**：先把旧日志归档成 `app.log.<时间戳>`（否则会读到上次的 `Started ...` 误判成功），再 `tail -F`：
   - 命中 `failure` 立即失败；命中 `success` 观察 `graceSec` 后**关流**写结论
   - 进程提前退出由 5s 存活探测抓出，回捞 60 行日志
   - `output` 型结束时收掉脚本里那个常驻 `tail -f`（不留多余写手），删掉本次的 `.out` 和 `.launcher.pid`

失败时 `run.error` 是一句「为什么失败」的结论，AI 拿到的就是它。
日志两种来源：`file`（默认，跟应用自己写的日志文件）、`output`（跟启动命令输出，适合 `xxx.sh restart log` 这类把日志吐到终端的脚本；写 `.dpdeck/dpdeck-<模块名>.out`，每个模块一个文件，选了它「日志路径」会自动隐藏）。

---

## 界面速查

- **部署页**：三段式 —— 关系列表（固定高度、可折叠、行内切分支即存）→ 操作条（模式、并发 1-5）→ 发包详情（7 段阶段条 + 独立日志流）。
  点卡片头部收起；**关掉卡片部署照常跑完**；刷新只接「还在跑」的任务，已结束的去「历史」页看。
- **模块页**：「选择…」调系统原生文件框（远程访问自动退回页内目录树）；选完自动读取 git 根/分支/未提交改动、构建方式、产物、随包文件。
  「扫描仓库批量导入」按 `<modules>` 声明递归，纯库工程不导入。
- **部署关系页**：默认按环境分组；远端目录模板**原样保存、部署时才渲染**（否则改环境名要逐条回来改）。
- **其余**：服务器页可探活；历史页在服务重启后把「进行中」标成「已中断」；`#advanced` 是数据库 JSON 视图与一键导出。

---

## 让 AI 帮你部署（MCP）

零依赖 stdio MCP server，11 个工具：`list_targets` 查配置、`deploy`（传 targetIds 或 modules+env）、`get_run` / `wait_run` / `cancel_run` 管任务、`get_logs` 读日志、`probe_server` 探活、`git` 查分支与未提交改动、`upsert_server/module/target` 让 AI 直接改配置。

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

后端没起也不用手动开：MCP 读 `<data>/server.json` 找服务，找不到就自己拉一个（日志 `<data>/mcp-spawn.log`），自启用哪份配置由 `DPDECK_CONFIG` 指定。

可以这么说：「看下现在有哪些服务器和模块」「把 order-service 用 release/1.2 部署到预发，启动成功再告诉我」「user-service 的 watch 日志有异常吗」「给 prod-01 加一条 gateway 的部署关系，main 分支，放 /opt/apps/gateway」。

---

## 安全与限制

- 默认只监听 `127.0.0.1` 且无鉴权 —— **别 `--host 0.0.0.0` 暴露到公网**，这是能登服务器的工具。
- 带 `Origin` 的请求只认同源，跨站 403；`curl` / MCP 不带 `Origin`，照常放行（否则随便一个网页就能往本机发部署请求）。
- 密码 AES-256-GCM 加密存 `db/dpdeck.db`，密钥 `<data>/secret.key`（0600）；接口只回 `hasPassword`，导出也是密文。也可用私钥 / ssh-agent，优先级：密码 > 私钥 > agent（密码登录要求目标机没关 `PasswordAuthentication`）。
- 认证走 `SSH_ASKPASS`（OpenSSH ≥ 8.4，macOS 自带够用），老版本退回 `sshpass`；密码只在 ssh 子进程环境变量里，`ps` 看不到，不写日志。
- 密钥可用 `DPDECK_SECRET_KEY`（32 字节 base64 / 64 位 hex）注入；**换机器或删了 secret.key，旧密文解不开，重填一次密码即可**。
- 构建在**本机**跑：本机要能 `mvn`/`gradle`、`ssh`、有仓库代码；Windows 需 Git Bash / WSL 提供 `bash`/`ssh`。
- 上传走 `cat > file` 管道而非 SFTP：兼容性最好，但没有断点续传，超大包（>1G）建议走制品库。
- 「保留备份数」(`keepReleases`) 目前只存不用，`.backup/` 不会自动清理。

## 目录结构

```
server.js         HTTP 入口（静态资源 + API + 启动参数）
src/              paths 布局 / db / store / config / inspect / picker
                  secret 密钥 / git / transport / deploy 流水线 / runs / api / util
public/js/        core（表单引擎）/ state / deploy / pages / app
mcp/              stdio server + 工具定义（Web 与 MCP 共用）
scripts/          gen-demo（演示环境）、smoke（冒烟）
test/             e2e + MCP 自测
```

当前 **0.9.0**。版本策略：**1.0 为正式版**，0.x 不按单次改动升号 —— 日常改动记在 `CHANGELOG.md` 的 `Unreleased`，到里程碑再统一归入版本。
