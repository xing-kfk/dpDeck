/**
 * 调起系统原生的「选择文件夹」对话框。
 *
 * 浏览器里拿不到本地绝对路径，所以由服务端弹窗，选完把路径回给页面。
 * 只在这几种情况可用，其余一律返回 supported:false，由页面退回网页版目录浏览：
 *   - 不是本机访问（远程浏览器点「选择…」会在服务器上弹窗，不能这么干）
 *   - 系统没有可用的对话框工具（osascript / powershell / zenity / kdialog）
 *   - 当前进程没有图形会话（纯 ssh 起的服务）
 *
 * 返回值统一成：{ ok, path } | { ok:false, canceled } | { ok:false, busy } | { ok:false, supported:false, reason }
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { which } from './util.js';

const MAC_SCRIPT = `on run argv
  set startPath to item 1 of argv
  set promptText to item 2 of argv
  if startPath is "" then
    set theFolder to choose folder with prompt promptText
  else
    set theFolder to choose folder with prompt promptText default location (POSIX file startPath)
  end if
  return POSIX path of theFolder
end run`;

const WIN_SCRIPT =
  "Add-Type -AssemblyName System.Windows.Forms;" +
  '$d = New-Object System.Windows.Forms.FolderBrowserDialog;' +
  '$d.Description = $env:DPDECK_PICK_TITLE;' +
  'if ($env:DPDECK_PICK_START) { $d.SelectedPath = $env:DPDECK_PICK_START };' +
  "if ($d.ShowDialog() -eq 'OK') { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Write-Output $d.SelectedPath }";

/** 同一时刻只允许一个选择框，避免叠出一堆系统弹窗 */
let inflight = null;

/** 有没有可用的系统对话框（不含「是否本机访问」的判断，那个在 api 层做） */
export function nativePickerBackend() {
  if (process.platform === 'darwin') return which('osascript') ? { tool: 'osascript' } : null;
  if (process.platform === 'win32') {
    return which('powershell') || which('pwsh') ? { tool: 'powershell' } : null;
  }
  for (const bin of ['zenity', 'qarma', 'kdialog']) {
    if (which(bin)) return { tool: bin };
  }
  return null;
}

/** 起一个对话框进程并等它结束；超时直接杀掉 */
function runDialog(cmd, args, { env = {}, timeoutSec = 300 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: String(e.message || e), spawnFailed: true });
      return;
    }
    let out = '';
    let err = '';
    let timer = null;
    let timedOut = false;
    child.stdout?.on('data', (c) => (out += c));
    child.stderr?.on('data', (c) => (err += c));
    timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
        setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            /* 已经没了 */
          }
        }, 2000);
      } catch {
        /* ignore */
      }
    }, timeoutSec * 1000);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout: out, stderr: `${err}${e.message}`, spawnFailed: true });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout: out, stderr: err, timedOut });
    });
  });
}

/** 去掉结尾分隔符（保留根目录），并确认它真的是个目录 */
function normalizeDir(p) {
  const raw = String(p || '').trim();
  if (!raw) return '';
  const trimmed = raw.length > 1 ? raw.replace(/[\\/]+$/, '') : raw;
  try {
    return fs.statSync(trimmed).isDirectory() ? trimmed : '';
  } catch {
    return '';
  }
}

/**
 * @param {{start?:string, title?:string, timeoutSec?:number}} opts
 * @returns {Promise<{ok:boolean, path?:string, canceled?:boolean, busy?:boolean, supported?:boolean, reason?:string, error?:string, backend?:string}>}
 */
export async function pickDirectory({ start = '', title = '选择代码目录', timeoutSec = 300 } = {}) {
  const backend = nativePickerBackend();
  if (!backend) {
    return { ok: false, supported: false, reason: `这台机器上没有可用的系统选择框（${process.platform}）` };
  }
  if (inflight) {
    return { ok: false, busy: true, error: '已经有一个系统选择框开着，先处理它' };
  }

  // 默认定位目录必须真实存在，否则 AppleScript / FolderBrowserDialog 会直接报错
  let startDir = '';
  if (start) {
    const abs = start.startsWith('~')
      ? path.join(process.env.HOME || process.env.USERPROFILE || '', start.slice(1))
      : path.resolve(start);
    try {
      if (fs.statSync(abs).isDirectory()) startDir = abs;
    } catch {
      /* 不存在就不给默认位置 */
    }
  }

  const done = (() => {
    if (backend.tool === 'osascript') {
      return runDialog('osascript', ['-e', MAC_SCRIPT, startDir, title], { timeoutSec });
    }
    if (backend.tool === 'powershell' || backend.tool === 'pwsh') {
      return runDialog(
        backend.tool,
        ['-NoProfile', '-STA', '-Command', WIN_SCRIPT],
        { env: { DPDECK_PICK_START: startDir, DPDECK_PICK_TITLE: title }, timeoutSec }
      );
    }
    if (backend.tool === 'kdialog') {
      return runDialog('kdialog', ['--getexistingdirectory', startDir || '.', '--title', title], { timeoutSec });
    }
    // zenity / qarma
    return runDialog(
      backend.tool,
      ['--file-selection', '--directory', `--title=${title}`, `--filename=${startDir ? startDir + path.sep : ''}`],
      { timeoutSec }
    );
  })();

  inflight = done;
  let r;
  try {
    r = await done;
  } finally {
    inflight = null;
  }

  if (r.timedOut) return { ok: false, error: '系统选择框超时没响应，已关闭', backend: backend.tool };
  if (r.spawnFailed) return { ok: false, supported: false, reason: `起不来 ${backend.tool}：${r.stderr.trim()}` };

  const stderr = (r.stderr || '').trim();
  const stdout = (r.stdout || '').trim();

  // 取消：macOS 报 -128 / User canceled（中文系统是「用户已取消」）；zenity/kdialog 退出码 1 且没有输出
  if (/user cancel|已取消|-128/i.test(stderr) || (!stdout && r.code !== 0)) {
    return { ok: false, canceled: true, backend: backend.tool };
  }
  // 没有图形会话 / 没有授权：属于「不可用」，页面应该退回网页浏览
  if (/not authorized|isn.t running|no such interface|can.t make|execution error/i.test(stderr) && !stdout) {
    return { ok: false, supported: false, reason: stderr.split('\n')[0], backend: backend.tool };
  }

  const dir = normalizeDir(stdout.split('\n').pop());
  if (!dir) {
    if (r.code === 0 && !stdout) return { ok: false, canceled: true, backend: backend.tool };
    return { ok: false, error: stderr.split('\n')[0] || '系统选择框没返回目录', backend: backend.tool };
  }
  return { ok: true, path: dir, backend: backend.tool };
}
