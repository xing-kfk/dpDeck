# Changelog

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。

> 版本策略：**1.0 为正式版**。0.x 期间不按单次改动升号 —— 日常改动先记在 `Unreleased`，
> 到里程碑（或明确说要发版）时再统一挪到对应版本。

## 0.9.0 · 2026-12-11

发版前的收尾：启动日志按模块隔离、发包详情自动收起、页面不再铺历史卡片，外加一轮死代码清理。

### 新增

- **发包详情跑完自动收起**：成功的卡片 10s 后自动关闭，失败/超时/取消的留 1min 再关
  - 只是把卡片从页面上收掉（和点「关闭」等价，日志照样存档到「历史」页），自动收起不弹提示
  - 自动关闭前手动点「关闭」也可以，计时器会跟着取消

### 修复

- **取消部署不再显示成「启动失败」**：状态、摘要、阶段明细统一按「已取消」呈现
  - 摘要固定为 `已取消（<当前阶段>阶段）`，`error` 置空，日志行级别从 error 降为 warn
  - 被中断时正在跑的阶段记为 `skipped`（原为 `failed`），「完成」阶段同样跳过
  - MCP 的部署结果不再把已取消的 run 归入「失败详情」，只保留真正的失败 / 超时

### 修改

- **`output` 型日志的 `.out` 文件跑完即删**：判定出结果（成功/失败/超时/取消）后先收掉脚本侧的 `tail -f`，
  再把 `logs/dpdeck-<模块名>.out` 删掉 —— 内容已经写进本次 run 的日志，远端不留垃圾
  - `logs/dpdeck-<模块名>.launcher.pid` 保留（几字节，下次部署用来回收残留进程），回收前会核对
    进程命令行里有没有启动脚本名，pid 被系统回收给别人时不会误杀

- **打开页面不再铺历史发包详情**：首屏只接「还在跑」的部署，已结束的卡片不再从最近 30 分钟里翻出来
  - 轮询接入外部部署（MCP / AI / 别的标签页）保持有效，但以「打开页面的时刻」为界，只接之后新建的 run
  - 首屏这一条不受 30 分钟窗口限制：跑得久的部署（超过半小时）也会接上；旧记录统一去「历史」页看

- **启动输出按模块分开落盘**：`logs/boot.out` 改成 `logs/dpdeck-<模块名>.out`，pid 文件同样改成 `logs/dpdeck-<模块名>.launcher.pid`
  - 原来同一个远端目录下所有模块共用一个 `boot.out`：并发部署时互相清空、还会把别的模块的启动日志混进来，
    日志看护可能被**别人的** `Started ... in X seconds` 命中，误判启动成功
  - 现在每个模块一个文件，互不影响；`output` 型日志的看护结束（成功/失败/超时/取消）后会把脚本里那个常驻
    `tail -f` 收掉 —— 之前每部署一次就多留一个写手，同一条日志会被写进 N 份，进程也一直堆着
  - 启动前会先收掉该服务上一次留下的日志流，避免重复写和串台

### 移除

- **代码清理**（无行为变化）
  - 删掉 `store.js` 里与 `src/paths.js` 重复、且无人引用的 `DATA_DIR` / `DB_FILE` / `SEED_FILES`
  - 只在模块内部用的函数不再对外 `export`：`util` 的 `makeLineBuffer` / `killTree`、`runs` 的 `PHASES`、
    `git` 的 `worktreeRoot`、`secret` 的 `getKey` / `isEncrypted` / `secretKeyFile`
  - 删 worktree 后顺手收掉 `<data>/worktrees/<仓库>-<hash>` 空壳目录（rmdir 失败就留着，不会删到在用目录）

## 0.8.0 · 2026-12-11

数据目录统一、历史自动清理、并发部署不再互相打断，顶栏也开始收干净。

### 新增

- **部署历史只保留最近 7 天**：`history.jsonl` 摘要与 `runs/` 存档按时间自动清理，服务启动时清一次、部署结束时再清（10 分钟节流）
  - 天数可用 `DPDECK_HISTORY_DAYS` 调整，设 `0` 关闭；历史页会显示当前保留天数
  - 摘要行重写用「临时文件 + rename」，中途失败不会写坏原文件；时间解析不出来的记录一律保留

