import { signal, Storage } from 'nsh';

/** Per-Host whitelist of file extensions claimed by preloaded GUI plugins.
 * Files outside the loaded whitelist — or opened before GUI plugins finish
 * preloading — go straight to Yuri's native file preview without launching a
 * GUI WebView. */
const prefix = 'gui-file-whitelist-v1:';
const limit = 512;
const extensionPattern = /^[a-z0-9][a-z0-9_+-]{0,63}(?:\.[a-z0-9][a-z0-9_+-]{0,63})*$/;
const whitelists = new Map<string, Set<string>>();
const primed = new Map<string, Promise<void>>();
const authoritative = new Set<string>();
const revision = signal(0);

export function guiFileSuffix(name: string): string | undefined {
  const base = name.split(/[\\/]/).at(-1) ?? name;
  const dot = base.indexOf('.', 1);
  return dot < 0 || dot === base.length - 1 ? undefined : base.slice(dot + 1).toLowerCase();
}

function normalizeExtensions(values: readonly unknown[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const ext = value.trim().replace(/^\./, '').toLowerCase();
    if (!ext || ext.length > 128 || !extensionPattern.test(ext) || seen.has(ext)) continue;
    seen.add(ext);
    result.push(ext);
    if (result.length >= limit) break;
  }
  return result;
}

function matchesExtension(name: string, ext: string): boolean {
  const base = (name.split(/[\\/]/).at(-1) ?? name).toLowerCase();
  return base.length > ext.length + 1 && base.endsWith('.' + ext);
}

function applyWhitelist(host: string, next: string[]) {
  const previous = whitelists.get(host);
  const unchanged = previous !== undefined && previous.size === next.length && next.every(ext => previous.has(ext));
  if (unchanged) return;
  whitelists.set(host, new Set(next));
  revision.set(revision() + 1);
}

export function primeGuiFileWhitelist(host: string): Promise<void> {
  const existing = primed.get(host);
  if (existing) return existing;
  const loading = Storage.getItem(prefix + host).then(raw => {
    // An authoritative preload answer during this run supersedes persisted data.
    if (authoritative.has(host) || !raw) return;
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return;
    applyWhitelist(host, normalizeExtensions(value));
  }).catch(() => {});
  primed.set(host, loading);
  return loading;
}

/** Seed from durable startup cache without overriding an authoritative in-run preload. */
export function seedGuiFileWhitelist(host: string, extensions: readonly string[]) {
  if (authoritative.has(host)) return;
  applyWhitelist(host, normalizeExtensions(extensions));
}

/** Reactive whitelist check. Returns false when GUI plugins are not loaded or do not claim this file. */
export function guiFileWhitelisted(host: string, name: string): boolean {
  revision();
  const list = whitelists.get(host);
  if (!list || list.size === 0) return false;
  for (const ext of list) if (matchesExtension(name, ext)) return true;
  return false;
}

/** Replace the Host's authoritative whitelist after GUI plugins finish preloading. */
export function setGuiFileWhitelist(host: string, extensions: readonly string[]) {
  const next = normalizeExtensions(extensions);
  authoritative.add(host);
  applyWhitelist(host, next);
  void Storage.setItem(prefix + host, JSON.stringify(next)).catch(() => {});
}

/** Remove an extension that the real GUI registry rejected (e.g. plugin uninstalled). */
export function removeGuiFileFromWhitelist(host: string, name: string) {
  const list = whitelists.get(host);
  if (!list || list.size === 0) return;
  let changed = false;
  for (const ext of [...list]) {
    if (matchesExtension(name, ext)) {
      list.delete(ext);
      changed = true;
    }
  }
  if (!changed) return;
  authoritative.add(host);
  revision.set(revision() + 1);
  void Storage.setItem(prefix + host, JSON.stringify([...list])).catch(() => {});
}
