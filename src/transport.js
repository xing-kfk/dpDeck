import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { exec, spawnStream, stripAnsi, which } from './util.js';

/**
 * 传输层：把「本地构建产物 → 目标机目录 / 执行远程命令 / tail 远程日志」抽象出来。
 * - ssh  ：走系统自带的 ssh 客户端（天然支持 ~/.ssh/config、跳板机、密钥、证书）
 * - local：本机目录，用于本地联调与 Demo（无需真服务器即可完整跑通流水线）
 *
 * 登录方式优先级：
 *   1. 配了密码 → 密码认证（SSH_ASKPASS 优先，老版本 ssh 才退回 sshpass -e）
 *   2. 配了私钥 → 私钥认证
 *   3. 都没配   → 交给 ssh-agent / ~/.ssh/config
 * 密码只在子进程的环境变量里出现，不会进命令行参数（ps 看不到），也不会落到日志里。
 */

// 静态 askpass 助手：内容里没有密码，密码通过环境变量传入，可安全复用
const ASKPASS_FILE = path.join(os.tmpdir(), 'dpdeck-askpass.sh');
const ASKPASS_BODY = '#!/bin/sh\nprintf \'%s\\n\' "$DPDECK_SSH_PASSWORD"\n';

let sshpassPath; // undefined = 还没探测，null = 没有

function findSshpass() {
  if (sshpassPath === undefined) sshpassPath = which('sshpass');
  return sshpassPath;
}

let askpassSupported; // undefined = 还没探测
function supportsAskpass() {
  if (askpassSupported !== undefined) return askpassSupported;
  askpassSupported = false;
  try {
    const r = spawnSync('ssh', ['-V'], { encoding: 'utf8' });
    const text = `${r.stderr || ''}${r.stdout || ''}`;
    const m = text.match(/OpenSSH_(\d+)\.(\d+)/);
    if (m) {
      const major = Number(m[1]);
      const minor = Number(m[2]);
      askpassSupported = major > 8 || (major === 8 && minor >= 4);
    }
  } catch {
    /* 交给下面报错 */
  }
  return askpassSupported;
}