### 修改

- **顶栏左上角只留 `dpDeck` + 版本号**：去掉后面那串工作区路径，配置摘要徽标仍在；路径仍作为「扫描仓库 / 选目录」的默认值，只是不再占着顶栏
- **并发部署同一个模块时，后一条不再中断前一条**
  - 根因：同分支并发时，后一条把前一条正在用的 worktree 当成「上次残留」删掉，前一条的构建目录被从脚下抽走
  - 改为**复用**同一个 worktree，构建用目录锁串行；排队**不设上限**（前一条打多久就等多久，宁可慢也不中断）
  - 构建一结束立刻把产物定格成快照，上传读快照 —— 避免排队那条开始重新打包时读到写了一半的 jar
  - 日志与阶段详情会写「排队中 / 排到构建了，等了 X」，构建耗时只算真正打包的时间
- **运行时数据统一到 `data/`**：数据库、配置快照、部署历史、密钥、worktree、`server.json`、MCP 日志全部收进 `<当前目录>/data/`（可用 `--data-dir` 或 `DPDECK_DATA_DIR` 改），不再散落在项目 `.dpdeck/`、`~/.dpdeck/state/<repo>/`、项目同级 `dpdeck-worktrees/` 三处
  - 目录分层：`db/`、`config/`、`history/{runs}`、`worktrees/`、`server.json`、`secret.key`、`demo/`
  - 新增 `src/paths.js` 统一解析布局，其余模块只从这里取路径
  - `--config x.json` 的库改落 `data/db/x.db`（原来落到种子同目录），库里不再往回写文件
  - 旧密钥 `~/.dpdeck/secret.key` 会在首次启动时**自动复制**进 `data/`，已有密文继续能解
  - `server.json` 改为按数据目录存放，多实例（7788 / 7789）不再互相覆盖，MCP 能找到对应实例
- 演示环境 `gen-demo` 产物从 `demo/` 移到 `data/demo/`，`npm run demo` 改用 `--data-dir data/demo`；`demo/` 目录已删除
- worktree 的默认落点也从「项目同级 `dpdeck-worktrees/`」改为 `<data>/worktrees/`，没显式设置时不会再往项目外建目录
- 旧位置已彻底清理：`~/.dpdeck/`（secret.key / state / server.json）和项目同级 `dpdeck-worktrees/` 都不再存在，也不会被重新创建；`secret.js` 仍保留读 `~/.dpdeck/secret.key` 的兼容分支，方便别的机器上的旧包
- 删除 `examples/dpdeck.example.json`（纯文档样例，代码零依赖；页面默认值来自 `src/config.js` 的 `GLOBAL_DEFAULTS`）
- README 重写精简：合并重复的「数据目录 / 数据存在哪」两节、界面说明改成速查表、worktree 路径等过期描述一并修正

---

## 0.7.0 · 2026-12-11

从「能跑通」到「敢天天用」：真实环境验收后的一批体验与稳定性改动，加上一次全量代码清理（删掉 v1 遗留与死代码、修掉几处长期没人踩到的缺陷）。

### 新增

- 模块路径的「选择…」改为调起**系统原生文件夹选择框**（macOS `osascript` / Windows `FolderBrowserDialog` / Linux `zenity`·`kdialog`），选完自动读取工程信息；不可用（非本机访问、无图形会话、没装对话框工具）时自动退回网页版目录浏览
- 上传阶段增加**百分比进度**（`上传中 42%（12.3/29.1MB）`），走 SSE 实时刷新，每 10% 留一行日志
- 部署页与部署关系页的分组**可折叠**（顶部「全部折叠」一键折/展开），折叠状态记在浏览器里
- 发包详情卡片**可收起**（点卡片头部）、**可关闭**（「关闭」把卡片拿掉，部署照常跑完，结果在「历史」页看）；操作条上多一个「收起进度」开关

### 修改

