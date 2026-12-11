# dpDeck · 多模块部署控制台

一个人管一堆后台模块：**改完代码 → 打包 → 传服务器 → 跑启动脚本 → 看日志有没有报错**。
dpDeck 把这一串变成页面上勾几个框，并且让 AI 也能直接调用。

- **Web 端**：`node server.js` 起服务，浏览器打开就能用；零 npm 依赖、无构建步骤
- **三张表管全部**：服务器 / 模块 / 部署关系，全部在页面上增删改，落在本地 SQLite
- **分支不打架**：要打别的分支的包，在 **dpDeck 同级目录** 建独立 `git worktree` 检出，**不动你正在写的工作区**；版本和本地一致时直接用本地，**发版结束即删**
- **聚合工程整包构建**：Maven 一律从最外层打包，构建参数里的 `-pl/-am` 自动剥掉（只挑子模块会因兄弟模块依赖报错）
- **日志自动判活**：tail 日志命中启动成功标志 → 观察 N 秒 → **自动关闭日志流**；命中异常立即判失败
- **MCP 原生**：Claude Code / Cursor / WorkBuddy / Codex 接上就能说「把 order-service 部署到预发，确认启动没问题」

![dpDeck 部署控制台](docs-preview.png)

---

## 快速开始

```bash
# 1. 启动（Node 22.5+，用内置 node:sqlite，无需 npm install）
node server.js --port 7788
#   →  http://127.0.0.1:7788
#   运行时数据全在项目下的 data/，不用配任何东西

# 2. 想先空手摸一遍：生成离线演示环境到 data/demo/（git 忽略）
node scripts/gen-demo.mjs
node server.js --data-dir data/demo --port 7789

# 3. 检查
node scripts/smoke.mjs   # 秒级冒烟：健康检查 + 三张表读写 + 部署关系解析（改完随手跑）
node test/e2e.mjs        # 全量：部署链路 + 启动失败识别 + worktree 切分支 + CRUD
node test/mcp-test.mjs   # 全量：MCP 握手 / 工具 / 部署 / 日志 / 用 AI 改配置
```

`npm run smoke` / `npm run gen-demo` / `npm test` 是上面几条的快捷方式。
配置不可用（比如 `--config` 指到不支持的文件、SQLite 不可用）时服务会直接报错退出，不会带着半截配置跑起来。

### 数据目录

**所有落盘文件都在一个地方**：默认 `<当前目录>/data`（可用 `--data-dir` 或 `DPDECK_DATA_DIR` 改）。

```
data/
  db/dpdeck.db            配置库（servers / modules / targets / meta）
  config/dpdeck.json      配置快照：导出的落点，也是库为空时的种子
  history/history.jsonl   部署历史摘要，一行一次
  history/runs/<id>.json  部署详情存档（含日志）
  server.json             当前进程的 url/port/pid（MCP 靠它找服务）
  secret.key              密码加密密钥（0600）
  worktrees/<仓库>/<分支>  按分支打包用的临时 worktree，用完就删
  mcp-spawn.log           MCP 自动拉起服务时的日志
  demo/                   演示环境（gen-demo 生成，可随时删）
```

整个 `data/` 已在 `.gitignore` 里。**删掉 `data/` = 彻底重来**（密码也要重填，因为密钥在里面）。

第一次打开是空的，按这个顺序点（三分钟能配完）：

```
服务器页 → ＋新增服务器（填 host、账号、密码、部署根目录 /data/apps，密码加密后存在本机）
模块页   → 新增模块 → 选择… 挑目录 → 读取 → 自动填好名字/分支/构建 → 保存
            （目录里是多模块工程时，会列出子模块，点一下就用它）
部署关系 → 批量添加 → 选服务器 + 多选模块 → 填环境（test）和分支（develop）
部署页   → 勾选 → 开始部署
```

---

## 五个必须能配的东西，分别在哪配

| 你要配的 | 在哪配 | 说明 |
|---|---|---|
| ① 服务器（3 台以上） | **服务器** 页 | host / 端口 / 账号 + 密码（加密存本机）/ 私钥 / 跳板机 / 部署根目录，可随时增删改 + 一键探活 |
| ② 每个模块在我本地的代码路径 | **模块** 页 | 新增时「选择…」挑目录或直接填路径，点「读取」自动带出模块名 / git 仓库与分支 / 构建方式 / 产物 / 随包文件；也能扫描整个仓库批量导入 |
| ③ 这台服务器上有哪些模块、各用哪个分支 | **部署关系** 页 | 一条记录 = 服务器 × 模块，带分支。同一模块可以挂到多台机器、不同分支 |
| ④ 部署到服务器的哪个目录 | **部署关系** 页 | jar 上传目录，支持 `{baseDir}/{env}/{module}` 模板 |
| ⑤ 发送后执行哪个脚本 | **部署关系** 页 | jar 上传目录、命令执行目录、启动脚本 + 参数（如 `restart log`）、服务端口、注入的环境变量 |

