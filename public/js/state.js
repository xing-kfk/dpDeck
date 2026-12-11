import { api } from './core.js';

export const S = {
  version: '',
  config: null,
  mcp: null,
  history: [],
  runs: new Map(),
  cardMap: new Map(),
  streams: new Map(),
  batch: null,
  selected: new Set(),
  envFilter: 'ALL',
  view: 'deploy',
};

export async function refresh() {
  const b = await api('/api/bundle');
  S.version = b.version;
  S.config = b.config;
  S.history = b.history || [];
  S.mcp = b.mcp;
  for (const r of b.runs || []) S.runs.set(r.id, r);
  return b;
}

export const servers = () => (S.config?.servers || []).map((s) => ({ ...s, value: s.id }));
export const modules = () => S.config?.modules || [];
export const targets = () => S.config?.targets || [];

export function envList() {
  const set = new Map();
  for (const t of targets()) {
    const key = t.env || '未分组';
    if (!set.has(key)) set.set(key, 0);
    set.set(key, set.get(key) + 1);
  }
  return [...set.entries()].map(([name, count]) => ({ name, count }));
}

export function serverById(id) {
  return (S.config?.servers || []).find((s) => s.id === id);
}
export function moduleById(id) {
  return (S.config?.modules || []).find((m) => m.id === id);
}
export function targetById(id) {
  return (S.config?.targets || []).find((t) => t.id === id);
}

/** 目标卡片用：找最近一次该部署关系的运行结果 */
export function lastRunOf(targetId, env) {
  let best = null;
  for (const r of S.runs.values()) {
    const tid = r.result?.targetId || r.targetId;
    if (tid !== targetId) continue;
    if (!best || new Date(r.createdAt) > new Date(best.createdAt)) best = r;
  }
  if (best) return best;
  for (const h of S.history) {
    if (h.targetId === targetId || (h.service === env?.moduleName && h.env === env?.env)) return h;
  }
  return null;
}