- 部署页改**三段式布局**：部署关系列表固定高度（内部滚动）→ 操作条（不悬浮）→ 发包详情，列表不再被发包详情挤走
- 批量添加部署关系也带**日志判定**（来源 / 路径 / 成功标志 / 失败标志 / 超时 / 成功后观察），默认值与单个创建完全一致（字段抽成 `LOG_FIELDS` 共用），创建时一并落库
- 批量添加部署关系的**模块多选改成列表**：带「全选 / 取消全选」（只作用于当前筛选结果）、已选计数、关键词筛选，并显示模块路径；选项超过 6 个自动出现筛选框
- 部署关系**默认按环境分组**展示（同一环境一起发），顶部可切回「按服务器」，选择记在浏览器里；按环境分组时表格多一列服务器
- 批量创建时**远端目录模板原样保存**（`{baseDir}/{env}/{module}` 等占位符不再在创建时渲染掉），部署/预览时才渲染 —— 以后改服务器部署根目录或环境名不用回来逐条改
- 「扫描仓库批量导入」不再写死代码根目录：先填/选一个目录再扫描（默认填代码根目录，可用系统选择框换路径），导入后扫描结果就地标记「已存在」，不会被列表重绘冲掉
- 扫描的**选择粒度改成「聚合工程」**（原来是子模块）：按 `<modules>` 声明递归展开（支持 `../` 跨目录声明），
  不再把磁盘上所有 pom 都算进来（worktrees、agent/skills 下的模板 pom 不会再混进来）；聚合工程没声明 modules 时才退回按目录找
- 扫描结果按工程列出，每个工程给出**能打出来的可执行 jar**（`deployables`），glob 按 pom 的 `<finalName>` 自动推导
  （`driverCenter-${project.version}` → `driver-center-facade/target/driverCenter-*.jar`），target 里有现成 jar 时会顺手验证
- **单产物工程可一键导入**：模块路径 = 工程根（整工程打包），产物 glob 已填好；「导入全部」只带单产物工程
- **多产物工程按产物拆成多个模块**（job + facade / sidecar 等）：每个 jar 可单独导入成独立模块（路径都是工程根、
  产物 glob 各自填好），发哪个就建哪条部署关系；纯库工程（无 spring-boot 可执行 jar）标为「纯库」不导入
- **聚合工程统一在最外层整包构建**：构建参数里的 `-pl/--projects/-am/--also-make/-amd` 自动剥掉
  （只挑子模块进 reactor 会因兄弟模块依赖解析不到而报错）；产物靠 glob 区分
- 「已导入」改为按「工程根 + 产物 glob」判定（同工程多个模块不会互相误标）；工程根已登记模块但产物 glob 不同时提示「已有模块 xxx」
- 返回里多了 `projects`（工程列表）和 `missing`（声明了但磁盘上没有的模块）
- 模块表单去掉「浏览…」按钮（系统选择框已覆盖，不可用时才自动退回网页目录树）
- 「构建参数」里贴整条 `mvn ...` 命令时按完整命令执行，不再二次拼接；表单 help 相应说明
- 产物 glob 提示支持多模块 `**/target/*.jar`
- **worktree 挪到 dpDeck 项目同级**的 `dpdeck-worktrees/`（不再往业务仓库里塞东西，可用 `DPDECK_WORKTREE_ROOT` 改位置）；
  目标分支与本地当前提交一致时**直接用本地工作区**，不同才建 worktree；**发版结束（成功/失败/取消）即删**，不做保留
- **清理 v1 遗留**：删除 `src/yaml.js`（零依赖 YAML 子集解析器）与 `migrateLegacy()`（v1 `services × envs` 转换），
  种子只认 v2 的 `dpdeck.json`；`--config` 给出其它后缀时直接报错并退出
- **清理死代码与重复实现**：`util.js` / `transport.js` / `git.js` / `core.js` / `state.js` / `deploy.js` / `store.js` 里
  零引用的导出、无人调用的方法、重复的单引号转义函数、`resolveTarget()` 里没人读的字段一并删掉；`legacyFile` 更名为语义准确的 `seededFrom`
- README 按当前实际行为整体重写（界面三段式、worktree 规则、构建规则、种子规则、目录结构）

### 修复

