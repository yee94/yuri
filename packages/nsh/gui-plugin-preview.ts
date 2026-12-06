import { runtimeScopeFrom, type RuntimeScope } from './runtime-scope';
import { validateGuiPluginNativeContext, type GuiPluginNativeContext } from './gui-plugin-native-context';

export type GuiPluginPreviewIntent = { kind?: 'file'; sessionId?: string; directory: string; path: string };
type GuiAppsIntent = { kind: 'catalog'; inventoryOnly: boolean; directory?: string } | { kind: 'page'; key: string; directory?: string };
export type GuiPluginDocumentIntent = GuiPluginPreviewIntent | GuiAppsIntent;
export type GuiApp = { key: string; pluginId: string; title: string; icon?: string };
type GuiAppCatalog = { apps: readonly GuiApp[]; enabledPluginCount: number; fileExtensions?: readonly string[] };
export type GuiAppsOwner = {
  list(signal: AbortSignal): Promise<GuiAppCatalog>;
  open(key: string): Promise<void>;
  close(): Promise<void>;
};
export type GuiPluginPresentationResult = { closed: true; matched?: boolean };
export type GuiPluginPreviewState = Readonly<{
  phase: 'loading' | 'mounted' | 'source' | 'unmatched' | 'error' | 'closed';
  refreshing: boolean;
  failure?: 'inventory' | 'invalid-inventory' | 'bundle' | 'plugin' | 'mount';
}>;
export type GuiPluginPreviewJson = string | number | boolean | null | GuiPluginPreviewJson[] | { [key: string]: GuiPluginPreviewJson };
export type GuiPluginPreviewBundle = { code: string; revision: string; options: Record<string, GuiPluginPreviewJson> };
export type GuiPluginPreviewHost = {
  setSession(session: { id: string; directory: string } | undefined): void;
  setAppearance(input: { locale: string; mode: 'light' | 'dark'; narrow: boolean }): void;
  subscribe(listener: () => void): () => void;
  getSnapshot(): { plugins: readonly { id: string; revision: string; status: 'active' | 'failed' }[]; sessionKey?: string; pages?: readonly GuiApp[] };
  install(id: string, bundle: GuiPluginPreviewBundle): void;
  uninstall(id: string): void;
  registerFileView(path: string, base?: string): () => void;
  openLink(link: { href: string; base?: string; exact?: boolean }): boolean;
  filePanel(path: string, base?: string): { key: string; pluginId: string } | undefined;
  mountPanel(key: string, element: HTMLElement, actions?: HTMLElement): () => void;
  setPage?(key: string): void;
  mountPage?(key: string, element: HTMLElement): () => void;
  fileExtensions?(): readonly string[];
  dispose(): void;
};
type InventoryEntry = { id: string; features: { gui: boolean }; state: { status: string } };
class InvalidInventory extends Error {}
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** The upstream SDK permits id?: string. A GUI owner cannot safely adopt that
 * row: rejecting the whole authority preserves prior instances on malformed data. */
export function readGuiPluginInventory(value: unknown): InventoryEntry[] {
  if (!Array.isArray(value)) throw new InvalidInventory('GUI_PLUGIN_INVALID_INVENTORY');
  const ids = new Set<string>();
  return value.map((item: unknown) => {
    if (!record(item) || typeof item.id !== 'string' || !item.id || item.id.length > 1024 || /[\u0000-\u001f\u007f]/.test(item.id)
      || ids.has(item.id) || !record(item.features) || (item.features.gui !== undefined && typeof item.features.gui !== 'boolean') || !record(item.state)
      || typeof item.state.status !== 'string' || !['active', 'failed'].includes(item.state.status)) throw new InvalidInventory('GUI_PLUGIN_INVALID_INVENTORY');
    ids.add(item.id);
    return { id: item.id, features: { gui: item.features.gui === true }, state: { status: item.state.status } };
  });
}

const validPath = (input: unknown): input is string => typeof input === 'string' && input.length > 0 && input.length <= 8192
  && !/[\u0000-\u001f\u007f]/.test(input)
  && (!/^[a-z][a-z\d+.-]*:/i.test(input) || /^file:/i.test(input) || /^[a-z]:[\\/]/i.test(input));

