/// <reference path="../ui/src/types/desktop.d.ts" />
import { OpenCode } from '../ui/node_modules/@yuriai/opencode-gui-client/dist/promise/index.js';
import { GuiPluginHost } from '../ui/src/lib/gui-plugins/host';
import { queryClient } from '../ui/src/lib/queryRuntime';
import { guiPreferencesKey, readDisabledPlugins, writePluginEnabled } from '../ui/src/lib/gui-plugins/preferences';
import type { FilesAPI } from '../ui/src/lib/api/types';
import type { ViewExportAPI } from '../ui/src/lib/view-export/types';
import type { RuntimeScope } from './runtime-scope';

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const factoryOwners = new Set<symbol>();
const documentAppearance = (root: HTMLElement) => ({ dark: root.classList.contains('dark'), light: root.classList.contains('light'), theme: root.getAttribute('data-theme'), lang: root.getAttribute('lang'), scheme: root.style.colorScheme });
type DocumentAppearance = ReturnType<typeof documentAppearance>;
const appearanceOwners = new WeakMap<HTMLElement, { base: DocumentAppearance; layers: { owner: symbol; value: DocumentAppearance }[] }>();
function applyDocumentAppearance(root: HTMLElement, value: DocumentAppearance) {
  root.classList.toggle('dark', value.dark); root.classList.toggle('light', value.light);
  for (const [k, v] of [['data-theme', value.theme], ['lang', value.lang]] as const) if (v === null) root.removeAttribute(k); else root.setAttribute(k, v);
  root.style.colorScheme = value.scheme;
}

/** This module is a browser build entry dependency, never a QuickJS dependency.
 * SDK/Solid/GUI context instances are exactly the existing host's instances. */
