# dpDeck · 多模块部署控制台

一个人管一堆后台模块：**改完代码 → 打包 → 传服务器 → 跑启动脚本 → 看日志有没有报错**。
dpDeck 把这一串变成页面上勾几个框，AI 也能直接调用。

- **零依赖**：原生 Node（22.5+）+ vanilla ESM，无 npm install、无构建步骤
- **三张表管全部**：服务器 / 模块 / 部署关系，页面里增删改，落本地 SQLite
- **分支不打架**：要打别的分支就在 `data/worktrees/` 建独立 worktree，不动你正在写的工作区，**发版结束即删**
- **聚合工程整包构建**：Maven 一律从最外层打，`-pl/-am` 自动剥掉（只挑子模块会因兄弟依赖报错）
- **日志自动判活**：tail 命中启动标志 → 观察 N 秒 → **自动关流**；命中异常立即判失败

![dpDeck 部署控制台](docs-preview.png)

---

## 快速开始

```bash
node server.js                  # → http://127.0.0.1:7788，数据全在 ./data/
npm run smoke                   # 秒级冒烟（默认打 7789，测 7788 传地址：node scripts/smoke.mjs http://127.0.0.1:7788）
npm test                        # 全量：部署链路 + 启动失败识别 + worktree + MCP（慢，按需）
npm run demo                    # 离线演示：假服务器假仓库，起在 7789，数据在 data/demo/
```

第一次打开是空的，三分钟配完：

```
服务器页 → ＋新增（host / 账号 / 密码 / 部署根目录）
模块页   → 新增 → 选择… 挑目录（自动读名字、分支、构建方式、产物）→ 保存
部署关系 → 批量添加 → 选服务器 + 多选模块 → 填环境（test）和分支（develop）
部署页   → 勾选 → 开始部署
```

---

## 数据都在 `data/`

优先级 `--data-dir` > `DPDECK_DATA_DIR` > `<cwd>/data`，整个目录已 gitignore。**删掉 `data/` = 彻底重来**。

```
data/
  db/dpdeck.db            配置库（servers / modules / targets / meta）
  config/dpdeck.json      配置快照：导出的落点，也是库为空时的种子
  history/history.jsonl   部署历史摘要（只留最近 7 天）
  history/runs/<id>.json  部署详情存档（含日志，同样 7 天）
  history/inflight.json   在飞任务流水账：提交即落盘，重启后补「已中断」
  server.json             进程 url/port/pid（MCP 靠它找服务，多实例各一份）
  secret.key              密码加密密钥（0600）
  worktrees/              按分支打包的临时检出，用完就删
```

- 历史按保留期自动清理（启动时 + 每次部署后，10 分钟节流）：`DPDECK_HISTORY_DAYS=30` 改天数，`=0` 关闭
- `--config` 三种写法：不给 → `<data>/db/dpdeck.db`；`.db`/`.sqlite` → 就用它（历史仍写 `<data>/history`）；
  `.json` → 当 v2 种子，库落 `<data>/db/<同名>.db`。其它后缀直接报错（v1 的 YAML 已删）
- 种子**只在库为空时导入一次**；给团队共享走「高级页 → 导出 JSON」，提交 `data/config/dpdeck.json`
- 页面每次增删改 = 一个事务（`BEGIN IMMEDIATE`），WAL + 外键级联，删服务器/模块会带走它的部署关系

<details>
<summary>配置结构（导出 JSON 的形态）</summary>

```jsonc
{
  "version": 2,
  "workspace": "~/code/backend",           // 代码根（模块可写绝对路径覆盖）
  "defaults": { "build": {}, "log": {} },  // 公共参数，实体只覆盖差异
  "servers": [{
    "name": "test-01", "transport": "ssh", // ssh | local（本机目录，演练用）
    "host": "10.10.1.11", "port": 22, "user": "deploy",
    "password": "", "keyPath": "~/.ssh/id_rsa",
    "baseDir": "/data/apps", "sshOptions": ["ProxyJump=bastion"]
  }],
  "modules": [{
    "name": "user-service", "path": "user/user-service",
    "build": { "tool": "maven", "args": ["-DskipTests"] },
    "artifact": "target/*.jar", "extra": ["start.sh"]
  }],
  "targets": [{                            // 部署关系 = 服务器 × 模块
    "serverId": "srv_test01", "moduleId": "mod_user",
    "env": "test", "branch": "develop",
    "remoteDir": "/opt/app/bin/jar",       // 支持 {baseDir}/{env}/{module}
    "workDir": "../",                      // 脚本执行目录，留空 = jar 目录
    "script": "./start.sh", "scriptArgs": "restart log",
    "log": { "source": "output" }          // output = 跟启动命令输出
  }]
}
```

占位符：`{baseDir} {env} {module} {branch} {commit} {service} {port}`；
最终执行 `cd <workDir> && <script> <scriptArgs>`，表单里有实时预览。

</details>

---

## 一次部署发生了什么

```
解析配置 → 检出分支 → 打包 → 校验产物 → 上传 → 启动 → 日志看护
```