function pagePluginId(key: unknown): string | undefined {
  if (typeof key !== 'string' || key.length > 8192) return;
  let identity: unknown;
  try { identity = JSON.parse(key); } catch { return; }
  if (Array.isArray(identity) && identity.length === 2 && typeof identity[0] === 'string' && identity[0].length > 0 && identity[0].length <= 1024
    && !/[\u0000-\u001f\u007f]/.test(identity[0]) && typeof identity[1] === 'string' && identity[1].trim() && identity[1].length <= 128
    && JSON.stringify(identity) === key) return identity[0];
}

const fileExtensionPattern = /^[a-z0-9][a-z0-9_+-]{0,63}(?:\.[a-z0-9][a-z0-9_+-]{0,63})*$/;

export function readGuiAppCatalog(value: unknown): GuiAppCatalog {
  if (!record(value) || !Object.hasOwn(value, 'apps') || !Object.hasOwn(value, 'enabledPluginCount')
    || Object.keys(value).some(key => !['apps', 'enabledPluginCount', 'fileExtensions'].includes(key))
    || !Array.isArray(value.apps)
    || typeof value.enabledPluginCount !== 'number' || !Number.isSafeInteger(value.enabledPluginCount) || value.enabledPluginCount < 0) throw new Error('GUI_PLUGIN_INVALID_OUTPUT');
  const seen = new Set<string>(), plugins = new Set<string>();
  const apps = value.apps.map((app: unknown) => {
    if (!record(app) || !['key', 'pluginId', 'title'].every(key => Object.hasOwn(app, key)) || Object.keys(app).some(key => !['key', 'pluginId', 'title', 'icon'].includes(key))
      || typeof app.key !== 'string' || typeof app.pluginId !== 'string' || pagePluginId(app.key) !== app.pluginId || seen.has(app.key)
      || typeof app.title !== 'string' || Object.hasOwn(app, 'icon') && typeof app.icon !== 'string') throw new Error('GUI_PLUGIN_INVALID_OUTPUT');
    seen.add(app.key); plugins.add(app.pluginId);
    return Object.freeze({ key: app.key, pluginId: app.pluginId, title: app.title, ...(typeof app.icon === 'string' ? { icon: app.icon } : {}) });
  });
  if (plugins.size > value.enabledPluginCount) throw new Error('GUI_PLUGIN_INVALID_OUTPUT');
  let fileExtensions: readonly string[] | undefined;
  if (Object.hasOwn(value, 'fileExtensions')) {
    if (!Array.isArray(value.fileExtensions) || value.fileExtensions.length > 512) throw new Error('GUI_PLUGIN_INVALID_OUTPUT');
    const seenExt = new Set<string>();
    const list = value.fileExtensions.map((item: unknown) => {
      if (typeof item !== 'string' || item.length > 128 || !fileExtensionPattern.test(item) || seenExt.has(item)) throw new Error('GUI_PLUGIN_INVALID_OUTPUT');
      seenExt.add(item);
      return item;
    });
    if (list.length > 0 && value.enabledPluginCount === 0) throw new Error('GUI_PLUGIN_INVALID_OUTPUT');
    fileExtensions = Object.freeze(list);
  }
  return Object.freeze({ apps: Object.freeze(apps), enabledPluginCount: value.enabledPluginCount, ...(fileExtensions ? { fileExtensions } : {}) });
}

/** No suffix table: only the current Host's real LinkHandler/Panel registry decides. */
export function validateGuiPluginPreviewIntent(value: GuiPluginPreviewIntent): GuiPluginPreviewIntent {
  if (!value || !validPath(value.directory) || !validPath(value.path) || value.sessionId !== undefined && (typeof value.sessionId !== 'string'
    || !value.sessionId || value.sessionId.length > 1024 || /[\u0000-\u001f\u007f]/.test(value.sessionId))) throw new Error('GUI_PLUGIN_INVALID_INPUT');
  return { ...(value.kind === 'file' ? { kind: 'file' } : {}), ...(value.sessionId === undefined ? {} : { sessionId: value.sessionId }), directory: value.directory, path: value.path };
}