一句话：**服务器配一次，模块配一次，剩下的组合都在部署关系里**。不用为「每个模块每个环境」重复写配置。

---

## 界面

### 部署

三段式，从上到下：

1. **部署关系列表**：按服务器分组，**固定高度（内部滚动）**，不会随着发包详情变长把列表挤走；分组可折叠（顶部「全部折叠」一键折/展开），行内可直接切分支（改完立即存进部署关系）
2. **操作条**：已选条数、模式（打包并部署 / 仅打包）、并发（1/2/3/5）、「开始部署」；有任务时多一个「收起进度」开关
3. **发包详情**：每条部署关系一张卡片 —— 7 段阶段条 + 独立日志流 + 结果摘要（远端路径、pid、耗时）。
   - 上传阶段有**百分比进度**（`上传中 42%（12.3/29.1MB）`），走 SSE 实时刷新
   - **点卡片头部**即可收起/展开；「关闭」把卡片从页面上拿掉，**部署照常跑完**，结果在「历史」页看
   - 部署页的「上次结果」会按部署关系回退到最近一次历史记录

刷新页面会恢复最近 30 分钟的任务卡片和日志，不会丢现场。

### 服务器

表格维护多台机器；探活能看到主机名、内核、JDK、磁盘。

### 模块

表格维护模块与本地路径，路径不存在 / 不是 git 仓库会有红黄角标。

- 表单里的路径「选择…」调起**系统原生文件夹选择框**（macOS Finder / Windows / Linux zenity），本机访问才能用；
  系统选择框不可用（远程访问 / 无图形会话 / 没装对话框工具）时自动退回页面内的目录树（可粘贴路径、可跳「代码根目录/家目录」）
- 选中后「读取」一次读全：git 仓库根 + 当前分支 + 最近提交 + 是否有未提交改动、
  Maven 坐标/打包方式/是否 spring-boot、Gradle include 列表、随包文件（start.sh 等），
  并把模块名、仓库根、构建方式、产物 glob 自动填进表单（只填空字段，不覆盖你改过的）
- 目录是聚合工程时列出子模块，点一下就切到那个子模块再读
- 「扫描仓库批量导入」是另一件事：选一个目录，按**聚合工程**列出（按 `<modules>` 声明递归，未声明的目录不算），
  每个工程给出能打出来的可执行 jar（glob 按 `<finalName>` 自动推导）
  - 单产物工程一键导入（模块路径 = 工程根，整工程打包）
  - 多产物工程（job + facade 等）按产物拆成多个模块：路径都是工程根、产物 glob 各自填好，
    构建统一在最外层整包（靠 glob 区分产物），发哪个就建哪条部署关系
  - 纯库工程（没有 spring-boot 可执行 jar）标为「纯库」，不导入

### 部署关系

默认按**环境**分组展示（可切回按服务器，选择记在浏览器里）；编辑 jar 目录、执行目录、脚本、端口、日志判定。

「批量添加」的模块多选是列表（可全选 / 筛选），远端目录模板 `{baseDir}/{env}/{module}` **原样保存、部署/预览时才渲染**
（现在渲染掉的话，以后改服务器部署根目录或环境名就得逐条回来改）。

### 历史

每次部署落盘在 `<data>/history/history.jsonl`，明细在 `<data>/history/runs/<runId>.json`。
服务重启时会把还停在「进行中」的旧存档标成「已中断」，不会永远显示进行中。

### AI / MCP

页面里直接给出接入配置、可复制的示例提问、11 个工具清单。

### 高级（菜单里默认隐藏，地址栏 `#advanced` 仍可打开）

看/改数据库的 JSON 视图（整体替换，带语法校验），一键导出 `dpdeck.json` 给 git。

---

## 数据存在哪

启动后会在**当前目录下自动建一个 `data/` 目录**（已 gitignore），所有运行时文件都在里面，没有别的落点了：

```
data/
├─ db/dpdeck.db            三张表（服务器 / 模块 / 部署关系）
├─ config/dpdeck.json      配置快照：导出的落点，也是库为空时的种子
├─ history/                部署历史（history.jsonl + runs/）
├─ server.json             进程 url/port/pid
├─ secret.key              密码加密密钥
├─ worktrees/              按分支打包的临时检出
└─ demo/                   演示环境（gen-demo 生成）
```

