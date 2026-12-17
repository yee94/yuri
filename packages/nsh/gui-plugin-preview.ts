import { runtimeScopeFrom, type RuntimeScope } from './runtime-scope';
import { validateGuiPluginNativeContext, type GuiPluginNativeContext } from './gui-plugin-native-context';
import type { GuiChromeDecoration, GuiWireBranding } from '../ui/src/lib/gui-plugins/chrome-decorations';
import type { Theme } from '../ui/src/types/theme';

export type GuiPluginPreviewIntent = { kind?: 'file'; sessionId?: string; directory: string; path: string };
type GuiAppsIntent = { kind: 'catalog'; inventoryOnly: boolean; directory?: string } | { kind: 'page'; key: string; directory?: string };
export type GuiPluginDocumentIntent = GuiPluginPreviewIntent | GuiAppsIntent | { kind: 'work-status'; directory?: string; pluginIds?: readonly string[] };
export type GuiApp = { key: string; pluginId: string; title: string; icon?: string };
export type GuiPluginCommandShortcut = Readonly<{
  id: string;
  pluginId: string;
  commandId: string;
  label: string;
  description?: string;
  defaultCombo: string;
  priority?: number;
  pageKey?: string;
  declarative?: boolean;
}>;
export type GuiWorkStatusWireInput = {
  sessionId: string | null;
  directory: string | null;
  project: { id?: string; name: string; directory: string } | null;
  worktree: { name: string; directory: string } | null;
  git: { state: 'unknown' | 'not-repository' | 'ready'; loading: boolean; branch: string | null; changedFiles: number | null; additions: number | null; deletions: number | null };
  placement: 'inline' | 'popover';
};
export type GuiPreviewActionItemWire = {
  id: string;
  label: string;
  disabled?: boolean;
  iconSvg?: string;
};
export type GuiPreviewActionWire =
  | {
      id: string;
      kind: 'menu';
      label: string;
      disabled?: boolean;
      iconSvg?: string;
      items: GuiPreviewActionItemWire[];
    }
  | {
      id: string;
      kind: 'button';
      label: string;
      disabled?: boolean;
      iconSvg?: string;
      busy?: boolean;
      progress?: number;
    };
export type GuiProviderIcon = Readonly<{ providerID: string; dark: string; light: string }>;
type GuiAppCatalog = { apps: readonly GuiApp[]; enabledPluginCount: number; fileExtensions?: readonly string[]; providerIcons?: readonly GuiProviderIcon[] };
export type GuiAppsOwner = { list(signal: AbortSignal): Promise<GuiAppCatalog>; open(key: string): Promise<void>; close(): Promise<void> };
export type GuiPluginPresentationResult = { closed: true; matched?: boolean };
export type GuiPluginPreviewState = Readonly<{ phase: 'loading' | 'mounted' | 'source' | 'unmatched' | 'error' | 'closed'; refreshing: boolean; failure?: 'inventory' | 'invalid-inventory' | 'bundle' | 'plugin' | 'mount' }>;
export type GuiPluginPreviewJson = string | number | boolean | null | GuiPluginPreviewJson[] | { [key: string]: GuiPluginPreviewJson };
export type GuiPluginPreviewBundle = { code: string; revision: string; options: Record<string, GuiPluginPreviewJson> };
export type GuiPluginPreviewHost = {
  setSession(session: { id: string; directory: string } | undefined): void; setAppearance(input: { locale: string; mode: 'light' | 'dark'; narrow: boolean }): void;
  subscribe(listener: () => void): () => void; getSnapshot(): {
    plugins: readonly { id: string; revision: string; status: 'active' | 'failed' }[]; sessionKey?: string; pages?: readonly GuiApp[];
  };
  install(id: string, bundle: GuiPluginPreviewBundle): void; uninstall(id: string): void; registerFileView(path: string, base?: string): () => void;
  openLink(link: { href: string; base?: string; exact?: boolean }): boolean; filePanel(path: string, base?: string): { key: string; pluginId: string } | undefined;
  mountPanel(key: string, element: HTMLElement, actions?: HTMLElement): () => void; setPage?(key: string): void; mountPage?(key: string, element: HTMLElement): () => void;
  workStatus?: { subscribe(listener: () => void): () => void; getSnapshot(): readonly { key: string; pluginId: string; revision: string; generation: number; order: number }[] };
  appearanceCatalog?: { getSnapshot(): Readonly<{ themes: Theme[]; branding?: readonly { key: string; pluginId: string; title: string; whenThemeIds?: readonly string[]; logo?: { dark: string; light: string }; wordmark?: { dark: string; light: string } }[] }> };
  chromeDecorations?: { getSnapshot(): readonly GuiChromeDecoration[] };
  mountWorkStatus?(entry: unknown, element: HTMLElement, input: unknown): { update(next: unknown): void; dispose(): void };
  getCommandShortcuts?(): readonly {
    id: string;
    pluginId: string;
    commandId: string;
    label: string;
    description?: string;
    defaultCombo: string;
    priority?: number;
    scope?: string;
    pageKey?: string;
    declarative?: boolean;
  }[];
  runShortcutCommand?(pluginId: string, commandId: string): boolean;
  providerIcons?(): Promise<readonly GuiProviderIcon[]>;
  fileExtensions?(): readonly string[]; dispose(): void;
};
type BridgeCall = (name: string, input: Record<string, unknown>) => Promise<unknown>;
class InvalidInventory extends Error {}

