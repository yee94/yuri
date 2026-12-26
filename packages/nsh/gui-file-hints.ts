import { signal, Storage } from 'nsh';

/** Per-Host whitelist of file extensions claimed by preloaded GUI plugins.
 * Files outside the loaded whitelist — or opened before GUI plugins finish
 * preloading — go straight to Yuri's native file preview without launching a
 * GUI WebView. */
const prefix = 'gui-file-whitelist-v1:', extRe = /^[a-z0-9][a-z0-9_+-]{0,63}(?:\.[a-z0-9][a-z0-9_+-]{0,63})*$/;
const whitelists = new Map<string, Set<string>>(), primed = new Map<string, Promise<void>>(), authoritative = new Set<string>(), revision = signal(0);
const baseName = (name: string) => name.split(/[\\/]/).at(-1) ?? name;
const matchesExt = (name: string, ext: string) => { const b = baseName(name).toLowerCase(); return b.length > ext.length + 1 && b.endsWith('.' + ext); };
const normalize = (values: readonly unknown[]) => {
  const seen = new Set<string>();
  for (const v of values) { if (typeof v !== 'string') continue; const ext = v.trim().replace(/^\./, '').toLowerCase(); if (ext && ext.length <= 128 && extRe.test(ext) && seen.add(ext).size >= 512) break; }
  return [...seen];
};
const apply = (host: string, next: string[]) => { const prev = whitelists.get(host); if (!prev || prev.size !== next.length || !next.every(ext => prev.has(ext))) { whitelists.set(host, new Set(next)); revision.set(revision() + 1); } };
const commit = (host: string, next: string[]) => { authoritative.add(host); apply(host, next); void Storage.setItem(prefix + host, JSON.stringify(next)).catch(() => {}); };

export function guiFileSuffix(name: string): string | undefined { const base = baseName(name), dot = base.indexOf('.', 1); return dot < 0 || dot === base.length - 1 ? undefined : base.slice(dot + 1).toLowerCase(); }
export function primeGuiFileWhitelist(host: string): Promise<void> {
  return primed.get(host) ?? (() => {
    const loading = Storage.getItem(prefix + host).then(raw => {
      // An authoritative preload answer during this run supersedes persisted data.
      if (!authoritative.has(host) && raw) { const v: unknown = JSON.parse(raw); if (Array.isArray(v)) apply(host, normalize(v)); }
    }).catch(() => {});
    primed.set(host, loading); return loading;
  })();
}
/** Seed from durable startup cache without overriding an authoritative in-run preload. */
export const seedGuiFileWhitelist = (host: string, extensions: readonly string[]) => { if (!authoritative.has(host)) apply(host, normalize(extensions)); };
/** Reactive whitelist check. Returns false when GUI plugins are not loaded or do not claim this file. */
export function guiFileWhitelisted(host: string, name: string): boolean { revision(); const list = whitelists.get(host); return !!list?.size && [...list].some(ext => matchesExt(name, ext)); }
/** Replace the Host's authoritative whitelist after GUI plugins finish preloading. */
export const setGuiFileWhitelist = (host: string, extensions: readonly string[]) => commit(host, normalize(extensions));
// Remote keys contain a live lease and must never reach persistent storage.
const remoteOwners = new Map<string, number>();
export function retainRemoteGuiExtensions(key: string) {
  remoteOwners.set(key, (remoteOwners.get(key) ?? 0) + 1);
  return () => {
    const remaining = (remoteOwners.get(key) ?? 1) - 1;
    if (remaining) remoteOwners.set(key, remaining);
    else {
      remoteOwners.delete(key);
      if (whitelists.delete(key)) revision.set(revision() + 1);
    }
  };
}
export function setRemoteGuiExtensions(key: string, extensions: readonly string[]) {
  if (remoteOwners.has(key)) apply(key, normalize(extensions));
}
/** Remove an extension that the real GUI registry rejected (e.g. plugin uninstalled). */
export function removeGuiFileFromWhitelist(host: string, name: string) {
  const list = whitelists.get(host);
  if (!list?.size) return;
  const remaining = [...list].filter(ext => !matchesExt(name, ext));
  if (remaining.length !== list.size) commit(host, remaining);
}
