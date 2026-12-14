/**
 * MCP 工具清单（单一来源：Web 端 /api/bundle 与 stdio server 共用）
 * v2：围绕 servers / modules / targets 三张表
 */
export const TOOLS = [
  {
    name: 'dpdeck_list_targets',
    title: '列出服务器与部署关系',
    description:
      '列出所有服务器、代码模块和「部署关系」（某台服务器上的某个模块：分支/远端目录/启动脚本/端口）。回答“有哪些机器、每台机器上放了哪些模块、用哪个分支”时先调用它。',
    inputSchema: {
      type: 'object',
      properties: {
        env: { type: 'string', description: '只看某个环境分组（可选）' },
        server: { type: 'string', description: '只看某台服务器（名称，可选）' },
      },
    },
  },
  {
    name: 'dpdeck_deploy',
    title: '打包并部署',
    description:
      '执行完整流水线：检出分支（必要时用独立 worktree，不动当前工作区）→ 打包 → 上传 → 执行启动脚本 → tail 日志判定启动是否正常（命中成功标志后自动关闭日志流）。可用 targetIds 精确指定，也可以用 modules + env 自动匹配部署关系。默认等到全部结束再返回。',
    inputSchema: {
      type: 'object',
      properties: {
        targetIds: { type: 'array', items: { type: 'string' }, description: '部署关系 id（推荐，先用 dpdeck_list_targets 查）' },
        modules: { type: 'array', items: { type: 'string' }, description: '模块名数组，配合 env 自动匹配部署关系' },
        env: { type: 'string', description: '环境分组，配合 modules 使用' },
        branch: { type: 'string', description: '临时覆盖分支（不传则用部署关系里配置的分支）' },
        mode: { type: 'string', enum: ['deploy', 'build'], description: 'deploy=打包并部署（默认），build=仅打包' },
        concurrency: { type: 'number', description: '并发数，默认 3' },
        waitSec: { type: 'number', description: '最多等待多少秒，默认 300；传 0 表示提交后立即返回' },
      },
    },
  },
  {
    name: 'dpdeck_get_run',
    title: '查询部署状态',
    description: '按 runId 查询当前阶段、各阶段耗时/状态、结果摘要、pid、远端路径与错误信息。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        includeLog: { type: 'boolean', description: '是否附带最后 80 行日志' },
      },
      required: ['runId'],
    },
  },
  {
    name: 'dpdeck_get_logs',
    title: '读取日志',
    description:
      '读取某次部署的日志（构建 + 启动 + 看护）。可用 phase 过滤：resolve/source/build/artifact/upload/start/watch。回答“启动日志有没有异常”时用它。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        lines: { type: 'number', description: '取最后 N 行，默认 100' },
        phase: {
          type: 'string',
          enum: ['resolve', 'source', 'build', 'artifact', 'upload', 'start', 'watch'],
          description: '只看某个阶段',
        },
      },
      required: ['runId'],
    },
  },
  {
    name: 'dpdeck_wait_run',
    title: '等待部署结束',
    description: '阻塞等待一批 runId 全部结束，返回每个服务的结果摘要。',
    inputSchema: {
      type: 'object',
      properties: {
        runIds: { type: 'array', items: { type: 'string' } },
        timeoutSec: { type: 'number', description: '最长等待秒数，默认 300' },
      },
      required: ['runIds'],
    },
  },
  {
    name: 'dpdeck_cancel_run',
    title: '取消部署',
    description: '取消进行中的部署（中断打包/上传/日志看护）。',
    inputSchema: { type: 'object', properties: { runId: { type: 'string' } }, required: ['runId'] },
  },
  {
    name: 'dpdeck_probe_server',
    title: '服务器探活',
    description: '探测目标服务器：连通性、主机名、内核、JDK 版本、磁盘剩余。',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: '服务器名称，不传则探测全部' } },
    },
  },
  {
    name: 'dpdeck_git',
    title: '仓库与分支信息',
    description: '返回某个模块代码仓库的当前分支、是否有未提交改动、分支列表。传 module 名称或本地路径。',
    inputSchema: {
      type: 'object',
      properties: {
        module: { type: 'string', description: '模块名（可选，不传用代码根目录）' },
      },
    },
  },
  {
    name: 'dpdeck_upsert_server',
    title: '新增/修改服务器',
    description:
      '新增或更新一台服务器。不传 id 就是新增。字段：name/host/port/user/password/keyPath/baseDir/transport/sshOptions。传 password 即用账号密码登录（服务端加密保存，不落明文）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '更新时传，新增不传' },
        name: { type: 'string' },
        label: { type: 'string' },
        host: { type: 'string' },
        port: { type: 'number' },
        user: { type: 'string' },
        keyPath: { type: 'string' },
        password: { type: 'string', description: '登录密码（明文传入，服务端用 AES-256-GCM 加密后存库；已存在时留空表示不修改）' },
        clearPassword: { type: 'boolean', description: '想清空已存密码时传 true' },
        passwordEnv: { type: 'string', description: '（旧）密码所在的环境变量名，等同 password 的兼容写法' },
        baseDir: { type: 'string', description: '部署根目录，如 /data/apps' },
        transport: { type: 'string', enum: ['ssh', 'local'] },
        sshOptions: { type: 'array', items: { type: 'string' }, description: '如 ["ProxyJump=bastion.corp.local"]' },
      },
      required: ['name'],
    },
  },
  {
    name: 'dpdeck_upsert_module',
    title: '新增/修改代码模块',
    description: '新增或更新一个模块：本地代码路径、构建方式（maven/gradle/custom）、产物 glob。不传 id 就是新增。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        name: { type: 'string', description: '模块名（唯一）' },
        label: { type: 'string' },
        path: { type: 'string', description: '本地代码路径（绝对路径或相对代码根目录）' },
        repoRoot: { type: 'string', description: 'git 仓库根，留空自动探测' },
        artifact: { type: 'string', description: '产物 glob，默认 target/*.jar' },
        build: { type: 'object', description: '{ tool: "maven"|"gradle"|"custom", args: [], command: "" }' },
        extra: { type: 'array', items: { type: 'string' }, description: '随包上传的文件' },
      },
      required: ['name', 'path'],
    },
  },
  {
    name: 'dpdeck_upsert_target',
    title: '新增/修改部署关系',
    description:
      '把某个模块挂到某台服务器上：分支、jar 目录、命令执行目录、启动脚本与参数、端口、日志判定。不传 id 就是新增。remoteDir 支持 {baseDir}/{env}/{module} 占位符。serverId/moduleId 可以传 id 也可以传名称。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        serverId: { type: 'string', description: '服务器 id 或名称' },
        moduleId: { type: 'string', description: '模块 id 或名称' },
        env: { type: 'string', description: '环境分组，如 test' },
        branch: { type: 'string', description: '分支，留空/auto = 用仓库当前分支' },
        remoteDir: { type: 'string', description: 'jar 上传目录，如 /opt/app/bin/jar' },
        workDir: { type: 'string', description: '执行启动脚本的目录，如 ../ 或 /opt/app/bin；留空 = jar 目录' },
        script: { type: 'string', description: '启动脚本，如 ./38020_terminalCenter.sh，默认 ./start.sh' },
        scriptArgs: { type: 'string', description: '脚本参数，如 restart log' },
        port: { type: 'number' },
        keepReleases: { type: 'number', description: '开了备份才生效：dpdeck/backup/ 里只留最近 N 份，默认 1' },
        backup: { type: 'boolean', description: '覆盖前是否把目标机上的旧 jar 备份到 dpdeck/backup/，默认 false' },
        log: { type: 'object', description: '{ source: file|output, path, success, failure, timeoutSec, graceSec }；output = 跟踪启动命令自己的输出' },
        variables: { type: 'object', description: '注入的环境变量' },
      },
      required: ['serverId', 'moduleId'],
    },
  },
];