export function readGuiPluginDocumentIntent(value: unknown): GuiPluginDocumentIntent {
  if (!record(value)) throw new Error('GUI_PLUGIN_INVALID_INPUT');
  const fields = (allowed: string[]) => Object.keys(value).every(key => allowed.includes(key));
  if (value.kind === 'catalog' || value.kind === 'page') {
    const directory = value.directory;
    if (Object.hasOwn(value, 'directory') && (!validPath(directory) || new TextEncoder().encode(directory).length > 8192)) throw new Error('GUI_PLUGIN_INVALID_INPUT');
    const workspace = typeof directory === 'string' ? { directory } : {};
    if (value.kind === 'catalog' && fields(['kind', 'inventoryOnly', 'directory']) && typeof value.inventoryOnly === 'boolean') {
      return { kind: value.kind, inventoryOnly: value.inventoryOnly, ...workspace };
    }
    if (value.kind === 'page' && fields(['kind', 'key', 'directory']) && typeof value.key === 'string' && pagePluginId(value.key)) {
      return { kind: value.kind, key: value.key, ...workspace };
    }
  } else if ((!Object.hasOwn(value, 'kind') || value.kind === 'file') && fields(['kind', 'sessionId', 'directory', 'path'])
    && typeof value.directory === 'string' && typeof value.path === 'string' && (!Object.hasOwn(value, 'sessionId') || typeof value.sessionId === 'string')) {
    return validateGuiPluginPreviewIntent({ ...(value.kind === 'file' ? { kind: 'file' } : {}),
      ...(typeof value.sessionId === 'string' ? { sessionId: value.sessionId } : {}), directory: value.directory, path: value.path });
  }
  throw new Error('GUI_PLUGIN_INVALID_INPUT');
}

/** Mount-only orchestration. The injected host is the existing SDK/Solid host,
 * never a replacement registry, file model, parser, or plugin context. */