`--config` 的三种情况：

| 写法 | 行为 |
|---|---|
| 不给 | 数据库 = `<data>/db/dpdeck.db`；库为空时找 `<data>/config/dpdeck.json`、`<data>/dpdeck.json` 或 `<项目>/dpdeck.json` 当种子 |
| `--config /path/x.db` | 这就是数据库文件（`.db` / `.sqlite` / `.sqlite3`），历史仍写 `<data>/history` |
| `--config /path/x.json` | 当 v2 种子，数据库落在 `<data>/db/x.db`（库名跟着种子走，不会覆盖 `dpdeck.db`） |

其它后缀直接报错。**只认 v2 的 JSON 种子**；v1 的 YAML（`services × envs`）已经不再支持，相关代码已删除。

表结构（`sqlite3 data/db/dpdeck.db '.tables'`）：

```
servers   服务器        id/name/host/port/user/key_path/base_dir/ssh_options…
modules   模块          id/name/path/repo_root/build/artifact/extra/log…
targets   部署关系       server_id/module_id/env/branch/remote_dir/work_dir/script/port/variables/log…
meta      workspace / defaults / version
```

- 每次在页面上的增删改 = 一个事务（`BEGIN IMMEDIATE … COMMIT`），WAL 模式，`foreign_keys=ON`，删服务器/模块会**级联**删掉它的部署关系
- 种子只在**库为空时导入一次**，之后不再读它，原文件保持不动
- 想给团队共享 / 进 git：**高级页 → 导出 JSON**，默认写到 `<data>/config/dpdeck.json`，拷出去提交即可（`data/` 整个已在 `.gitignore` 里）
- 想直接看表：`sqlite3 data/db/dpdeck.db 'select * from targets'`

历史记录独立存放：`<data>/history/history.jsonl`（部署日志不塞进配置库）。