const CTRL = /[\u0000-\u001f\u007f]/, OWNER_RE = /^[a-zA-Z0-9_-]{1,128}$/, FILE_EXT_RE = /^[a-z0-9][a-z0-9_+-]{0,63}(?:\.[a-z0-9][a-z0-9_+-]{0,63})*$/;
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const safeStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && !CTRL.test(v);
const onlyKeys = (obj: Record<string, unknown>, allowed: readonly string[]) => Object.keys(obj).every(k => allowed.includes(k));
const hasKeys = (obj: Record<string, unknown>, req: readonly string[], opt: readonly string[] = []) => req.every(k => Object.hasOwn(obj, k)) && onlyKeys(obj, [...req, ...opt]);
const validPath = (v: unknown): v is string => safeStr(v, 8192) && (!/^[a-z][a-z\d+.-]*:/i.test(v) || /^file:/i.test(v) || /^[a-z]:[\\/]/i.test(v));
const ensure = (ok: unknown, msg: string) => { if (!ok) throw new Error(msg); };
const requireScope = (scope: RuntimeScope, isCurrent?: (s: RuntimeScope) => boolean): RuntimeScope => { const c = runtimeScopeFrom(scope); ensure(c, 'scope_required'); ensure(!isCurrent || isCurrent(c!), 'runtime_host_scope_stale'); return c!; };
const assertOwner = (owner: string, used?: Set<string>) => { ensure(OWNER_RE.test(owner) && !used?.has(owner), 'GUI_PLUGIN_INVALID_OWNER'); used?.add(owner); };
const closeOwnerCall = async (call: BridgeCall, expectedHost: RuntimeScope, owner: string) => { ensure(await call('plugins.preview.close', { expectedHost, owner }) === true, 'GUI_PLUGIN_INVALID_OUTPUT'); };
function pagePluginId(key: unknown): string | undefined {
  if (typeof key !== 'string' || key.length > 8192) return;
  try { const id: unknown = JSON.parse(key); if (Array.isArray(id) && id.length === 2 && safeStr(id[0], 1024) && typeof id[1] === 'string' && id[1].trim() && id[1].length <= 128 && JSON.stringify(id) === key) return id[0]; } catch { /* invalid JSON page key */ }
}

/** Rejects malformed inventory rows wholesale so prior plugin instances stay intact. */
export function readGuiPluginInventory(value: unknown): { id: string; features: { gui: boolean }; state: { status: string } }[] {
  if (!Array.isArray(value)) throw new InvalidInventory('GUI_PLUGIN_INVALID_INVENTORY');
  const ids = new Set<string>();
  return value.map((item: unknown) => {
    if (!record(item) || !safeStr(item.id, 1024) || ids.has(item.id) || !record(item.features) || (item.features.gui !== undefined && typeof item.features.gui !== 'boolean') || !record(item.state) || (item.state.status !== 'active' && item.state.status !== 'failed')) throw new InvalidInventory('GUI_PLUGIN_INVALID_INVENTORY');
    ids.add(item.id); return { id: item.id, features: { gui: item.features.gui === true }, state: { status: item.state.status } };
  });
}

export function readGuiAppCatalog(value: unknown): GuiAppCatalog {
  ensure(record(value) && hasKeys(value, ['apps', 'enabledPluginCount'], ['fileExtensions', 'providerIcons']) && Array.isArray(value.apps) && typeof value.enabledPluginCount === 'number' && Number.isSafeInteger(value.enabledPluginCount) && value.enabledPluginCount >= 0, 'GUI_PLUGIN_INVALID_OUTPUT');
  const v = value as Record<string, unknown>, count = v.enabledPluginCount as number, seen = new Set<string>(), plugins = new Set<string>();
  const apps = (v.apps as unknown[]).map(app => {
    ensure(record(app) && hasKeys(app, ['key', 'pluginId', 'title'], ['icon']) && typeof app.key === 'string' && typeof app.pluginId === 'string' && pagePluginId(app.key) === app.pluginId && !seen.has(app.key) && typeof app.title === 'string' && (!Object.hasOwn(app, 'icon') || typeof app.icon === 'string'), 'GUI_PLUGIN_INVALID_OUTPUT');
    const a = app as Record<string, string>; seen.add(a.key); plugins.add(a.pluginId);
    return Object.freeze({ key: a.key, pluginId: a.pluginId, title: a.title, ...(typeof a.icon === 'string' ? { icon: a.icon } : {}) });
  });
  ensure(plugins.size <= count, 'GUI_PLUGIN_INVALID_OUTPUT');
  let fileExtensions: readonly string[] | undefined;
  if (Object.hasOwn(v, 'fileExtensions')) {
    ensure(Array.isArray(v.fileExtensions) && v.fileExtensions.length <= 512, 'GUI_PLUGIN_INVALID_OUTPUT');
    const seenExt = new Set<string>(), list = (v.fileExtensions as unknown[]).map(item => { ensure(typeof item === 'string' && item.length <= 128 && FILE_EXT_RE.test(item) && !seenExt.has(item), 'GUI_PLUGIN_INVALID_OUTPUT'); seenExt.add(item as string); return item as string; });
    ensure(!list.length || count > 0, 'GUI_PLUGIN_INVALID_OUTPUT'); fileExtensions = Object.freeze(list);
  }
  const providerIcons: GuiProviderIcon[] = [];
  if (Object.hasOwn(v, 'providerIcons')) {
    const png = (s: unknown): s is string => typeof s === 'string' && s.length <= 32768 && /^data:image\/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABA[A-Za-z0-9+/]+={0,2}$/.test(s);
    let bytes = 0;
    if (!Array.isArray(v.providerIcons) || v.providerIcons.length > 64 || !count) throw new Error('GUI_PLUGIN_INVALID_OUTPUT');
    for (const icon of v.providerIcons) {
      if (!record(icon) || !safeStr(icon.providerID, 256) || !png(icon.dark) || !png(icon.light)) continue;
      bytes += icon.dark.length + icon.light.length;
      if (bytes > 256 * 1024) break;
      providerIcons.push(Object.freeze({ providerID: icon.providerID, dark: icon.dark, light: icon.light }));
    }
  }
  return Object.freeze({ apps: Object.freeze(apps), enabledPluginCount: count, ...(fileExtensions ? { fileExtensions } : {}), ...(providerIcons.length ? { providerIcons: Object.freeze(providerIcons) } : {}) });
}