export function createGuiPluginPreview(input: {
  host: GuiPluginPreviewHost;
  scope: RuntimeScope;
  intent: GuiPluginDocumentIntent;
  networkReady?: boolean;
  content: HTMLElement;
  actions: HTMLElement;
  list(signal: AbortSignal, expectedHost: RuntimeScope): Promise<unknown>;
  bundle(id: string, signal: AbortSignal, expectedHost: RuntimeScope): Promise<GuiPluginPreviewBundle>;
  enabled(id: string): boolean;
  isCurrent(expectedHost: RuntimeScope): boolean;
  changed(state: GuiPluginPreviewState): void;
}) {
  const intent = readGuiPluginDocumentIntent(input.intent);
  const captured = runtimeScopeFrom(input.scope);
  if (!captured) throw new Error('scope_required');
  const expectedHost: RuntimeScope = captured;
  if (!input.isCurrent(expectedHost)) throw new Error('runtime_host_scope_stale');
  const lifetime = new AbortController();
  let attempt = 0, ended = false, source = false, refreshing = false, scheduled = false;
  let failure: GuiPluginPreviewState['failure'];
  let phase: GuiPluginPreviewState['phase'] = 'loading';
  let flight: AbortController | undefined;
  let releaseFile: (() => void) | undefined;
  let unmount: (() => void) | undefined;
  let mounted: string | undefined;
  let pageMountReady = false;
  let pageKey = intent.kind === 'page' ? intent.key : undefined;
  let pagePresented = false;
  let dispatched: string | undefined;
  let stopObserve = () => {};
  const installed = new Set<string>();
  const publish = () => input.changed(Object.freeze({ phase, refreshing, ...(failure ? { failure } : {}) }));
  const clearMount = () => {
    const stop = unmount; unmount = undefined; mounted = undefined; pageMountReady = false;
    try { stop?.(); } finally { input.content.replaceChildren(); input.actions.replaceChildren(); }
  };
  const clearFile = () => { const stop = releaseFile; releaseFile = undefined; stop?.(); };
  const current = () => !ended && !lifetime.signal.aborted && input.isCurrent(expectedHost);
  function close() {
    if (ended) return;
    ended = true; attempt++; lifetime.abort(); flight?.abort(); stopObserve();
    try { clearMount(); } finally {
      try { clearFile(); } finally { input.host.dispose(); installed.clear(); phase = 'closed'; refreshing = false; failure = undefined; publish(); }
    }
  }
  const reconcile = () => {
    if (!current()) { close(); return; }
    if (source) return;
    const snapshot = input.host.getSnapshot();
    if (intent.kind === 'catalog') return;
    if (intent.kind === 'page') {
      try {
        const page = snapshot.pages?.find(item => item.key === pageKey);
        const plugin = page && snapshot.plugins.find(item => item.id === page.pluginId && item.status === 'active');
        if (!input.networkReady || !input.host.mountPage) throw new Error('GUI_PLUGIN_UNAVAILABLE');
        if (page && plugin) {
          const identity = JSON.stringify([page.key, plugin.revision]);
          if (identity !== mounted) {
            clearMount(); mounted = identity;
            input.host.setPage?.(page.key);
            unmount = input.host.mountPage(page.key, input.content);
            queueMicrotask(() => {
              if (mounted === identity) { pageMountReady = true; reconcile(); }
            });
            return;
          }
          if (!pageMountReady) return;
          pagePresented = true;
          phase = 'mounted';
        } else {
          clearMount();
          phase = refreshing ? 'loading' : 'error';
        }
      } catch { clearMount(); failure = 'mount'; phase = 'error'; }
      publish();
      return;
    }
    const ready = JSON.stringify(snapshot.plugins.map(plugin => [plugin.id, plugin.revision, plugin.status]));
    try {
      releaseFile ??= input.host.registerFileView(intent.path, intent.directory);
      if (ready !== dispatched) {
        dispatched = ready;
        input.host.openLink({ href: intent.path, base: intent.directory, exact: true });
      }
      const panel = input.host.filePanel(intent.path, intent.directory);
      const plugin = panel && snapshot.plugins.find(item => item.id === panel.pluginId);
      if (panel && plugin?.status === 'active') {
        const identity = JSON.stringify([panel.key, plugin.id, plugin.revision, snapshot.sessionKey]);
        if (identity !== mounted) {
          clearMount(); mounted = identity;
          unmount = input.host.mountPanel(panel.key, input.content, input.actions);
        }
        phase = 'mounted';
      } else {
        clearMount();
        if (snapshot.plugins.some(item => item.status === 'failed')) { failure = 'plugin'; phase = 'error'; }
        else phase = refreshing ? 'loading' : failure ? 'error' : 'unmatched';
      }
    } catch { clearMount(); failure = 'mount'; phase = 'error'; }
    publish();
  };
  const schedule = () => {
    if (scheduled || ended) return;
    scheduled = true;
    queueMicrotask(() => { scheduled = false; if (!ended) reconcile(); });
  };
  input.host.setSession(!('path' in intent) || intent.sessionId === undefined ? undefined : { id: intent.sessionId, directory: intent.directory });
  if (intent.kind !== 'catalog') stopObserve = input.host.subscribe(schedule);
  async function refresh(): Promise<GuiAppCatalog | undefined> {
    if (!current()) { close(); return; }
    flight?.abort();
    const controller = new AbortController(); flight = controller;
    const revision = ++attempt;
    const fresh = () => current() && !controller.signal.aborted && revision === attempt;
    refreshing = true; failure = undefined; publish();
    let enabledPluginCount = 0;
    try {
      if (intent.kind === 'page' && !input.networkReady) throw new Error('GUI_PLUGIN_UNAVAILABLE');
      // Never interpret a failed inventory as successful empty/uninstall.
      const inventory = readGuiPluginInventory(await input.list(controller.signal, expectedHost));
      if (!fresh()) return;
      const eligible = inventory.filter(item => item.features.gui && (intent.kind === 'catalog' || item.state.status === 'active') && input.enabled(item.id));
      if (intent.kind === 'catalog') {
        enabledPluginCount = eligible.length;
        if (intent.inventoryOnly) return readGuiAppCatalog({ apps: [], enabledPluginCount });
        if (eligible.some(item => item.state.status === 'failed')) failure = 'plugin';
      }
      const active = eligible.filter(item => item.state.status === 'active');
      const wanted = new Set(active.map(item => item.id));
      for (const id of installed) if (!wanted.has(id)) { input.host.uninstall(id); installed.delete(id); }
      // Match the existing host's two-lane download budget; successful plugins apply independently.
      let index = 0;
      await Promise.all([0, 1].map(async () => {
        while (fresh() && index < active.length) {
          const item = active[index++];
          try {
            const bundle = await input.bundle(item.id, controller.signal, expectedHost);
            if (!fresh()) return;
            input.host.install(item.id, bundle); installed.add(item.id); reconcile();
          } catch { if (fresh()) { failure = 'bundle'; publish(); } }
        }
      }));
    } catch (error) { if (fresh()) failure = error instanceof InvalidInventory ? 'invalid-inventory' : 'inventory'; }
    finally {
      if (fresh()) { refreshing = false; flight = undefined; if (source) publish(); else reconcile(); }
      else if (!ended && !input.isCurrent(expectedHost)) close();
    }
    if (intent.kind !== 'catalog' || !fresh()) return;
    const snapshot = input.host.getSnapshot();
    if (failure || snapshot.plugins.some(plugin => plugin.status === 'failed') || !snapshot.pages) throw new Error('GUI_PLUGIN_UNAVAILABLE');
    const apps = snapshot.pages.map(({ key, pluginId, title, icon }) => ({ key, pluginId, title, ...(icon === undefined ? {} : { icon }) }));
    const fileExtensions = input.host.fileExtensions?.();
    return readGuiAppCatalog({ apps, enabledPluginCount, ...(fileExtensions && fileExtensions.length > 0 ? { fileExtensions } : {}) });
  }
  publish();
  return {
    refresh,
    selectPage(key: string) {
      if (intent.kind !== 'page' || !pagePresented || !current() || !input.networkReady || !input.host.getSnapshot().pages?.some(page => page.key === key)) return false;
      pageKey = key; schedule(); return true;
    },
    source(show: boolean) {
      if (!('path' in intent)) return;
      if (!current()) { close(); return; }
      if (source === show) return;
      source = show;
      if (show) { clearMount(); clearFile(); phase = 'source'; publish(); }
      else { dispatched = undefined; reconcile(); }
    },
    /** Called by the native owner on background, Host change and teardown. */
    close,
  };
}

