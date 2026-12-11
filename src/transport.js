import fs from 'node:fs';
import path from 'node:path';
import { exec, spawnStream, stripAnsi } from './util.js';

/**
 * 传输层：把「本地构建产物 → 目标机目录 / 执行远程命令 / tail 远程日志」抽象出来。
 * - ssh  ：走系统自带的 ssh 客户端（天然支持 ~/.ssh/config、跳板机、密钥、证书）
 * - local：本机目录，用于本地联调与 Demo（无需真服务器即可完整跑通流水线）
 */
export class Transport {
  constructor(server) {
    this.server = server;
    // local 模式：确保工作目录存在，否则子进程会 ENOENT
    if (server && server.transport === 'local' && server.baseDir) {
      try {
        fs.mkdirSync(server.baseDir, { recursive: true });
      } catch {
        /* 权限等异常留给后续步骤报错 */
      }
    }
  }

  sshArgs(remoteCmd) {
    const s = this.server;
    const args = [
      '-o', 'BatchMode=yes',
      '-o', 'StrictHostKeyChecking=accept-new',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=4',
      '-o', 'ConnectTimeout=12',
      '-p', String(s.port),
    ];
    if (s.key) args.push('-i', s.key);
    for (const o of s.sshOptions || []) args.push('-o', o);
    args.push(`${s.user}@${s.host}`);
    if (remoteCmd) args.push(remoteCmd);
    return args;
  }

  /** 执行命令，返回 {code, stdout, stderr} */
  async run(cmd, { onLine, signal, cwd } = {}) {
    if (this.server.transport === 'local') {
      return exec('bash', ['-lc', cmd], {
        onLine,
        signal,
        cwd: cwd || this.server.baseDir,
      });
    }
    return exec('ssh', this.sshArgs(cmd), {
      onLine,
      signal,
      env: this.server.password ? { SSHPASS: this.server.password } : undefined,
    });
  }

  /** 上传（stdin 流式 + 字节数校验），返回 {path,size} */
  async upload(localFile, remoteFile, { onLine, signal } = {}) {
    const localSize = fs.statSync(localFile).size;
    onLine?.('info', `上传 ${path.basename(localFile)} (${(localSize / 1048576).toFixed(2)}MB) → ${this.server.name}:${remoteFile}`);

    if (this.server.transport === 'local') {
      fs.mkdirSync(path.dirname(remoteFile), { recursive: true });
      const tmp = `${remoteFile}.uploading`;
      fs.copyFileSync(localFile, tmp);
      fs.renameSync(tmp, remoteFile);
      return { path: remoteFile, size: localSize };
    }

    const remoteDir = path.posix.dirname(remoteFile);
    const mk = await this.run(`mkdir -p ${q(remoteDir)}`, { signal });
    if (mk.code !== 0) throw new Error(`远程目录创建失败: ${stripAnsi(mk.stderr).trim()}`);

    const tmp = `${remoteFile}.uploading`;
    const up = await exec('ssh', this.sshArgs(`cat > ${q(tmp)}`), {
      input: fs.createReadStream(localFile),
      signal,
      onLine: (s, l) => onLine?.(s === 'stderr' ? 'warn' : 'info', l),
    });
    if (up.code !== 0) throw new Error(`上传失败: ${stripAnsi(up.stderr).trim()}`);

    const stat = await this.run(`wc -c < ${q(tmp)}`, { signal });
    const remoteSize = Number(stripAnsi(stat.stdout).trim());
    if (Number.isFinite(remoteSize) && remoteSize !== localSize) {
      await this.run(`rm -f ${q(tmp)}`, { signal });
      throw new Error(`上传校验失败：本地 ${localSize}B / 远端 ${remoteSize}B`);
    }
    const mv = await this.run(`mv -f ${q(tmp)} ${q(remoteFile)}`, { signal });
    if (mv.code !== 0) throw new Error(`落盘失败: ${stripAnsi(mv.stderr).trim()}`);
    return { path: remoteFile, size: localSize };
  }

  /** 后台启动脚本（彻底脱离会话），返回 pid */
  async start(remoteDir, command, { env = {}, signal, bootLog } = {}) {
    const envPairs = Object.entries(env)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `${k}=${shq(String(v))}`)
      .join(' ');