/** Validates desktop-only global plugin command shortcuts reported during catalog discovery. */
export function readGuiPluginCommandShortcuts(
  value: unknown,
  validPageKeys?: ReadonlySet<string>,
): readonly GuiPluginCommandShortcut[] {
  if (!Array.isArray(value) || value.length > 64) throw new Error('GUI_PLUGIN_INVALID_INPUT');
  const seen = new Set<string>();
  const rows: GuiPluginCommandShortcut[] = [];
  for (const raw of value) {
    if (
      !record(raw) ||
      !hasKeys(
        raw,
        ['id', 'pluginId', 'commandId', 'label', 'defaultCombo'],
        ['description', 'priority', 'pageKey', 'declarative'],
      )
    ) {
      throw new Error('GUI_PLUGIN_INVALID_INPUT');
    }
    const id = raw.id;
    const pluginId = raw.pluginId;
    const commandId = raw.commandId;
    const label = raw.label;
    const defaultCombo = raw.defaultCombo;
    if (
      !safeStr(id, 1024) ||
      seen.has(id) ||
      !safeStr(pluginId, 1024) ||
      !safeStr(commandId, 512) ||
      !safeStr(label, 256) ||
      typeof defaultCombo !== 'string' ||
      defaultCombo.length > 128 ||
      CTRL.test(defaultCombo)
    ) {
      throw new Error('GUI_PLUGIN_INVALID_INPUT');
    }
    let description: string | undefined;
    if (Object.hasOwn(raw, 'description')) {
      if (!safeStr(raw.description, 512)) throw new Error('GUI_PLUGIN_INVALID_INPUT');
      description = raw.description;
    }
    let priority: number | undefined;
    if (Object.hasOwn(raw, 'priority')) {
      if (typeof raw.priority !== 'number' || !Number.isFinite(raw.priority)) throw new Error('GUI_PLUGIN_INVALID_INPUT');
      priority = raw.priority;
    }
    let pageKey: string | undefined;
    if (Object.hasOwn(raw, 'pageKey')) {
      if (
        typeof raw.pageKey !== 'string' ||
        pagePluginId(raw.pageKey) !== pluginId ||
        (validPageKeys && !validPageKeys.has(raw.pageKey))
      ) {
        throw new Error('GUI_PLUGIN_INVALID_INPUT');
      }
      pageKey = raw.pageKey;
    }
    let declarative: boolean | undefined;
    if (Object.hasOwn(raw, 'declarative')) {
      if (typeof raw.declarative !== 'boolean') throw new Error('GUI_PLUGIN_INVALID_INPUT');
      declarative = raw.declarative;
    }
    seen.add(id);
    rows.push(
      Object.freeze({
        id,
        pluginId,
        commandId,
        label,
        defaultCombo,
        ...(description !== undefined ? { description } : {}),
        ...(priority !== undefined && priority !== 0 ? { priority } : {}),
        ...(pageKey !== undefined ? { pageKey } : {}),
        ...(declarative === true ? { declarative: true } : {}),
      }),
    );
  }
  return Object.freeze(rows);
}

const ACTION_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const readActionSvg = (v: unknown): string | undefined =>
  typeof v === 'string' && v.length > 0 && v.length <= 16384 && v.trimStart().startsWith('<svg') && !/<(?:script|foreignObject)\b/i.test(v)
    ? v
    : undefined;

