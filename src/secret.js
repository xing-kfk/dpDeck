/**
 * 密码保险箱：用 AES-256-GCM 加密服务器登录密码。
 *
 * - 落库的是密文（enc:v1:<iv>.<tag>.<data>），页面/接口都不回传明文。
 * - 密钥默认放在 <data>/secret.key（0600），跟其他运行时数据在一起，不进仓库、不进数据库。
 *   老版本放在 ~/.dpdeck/secret.key，读到会**自动搬进 data 目录**，已有密文继续能解。
 * - 也可以用环境变量 DPDECK_SECRET_KEY 给密钥（32 字节的 base64 或 64 位 hex），
 *   适合容器/CI 里把密钥挂到 secret 卷上（优先级最高）。
 *
 * 换机器/删了密钥文件 → 已存的密文解不开，需要在页面里重新填一次密码。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PREFIX = 'enc:v1:';
const ALGO = 'aes-256-gcm';
/** 老位置：v0.7 之前密钥在家目录，读到就搬走 */
const LEGACY_KEY_FILE = path.join(os.homedir(), '.dpdeck', 'secret.key');

let cachedKey = null;
let secretDir = null;
let keyFile = LEGACY_KEY_FILE;

/** 指定密钥所在目录（store 初始化时按 data 目录设；不设则用老的家目录位置） */
export function setSecretDir(dir) {
  secretDir = dir ? path.resolve(dir) : null;
  keyFile = secretDir ? path.join(secretDir, 'secret.key') : LEGACY_KEY_FILE;
  cachedKey = null;
  return keyFile;
}

export function secretKeyFile() {
  return keyFile;
}

function parseKey(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const buf = /^[0-9a-f]{64}$/i.test(s) ? Buffer.from(s, 'hex') : Buffer.from(s, 'base64');
  if (buf.length !== 32) {
    throw new Error('DPDECK_SECRET_KEY 必须是 32 字节（64 位 hex 或 base64）');
  }
  return buf;
}

/** 取密钥；首次使用时生成并落盘 */
export function getKey() {
  if (cachedKey) return cachedKey;
  const fromEnv = parseKey(process.env.DPDECK_SECRET_KEY);
  if (fromEnv) return (cachedKey = fromEnv);

  try {
    const existing = parseKey(fs.readFileSync(keyFile, 'utf8'));
    if (existing) return (cachedKey = existing);
  } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`读取密钥文件失败（${keyFile}）：${e.message}`);
  }

  // 新位置还没有：把老家目录的密钥搬过来，不然库里已存的密码全都解不开
  if (keyFile !== LEGACY_KEY_FILE) {
    try {
      const legacy = parseKey(fs.readFileSync(LEGACY_KEY_FILE, 'utf8'));
      if (legacy) {
        fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
        fs.writeFileSync(keyFile, legacy.toString('base64'), { mode: 0o600 });
        return (cachedKey = legacy);
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw new Error(`读取旧密钥失败（${LEGACY_KEY_FILE}）：${e.message}`);
    }
  }

  fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyFile, key.toString('base64'), { mode: 0o600 });
  return (cachedKey = key);
}

export function isEncrypted(value) {
  return String(value || '').startsWith(PREFIX);
}

/** 明文 → 密文；已经是密文就原样返回（避免重复加密） */
export function encryptSecret(plain) {
  const text = String(plain ?? '');
  if (!text) return '';
  if (isEncrypted(text)) return text;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, getKey(), iv);
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${[iv, tag, data].map((b) => b.toString('base64url')).join('.')}`;
}

/** 密文 → 明文；兼容历史明文（没有前缀的直接返回） */
export function decryptSecret(value) {
  const text = String(value ?? '');
  if (!text) return '';
  if (!isEncrypted(text)) return text;

  const parts = text.slice(PREFIX.length).split('.');
  if (parts.length !== 3) throw new Error('密码密文格式不正确');
  const [iv, tag, data] = parts.map((p) => Buffer.from(p, 'base64url'));
  try {
    const decipher = crypto.createDecipheriv(ALGO, getKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    throw new Error(`密码解密失败：密钥不匹配（${keyFile}）。请在服务器配置里重新填一次密码。`);
  }
}

/** 给前端看的标记：只说明「有没有密码」，不暴露任何密文细节 */
export function hasSecret(value) {
  return !!String(value || '');
}

/** 当前密钥文件路径（诊断用；随 setSecretDir 变化） */
export function secretFile() {
  return keyFile;
}
