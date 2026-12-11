import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

/** ~ 与 ${VAR} 展开 */
export function expandHome(p, base) {
  if (!p) return p;
  let s = String(p);
  if (s === '~' || s.startsWith('~/')) s = path.join(os.homedir(), s.slice(1));
  s = s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, k) => process.env[k] ?? '');
  s = s.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, k) => process.env[k] ?? '');
  if (base && !path.isAbsolute(s)) s = path.resolve(base, s);
  return path.normalize(s);
}

export function nowIso() {
  return new Date().toISOString();
}

export function shortId(n = 6) {
  return crypto.randomBytes(8).toString('base64url').replace(/[-_]/g, '').slice(0, n);
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const ANSI = /\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07/g;
export function stripAnsi(s) {
  return String(s ?? '').replace(ANSI, '');
}

export function fmtMs(ms) {
  if (ms == null) return '-';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60000);
  return `${m}m${Math.round((ms % 60000) / 1000)}s`;
}

export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const st = fs.createReadStream(file);
    st.on('error', reject);
    st.on('data', (d) => h.update(d));
    st.on('end', () => resolve(h.digest('hex')));
  });
}

/** 单行尾缓冲：把 chunk 拆成完整行，返回 [lines, restBuffer] */
export function makeLineBuffer() {
  let buf = '';
  return {
    push(chunk) {
      buf += chunk;
      const out = [];
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        out.push(buf.slice(0, idx).replace(/\r$/, ''));
        buf = buf.slice(idx + 1);
      }
      return out;
    },
    flush() {
      const rest = buf;
      buf = '';
      return rest ? [rest] : [];
    },
  };
}

/**
 * 启动子进程并逐行回调，返回可控句柄 { child, done }
 * done: Promise<{code, stdout, stderr, killedBy}>
 */
export function spawnStream(cmd, args = [], opts = {}) {
  const { cwd, env, timeoutMs = 0, onLine, signal, shell = false, maxBuffer = 8 * 1024 * 1024 } = opts;

  let child;
  try {
    child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...(env || {}) },
      shell,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
  } catch (e) {
    const done = Promise.reject(e);
    done.catch(() => {});
    return { child: null, done };
  }

  let stdout = '';
  let stderr = '';
  let killedBy = null;
  const outBuf = makeLineBuffer();
  const errBuf = makeLineBuffer();

  const emit = (stream, lines) => {
    if (!onLine) return;
    for (const l of lines) {
      try {
        onLine(stream, l);
      } catch {
        /* 忽略回调异常 */
      }
    }
  };

  child.stdout.on('data', (d) => {
    const s = d.toString();
    if (stdout.length < maxBuffer) stdout += s;
    emit('stdout', outBuf.push(s));
  });
  child.stderr.on('data', (d) => {
    const s = d.toString();
    if (stderr.length < maxBuffer) stderr += s;
    emit('stderr', errBuf.push(s));
  });

  let timer = null;
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      killedBy = 'timeout';
      killTree(child);
    }, timeoutMs);
  }
  const onAbort = () => {
    killedBy = 'canceled';
    killTree(child);
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  const done = new Promise((resolve, reject) => {
    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code, sig) => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      emit('stdout', outBuf.flush());
      emit('stderr', errBuf.flush());
      resolve({ code: code ?? -1, stdout, stderr, signal: sig, killedBy });
    });
  });

  return { child, done };
}

/**
 * 执行命令并等待结束
 * @returns {Promise<{code:number, stdout:string, stderr:string, signal?:string}>}
 */
export async function exec(cmd, args = [], opts = {}) {
  const { input } = opts;
  const { child, done } = spawnStream(cmd, args, opts);
  if (child && input !== undefined) {
    if (Buffer.isBuffer(input) || typeof input === 'string') child.stdin.end(input);
    else if (input.pipe) input.pipe(child.stdin);
    else child.stdin.end();
  } else if (child) {
    child.stdin.end();
  }
  return done;
}

export function killTree(child) {
  if (!child || child.killed) return;
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGTERM');
    else child.kill('SIGTERM');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  }
}

export function which(bin) {
  const dirs = (process.env.PATH || '').split(path.delimiter);
  for (const d of dirs) {
    const p = path.join(d, bin);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      /* 继续找 */
    }
  }
  return null;
}

export function isEmpty(v) {
  return v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);
}

export function deepMerge(base, over) {
  if (over === undefined) return base;
  if (base === null || base === undefined || typeof base !== 'object' || Array.isArray(base)) {
    return over === null ? base : over;
  }
  if (typeof over !== 'object' || Array.isArray(over)) return over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = k in base ? deepMerge(base[k], v) : v;
  }
  return out;
}

/** glob 简易实现：仅支持 * 与 ? 与 **，用于匹配 target/*.jar */
export function globMatch(pattern, filePath) {
  const toRe = (p) =>
    p
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '\u0000')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]')
      .replace(/\u0000/g, '.*');
  return new RegExp(`^${toRe(pattern)}$`).test(filePath);
}

export function listFilesRecursive(dir, { maxEntries = 20000, skipDirs = ['node_modules', '.git', 'target', 'build', '.idea'] } = {}) {
  const out = [];
  const walk = (d, depth) => {
    if (out.length > maxEntries || depth > 12) return;
    let ents;
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (skipDirs.includes(e.name)) continue;
        walk(p, depth + 1);
      } else if (e.isFile()) out.push(p);
    }
  };
  walk(dir, 0);
  return out;
}