/** Validates serialized preview action descriptors reported from a plugin WebView. */
export function readGuiPreviewActions(value: unknown): GuiPreviewActionWire[] {
  if (!Array.isArray(value) || value.length > 16) return [];
  const actions: GuiPreviewActionWire[] = [];
  for (const raw of value) {
    if (!record(raw) || typeof raw.id !== 'string' || !ACTION_ID_RE.test(raw.id)) continue;
    const label = typeof raw.label === 'string' && raw.label.length <= 256 ? raw.label : '';
    const disabled = raw.disabled === true ? true : undefined;
    const iconSvg = readActionSvg(raw.iconSvg);
    if (raw.kind === 'menu') {
      if (!Array.isArray(raw.items) || raw.items.length > 32) continue;
      const items: GuiPreviewActionItemWire[] = [];
      for (const item of raw.items) {
        if (!record(item) || typeof item.id !== 'string' || !ACTION_ID_RE.test(item.id)) continue;
        const itemLabel = typeof item.label === 'string' && item.label.length <= 256 ? item.label : '';
        if (!itemLabel) continue;
        const itemDisabled = item.disabled === true ? true : undefined;
        const itemIconSvg = readActionSvg(item.iconSvg);
        items.push({
          id: item.id,
          label: itemLabel,
          ...(itemDisabled ? { disabled: true } : {}),
          ...(itemIconSvg ? { iconSvg: itemIconSvg } : {}),
        });
      }
      actions.push({
        id: raw.id,
        kind: 'menu',
        label,
        ...(disabled ? { disabled: true } : {}),
        ...(iconSvg ? { iconSvg } : {}),
        items,
      });
    } else if (raw.kind === 'button') {
      const busy = raw.busy === true ? true : undefined;
      const progress = typeof raw.progress === 'number' && Number.isFinite(raw.progress) && raw.progress >= 0 && raw.progress <= 1 ? raw.progress : undefined;
      actions.push({
        id: raw.id,
        kind: 'button',
        label,
        ...(disabled ? { disabled: true } : {}),
        ...(iconSvg ? { iconSvg } : {}),
        ...(busy ? { busy: true } : {}),
        ...(progress !== undefined ? { progress } : {}),
      });
    }
  }
  return actions;
}

/** No suffix table: only the current Host's real LinkHandler/Panel registry decides. */
export function validateGuiPluginPreviewIntent(value: GuiPluginPreviewIntent): GuiPluginPreviewIntent {
  ensure(value && validPath(value.directory) && validPath(value.path) && (value.sessionId === undefined || safeStr(value.sessionId, 1024)), 'GUI_PLUGIN_INVALID_INPUT');
  return { ...(value.kind === 'file' ? { kind: 'file' } : {}), ...(value.sessionId === undefined ? {} : { sessionId: value.sessionId }), directory: value.directory, path: value.path };
}

export function readGuiPluginDocumentIntent(value: unknown): GuiPluginDocumentIntent {
  ensure(record(value), 'GUI_PLUGIN_INVALID_INPUT');
  const v = value as Record<string, unknown>;
  if (v.kind === 'catalog' || v.kind === 'page' || v.kind === 'work-status') {
    const dir = v.directory; ensure(!Object.hasOwn(v, 'directory') || (validPath(dir) && new TextEncoder().encode(dir).length <= 8192), 'GUI_PLUGIN_INVALID_INPUT');
    const ws = typeof dir === 'string' ? { directory: dir } : {};
    if (v.kind === 'catalog' && onlyKeys(v, ['kind', 'inventoryOnly', 'directory']) && typeof v.inventoryOnly === 'boolean') return { kind: 'catalog', inventoryOnly: v.inventoryOnly, ...ws };
    if (v.kind === 'page' && onlyKeys(v, ['kind', 'key', 'directory']) && typeof v.key === 'string' && pagePluginId(v.key)) return { kind: 'page', key: v.key, ...ws };
    if (v.kind === 'work-status' && onlyKeys(v, ['kind', 'directory', 'pluginIds'])) {
      let pluginIds: readonly string[] | undefined;
      if (Object.hasOwn(v, 'pluginIds')) {
        ensure(Array.isArray(v.pluginIds) && v.pluginIds.length > 0 && v.pluginIds.length <= 64, 'GUI_PLUGIN_INVALID_INPUT');
        const seen = new Set<string>();
        const list = (v.pluginIds as unknown[]).map(id => {
          ensure(safeStr(id, 1024) && !seen.has(id), 'GUI_PLUGIN_INVALID_INPUT');
          seen.add(id as string);
          return id as string;
        });
        pluginIds = Object.freeze(list);
      }
      return { kind: 'work-status', ...ws, ...(pluginIds ? { pluginIds } : {}) };
    }
  } else if ((!Object.hasOwn(v, 'kind') || v.kind === 'file') && onlyKeys(v, ['kind', 'sessionId', 'directory', 'path']) && typeof v.directory === 'string' && typeof v.path === 'string' && (!Object.hasOwn(v, 'sessionId') || typeof v.sessionId === 'string')) {
    return validateGuiPluginPreviewIntent({ ...(v.kind === 'file' ? { kind: 'file' } : {}), ...(typeof v.sessionId === 'string' ? { sessionId: v.sessionId } : {}), directory: v.directory, path: v.path });
  }
  throw new Error('GUI_PLUGIN_INVALID_INPUT');
}