1. **解析**：三张表合成配置、生成构建命令，顺手探活目标机，不可达立刻停
2. **检出**：分支/提交一致就用工作区，不同才建 worktree（结束即删）；不在 git 仓库也能跑（跳过并提示）
3. **打包**：仓库根整包，同工程目录串行构建；同模块并发时后一条排队等前面打完（不中断），产物打完即定格快照
4. **校验**：按 glob 找最新 jar（排除 `*.sources.jar`）
5. **上传**：系统 `ssh`（支持 `~/.ssh/config`、跳板机、密钥），流式 + 字节校验 + 进度，覆盖前备份到 `.backup/`
6. **启动**：`workDir` 下 `nohup setsid bash -lc "<script> <args>"`，输出进 `dpdeck/dpdeck-<模块名>.out`
   （专用目录，不碰业务 `logs/`），注入 `DPDECK_SERVICE / ENV / BRANCH / COMMIT / JAR / PORT / REMOTE_DIR`；
   脚本写了 `logs/app.pid` 会读回来当 pid
7. **看护**：先把旧日志归档成 `app.log.<时间戳>`（否则会读到上次的 `Started ...` 误判），再 `tail -F`：
   命中 `failure` 立即失败、命中 `success` 观察 `graceSec` 后关流；`output` 型结束时收掉常驻 `tail -f`，
   删掉 `.out` 和 `.launcher.pid`

失败时 `run.error` 就是一句「为什么失败」的结论，AI 拿到的也是它。
日志两种来源：`file`（默认，跟应用自己写的日志）、`output`（跟启动命令输出，适合 `xxx.sh restart log`）。

---

## 界面速查

- **部署页**：关系列表（固定高度、可折叠、行内切分支即存）→ 操作条（模式 / 并发）→ 发包详情（阶段条 + 独立日志流）。
  点卡片头收起、关掉卡片部署照常跑完；外部发起的部署（MCP / 别的标签页）5 秒内自动接进来
- **模块页**：「选择…」调系统原生文件框（远程访问退回页内目录树），选完自动读取；扫描按 `<modules>` 递归，纯库工程不导入
- **部署关系页**：默认按环境分组；远端目录模板原样保存、部署时才渲染
- **其它**：服务器页可探活；历史页把中断的任务标成「已中断」；`#advanced` 是数据库 JSON 视图与一键导出

---

## 让 AI 帮你部署（MCP）

零依赖 stdio server，11 个工具：`list_targets` 查配置、`deploy`（targetIds 或 modules+env）、
`get_run` / `wait_run` / `cancel_run` 管任务、`get_logs` 读日志、`probe_server` 探活、
`git` 查分支、`upsert_server/module/target` 改配置。

```json
{ "mcpServers": { "dpdeck": {
  "command": "node",
  "args": ["/绝对路径/dpDeck/mcp/dpdeck-mcp.js"],
  "env": { "DPDECK_URL": "http://127.0.0.1:7788" }
} } }
```

后端没起不用手动开：MCP 读 `<data>/server.json` 找服务，找不到就自己拉一个（日志 `<data>/mcp-spawn.log`）。

可以这么说：「把 order-service 用 release/1.2 部署到预发，启动成功再告诉我」「user-service 的 watch 日志有异常吗」
「给 prod-01 加一条 gateway 的部署关系，main 分支，放 /opt/apps/gateway」。

---

## 安全与限制

- 默认只监听 `127.0.0.1` 且无鉴权 —— **别 `--host 0.0.0.0` 暴露出去**，这是能登服务器的工具
- 带 `Origin` 的请求只认同源，跨站 403；`curl` / MCP 不带 `Origin`，照常放行
- 密码 AES-256-GCM 加密存库，密钥 `<data>/secret.key`（0600），接口只回 `hasPassword`；也可用私钥 / ssh-agent
- 认证走 `SSH_ASKPASS`（OpenSSH ≥ 8.4），老版本退回 `sshpass`；密码不进 `ps`、不写日志
- 构建在**本机**跑：要能 `mvn`/`gradle`、`ssh`；Windows 需 Git Bash / WSL 提供 `bash`/`ssh`
- 上传走 `cat > file` 管道（兼容性最好，无断点续传），超大包建议走制品库
- 「保留备份数」(`keepReleases`) 目前只存不用，`.backup/` 不会自动清理

## 目录结构

```
server.js         HTTP 入口（静态资源 + API + 启动参数）
src/              paths 布局 / db / store / config / inspect / picker / secret
                  git / transport / deploy 流水线 / runs / api / util
public/js/        core（表单引擎）/ state / deploy / pages / app
mcp/              stdio server + 工具定义（Web 与 MCP 共用）
scripts/          gen-demo（演示环境）、smoke（冒烟）
test/             e2e + MCP 自测
```

版本策略：**1.0 为正式版**，0.x 不按单次改动升号 —— 日常改动记在 `CHANGELOG.md` 的 `Unreleased`，到里程碑再归入版本。