- 构建阶段 `LifecyclePhaseNotFoundException`（整条命令被拼进 `mvn ... package` 后面）
- 脚本型启动（`.sh restart`）把短命 launcher pid 当应用进程判活，导致应用尚未打印 `Started` 就误报「进程已退出」；现在只有 `logs/app.pid` 存在或非脚本命令才做 pid 存活探测
- 关闭进行中的进度后，历史页不再卡在「进行中」（关闭只是收走卡片，部署照常跑完并落盘）
- **安全**：接口原本是开放 CORS（`access-control-allow-origin: *`）—— 随便打开一个网页就能往本机端口发部署请求。
  改为**同源校验**：带 `Origin` 且不同源的请求返回 403；`curl` / MCP / `node fetch` 不带 `Origin`，照常放行
- 落盘记录缺 `targetId`，导致部署页「上次结果」的历史回退永远匹配不上
- 删除无消费方且硬编码端口的 `/api/mcp` 路由（页面用的是 `/api/bundle`）
- 高级页保存 JSON 时先用 YAML 解析器校验、再用 `JSON.parse` —— YAML 能过校验却在这一步炸；现在直接 `JSON.parse` 并给出准确报错
- 自测里两条过期断言：健康检查版本号写死 `0.2.x`（改为与 `package.json` 比对）、批量创建后断言远端目录已渲染（改为断言模板原样保存 + 预览渲染结果）
- `transport.js` 头部注释与实现不一致（写的是 sshpass 优先，实际是 `SSH_ASKPASS` 优先）

### 已知问题

- 部署关系表单里的「保留备份数」（`keepReleases`）只存不用，`.backup/` 里的旧包不会被清理（待定：实现清理 or 移除字段）

---

## 0.6.0 · 2026-12-11

按真实运维方式重构部署动作（jar 传到 `/opt/app/bin/jar`，再 `cd ../ && ./xxx.sh restart log`）。

### 新增

- 部署关系支持 **命令执行目录** `workDir`：最终命令 = `cd <workDir> && <script> <scriptArgs>`；
  留空=jar 目录，`../` 表示上一级，也支持绝对路径
- 日志来源可选：`file`（跟踪应用日志文件）/ `output`（跟踪启动命令自身输出，写入 `<jar 目录>/logs/boot.out`）
- 部署关系表单底部**实时预览最终命令**
- 数据库 `targets` 新增 `work_dir` 列（启动时自动 `ALTER`，老库无需手工迁移）

### 修改

- 分支字段从文本框 + datalist 改为**真实下拉**：按模块所在仓库拉取分支，换模块自动刷新，已选值保留
- 「远端目录」更名为 **jar 上传目录**；部署关系表格改为显示「jar 目录 / 执行命令」
- MCP `dpdeck_upsert_target` 增加 `workDir`、`scriptArgs`，`log.source` 说明可选值

### 修复

- `/api/targets/:id/preview` 未返回 `workDir` / `startCommand`

## 0.5.0 · 2026-12-11

模块接入从"手填"变成"选目录自动读"。

### 新增

- 模块表单路径支持**浏览选择**（服务器侧目录树，可粘贴路径、跳代码根目录/家目录）
- 选中后「读取」一次性带出：git 仓库根 / 当前分支 / 最近提交 / 是否有未提交改动、
  Maven 坐标与打包方式 / 是否 spring-boot、Gradle include、随包文件，并自动填充表单（只填空字段）
- 聚合工程列出子模块，点一下切到该子模块
- 接口：`GET /api/fs?path=`、`POST /api/inspect`

### 修改

- 「扫描代码目录」更名「扫描仓库批量导入」，与单选目录区分
- 模块页说明补上自动读取的使用方式

### 修复

- `readPom` 误读 `<parent>` 里的 `artifactId`，导致所有子模块都识别成父工程名
- 聚合 pom 未声明 `<modules>` 时判定"没有子模块"（改为回落扫一层子目录）

## 0.4.3 · 2026-12-11

### 修改

- 顶部导航隐藏「高级」入口（页面保留，`#advanced` 仍可访问）

## 0.4.2 · 2026-12-11

