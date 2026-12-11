/**
 * MCP 工具清单（单一来源，Web 端 /api/mcp 与 stdio server 共用）
 */
export const TOOLS = [
  {
    name: 'dpdeck_list_profiles',
    title: '列出部署档位',
    description:
      '列出所有「服务 × 环境」部署档位：模块路径、目标服务器、分支策略、远端目录、启动脚本、日志路径。回答“有哪些服务/部署到哪台机器”时先调用它。',
    inputSchema: {
      type: 'object',
      properties: {
        env: { type: 'string', description: '只看某个环境（可选）' },
        service: { type: 'string', description: '只看某个服务（可选）' },
      },
    },
  },
  {
    name: 'dpdeck_deploy',
    title: '打包并部署',
    description:
      '对指定服务执行完整流水线：检出分支（必要时用独立 worktree，不改动当前工作区）→ Maven 打包 → 上传 → 执行启动脚本 → tail 日志判定启动是否正常（命中成功标志后自动关闭日志流）。可批量并发。默认会等到全部结束后返回每个服务的结果摘要。',
    inputSchema: {
      type: 'object',
      properties: {
        services: { type: 'array', items: { type: 'string' }, description: '服务名数组，例如 ["user-service"]' },
        env: { type: 'string', description: '目标环境，例如 test / staging / prod' },
        branch: { type: 'string', description: '指定分支；不传则用配置里的环境默认分支或当前分支' },
        mode: { type: 'string', enum: ['deploy', 'build'], description: 'deploy=打包并部署（默认），build=仅打包' },
        concurrency: { type: 'number', description: '并发数，默认 3' },
        waitSec: { type: 'number', description: '最多等待多少秒，默认 300；传 0 表示不等待直接返回 runId' },
      },
      required: ['services', 'env'],
    },
  },
  {
    name: 'dpdeck_get_run',
    title: '查询部署状态',
    description: '按 runId 查询某次部署的当前阶段、各阶段耗时/状态、结果摘要、pid、远端路径与错误信息。',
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
      '读取某次部署的日志（构建日志 + 启动日志 + 看护日志）。可用 phase 过滤：resolve/source/build/artifact/upload/start/watch。回答“启动日志有没有异常”时用它。',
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
    description: '阻塞等待一批 runId 全部结束（成功/失败/超时），返回每个服务的结果摘要。适合在 dpdeck_deploy 传 waitSec=0 之后接着等。',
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
    description: '探测目标服务器：连通性、主机名、内核、JDK 版本、磁盘剩余。部署前排查环境问题很有用。',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'servers 里配置的名字，不传则探测全部' } },
    },
  },
  {
    name: 'dpdeck_git',
    title: '仓库与分支信息',
    description: '返回单仓的当前分支、是否有未提交改动、本地分支列表。部署前确认分支状态时用。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'dpdeck_config',
    title: '读写配置',
    description: 'action=get 返回当前 dpdeck.yaml 原文与解析结果；action=set 覆盖写入（会先校验语法）。修改服务/环境/服务器配置时用。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'set'], description: '默认 get' },
        text: { type: 'string', description: 'action=set 时的完整配置文本' },
      },
    },
  },
];

export const TOOL_NAMES = TOOLS.map((t) => t.name);
