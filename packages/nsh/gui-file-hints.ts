import { signal, Storage } from 'nsh';

/** Per-Host memory of how the actual GUI registry answered each compound file suffix.
 * Plugin LinkHandlers are code, so NSH cannot decide a match without running them:
 * - 'gui': a plugin opened this kind; show the GUI loading state, never the source.
 * - 'source': no plugin opened it; render the source at once (matching still runs in
 *   the background and flips the answer if a newly installed plugin claims it).
 * - unknown: wait for the authoritative answer, then remember it. */
export type GuiFileHint = 'gui' | 'source';
const prefix = 'gui-file-hints-v2:';
const limit = 256;
const hints = new Map<string, Map<string, GuiFileHint>>();
const primed = new Map<string, Promise<void>>();
const revision = signal(0);

export function guiFileSuffix(name: string): string | undefined {
  const base = name.split(/[\\/]/).at(-1) ?? name;
  const dot = base.indexOf('.', 1);
  return dot < 0 || dot === base.length - 1 ? undefined : base.slice(dot + 1).toLowerCase();
}

export function primeGuiFileHints(host: string): Promise<void> {
  const existing = primed.get(host);
  if (existing) return existing;
  const loading = Storage.getItem(prefix + host).then(raw => {
    const value: unknown = raw ? JSON.parse(raw) : {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const map = hints.get(host) ?? new Map<string, GuiFileHint>();
    // An answer recorded during this run is newer than the persisted one.
    for (const [suffix, hint] of Object.entries(value)) if (suffix.length <= 128 && (hint === 'gui' || hint === 'source') && !map.has(suffix)) map.set(suffix, hint);
    hints.set(host, map);
    revision.set(revision() + 1);
  }).catch(() => {});
  primed.set(host, loading);
  return loading;
}

/** Reactive, so a hint loaded after the owner started still applies. */
export function guiFileHint(host: string, name: string): GuiFileHint | undefined {
  revision();
  const suffix = guiFileSuffix(name);
  return suffix ? hints.get(host)?.get(suffix) : undefined;
}

export function recordGuiFile(host: string, name: string, matched: boolean) {
  const suffix = guiFileSuffix(name);
  if (!suffix) return;
  const map = hints.get(host) ?? new Map<string, GuiFileHint>();
  const next: GuiFileHint = matched ? 'gui' : 'source';
  if (map.get(suffix) === next) return;
  map.delete(suffix); map.set(suffix, next);
  while (map.size > limit) map.delete(map.keys().next().value!);
  hints.set(host, map);
  revision.set(revision() + 1);
  // Persist only after the stored answers merged, so an early write cannot erase them.
  void primeGuiFileHints(host).then(() => Storage.setItem(prefix + host, JSON.stringify(Object.fromEntries(hints.get(host) ?? map)))).catch(() => {});
}
