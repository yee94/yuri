import { createSettingsLaneOwner, scopedSettingsPath, type SettingsRequestLane } from './settings-protocol';

export type ChatMcpStatus = { status: string; error?: string };
export type ChatMcpSnapshot = Readonly<{ names: readonly string[]; statuses: Readonly<Record<string, ChatMcpStatus>>; loading: boolean; ready: boolean; statusReady: boolean; errors: readonly string[]; busy: readonly string[]; unconfirmed: readonly string[] }>;

/** A sheet-local view of authoritative MCP/config reads, never a second Chat sync owner. */
export function createChatMcpModel(directory: string, changed: (value: ChatMcpSnapshot) => void) {
  const transport = createSettingsLaneOwner(async () => { throw new Error('MCP unavailable'); }, () => false);
  transport.replaceLane(null);
  let configs: string[] = [], statuses: Record<string, ChatMcpStatus> = {}, configReady = false, statusReady = false, errors: string[] = [], actionError = '', loading = false, serial = 0;
  const busy = new Set<string>(), uncertain = new Map<string, { connected: boolean; acknowledged: boolean }>(), location = `?location%5Bdirectory%5D=${encodeURIComponent(directory)}`;
  const snapshot = (): ChatMcpSnapshot => ({ names: [...new Set([...configs, ...Object.keys(statuses)])].sort((a, b) => a.localeCompare(b)), statuses, loading, ready: configReady && statusReady, statusReady, errors: actionError ? [...errors, actionError] : errors, busy: [...busy], unconfirmed: [...uncertain.keys()] });
  const publish = () => changed(snapshot()), fail = (r: unknown) => r instanceof Error ? r.message : String(r);
  const object = (v: unknown): Record<string, unknown> => { if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Invalid MCP response'); return v as Record<string, unknown>; };
  async function refresh() {
    const lane = transport.capture(); if (!lane?.current() || loading) return;
    const version = ++serial, current = () => version === serial && lane.current();
    loading = true; errors = []; publish();
    await Promise.allSettled([
      (async () => {
        try {
          const val = await lane.request(scopedSettingsPath('/api/config/mcp', directory));
          if (!Array.isArray(val)) throw new Error('Invalid MCP configs response');
          const next = val.map(i => { const r = object(i); if (typeof r.name !== 'string' || !r.name) throw new Error('Invalid MCP config name'); return r.name; });
          if (current()) { configs = next; configReady = true; publish(); }
        } catch (e) { if (current()) { errors = [...errors, fail(e)]; publish(); } }
      })(),
      (async () => {
        try {
          const val = object(await lane.request(`/api/mcp${location}`));
          if (!Array.isArray(val.data)) throw new Error('Invalid MCP list response');
          const next: Record<string, ChatMcpStatus> = Object.create(null);
          for (const item of val.data) {
            const r = object(item), s = object(r.status);
            if (typeof r.name !== 'string' || !r.name || typeof s.status !== 'string') throw new Error('Invalid MCP status');
            next[r.name] = { status: s.status, ...(typeof s.error === 'string' ? { error: s.error } : {}) };
          }
          if (current()) {
            statuses = next; statusReady = true;
            for (const [name, p] of uncertain) if (next[name] && (p.acknowledged || (next[name].status === 'connected') === p.connected)) uncertain.delete(name);
            publish();
          }
        } catch (e) { if (current()) { errors = [...errors, fail(e)]; publish(); } }
      })(),
    ]);
    if (current()) { loading = false; publish(); }
  }
  async function toggle(name: string, connected: boolean) {
    const lane = transport.capture();
    if (!lane?.current() || loading || !statusReady || busy.has(name) || uncertain.has(name) || !snapshot().names.includes(name) || !statuses[name] || (statuses[name].status === 'connected') === connected) return;
    const pending = { connected, acknowledged: false }; busy.add(name); uncertain.set(name, pending); actionError = ''; publish();
    try { await lane.request(`/api/experimental/mcp/${encodeURIComponent(name)}/${connected ? 'connect' : 'disconnect'}${location}`, 'POST'); pending.acknowledged = true; }
    catch (e) {
      if (lane.current()) {
        actionError = fail(e);
        const s = e instanceof Error ? (e as Error & { status?: number }).status : undefined;
        if (s !== undefined && s >= 400 && s < 500 && s !== 408) uncertain.delete(name);
      }
    } finally { busy.delete(name); if (lane.current()) { publish(); await refresh(); } }
  }
  const replaceLane = (lane: SettingsRequestLane | null) => { serial++; loading = false; transport.replaceLane(lane); /* A retained snapshot is display-only until this foreground lease revalidates it. */ statusReady = false; publish(); };
  return { snapshot, refresh, toggle, replaceLane, dispose: () => replaceLane(null) };
}