### 新增

- 本地数据目录 `<项目>/.dpdeck/`：启动自动创建，放数据库与运行时文件，已 gitignore

### 修改

- 默认数据库路径从 `<项目>/dpdeck.db` 改为 `<项目>/.dpdeck/dpdeck.db`
- 演示环境回到项目内 `demo/`（gitignore），代码位置仍由数据库 `modules.path` 决定
- 启动横幅改为显示「数据目录 + 数据库文件」

### 修复

- **重复部署误判成功**：启动脚本不截断日志时，`tail` 会读到上一次的 `Started ...`
  → 启动前把旧日志归档成 `app.log.<本地时间>`，只从新日志判定

## 0.4.1 · 2026-12-11

### 修改

- 演示环境生成到仓库外 `~/.dpdeck/demo/`（避免 IDEA 把 `demo/workspace` 识别成嵌套 git 仓库）

> 0.4.2 起改回项目内 `demo/`，并把运行数据放进 `.dpdeck/`。

## 0.4.0 · 2026-12-11

### 新增

- `scripts/smoke.mjs` + `npm run smoke`：11 项秒级接口冒烟

### 修改

- 版本号单一来源：`src/api.js`、`mcp/dpdeck-mcp.js` 均从 `package.json` 读取
- 清理无用导出（`dbStats`、`TOOL_NAMES`）

## 0.3.0 · 2026-12-11

### 新增

- 配置改存 **SQLite**（`node:sqlite`，WAL + 外键级联）：`servers` / `modules` / `targets` / `meta`
- 服务器支持直接填账号密码登录，密码 AES-256-GCM 加密后入库，接口只回 `hasPassword`
- 高级页支持「导出 JSON」，需要进 git 时导出 `dpdeck.json`

### 修改

- 旧 `dpdeck.json` / `dpdeck.yaml` 只在库为空时作为种子导入一次

## 0.2.0 · 2026-12-11

配置模型从「YAML 里的 service × env 矩阵」改为三张表，全部页面可配。

### 新增

- **服务器**页：host/端口/账号/认证/部署根目录/跳板机，支持探活
- **模块**页：本地代码路径、构建方式、产物 glob、随包文件，支持扫描仓库批量导入
- **部署关系**页：服务器 × 模块 + 分支 + 目录 + 启动脚本 + 端口 + 日志判定 + 环境变量
- 服务器/模块/部署关系的 CRUD 接口、`/api/targets/bulk`、`/api/targets/:id/preview`、`/api/modules/:id/branches`
- MCP 扩到 11 个工具（新增 `upsert_server` / `upsert_module` / `upsert_target`）

### 修改

- 部署改为按 `targetId` 驱动；`POST /api/deploy` 改为**非阻塞**（立即返回 runIds，进度走 SSE）
- 模块可指向独立 git 仓库（向上找 `.git`），worktree 在各自仓库里创建
- 静态资源改 `Cache-Control: no-store`，避免浏览器用旧前端

### 修复

- local transport 目录不存在导致探活 `ENOENT`
- 服务器/模块校验晚于落库，非法数据被写进配置

## 0.1.0 · 2026-12-10

首个可运行版本。

### 新增

- Web 部署控制台：环境/模块多选、批量并发部署、SSE 实时日志、历史记录、刷新恢复现场
- 七阶段流水线：解析配置 → 检出分支（`git worktree`，不动工作区）→ 打包 → 校验产物 →
  上传（字节校验 + 旧包备份 + 原子替换）→ 启动 → 日志看护
- 日志看护：`tail -F` + `success` / `failure` 正则，命中成功后观察 `graceSec` 再**主动关闭日志流**
- 零依赖 stdio MCP server：`list_profiles` / `deploy` / `wait_run` / `run_logs` / `cancel_run` 等
- 零 npm 依赖：原生 Node http + vanilla ESM 前端，无构建步骤

---

## 计划

- 接入多台真实服务器、更多模块沉淀成模板（已用 driver-center/5.2.x + 192.168.20.142 跑通单机全链路）
- 1.0 前补齐：`keepReleases` 落地或移除、上传断点续传可选