function ensureAskpass() {
  try {
    const cur = fs.existsSync(ASKPASS_FILE) ? fs.readFileSync(ASKPASS_FILE, 'utf8') : null;
    if (cur !== ASKPASS_BODY) fs.writeFileSync(ASKPASS_FILE, ASKPASS_BODY, { mode: 0o700 });
    fs.chmodSync(ASKPASS_FILE, 0o700);
    return ASKPASS_FILE;
  } catch {
    return null;
  }
}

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

  get isLocal() {
    return this.server.transport === 'local';
  }

  /** 用密码登录：密码放在环境变量里，认证全部走非交互通道 */
  get usesPassword() {
    return !this.isLocal && !!this.server.password;
  }

  sshArgs(remoteCmd, { passwordMode = false } = {}) {
    const s = this.server;
    const args = [
      '-o', 'StrictHostKeyChecking=accept-new',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=4',
      '-o', 'ConnectTimeout=12',
      '-p', String(s.port),
    ];
    if (!passwordMode) {
      // 纯密钥/agent 模式：不交互，快速失败
      args.unshift('-o', 'BatchMode=yes');
    } else {
      // 密码模式：必须放开交互式认证（BatchMode 会把所有密码提示直接拒掉）
      args.push(
        '-o', 'NumberOfPasswordPrompts=1',
        '-o', `PreferredAuthentications=${s.key ? 'publickey,' : ''}password,keyboard-interactive`
      );
      if (!s.key) args.push('-o', 'PubkeyAuthentication=no');
    }
    if (s.key) args.push('-i', s.key);
    for (const o of s.sshOptions || []) args.push('-o', o);
    args.push(`${s.user}@${s.host}`);
    if (remoteCmd) args.push(remoteCmd);
    return args;
  }

  /** 组装一次 ssh 调用：{ cmd, args, env }，统一处理密码通道 */
  sshInvocation(remoteCmd) {
    if (this.server.passwordError) throw new Error(this.server.passwordError);
    const passwordMode = this.usesPassword;

    if (!passwordMode) {
      return { cmd: 'ssh', args: this.sshArgs(remoteCmd), env: undefined };
    }

    const args = this.sshArgs(remoteCmd, { passwordMode: true });
    const password = this.server.password;

    // 优先 SSH_ASKPASS：ssh 的 stdin 保持我们的管道，上传 jar 这类二进制流不会被改写。
    // sshpass 会挂一个 pty，二进制 stdin 有被行规程改写的风险，只当老版本 ssh 的兜底。
    const askpass = supportsAskpass() ? ensureAskpass() : null;
    if (askpass) {
      return {
        cmd: 'ssh',
        args,
        env: {
          DPDECK_SSH_PASSWORD: password,
          SSH_ASKPASS: askpass,
          SSH_ASKPASS_REQUIRE: 'force',
          DISPLAY: process.env.DISPLAY || ':0',
        },
      };
    }

    const sshpass = findSshpass();
    if (sshpass) {
      // sshpass -e 从 SSHPASS 读密码，命令行里不出现密码
      return { cmd: sshpass, args: ['-e', 'ssh', ...args], env: { SSHPASS: password } };
    }

    throw new Error(
      '这台机器需要用密码登录，但既没有 sshpass，当前 ssh 也不支持 SSH_ASKPASS_REQUIRE（需要 OpenSSH 8.4+）。\n' +
        '  Linux: apt install sshpass / yum install sshpass\n' +
        '  macOS: brew install hudochenkov/sshpass/sshpass\n' +
        '  或者改用私钥登录（服务器配置里填私钥路径）。'
    );
  }

  /** 执行命令，返回 {code, stdout, stderr} */
  async run(cmd, { onLine, signal, cwd } = {}) {
    if (this.isLocal) {
      return exec('bash', ['-lc', cmd], {
        onLine,
        signal,
        cwd: cwd || this.server.baseDir,
      });
    }
    const inv = this.sshInvocation(cmd);
    return exec(inv.cmd, inv.args, { onLine, signal, env: inv.env });
  }

  /** 上传（stdin 流式 + 字节数校验），返回 {path,size}。onProgress({sent,total,pct}) 汇报进度 */
  async upload(localFile, remoteFile, { onLine, onProgress, signal } = {}) {
    const localSize = fs.statSync(localFile).size;
    onLine?.('info', `上传 ${path.basename(localFile)} (${(localSize / 1048576).toFixed(2)}MB) → ${this.server.name}:${remoteFile}`);

    if (this.isLocal) {
      fs.mkdirSync(path.dirname(remoteFile), { recursive: true });
      const tmp = `${remoteFile}.uploading`;
      fs.copyFileSync(localFile, tmp);
      fs.renameSync(tmp, remoteFile);
      onProgress?.({ sent: localSize, total: localSize, pct: 100 });
      return { path: remoteFile, size: localSize };
    }

    const remoteDir = path.posix.dirname(remoteFile);
    const mk = await this.run(`mkdir -p ${q(remoteDir)}`, { signal });
    if (mk.code !== 0) throw new Error(`远程目录创建失败: ${stripAnsi(mk.stderr).trim()}`);

    const tmp = `${remoteFile}.uploading`;
    const upInv = this.sshInvocation(`cat > ${q(tmp)}`);
    // 统计已经喂给 ssh 的字节数：管道有背压，读得多快基本就传得多快
    const src = fs.createReadStream(localFile);
    if (onProgress) {
      let sent = 0;
      src.on('data', (chunk) => {
        sent += chunk.length;
        onProgress({
          sent,
          total: localSize,
          pct: localSize ? Math.min(100, Math.floor((sent * 100) / localSize)) : 100,
        });
      });
    }
    const up = await exec(upInv.cmd, upInv.args, {
      input: src,
      signal,
      env: upInv.env,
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
  async start(remoteDir, command, { env = {}, signal, bootLog, pidFile } = {}) {
    const envPairs = Object.entries(env)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `${k}=${shq(String(v))}`)
      .join(' ');

    const outFile = bootLog || '/dev/null';
    // pidfile 也按服务分开：同目录多模块部署时不能互相覆盖
    // 落在 .dpdeck/ 下，和业务自己的 logs/ 分开
    const pidPath = pidFile || `${remoteDir}/.dpdeck/launcher.pid`;
    // macOS 本地没有 setsid；远程 Linux 用 setsid 彻底脱离 SSH 会话
    const detach = this.isLocal ? '' : 'setsid ';
    // 关键：把后台任务的三个 fd 全部重定向走，父 shell 立刻退出，
    // 否则子进程会一直占着调用方的 stdout 管道，导致调用方（node/CLI）挂住。
    const line =
      `cd ${q(remoteDir)} && mkdir -p $(dirname ${q(outFile)}) && ` +
      `mkdir -p $(dirname ${q(pidPath)}) && ` +
      `( ${envPairs} nohup ${detach}bash -lc ${q(command)} >> ${q(outFile)} 2>&1 < /dev/null & echo $! > ${q(pidPath)} ) > /dev/null 2>&1; ` +
      `cat ${q(pidPath)} 2>/dev/null`;

    const r = this.isLocal ? await exec('bash', ['-lc', line], { signal }) : await this.run(line, { signal });
    return { pid: parsePid(r.stdout), raw: stripAnsi(r.stdout) };
  }

  /**
   * 收掉上一次这个服务留下的「日志流」。
   *
   * 启动脚本带 `log` 参数时，脚本内部是 `tail -f 应用日志`，会一直挂着把我们重定向的
   * dpdeck-<服务>.out 当写口。不收掉的话，每部署一次就多一个写手，同一条日志会被写进去
   * N 份；换服务部署时还会互相串台。
   *
   * 只杀 launcher 子树里 `tail -f` 那些进程就够：tail 一死，脚本里的 watch_log 自然返回、
   * 脚本退出、launcher 也跟着退出，应用（java）不受影响。
   *
   * expect：pidfile 里记的 pid 可能已经被系统回收给别的进程，先核对命令行里有没有这个片段
   * （一般是启动脚本名），对不上就不动它 —— 宁可不收，也不能误杀别人的进程。
   */
  async stopLogStream(pidFile, { signal, expect } = {}) {
    const pid = await this.readPidFile(pidFile);
    if (!pid) return false;
    const guard = expect
      ? `if ps -o args= -p ${Number(pid)} 2>/dev/null | grep -qF ${q(expect)}; then `
      : 'if true; then ';
    const script =
      // 找出 root 的所有后代，命中 `tail -f` 的杀掉
      `${guard}` +
      `ps -eo pid,ppid,args 2>/dev/null | awk -v root=${Number(pid)} ` +
      `'NR>0{p[NR]=$1;pp[NR]=$2;a[NR]=$0} END{d[root]=1; for(k=0;k<8;k++) for(i in p) if(d[pp[i]]) d[p[i]]=1; ` +
      `for(i in p) if(p[i] ~ /^[0-9]+$/ && d[p[i]] && a[i] ~ /tail -f/) print p[i]}' ` +
      `| while read -r p; do kill "$p" 2>/dev/null; done; ` +
      `kill ${Number(pid)} 2>/dev/null; fi; true`;
    try {
      await this.run(script, { signal });
      return true;
    } catch {
      return false;
    }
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
    const target = this.isLocal
      ? { cmd: 'bash', args: ['-lc', cmd], env: undefined }
      : (() => {
          const inv = this.sshInvocation(cmd);
          return { cmd: inv.cmd, args: inv.args, env: inv.env };
        })();
    const handle = spawnStream(target.cmd, target.args, {
      env: target.env,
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

  /**
   * 启动前把旧日志归档（app.log → app.log.2026-12-11T11-12-00），
   * 避免 tail 立刻匹配到上一次运行残留的 "Started ..." 而误判成功。
   * @returns {Promise<string|null>} 归档后的文件名
   */
  async rotateLog(remoteFile) {
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    // 用本地时间命名，和日志里的时间戳对得上
    const stamp = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}-${p2(d.getMinutes())}-${p2(d.getSeconds())}`;
    const target = `${remoteFile}.${stamp}`;
    const cmd = `mkdir -p $(dirname ${q(remoteFile)}) && { [ -s ${q(remoteFile)} ] && mv -f ${q(remoteFile)} ${q(target)} && echo ROTATED || echo SKIP; }`;
    try {
      const r = await this.run(cmd);
      return stripAnsi(r.stdout).includes('ROTATED') ? target : null;
    } catch {
      return null;
    }
  }

  async exists(remoteFile) {
    const r = await this.run(`test -e ${q(remoteFile)} && echo yes || echo no`);
    return stripAnsi(r.stdout).includes('yes');
  }

  async probe() {
    const s = this.server;
    const out = { server: s.name, transport: s.transport, auth: s.password ? 'password' : s.key ? 'key' : 'agent', ok: false, info: {} };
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
      if (r.code !== 0) out.error = stripAnsi(r.stderr).trim() || `ssh 退出码 ${r.code}`;
    } catch (e) {
      out.error = e.message;
    }
    // 密码登录失败时，把「装 sshpass / 换私钥」的建议直接带出来
    if (!out.ok && out.error && /permission denied|no supported authentication/i.test(out.error)) {
      out.hint = out.auth === 'password' ? '账号或密码不对；也可能是目标机禁用了密码登录（sshd PasswordAuthentication no）' : '私钥未被接受，检查 keyPath/authorized_keys';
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