export async function presentGuiPluginPreview(
  call: (name: string, input: Record<string, unknown>) => Promise<unknown>,
  intent: GuiPluginPreviewIntent,
  scope: RuntimeScope,
  isCurrent: (expectedHost: RuntimeScope) => boolean,
  owner: string,
  context?: GuiPluginNativeContext,
  inlineOwner?: string,
): Promise<GuiPluginPresentationResult> {
  const expectedHost = runtimeScopeFrom(scope);
  if (!expectedHost) throw new Error('scope_required');
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(owner)) throw new Error('GUI_PLUGIN_INVALID_OWNER');
  if (!isCurrent(expectedHost)) throw new Error('runtime_host_scope_stale');
  const presentation = context === undefined ? undefined : validateGuiPluginNativeContext(context, expectedHost);
  const result = await call('plugins.preview.present', { ...validateGuiPluginPreviewIntent(intent), expectedHost, owner,
    ...(presentation ? { context: presentation } : {}), ...(inlineOwner ? { inlineOwner } : {}) });
  if (!isCurrent(expectedHost)) throw new Error('runtime_host_scope_stale');
  if (!result || typeof result !== 'object' || !('closed' in result) || result.closed !== true) throw new Error('GUI_PLUGIN_INVALID_OUTPUT');
  if ('matched' in result && typeof result.matched !== 'boolean') throw new Error('GUI_PLUGIN_INVALID_OUTPUT');
  return { closed: true, ...('matched' in result ? { matched: result.matched as boolean } : {}) };
}

/** Parent captures the scope once; every open and cleanup has a unique owner.
 * Exact closes are also sent for timeout/rejection and close-before-admission. */
export function bindGuiPluginPreview(
  scope: RuntimeScope,
  call: (name: string, input: Record<string, unknown>) => Promise<unknown>,
  identify: () => string,
  isCurrent: (expectedHost: RuntimeScope) => boolean,
  context?: GuiPluginNativeContext,
  inlineOwner?: string,
) {
  const expectedHost = runtimeScopeFrom(scope);
  if (!expectedHost) throw new Error('scope_required');
  const presentation = context === undefined ? undefined : validateGuiPluginNativeContext(context, expectedHost);
  const pending = new Set<string>(), used = new Set<string>();
  const closing = new Map<string, Promise<void>>();
  const closeOwner = (owner: string): Promise<void> => {
    const existing = closing.get(owner);
    if (existing) return existing;
    const flight = Promise.resolve().then(async () => {
      try {
        const result = await call('plugins.preview.close', { expectedHost, owner });
        if (result !== true) throw new Error('GUI_PLUGIN_INVALID_OUTPUT');
        pending.delete(owner);
      } finally { closing.delete(owner); }
    });
    closing.set(owner, flight); return flight;
  };
  return {
    async close() { await Promise.all([...pending].map(closeOwner)); },
    async present(intent: GuiPluginPreviewIntent) {
      const owner = identify();
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(owner) || used.has(owner)) throw new Error('GUI_PLUGIN_INVALID_OWNER');
      used.add(owner); pending.add(owner);
      try { return await presentGuiPluginPreview(call, intent, expectedHost, isCurrent, owner, presentation, inlineOwner); }
      finally { if (pending.has(owner)) await closeOwner(owner).catch(() => {}); }
    },
  };
}