/** Mount-only orchestration over the injected SDK/Solid host. */
export function createGuiPluginPreview(input: {
  host: GuiPluginPreviewHost; scope: RuntimeScope; intent: GuiPluginDocumentIntent; networkReady?: boolean; content: HTMLElement; actions: HTMLElement;
  desktopCatalog?: boolean;
  initialWorkStatus?: GuiWorkStatusWireInput;
  list(signal: AbortSignal, expectedHost: RuntimeScope): Promise<unknown>; bundle(id: string, signal: AbortSignal, expectedHost: RuntimeScope): Promise<GuiPluginPreviewBundle>;
  enabled(id: string): boolean; isCurrent(expectedHost: RuntimeScope): boolean; changed(state: GuiPluginPreviewState): void;
}) {
  const intent = readGuiPluginDocumentIntent(input.intent), expectedHost = requireScope(input.scope, input.isCurrent), lifetime = new AbortController(), installed = new Set<string>();
  let attempt = 0, ended = false, source = false, refreshing = false, scheduled = false, failure: GuiPluginPreviewState['failure'], phase: GuiPluginPreviewState['phase'] = 'loading';
  let flight: AbortController | undefined, releaseFile: (() => void) | undefined, unmount: (() => void) | undefined, mounted: string | undefined, pageMountReady = false, pagePresented = false, dispatched: string | undefined, pageKey = intent.kind === 'page' ? intent.key : undefined;
  const stops: (() => void)[] = [];

  // Work-status per-entry mount state (preserves DOM across data updates and reorders).
  type WorkStatusMountRecord = { generation: number; input: GuiWorkStatusWireInput; node: HTMLElement; handle: { update(next: unknown): void; dispose(): void } };
  const workStatusMounts = new Map<string, WorkStatusMountRecord>();
  let currentWorkStatus: GuiWorkStatusWireInput | undefined = input.initialWorkStatus;
  const clearWorkStatusMounts = () => {
    for (const entry of workStatusMounts.values()) { try { entry.handle.dispose(); } catch { /* ignore */ } }
    workStatusMounts.clear();
  };

  const reconcileWorkStatus = () => {
    if (!input.host.workStatus || !input.host.mountWorkStatus) { clearWorkStatusMounts(); input.content.replaceChildren(); phase = refreshing ? 'loading' : 'unmatched'; return; }
    const entries = input.host.workStatus.getSnapshot();
    if (!currentWorkStatus || entries.length === 0) {
      clearWorkStatusMounts();
      input.content.replaceChildren();
      phase = refreshing ? 'loading' : 'unmatched';
      return;
    }
    const hostInput = currentWorkStatus;
    const wanted = new Set(entries.map(e => e.key));
    for (const [key, rec] of [...workStatusMounts.entries()]) {
      if (!wanted.has(key)) {
        workStatusMounts.delete(key);
        try { rec.handle.dispose(); } catch { /* ignore */ }
        rec.node.remove();
      }
    }
    const orderedNodes: HTMLElement[] = [];
    for (const entry of entries) {
      const existing = workStatusMounts.get(entry.key);
      if (existing && existing.generation === entry.generation && existing.input.sessionId === hostInput.sessionId && existing.input.directory === hostInput.directory) {
        if (existing.input !== hostInput) {
          existing.handle.update(hostInput);
          existing.input = hostInput;
        }
        orderedNodes.push(existing.node);
        continue;
      }
      if (existing) {
        workStatusMounts.delete(entry.key);
        try { existing.handle.dispose(); } catch { /* ignore */ }
        existing.node.remove();
      }
      const node = input.content.ownerDocument.createElement('div');
      node.className = 'gui-work-status-entry';
      node.dataset.guiWorkStatus = entry.key;
      const handle = input.host.mountWorkStatus(entry, node, hostInput);
      workStatusMounts.set(entry.key, { generation: entry.generation, input: hostInput, node, handle });
      orderedNodes.push(node);
    }
    for (let i = 0; i < orderedNodes.length; i++) {
      const target = orderedNodes[i]!;
      const at = input.content.children[i];
      if (at !== target) input.content.insertBefore(target, at ?? null);
    }
    phase = 'mounted';
  };

  const publish = () => input.changed(Object.freeze({ phase, refreshing, ...(failure ? { failure } : {}) })), clearFile = () => { const stop = releaseFile; releaseFile = undefined; stop?.(); };
  const clearMount = () => { const stop = unmount; unmount = mounted = undefined; pageMountReady = false; clearWorkStatusMounts(); try { stop?.(); } finally { input.content.replaceChildren(); input.actions.replaceChildren(); } };
  const current = () => !ended && !lifetime.signal.aborted && input.isCurrent(expectedHost), schedule = () => { if (!scheduled && !ended) { scheduled = true; queueMicrotask(() => { scheduled = false; if (!ended) reconcile(); }); } };
  const close = () => { if (ended) return; ended = true; attempt++; lifetime.abort(); flight?.abort(); while (stops.length) stops.pop()?.(); try { clearMount(); } finally { try { clearFile(); } finally { input.host.dispose(); installed.clear(); phase = 'closed'; refreshing = false; failure = undefined; publish(); } } };
  const mount = (idKey: string, fn: () => () => void) => (idKey === mounted ? false : (clearMount(), mounted = idKey, unmount = fn(), true));
  function reconcile() {
    if (!current()) { close(); return; }
    if (source || intent.kind === 'catalog') return;
    const snap = input.host.getSnapshot();
    try {
      if (intent.kind === 'work-status') {
        reconcileWorkStatus();
      } else if (intent.kind === 'page') {
        ensure(input.networkReady && input.host.mountPage, 'GUI_PLUGIN_UNAVAILABLE');
        const page = snap.pages?.find(p => p.key === pageKey), plugin = page && snap.plugins.find(p => p.id === page.pluginId && p.status === 'active');
        if (page && plugin) {
          const idKey = JSON.stringify([page.key, plugin.revision]);
          if (mount(idKey, () => { input.host.setPage?.(page.key); return input.host.mountPage!(page.key, input.content); })) { queueMicrotask(() => { if (mounted === idKey) { pageMountReady = true; reconcile(); } }); return; }
          if (!pageMountReady) return;
          pagePresented = true; phase = 'mounted';
        } else { clearMount(); phase = refreshing ? 'loading' : 'error'; }
      } else {
        const ready = JSON.stringify(snap.plugins.map(p => [p.id, p.revision, p.status])); releaseFile ??= input.host.registerFileView(intent.path, intent.directory);
        if (ready !== dispatched) { dispatched = ready; input.host.openLink({ href: intent.path, base: intent.directory, exact: true }); }
        const panel = input.host.filePanel(intent.path, intent.directory), plugin = panel && snap.plugins.find(p => p.id === panel.pluginId);
        if (panel && plugin?.status === 'active') { mount(JSON.stringify([panel.key, plugin.id, plugin.revision, snap.sessionKey]), () => input.host.mountPanel(panel.key, input.content, input.actions)); phase = 'mounted'; }
        else { clearMount(); if (snap.plugins.some(p => p.status === 'failed')) { failure = 'plugin'; phase = 'error'; } else phase = refreshing ? 'loading' : failure ? 'error' : 'unmatched'; }
      }
    } catch { clearMount(); failure = 'mount'; phase = 'error'; }
    publish();
  }
  const initialSession = 'path' in intent && intent.sessionId !== undefined
    ? { id: intent.sessionId, directory: intent.directory }
    : input.initialWorkStatus?.sessionId && input.initialWorkStatus.directory
      ? { id: input.initialWorkStatus.sessionId, directory: input.initialWorkStatus.directory }
      : undefined;
  input.host.setSession(initialSession);
  if (intent.kind === 'work-status') {
    if (input.host.workStatus) stops.push(input.host.workStatus.subscribe(schedule));
  } else if (intent.kind !== 'catalog') {
    stops.push(input.host.subscribe(schedule));
  }
  async function refresh(): Promise<GuiAppCatalog | undefined> {
    if (!current()) { close(); return; }
    flight?.abort(); const controller = new AbortController(), revision = ++attempt; flight = controller;
    const fresh = () => current() && !controller.signal.aborted && revision === attempt;
    refreshing = true; failure = undefined; publish(); let enabledPluginCount = 0;
    try {
      ensure(intent.kind !== 'page' || input.networkReady, 'GUI_PLUGIN_UNAVAILABLE');
      const inventory = readGuiPluginInventory(await input.list(controller.signal, expectedHost)); if (!fresh()) return;
      const workStatusFilter = intent.kind === 'work-status' && intent.pluginIds?.length ? new Set(intent.pluginIds) : null;
      const eligible = inventory.filter(i => i.features.gui && (intent.kind === 'catalog' || i.state.status === 'active') && (!workStatusFilter || workStatusFilter.has(i.id)) && input.enabled(i.id));
      enabledPluginCount = eligible.length;
      if (intent.kind === 'catalog') { if (intent.inventoryOnly) return readGuiAppCatalog({ apps: [], enabledPluginCount }); if (eligible.some(i => i.state.status === 'failed')) failure = 'plugin'; }
      const active = eligible.filter(i => i.state.status === 'active'), wanted = new Set(active.map(i => i.id));
      for (const id of installed) if (!wanted.has(id)) { input.host.uninstall(id); installed.delete(id); }
      let index = 0;
      await Promise.all([0, 1].map(async () => { while (fresh() && index < active.length) { const item = active[index++]; try { const bundle = await input.bundle(item.id, controller.signal, expectedHost); if (!fresh()) return; input.host.install(item.id, bundle); installed.add(item.id); reconcile(); } catch { if (fresh()) { failure = 'bundle'; publish(); } } } }));
    } catch (error) { if (fresh()) failure = error instanceof InvalidInventory ? 'invalid-inventory' : 'inventory'; }
    finally { if (fresh()) { refreshing = false; flight = undefined; if (source) publish(); else reconcile(); } else if (!ended && !input.isCurrent(expectedHost)) close(); }
    if (intent.kind !== 'catalog' || !fresh()) return;
    const snap = input.host.getSnapshot();
    const currentFailure = ((): GuiPluginPreviewState['failure'] => failure)();
    const failedPlugin = currentFailure === 'bundle' || currentFailure === 'plugin' || snap.plugins.some(p => p.status === 'failed');
    ensure(currentFailure !== 'inventory' && currentFailure !== 'invalid-inventory' && snap.pages && (input.desktopCatalog || (!currentFailure && !failedPlugin)), 'GUI_PLUGIN_UNAVAILABLE');
    const apps = snap.pages!.map(({ key, pluginId, title, icon }) => ({ key, pluginId, title, ...(icon === undefined ? {} : { icon }) })), fileExtensions = input.host.fileExtensions?.();
    const providerIcons = await input.host.providerIcons?.();
    if (!fresh()) return;
    return readGuiAppCatalog({ apps, enabledPluginCount, ...(fileExtensions?.length ? { fileExtensions } : {}), ...(providerIcons?.length ? { providerIcons } : {}) });
  }
  publish();
  return {
    refresh, close,
    hasWorkStatus: () => (input.host.workStatus?.getSnapshot().length ?? 0) > 0,
    workStatusPluginIds: () => {
      const seen = new Set<string>();
      for (const entry of input.host.workStatus?.getSnapshot() ?? []) seen.add(entry.pluginId);
      return [...seen];
    },
    commandShortcuts: (): readonly GuiPluginCommandShortcut[] => {
      const raw = input.host.getCommandShortcuts?.() ?? [];
      if (raw.length === 0) return Object.freeze([]);
      const seen = new Set<string>();
      const validPageKeys = new Set((input.host.getSnapshot().pages ?? []).map(p => p.key));
      const rows: GuiPluginCommandShortcut[] = [];
      for (const entry of raw) {
        if (entry.scope !== undefined) continue;
        const defaultCombo = typeof entry.defaultCombo === 'string' ? entry.defaultCombo.trim() : '';
        const pageKey =
          typeof entry.pageKey === 'string' && validPageKeys.has(entry.pageKey) && pagePluginId(entry.pageKey) === entry.pluginId
            ? entry.pageKey
            : undefined;
        if (!pageKey && !defaultCombo) continue;
        if (!safeStr(entry.id, 1024) || seen.has(entry.id) || !safeStr(entry.pluginId, 1024) || !safeStr(entry.commandId, 512)) continue;
        if (defaultCombo.length > 128 || CTRL.test(defaultCombo)) continue;
        const label = safeStr(entry.label, 256) ? entry.label : safeStr(entry.commandId, 256) ? entry.commandId : '';
        if (!label) continue;
        const description = safeStr(entry.description, 512) ? entry.description : undefined;
        const priority = typeof entry.priority === 'number' && Number.isFinite(entry.priority) && entry.priority !== 0 ? entry.priority : undefined;
        seen.add(entry.id);
        rows.push(
          Object.freeze({
            id: entry.id,
            pluginId: entry.pluginId,
            commandId: entry.commandId,
            label,
            defaultCombo,
            ...(description !== undefined ? { description } : {}),
            ...(priority !== undefined ? { priority } : {}),
            ...(pageKey !== undefined ? { pageKey } : {}),
            ...(entry.declarative === true ? { declarative: true } : {}),
          }),
        );
      }
      rows.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
      return Object.freeze(rows.slice(0, 64));
    },
    pluginThemes: (): readonly Theme[] => Object.freeze([...(input.host.appearanceCatalog?.getSnapshot().themes ?? [])]),
    pluginBranding: (): readonly GuiWireBranding[] => {
      const rows = input.host.appearanceCatalog?.getSnapshot().branding ?? [];
      const out: GuiWireBranding[] = [];
      for (const item of rows) {
        if (!item.logo && !item.wordmark) continue;
        out.push(
          Object.freeze({
            key: item.key,
            pluginId: item.pluginId,
            title: item.title,
            ...(item.whenThemeIds?.length ? { whenThemeIds: Object.freeze([...item.whenThemeIds]) } : {}),
            ...(item.logo ? { logo: Object.freeze({ dark: item.logo.dark, light: item.logo.light }) } : {}),
            ...(item.wordmark ? { wordmark: Object.freeze({ dark: item.wordmark.dark, light: item.wordmark.light }) } : {}),
          }),
        );
      }
      return Object.freeze(out);
    },
    chromeDecorations: (): readonly GuiChromeDecoration[] => Object.freeze([...(input.host.chromeDecorations?.getSnapshot() ?? [])]),
    runShortcutCommand: (pluginId: string, commandId: string) =>
      intent.kind === 'page' && pagePresented && current() ? (input.host.runShortcutCommand?.(pluginId, commandId) ?? false) : false,
    selectPage: (key: string) => (intent.kind === 'page' && pagePresented && current() && !!input.networkReady && !!input.host.getSnapshot().pages?.some(p => p.key === key) ? (pageKey = key, schedule(), true) : false),
    setWorkStatusInput(next: GuiWorkStatusWireInput) {
      if (intent.kind !== 'work-status' || !current()) return;
      if (!currentWorkStatus || next.sessionId !== currentWorkStatus.sessionId || next.directory !== currentWorkStatus.directory) return;
      currentWorkStatus = next;
      reconcile();
    },
    source(show: boolean) { if (!('path' in intent) || source === show) return; if (!current()) { close(); return; } source = show; if (show) { clearMount(); clearFile(); phase = 'source'; publish(); } else { dispatched = undefined; reconcile(); } },
  };
}
export async function presentGuiPluginPreview(call: BridgeCall, intent: GuiPluginPreviewIntent, scope: RuntimeScope, isCurrent: (expectedHost: RuntimeScope) => boolean, owner: string, context?: GuiPluginNativeContext, inlineOwner?: string): Promise<GuiPluginPresentationResult> {
  const expectedHost = requireScope(scope, isCurrent); assertOwner(owner);
  const presentation = context === undefined ? undefined : validateGuiPluginNativeContext(context, expectedHost);
  const result = await call('plugins.preview.present', { ...validateGuiPluginPreviewIntent(intent), expectedHost, owner, ...(presentation ? { context: presentation } : {}), ...(inlineOwner ? { inlineOwner } : {}) });
  ensure(isCurrent(expectedHost), 'runtime_host_scope_stale');
  ensure(record(result) && result.closed === true && (!('matched' in result) || typeof result.matched === 'boolean'), 'GUI_PLUGIN_INVALID_OUTPUT');
  return { closed: true, ...('matched' in (result as Record<string, unknown>) ? { matched: (result as { matched: boolean }).matched } : {}) };
}
function createOwnerCloser(call: BridgeCall, expectedHost: RuntimeScope, identify: () => string) {
  const used = new Set<string>(), closing = new Map<string, Promise<void>>();
  return { nextOwner: () => { const o = identify(); assertOwner(o, used); return o; }, close: (owner: string, onDone: () => void): Promise<void> => closing.get(owner) ?? (() => { const f = Promise.resolve().then(() => closeOwnerCall(call, expectedHost, owner)).then(onDone).finally(() => { closing.delete(owner); }); closing.set(owner, f); return f; })() };
}
export function bindGuiPluginPreview(scope: RuntimeScope, call: BridgeCall, identify: () => string, isCurrent: (expectedHost: RuntimeScope) => boolean, context?: GuiPluginNativeContext, inlineOwner?: string) {
  const expectedHost = requireScope(scope), presentation = context === undefined ? undefined : validateGuiPluginNativeContext(context, expectedHost), pending = new Set<string>(), owners = createOwnerCloser(call, expectedHost, identify), closeOne = (o: string) => owners.close(o, () => { pending.delete(o); });
  return { close: async () => { await Promise.all([...pending].map(closeOne)); }, async present(intent: GuiPluginPreviewIntent) { const owner = owners.nextOwner(); pending.add(owner); try { return await presentGuiPluginPreview(call, intent, expectedHost, isCurrent, owner, presentation, inlineOwner); } finally { if (pending.has(owner)) await closeOne(owner).catch(() => {}); } } };
}
export function bindGuiAppsOwner(input: { expectedHost: RuntimeScope; context: GuiPluginNativeContext; directory?: string; call: BridgeCall; identify(): string; isCurrent(expectedHost: RuntimeScope): boolean }): GuiAppsOwner & { listEnabledPlugins(signal: AbortSignal): Promise<number> } {
  const expectedHost = requireScope(input.expectedHost, input.isCurrent), context = validateGuiPluginNativeContext(input.context, expectedHost), workspace = input.directory === undefined ? {} : { directory: input.directory };
  type Ticket = { owner: string; started: boolean; retired: boolean; stop(): void };
  let active: Ticket | undefined; const retiring = new Set<Ticket>(), owners = createOwnerCloser(input.call, expectedHost, input.identify);
  const retire = (t?: Ticket) => { if (!t || t.retired) return; t.retired = true; if (active === t) active = undefined; if (t.started) retiring.add(t); t.stop(); };
  const closeTicket = (t: Ticket) => owners.close(t.owner, () => { t.started = false; retiring.delete(t); }), drain = () => Promise.all([...retiring].map(closeTicket)).then(() => {});
  async function run<T>(intent: GuiAppsIntent, read: (v: unknown) => T, signal?: AbortSignal): Promise<T | undefined> {
    readGuiPluginDocumentIntent(intent); ensure(!signal?.aborted && input.isCurrent(expectedHost), 'runtime_host_scope_stale');
    let stop!: () => void; const stopped = new Promise<void>(r => { stop = r; }), owner = owners.nextOwner(), ticket: Ticket = { owner, started: false, retired: false, stop };
    retire(active); active = ticket; const abort = () => { retire(ticket); if (ticket.started) void closeTicket(ticket).catch(() => {}); };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      await drain(); ensure(!ticket.retired && !signal?.aborted && input.isCurrent(expectedHost), 'runtime_host_scope_stale');
      ticket.started = true; const result = await Promise.race([input.call('plugins.preview.present', { ...intent, expectedHost, owner, context }), stopped]);
      ensure(!ticket.retired && !signal?.aborted && input.isCurrent(expectedHost), 'runtime_host_scope_stale'); return read(result);
    } catch (error) { if (intent.kind === 'page' && ticket.retired) return; throw error; }
    finally { signal?.removeEventListener('abort', abort); retire(ticket); if (ticket.started) await closeTicket(ticket); }
  }
  const catalog = async (inventoryOnly: boolean, signal: AbortSignal) => { const r = await run({ kind: 'catalog', inventoryOnly, ...workspace }, readGuiAppCatalog, signal); ensure(r && (!inventoryOnly || (!r.apps.length && !r.providerIcons && !(r.fileExtensions?.length ?? 0))), 'GUI_PLUGIN_INVALID_OUTPUT'); return r!; };
  return { list: s => catalog(false, s), listEnabledPlugins: async s => (await catalog(true, s)).enabledPluginCount, open: async key => { await run({ kind: 'page', key, ...workspace }, r => { ensure(record(r) && Object.keys(r).length === 1 && r.closed === true, 'GUI_PLUGIN_INVALID_OUTPUT'); }); }, close: async () => { retire(active); await drain(); } };
}