> **代码放哪由数据库决定**：`modules.path` 存的是任意绝对路径（或相对 `workspace` 的相对路径），
> 真实代码可以在任何位置、甚至各自独立 git 仓库；dpDeck 只按这个路径去构建，不要求代码在项目或 demo 里。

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
    "password": "",                        // 登录密码：页面填明文，落库前 AES-256-GCM 加密
    "keyPath": "~/.ssh/id_rsa",            // 可选；不填密码时用私钥 / ssh-agent
    "passwordEnv": "",                     // 兼容旧配置：密码环境变量名
    "baseDir": "/data/apps",               // 部署根目录
    "sshOptions": ["ProxyJump=bastion.corp.local"]   // 跳板机等
  }],

  "modules": [{
    "id": "mod_user", "name": "user-service", "label": "用户服务",
    "path": "user/user-service",           // 本地代码路径（相对 workspace 或绝对）
    "repoRoot": "",                        // 留空自动向上找 .git
    "build": { "tool": "maven", "args": ["-DskipTests"], "command": "" },
    "artifact": "target/*.jar",
    "extra": ["start.sh"],                 // 随包上传的文件
    "log": {}                              // 该模块的默认日志判定（可被部署关系覆盖）
  }],

  "targets": [{                            // 部署关系 = 服务器 × 模块
    "id": "tgt_user_test",
    "serverId": "srv_test01", "moduleId": "mod_user",
    "env": "test",                         // 环境分组（用于过滤和默认目录）
    "branch": "develop",                   // 留空/auto = 用仓库当前分支
    "remoteDir": "/opt/app/bin/jar",       // jar 传到这（支持 {baseDir}/{env}/{module}）
    "workDir": "../",                      // 在这执行脚本（留空=jar 目录；../ = 上一级）
    "script": "./38020_terminalCenter.sh", "scriptArgs": "restart log",
    "port": 8081,
    "variables": { "SPRING_PROFILES_ACTIVE": "test" },
    "log": { "source": "output", "timeoutSec": 180, "graceSec": 10 }  // output = 跟踪命令输出
  }]
}
```

</details>

`defaults` 里放公共的构建参数、日志正则、启动脚本名，模块和部署关系只覆盖差异。
`remoteDir` / `workDir` / 自定义构建命令支持这些占位符：`{baseDir} {env} {module} {branch} {commit} {service} {port}`。

最终执行的就是一条命令：`cd <workDir> && <script> <scriptArgs>`，表单里有实时预览。
`workDir` 留空就用 jar 目录；写 `../` 表示 jar 目录的上一级（对应 `cd ../` 的用法）。

日志有两种来源：`file`（默认，跟踪应用自己写的日志文件）和 `output`（跟踪启动命令自己的输出，
适合 `xxx.sh restart log` 这种脚本把日志直接吐到终端的场景）。

---

## 部署一次，到底发生了什么

```
解析配置 → 检出分支 → 打包 → 校验产物 → 上传 → 启动 → 日志看护 → 完成
```

1. **解析**：把 服务器 + 模块 + 部署关系 合成最终配置，生成构建命令（`mvn -B -ntp -f pom.xml -DskipTests package`，聚合工程一律最外层整包），顺手 ping 目标机，失败立刻停。
2. **检出分支**：目标分支 == 当前分支，**或目标分支的提交 == 本地当前提交** → 直接用工作区；版本不同才在 **`data/worktrees/<仓库>-<hash>/<分支>`** 建独立 worktree（**不进业务仓库**、不切你的分支、不 stash），**发版结束（成功/失败/取消）立刻删除，不做保留**。模块不在 git 仓库里也能跑（跳过检出并提示）。
3. **打包**：在仓库根整包构建，构建参数里的 `-pl/-am/--also-make` 会被自动剥掉 —— 多模块工程只挑子模块进 reactor 会因兄弟模块依赖解析不到而报错；Gradle 用 `./gradlew bootJar`；也可写自定义命令（贴整条 `mvn ...` 时按完整命令执行，不再二次拼接）。同一工程目录串行构建，facade + job 一起部署不会互相踩 `target/`。
4. **校验产物**：按 glob 找最新 jar（排除 `*.sources.jar`）。
5. **上传**：走系统 `ssh`（天然支持 `~/.ssh/config`、跳板机、密钥），流式上传 + 字节数校验 + 百分比进度，覆盖前先备份到 `.backup/`。
6. **启动**：在 `workDir` 下 `nohup setsid bash -lc "<script> <args>"`（如 `cd ../ → ./38020_terminalCenter.sh restart log`），命令输出进 `<jar 目录>/logs/boot.out`，注入 `DPDECK_SERVICE / ENV / BRANCH / COMMIT / JAR / PORT / REMOTE_DIR` + 你配置的变量；启动脚本写了 `logs/app.pid` 会读回来当 pid。
7. **日志看护**：启动前先把旧日志归档成 `app.log.<时间戳>`（否则 tail 会读到上次的 `Started ...` 误判成功），
   然后 `tail -F` 跟踪新日志 → 命中 `failure` 立即失败 / 命中 `success` 后观察 `graceSec` → **关闭日志流**并写结论；
   进程在命中前退出会被 5s 存活探测抓出来，并回捞 60 行日志。

失败时 `run.error` 里是「为什么失败」的一句话结论，AI 拿到的就是这个。

---

## 让 AI 帮你部署（MCP）

自带零依赖 stdio MCP server，11 个工具：

| 工具 | 用途 |
|---|---|
| `dpdeck_list_targets` | 列出服务器 / 模块 / 部署关系 |
| `dpdeck_deploy` | 部署（传 `targetIds`，或 `modules` + `env` 自动匹配） |
| `dpdeck_get_run` | 查阶段 / 耗时 / 摘要 / pid |
| `dpdeck_get_logs` | 读日志，可按阶段过滤 |
| `dpdeck_wait_run` | 等一批任务结束 |
| `dpdeck_cancel_run` | 取消进行中的部署 |
| `dpdeck_probe_server` | 服务器探活 |
| `dpdeck_git` | 某模块仓库的分支 / 是否有未提交改动 |
| `dpdeck_upsert_server` | 新增/修改服务器 |
| `dpdeck_upsert_module` | 新增/修改模块 |
| `dpdeck_upsert_target` | 新增/修改部署关系（可用名称引用服务器和模块） |

接入（Claude Code / Cursor / WorkBuddy / Codex 都是 stdio）：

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

后端没起也不用手动开：MCP server 会读 `<data>/server.json` 找正在跑的服务，找不到就自己拉一个（日志在 `<data>/mcp-spawn.log`）。
要指定它自启时用哪个配置，加环境变量 `DPDECK_CONFIG=/path/dpdeck.db`（`.db` 或 `.json` 种子都行）。

然后可以这么说：

> - 「看下现在有哪些服务器，每台机器上放了哪些模块」
> - 「把 order-service 用 release/1.2 部署到预发，启动成功了再告诉我」
> - 「user-service 的 watch 阶段日志贴给我，有异常吗」
> - 「给 prod-01 加一条 gateway 的部署关系，用 main 分支，放到 /opt/apps/gateway」

---

## 安全与边界

- 服务默认只监听 `127.0.0.1` 且无鉴权 —— **不要 `--host 0.0.0.0` 暴露到公网**，这是个能登服务器的工具。
- **不做开放 CORS**：带 `Origin` 的请求只认同源，跨站直接 403；`curl` / MCP / `node fetch` 不带 `Origin`，照常放行。
  否则随便打开一个网页就能往本机端口发部署请求。
- **密码登录**：服务器配置里直接填账号 + 密码即可。密码用 AES-256-GCM 加密后存进 `db/dpdeck.db`，密钥在 `<data>/secret.key`（0600，跟其他数据在一起但整个 `data/` 不进仓库）；接口只回 `hasPassword: true`，不回明文，导出 JSON 里也是密文。
  - 老版本密钥在 `~/.dpdeck/secret.key`，读到会**自动复制**进 `data/`，已有密文继续能解。
  - 密钥也可用 `DPDECK_SECRET_KEY`（32 字节 base64 / 64 位 hex）从外部注入，方便容器部署。
  - 优先用 `SSH_ASKPASS`（OpenSSH ≥ 8.4 均支持，macOS 自带就够，不需要额外装东西）；老版本 ssh 自动退回 `sshpass`（`brew install hudochenkov/sshpass/sshpass` / `apt install sshpass`）。
  - 密码只在 ssh 子进程的环境变量里传递，不出现在命令行参数（`ps` 看不到），也不写日志。
  - 换机器或删了 `data/secret.key`，旧密文解不开，重新填一次密码即可。
- 也可以用私钥（`keyPath`）或 ssh-agent；三者优先级：密码 > 私钥 > agent。密码登录要求目标机 `sshd` 未关闭 `PasswordAuthentication`。
- 生产环境建议在部署关系的 `script` 上换成需要二次确认的包装脚本，或用 CODEOWNERS 管住 `dpdeck.json`。
- `git worktree` 建在 `<data>/worktrees/<仓库>/<分支>`（不进业务仓库），可用环境变量 `DPDECK_WORKTREE_ROOT` 改位置；**发版结束就删**，异常退出留下的残留会在下次部署时自动清理。

## 已知限制

- 构建在**本机**跑，需要本机能 `mvn`/`gradle`、能 `ssh`、有仓库代码。
- 上传走 `cat > file` 管道而非 SFTP：兼容性最好，但没有断点续传；超大包（>1G）建议走制品库。
- 一次部署对应一个日志文件；同一模块多机部署 = 多条部署关系，各自独立 run。
- 部署关系表单里的「**保留备份数**」（`keepReleases`）目前只是存着，**不会按它清理 `.backup/`** —— 旧包备份只增不减，需要自己定期清。
- Windows 需要 Git Bash / WSL 提供 `bash`/`ssh`（远端逻辑都在服务器侧，不受影响）。

## 目录结构

```
server.js              HTTP 入口（静态资源 + API + 启动参数）
src/db.js              SQLite 建表/读写（node:sqlite，WAL + 外键级联）
src/store.js           v2 三张表：CRUD / 解析 / JSON 种子导入
src/config.js          模块扫描、git 根探测、构建命令生成、产物查找
src/inspect.js         目录浏览 + 工程信息读取（给「模块」表单用）
src/picker.js          调起系统原生「选择文件夹」对话框
src/secret.js          密码保险箱（AES-256-GCM，密钥在 data/secret.key）
src/paths.js           运行时数据目录的统一布局（data/ 下各子目录）
src/git.js             git 信息 + worktree 检出/回收
src/transport.js       ssh / local：上传、启动、tail、探活
src/deploy.js          7 阶段流水线 + 日志看护状态机
src/runs.js            运行状态、日志缓冲、SSE 订阅、历史与存档
src/api.js             REST + SSE（同源校验在入口）
src/util.js            通用小工具
public/js/             core（表单引擎）/ state / deploy / pages / app
mcp/dpdeck-mcp.js      MCP stdio server
mcp/tools.js           工具定义（Web 与 MCP 共用）
scripts/gen-demo.mjs   生成演示环境到 data/demo/（git 忽略，可 DPDECK_DEMO_DIR 改位置）
scripts/smoke.mjs      秒级接口冒烟
test/                  e2e + MCP 自测
examples/              真实场景配置示例（dpdeck.example.json）
README.md              使用说明（本文件）
CHANGELOG.md           版本记录
```

版本策略：**1.0 为正式版**。0.x 期间不按单次改动升号，改动攒在 `CHANGELOG.md` 的 `Unreleased` 下，到里程碑再统一挪到对应版本。