export function captureGuiPluginFactory(input: {
  expectedHost: RuntimeScope; origin: string; runtimeKey: string; directory?: string; fetch: typeof fetch; signal: AbortSignal; storage: Storage;
  appearance: { locale: string; mode: 'light' | 'dark' }; themeCSS: string; preferenceKey: string; networkReady?: boolean;
  openPage?: (key: string) => boolean; focusFile?: (path: string, directory: string) => Promise<void>;
  viewExport?: ViewExportAPI; system?: ConstructorParameters<typeof GuiPluginHost>[0]['system']; toasts?: ConstructorParameters<typeof GuiPluginHost>[0]['toasts'];
}) {
  const client = OpenCode.make({ baseUrl: input.origin, fetch: input.fetch });
  const checkedFetch = async (route: string, directory = input.directory) => {
    input.signal.throwIfAborted();
    const res = await input.fetch(new URL(route, input.origin), { signal: input.signal, headers: directory === undefined ? {} : { 'x-opencode-directory': directory } });
    if (!res.ok) throw new Error(`GUI file HTTP ${res.status}`);
    return res;
  };
  const fileRoute = (route: string, path: string, opts?: { directory?: string; optional?: boolean; fingerprint?: boolean; allowOutsideWorkspace?: boolean; outsideFileGrant?: string }) => {
    const q = new URLSearchParams({ path });
    for (const k of ['optional', 'fingerprint', 'allowOutsideWorkspace'] as const) if (opts?.[k]) q.set(k, 'true');
    if (opts?.outsideFileGrant) q.set('outsideFileGrant', opts.outsideFileGrant);
    return checkedFetch(`${route}?${q}`, opts?.directory);
  };
  const files: FilesAPI = {
    async listDirectory(path, opts) {
      const data: unknown = await (await checkedFetch(`/api/fs/list?${new URLSearchParams({ path, ...(opts?.respectGitignore ? { respectGitignore: 'true' } : {}) })}`)).json();
      if (!record(data) || !Array.isArray(data.entries)) throw new Error('GUI_INVALID_DIRECTORY');
      const entries = data.entries.map((e: unknown) => {
        if (!record(e) || typeof e.name !== 'string' || typeof e.path !== 'string' || typeof e.isDirectory !== 'boolean') throw new Error('GUI_INVALID_DIRECTORY');
        return { name: e.name, path: e.path, isDirectory: e.isDirectory };
      });
      return { directory: typeof data.directory === 'string' ? data.directory : path, entries };
    },
    async search(payload, opts) {
      const result = await client.file.find({ location: { directory: payload.directory }, query: payload.query, type: 'file', limit: payload.maxResults }, { signal: AbortSignal.any([input.signal, ...(opts?.signal ? [opts.signal] : [])]) });
      return result.data.map(entry => ({ path: entry.path }));
    },
    createDirectory: async () => { throw new Error('GUI_PLUGIN_UNSUPPORTED: createDirectory'); },
    async readFile(path, opts) {
      const res = await fileRoute('/api/fs/read', path, opts), exists = res.headers.get('x-yuri-file-exists');
      if (opts?.optional && exists !== 'true' && exists !== 'false') { await res.body?.cancel(); throw new Error('GUI_INVALID_FILE_EXISTENCE'); }
      return { path, content: await res.text(), ...(opts?.optional ? { exists: exists === 'true' } : {}) };
    },
    async statFile(path, opts) {
      const d: unknown = await (await fileRoute('/api/fs/stat', path, opts)).json();
      if (!record(d) || typeof d.isFile !== 'boolean' || typeof d.size !== 'number' || !Number.isSafeInteger(d.size) || d.size < 0) throw new Error('GUI_INVALID_STAT');
      return { path, isFile: d.isFile, size: d.size, ...(typeof d.mtimeMs === 'number' ? { mtimeMs: d.mtimeMs } : {}), ...(typeof d.isBinary === 'boolean' ? { isBinary: d.isBinary } : {}), ...(typeof d.sha256 === 'string' ? { sha256: d.sha256 } : {}), ...(typeof d.mimeType === 'string' ? { mimeType: d.mimeType } : {}) };
    },
  };
  const preferenceKey = guiPreferencesKey(input.runtimeKey);
  if (preferenceKey !== input.preferenceKey) throw new Error('GUI_INVALID_PREFERENCE_SCOPE');
  let disabled = readDisabledPlugins(input.storage, preferenceKey), disposed = false;
  const desktopWide = typeof window !== 'undefined' && typeof Reflect.get(window, 'nsh') === 'object' && Reflect.get(window, 'nsh') !== null && window.innerWidth >= 768;
  const host = new GuiPluginHost({ client, files, queryClient, storage: input.storage, transport: input.runtimeKey, ...input.appearance, narrow: !desktopWide, nativeProviderIcons: true, viewExport: input.viewExport, system: input.system, toasts: input.toasts, openPage: input.openPage, focusFile: input.focusFile });
  host.setMobilePageNetworkReady(input.networkReady === true);
  const root = document.documentElement, owner = Symbol('gui-appearance'), owners = appearanceOwners.get(root) ?? { base: documentAppearance(root), layers: [] };
  const value: DocumentAppearance = { dark: input.appearance.mode === 'dark', light: input.appearance.mode === 'light', theme: input.appearance.mode, lang: input.appearance.locale, scheme: input.appearance.mode };
  owners.layers.push({ owner, value }); appearanceOwners.set(root, owners); factoryOwners.add(owner); applyDocumentAppearance(root, value);
  return {
    host, client, files, appearance: input.appearance, themeCSS: input.themeCSS, captureClient: () => client,
    enabled: (id: string) => !disabled.includes(id),
    readPreferences() { disabled = readDisabledPlugins(input.storage, preferenceKey); },
    setEnabled(id: string, enabled: boolean) { disabled = writePluginEnabled(input.storage, preferenceKey, id, enabled); },
    dispose() {
      if (disposed) return; disposed = true; factoryOwners.delete(owner);
      // The real owning QueryClient is shared within this document/realm. An
      // old factory cannot retire another active factory's queries or cache.
      if (!factoryOwners.size) { void queryClient.cancelQueries(); if (!factoryOwners.size) queryClient.clear(); }
      const i = owners.layers.findIndex(layer => layer.owner === owner);
      if (i >= 0) owners.layers.splice(i, 1);
      applyDocumentAppearance(root, owners.layers.at(-1)?.value ?? owners.base);
      if (!owners.layers.length) appearanceOwners.delete(root);
    },
  };
}
