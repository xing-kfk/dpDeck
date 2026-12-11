import { api } from './core.js';

export const S = {
  version: '',
  config: null,
  mcp: null,
  history: [],
  runs: new Map(),
  cardMap: new Map(),
  streams: new Map(),
  dismissed: new Set(), // 手动关掉的 run，轮询别再把它捞回来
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

export const servers = () => S.config?.servers || [];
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