export function bindGuiAppsOwner(input: {
  expectedHost: RuntimeScope;
  context: GuiPluginNativeContext;
  directory?: string;
  call(name: string, input: Record<string, unknown>): Promise<unknown>;
  identify(): string;
  isCurrent(expectedHost: RuntimeScope): boolean;
}): GuiAppsOwner & { listEnabledPlugins(signal: AbortSignal): Promise<number> } {
  const captured = runtimeScopeFrom(input.expectedHost);
  if (!captured || !input.isCurrent(captured)) throw new Error('runtime_host_scope_stale');
  const expectedHost: RuntimeScope = captured;
  const context = validateGuiPluginNativeContext(input.context, expectedHost);
  const workspace = input.directory === undefined ? {} : { directory: input.directory };
  type Ticket = { owner: string; started: boolean; retired: boolean; stop(): void; closing?: Promise<void> };
  let active: Ticket | undefined;
  const retiring = new Set<Ticket>(), used = new Set<string>();
  function retire(ticket: Ticket | undefined) {
    if (!ticket || ticket.retired) return;
    ticket.retired = true;
    if (active === ticket) active = undefined;
    if (ticket.started) retiring.add(ticket);
    ticket.stop();
  }
  function closeTicket(ticket: Ticket) {
    ticket.closing ??= Promise.resolve().then(async () => {
      if (await input.call('plugins.preview.close', { expectedHost, owner: ticket.owner }) !== true) throw new Error('GUI_PLUGIN_INVALID_OUTPUT');
      ticket.started = false; retiring.delete(ticket);
    }).finally(() => { ticket.closing = undefined; });
    return ticket.closing;
  }
  async function drain() { await Promise.all([...retiring].map(closeTicket)); }
  async function run<T>(intent: GuiAppsIntent, read: (value: unknown) => T, signal?: AbortSignal): Promise<T | undefined> {
    if (signal?.aborted || !input.isCurrent(expectedHost)) throw new Error('runtime_host_scope_stale');
    const owner = input.identify();
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(owner) || used.has(owner)) throw new Error('GUI_PLUGIN_INVALID_OWNER');
    used.add(owner);
    let stop!: () => void;
    const stopped = new Promise<void>(resolve => { stop = resolve; });
    const ticket: Ticket = { owner, started: false, retired: false, stop };
    retire(active);
    active = ticket;
    const abort = () => { retire(ticket); if (ticket.started) void closeTicket(ticket).catch(() => {}); };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      await drain();
      if (ticket.retired || signal?.aborted || !input.isCurrent(expectedHost)) throw new Error('runtime_host_scope_stale');
      ticket.started = true;
      const result = await Promise.race([input.call('plugins.preview.present', { ...intent, expectedHost, owner, context }), stopped]);
      if (ticket.retired || signal?.aborted || !input.isCurrent(expectedHost)) throw new Error('runtime_host_scope_stale');
      return read(result);
    } catch (error) {
      if (intent.kind === 'page' && ticket.retired) return;
      throw error;
    } finally {
      signal?.removeEventListener('abort', abort);
      retire(ticket);
      if (ticket.started) await closeTicket(ticket);
    }
  }
  const catalog = async (inventoryOnly: boolean, signal: AbortSignal) => {
    const intent: GuiAppsIntent = { kind: 'catalog', inventoryOnly, ...workspace };
    readGuiPluginDocumentIntent(intent);
    const result = await run(intent, readGuiAppCatalog, signal);
    if (!result || inventoryOnly && (result.apps.length || (result.fileExtensions?.length ?? 0) > 0)) throw new Error('GUI_PLUGIN_INVALID_OUTPUT');
    return result;
  };
  return {
    list: signal => catalog(false, signal),
    async listEnabledPlugins(signal) { return (await catalog(true, signal)).enabledPluginCount; },
    async open(key) {
      const intent: GuiAppsIntent = { kind: 'page', key, ...workspace };
      readGuiPluginDocumentIntent(intent);
      await run(intent, result => {
        if (!record(result) || Object.keys(result).length !== 1 || !Object.hasOwn(result, 'closed') || result.closed !== true) throw new Error('GUI_PLUGIN_INVALID_OUTPUT');
      });
    },
    async close() { retire(active); await drain(); },
  };
}
