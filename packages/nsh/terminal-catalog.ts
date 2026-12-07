import type { TerminalTab } from './terminal-core';

export type TerminalCatalog = { schema: 1; hostID: string; directories: { directory: string; activeId: string; tabs: { id: string; sessionId?: string; label?: string; iconKey?: string; lifecycle: 'idle' | 'running' | 'exited'; createUnknown?: boolean }[] }[] };
const object = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
/** Retains Web's metadata-only persistence contract, adds Host partition; leases/output/commands are never durable. */
export const terminalCatalogValue = (hostID: string, directories: ReadonlyMap<string, { activeId: string; tabs: readonly TerminalTab[] }>): TerminalCatalog => ({
  schema: 1, hostID,
  directories: [...directories].map(([directory, state]) => ({
    directory, activeId: state.activeId,
    tabs: state.tabs.map(t => ({ id: t.id, ...(t.sessionId ? { sessionId: t.sessionId } : {}), ...(t.label !== undefined ? { label: t.label } : {}), ...(t.iconKey !== undefined ? { iconKey: t.iconKey } : {}), ...(t.createUnknown ? { createUnknown: true } : {}), lifecycle: t.phase === 'exited' ? 'exited' : t.sessionId ? 'running' : 'idle' })),
  })),
});
export function terminalCatalogFrom(value: unknown, hostID: string): TerminalCatalog | null {
  const data = object(value);
  if (data.schema !== 1 || data.hostID !== hostID || !Array.isArray(data.directories) || data.directories.length > 128) return null;
  const result: TerminalCatalog = { schema: 1, hostID, directories: [] }, allIDs = new Set<string>(), paths = new Set<string>();
  for (const item of data.directories) {
    const entry = object(item), path = entry.directory;
    if (typeof path !== 'string' || !path.startsWith('/') || /[\\\x00-\x1f\x7f]/.test(path) || path.includes('//') || path.split('/').some(p => p === '.' || p === '..') || paths.has(path) || !Array.isArray(entry.tabs) || !entry.tabs.length || entry.tabs.length > 64) return null;
    paths.add(path);
    const tabs: TerminalCatalog['directories'][number]['tabs'] = [];
    for (const raw of entry.tabs) {
      const t = object(raw);
      if (typeof t.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(t.id) || allIDs.has(t.id) || (t.sessionId !== undefined && (typeof t.sessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(t.sessionId)))
        || (t.label !== undefined && (typeof t.label !== 'string' || t.label.length > 256)) || (t.iconKey !== undefined && (typeof t.iconKey !== 'string' || t.iconKey.length > 64)) || !['idle', 'running', 'exited'].includes(String(t.lifecycle))) return null;
      allIDs.add(t.id);
      tabs.push({ id: t.id, sessionId: t.sessionId as string | undefined, label: t.label as string | undefined, iconKey: t.iconKey as string | undefined, lifecycle: t.lifecycle as 'idle' | 'running' | 'exited', createUnknown: t.createUnknown === true });
    }
    result.directories.push({ directory: path, tabs, activeId: tabs.some(t => t.id === entry.activeId) ? String(entry.activeId) : tabs[0].id });
  }
  return result;
}