    const outFile = bootLog || '/dev/null';
    const pidFile = `${remoteDir}/logs/launcher.pid`;
    // macOS 本地没有 setsid；远程 Linux 用 setsid 彻底脱离 SSH 会话
    const detach = this.server.transport === 'local' ? '' : 'setsid ';
    // 关键：把后台任务的三个 fd 全部重定向走，父 shell 立刻退出，
    // 否则子进程会一直占着调用方的 stdout 管道，导致调用方（node/CLI）挂住。
    const line =
      `cd ${q(remoteDir)} && mkdir -p $(dirname ${q(outFile)}) && ` +
      `mkdir -p $(dirname ${q(pidFile)}) && ` +
      `( ${envPairs} nohup ${detach}bash -lc ${q(command)} >> ${q(outFile)} 2>&1 < /dev/null & echo $! > ${q(pidFile)} ) > /dev/null 2>&1; ` +
      `cat ${q(pidFile)} 2>/dev/null`;

    const r =
      this.server.transport === 'local'
        ? await exec('bash', ['-lc', line], { signal })
        : await exec('ssh', this.sshArgs(line), { signal });
    return { pid: parsePid(r.stdout), raw: stripAnsi(r.stdout) };
  }

  /** 读取启动脚本自己写下的 pidfile（比 $! 更准） */
  async readPidFile(file) {
    if (!file) return null;
    try {
      const r = await this.run(`cat ${q(file)} 2>/dev/null`);
      return parsePid(r.stdout);
    } catch {
      return null;
    }
  }

  /**
   * 持续 tail 远端日志（-F 跟随轮转），逐行回调。
   * 返回 { stop(), done }；stop() 会关闭 SSH 会话，等于「关闭日志流」。
   */
  tail(remoteFile, { lines = 200, follow = true, onLine } = {}) {
    const flag = follow ? '-F' : '';
    const cmd = `tail -n ${Number(lines) || 200} ${flag} ${q(remoteFile)}`;
    const target =
      this.server.transport === 'local'
        ? { cmd: 'bash', args: ['-lc', cmd], opts: {} }
        : { cmd: 'ssh', args: this.sshArgs(cmd), opts: {} };
    const handle = spawnStream(target.cmd, target.args, {
      ...target.opts,
      onLine: (s, l) => onLine?.(s === 'stderr' ? 'warn' : 'log', l),
    });
    let stopped = false;
    return {
      stop: () => {
        if (stopped) return;
        stopped = true;
        try {
          if (handle.child) {
            if (process.platform !== 'win32' && handle.child.pid) process.kill(-handle.child.pid, 'SIGTERM');
            else handle.child.kill('SIGTERM');
          }
        } catch {
          /* ignore */
        }
      },
      done: handle.done,
    };
  }

  async exists(remoteFile) {
    const r = await this.run(`test -e ${q(remoteFile)} && echo yes || echo no`);
    return stripAnsi(r.stdout).includes('yes');
  }

  async killPid(pid) {
    if (!pid) return;
    await this.run(`kill ${Number(pid)} 2>/dev/null; sleep 1; kill -9 ${Number(pid)} 2>/dev/null; true`);
  }

  async removeDir(dir) {
    if (!dir || dir === '/' || dir.length < 4) return;
    await this.run(`rm -rf ${q(dir)}`);
  }

  async probe() {
    const s = this.server;
    const out = { server: s.name, transport: s.transport, ok: false, info: {} };
    try {
      const r = await this.run(
        'echo DPDECK_OK; hostname; uname -sr; (java -version 2>&1 | head -2); (df -h . 2>/dev/null | tail -1); (command -v mvn || echo no-mvn)'
      );
      const text = stripAnsi(r.stdout);
      out.ok = text.includes('DPDECK_OK');
      const ls = text.split('\n').map((l) => l.trim()).filter(Boolean);
      out.info = {
        hostname: ls[1] || '',
        kernel: ls[2] || '',
        java: `${ls[3] || ''} ${ls[4] || ''}`.trim(),
        disk: ls[5] || '',
        mvn: ls[6] || '',
      };
      if (r.code !== 0) out.error = stripAnsi(r.stderr).trim();
    } catch (e) {
      out.error = e.message;
    }
    return out;
  }
}

function parsePid(text) {
  const nums = stripAnsi(text).trim().split('\n').reverse();
  for (const n of nums) {
    const v = Number(n.trim());
    if (Number.isInteger(v) && v > 0) return v;
  }
  return null;
}

function q(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}
function shq(s) {
  return `"${String(s).replace(/(["\\$`])/g, '\\$1')}"`;
}
