import {
  Clipboard,
  cleanup,
  colorScheme,
  computed,
  effect,
  host,
  Image,
  openUrl,
  Text,
  untracked,
  View,
  WebView,
  type WebViewRef,
} from 'nsh';
import { Button, Menu, MenuItem } from 'nsh/base';
import { CSSVariableGenerator } from '../ui/src/lib/theme/cssGenerator';
import { getDefaultTheme } from '../ui/src/lib/theme/themes';
import { nativeAppearance } from './appearance';
import { nativeFullThemeCSS } from './appearance-core';
import {
  GUI_NATIVE_LABEL_KEYS,
  guiNativeLocale,
} from './gui-plugin-native-context';
import {
  readGuiPluginInventory,
  type GuiPluginCommandShortcut,
  type GuiPreviewActionWire,
  type GuiWorkStatusWireInput,
} from './gui-plugin-preview';
import { notifyGuiPluginsChanged, observeGuiPluginLiveRefresh } from './gui-live-refresh';
import { primeGuiFileWhitelist, retainRemoteGuiExtensions, setGuiFileWhitelist, setRemoteGuiExtensions } from './gui-file-hints';
import { setProviderIcons } from './provider-icon-catalog';
import { setChromeDecorationsCatalog } from './chrome-decorations-catalog';
import { remoteGuiFileRequest, type GuiPluginWireRequest } from './gui-plugin-transport';
import { Icon } from './Icon';
import { effectiveLocale, t } from './i18n';
import { record } from './model';
import { native, type RemoteRuntimeTarget } from './runtime';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import { app } from './state';
import { createActive, createScopeLane, createStore, createTimeout } from './kit';
import { DESKTOP_BTN_TRANSITION, DesktopSpinner } from './desktop-motion';
import { runWithHostRuntime, useHostRuntime } from './desktop-host-pool';
import { DesktopFilePreviewError, DesktopGuiPreviewLoading } from './desktop-illustrations';
import { classifyDesktopFilePreviewKind } from './desktop-file-preview';
import {
  createDesktopGuiSwrCache,
  createDesktopGuiWireCache,
  createDesktopGuiWorkStatusHeightCache,
  decodeUtf8Base64,
} from './desktop-gui-cache';
import {
  createDesktopGuiPluginBridgeHandler,
  desktopCurrentDirectory,
  desktopDismissToast,
  desktopOpenContextTab,
  desktopOpenMainTab,
  desktopOpenPluginPage,
  desktopOpenSession,
  desktopShowToast,
  desktopState,
  resolveDesktopPluginIcon,
  runWithDesktopWindowState,
  useDesktopWindowState,
  type DesktopGuiPluginBridgeIntent,
  type DesktopGuiPluginPhase,
  type DesktopGuiWireResponse,
  useDesktopWindowActions,
} from './desktop-state';
import {
  DESKTOP_GLASS_POPOVER_FADE_STYLE,
  DESKTOP_GLASS_POPOVER_TRANSITION,
  DESKTOP_GEOMETRY,
  desktopGlassActiveFill,
  desktopGlassHoverFill,
  desktopGlassPopoverStyle,
  desktopGlassToolbarCapsuleStyle,
  desktopPalette,
} from './desktop-theme';
import { desktopLeftControlsClearance, titleBarRightInset } from './desktop-titlebar';

export {
  createDesktopGuiPluginBridgeHandler,
  resolveDesktopPluginIcon,
  type DesktopGuiPluginBridgeIntent,
  type DesktopGuiPluginPhase,
  type DesktopGuiWireResponse,
};

export type DesktopGuiPluginSurfaceIntent =
  | { kind: 'page'; pageKey: string; directory?: string }
  | { kind: 'work-status'; directory: string; pluginIds?: readonly string[] }
  | {
      kind?: 'file';
      path: string;
      directory?: string;
      sessionId?: string;
      name?: string;
      mime?: string;
    };

export type DesktopGuiServerInfo = Readonly<{
  ready: boolean;
  origin?: string;
  entryUrl?: string;
  port?: number;
  reason?: string;
}>;

const cssGenerator = new CSSVariableGenerator();

function currentLocaleTag(): string {
  try {
    return guiNativeLocale(effectiveLocale());
  } catch {
    return 'en';
  }
}

function desktopGuiScrollbarCSS(mode: 'light' | 'dark'): string {
  const thumb = mode === 'dark' ? 'rgba(255, 255, 255, 0.16)' : 'rgba(0, 0, 0, 0.22)';
  const thumbHover = mode === 'dark' ? 'rgba(255, 255, 255, 0.32)' : 'rgba(0, 0, 0, 0.38)';
  return [
    `:root { color-scheme: ${mode}; --yuri-scrollbar-thumb: ${thumb}; --yuri-scrollbar-thumb-hover: ${thumbHover}; }`,
    'html::-webkit-scrollbar, body::-webkit-scrollbar, *::-webkit-scrollbar { width: 8px !important; height: 8px !important; background: transparent !important; -webkit-appearance: none; }',
    'html::-webkit-scrollbar-track, body::-webkit-scrollbar-track, *::-webkit-scrollbar-track, *::-webkit-scrollbar-track-piece, *::-webkit-scrollbar-corner { background: transparent !important; border: 0 !important; box-shadow: none !important; }',
    'html::-webkit-scrollbar-thumb, body::-webkit-scrollbar-thumb, *::-webkit-scrollbar-thumb { background: var(--yuri-scrollbar-thumb) !important; border-radius: 999px !important; border: 2px solid transparent !important; background-clip: padding-box !important; min-height: 28px; min-width: 28px; }',
    'html::-webkit-scrollbar-thumb:hover, body::-webkit-scrollbar-thumb:hover, *::-webkit-scrollbar-thumb:hover { background: var(--yuri-scrollbar-thumb-hover) !important; background-clip: padding-box !important; }',
    'html::-webkit-scrollbar-button, body::-webkit-scrollbar-button, *::-webkit-scrollbar-button { display: none !important; width: 0 !important; height: 0 !important; }',
    '.scrollbar-none::-webkit-scrollbar { display: none !important; width: 0 !important; height: 0 !important; }',
  ].join('\n');
}

export function buildDesktopGuiThemeCSS(mode: 'light' | 'dark'): string {
  const scrollbarCSS = desktopGuiScrollbarCSS(mode);
  const appearance = nativeAppearance.current();
  if (appearance) {
    try {
      const css = nativeFullThemeCSS(appearance, mode, theme =>
        cssGenerator.generate(theme, { applyBaseTextFloor: false }),
      );
      if (css.trim()) return `${css}\n${scrollbarCSS}`;
    } catch {
      // Fall through to default theme generator when Host appearance lacks webTheme.
    }
  }
  const fallbackTheme = getDefaultTheme(mode === 'dark');
  const vars = cssGenerator.generate(fallbackTheme, { applyBaseTextFloor: false });
  const uiStack =
    'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  const monoStack =
    '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
  return `:root {\n${vars}\n--font-sans: ${uiStack};\n--font-heading: ${uiStack};\n--font-family-sans: ${uiStack};\n--font-mono: ${monoStack};\n--font-family-mono: ${monoStack};\n--ui-regular-font-weight: 400;\n}\nbody { font-family: var(--font-sans); }\n${scrollbarCSS}`;
}

function desktopGuiThemeContext(localeOverride?: string): {
  locale: string;
  mode: 'light' | 'dark';
  themeCSS: string;
} {
  const mode: 'light' | 'dark' = (nativeAppearance.desktop?.()?.scheme() ?? colorScheme()) === 'dark' ? 'dark' : 'light';
  return {
    locale: localeOverride ?? currentLocaleTag(),
    mode,
    themeCSS: buildDesktopGuiThemeCSS(mode),
  };
}

const OVERLAY_FILL_STYLE = {
  position: 'absolute',
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
  alignItems: 'center',
  justifyContent: 'center',
} as const;

function forwardBridgeMessage(
  handler: ReturnType<typeof createDesktopGuiPluginBridgeHandler> | undefined,
  data: string,
  isAlive: () => boolean,
  getWebView: () => WebViewRef | undefined,
) {
  if (!handler || !isAlive()) return;
  const view = getWebView();
  void handler.handleEnvelope(data).then(reply => {
    if (!isAlive() || !reply || !view || view !== getWebView()) return;
    view.postMessage(reply);
  });
}

function desktopGuiLabels() {
  return {
    loading: t(GUI_NATIVE_LABEL_KEYS.loading),
    failed: t(GUI_NATIVE_LABEL_KEYS.failed),
    retry: t(GUI_NATIVE_LABEL_KEYS.retry),
    source: t(GUI_NATIVE_LABEL_KEYS.source),
    preview: t(GUI_NATIVE_LABEL_KEYS.preview),
  };
}

function unwrapGuiEnvelope(value: unknown): unknown {
  const obj = record(value);
  return Object.hasOwn(obj, 'location') && Object.hasOwn(obj, 'data') ? obj.data : value;
}

let surfaceCounter = 0;

const [guiServer, setGuiServer] = createStore<{
  serverInfo: DesktopGuiServerInfo | null;
}>({
  serverInfo: null,
});

export const desktopGuiPluginPages = desktopState.guiPluginPages;
export const desktopGuiPluginShortcuts = desktopState.guiPluginShortcuts;
export const desktopGuiPluginsEnabledCount = desktopState.guiPluginsEnabledCount;
export const desktopGuiPluginsLoading = desktopState.guiPluginsLoading;
export const desktopGuiPluginsAvailable = () => desktopGuiPluginsEnabledCount() > 0 && guiServer.serverInfo()?.ready === true;

type MountedPageCommandDispatcher = (pluginId: string, commandId: string) => boolean;
const mountedPageCommandDispatchers = new Map<string, MountedPageCommandDispatcher>();

function mountedPageDispatcherKey(windowId: string, pageKey: string): string {
  return JSON.stringify([windowId, pageKey]);
}

function registerMountedPageCommandDispatcher(
  windowId: string,
  pageKey: string,
  dispatch: MountedPageCommandDispatcher,
): () => void {
  const key = mountedPageDispatcherKey(windowId, pageKey);
  mountedPageCommandDispatchers.set(key, dispatch);
  return () => {
    if (mountedPageCommandDispatchers.get(key) === dispatch) {
      mountedPageCommandDispatchers.delete(key);
    }
  };
}

/**
 * Executes a global GUI plugin shortcut natively in NSH without spawning any hidden WebView.
 * - Page-targeted shortcuts navigate immediately via `desktopOpenPluginPage` (and declarative
 *   shortcuts toggle back to the chat workspace when already viewing that page).
 * - Legacy commands targeting an already-mounted foreground plugin page forward the command
 *   directly to that live page surface.
 */
export function executeDesktopGuiPluginShortcut(
  shortcut: GuiPluginCommandShortcut,
  windowId?: string,
): boolean {
  const pages = untracked(desktopGuiPluginPages);
  const activeTab = untracked(desktopState.activeMainTab);
  const activePageKey = untracked(desktopState.activePluginPageKey);
  const resolvedWindowId = windowId ?? useDesktopWindowState().windowId;

  if (shortcut.pageKey && pages.some(page => page.key === shortcut.pageKey)) {
    const viewingTarget = activeTab === 'plugin' && activePageKey === shortcut.pageKey;
    if (!viewingTarget) {
      desktopOpenPluginPage(shortcut.pageKey);
      return true;
    }
    if (shortcut.declarative === true) {
      desktopOpenMainTab('chat');
      return true;
    }
    const dispatch = mountedPageCommandDispatchers.get(
      mountedPageDispatcherKey(resolvedWindowId, shortcut.pageKey),
    );
    return dispatch ? dispatch(shortcut.pluginId, shortcut.commandId) : false;
  }

  if (activeTab === 'plugin' && activePageKey) {
    const activePage = pages.find(page => page.key === activePageKey);
    if (activePage && activePage.pluginId === shortcut.pluginId) {
      const dispatch = mountedPageCommandDispatchers.get(
        mountedPageDispatcherKey(resolvedWindowId, activePageKey),
      );
      return dispatch ? dispatch(shortcut.pluginId, shortcut.commandId) : false;
    }
  }
  return false;
}

let serverInfoFlight: Promise<DesktopGuiServerInfo> | null = null;

function releaseGuiNetwork(owner: string | undefined) {
  if (owner) void native('plugins.gui.network', { release: owner }).catch(() => {});
}

async function acquireGuiNetwork(scope: RuntimeScope, remote?: RemoteRuntimeTarget) {
  const result = record(await native('plugins.gui.network', { expectedHost: scope, ...(remote ? { remote } : {}) }));
  if (remote && result.remote !== true) {
    if (typeof result.owner === 'string') releaseGuiNetwork(result.owner);
    throw new Error('gui_network_unavailable');
  }
  if (result.direct === true) return { suffix: '', owner: undefined };
  const { owner, port } = result;
  const peer = remote && typeof owner === 'string' ? `&yuriPeer=${encodeURIComponent(owner)}` : '';
  if (remote && typeof owner === 'string' && host.params?.guiSocks !== true) return { suffix: peer, owner };
  if (typeof owner !== 'string' || typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('gui_network_unavailable');
  }
  return { suffix: `&yuriSocks=${port}${peer}`, owner };
}

async function ensureDesktopGuiServerInfo(): Promise<DesktopGuiServerInfo> {
  const existing = untracked(guiServer.serverInfo);
  if (existing?.ready && existing.entryUrl && existing.origin) return existing;
  if (serverInfoFlight) return serverInfoFlight;
  serverInfoFlight = (async () => {
    try {
      const raw = record(await native('plugins.gui.serverInfo', {}));
      const info: DesktopGuiServerInfo =
        raw.ready === true && typeof raw.entryUrl === 'string' && typeof raw.origin === 'string'
          ? {
              ready: true,
              origin: raw.origin,
              entryUrl: raw.entryUrl,
              port: typeof raw.port === 'number' ? raw.port : undefined,
            }
          : {
              ready: false,
              reason: typeof raw.reason === 'string' ? raw.reason : 'gui_plugin_server_unavailable',
            };
      if (info.ready) setGuiServer('serverInfo', info);
      return info;
    } catch (err) {
      return {
        ready: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    } finally {
      serverInfoFlight = null;
    }
  })();
  return serverInfoFlight;
}

const desktopGuiWireCache = createDesktopGuiWireCache({
  onBundleRevisionChanged: scope => notifyGuiPluginsChanged(scope),
});
const desktopGuiSwrCache = createDesktopGuiSwrCache();
const desktopGuiWorkStatusHeightCache = createDesktopGuiWorkStatusHeightCache();

async function sendGuiWireRequestRaw(
  wire: GuiPluginWireRequest,
  scope: RuntimeScope,
  remoteTarget?: RemoteRuntimeTarget,
): Promise<DesktopGuiWireResponse> {
  const raw = record(
    await native('runtime.request', {
      path: wire.route,
      method: wire.method,
      headers: wire.headers,
      ...(wire.body !== undefined ? { bodyText: wire.body } : {}),
      expectedHost: scope,
      ...(remoteTarget ? { remoteTarget } : {}),
      raw: true,
    }),
  );
  const status = typeof raw.status === 'number' ? raw.status : 500;
  const mime = typeof raw.mime === 'string' ? raw.mime : 'application/octet-stream';
  const base64 = typeof raw.base64 === 'string' ? raw.base64 : '';
  const headers =
    raw.headers && typeof raw.headers === 'object' && !Array.isArray(raw.headers)
      ? (raw.headers as Record<string, string>)
      : {};
  return { status, mime, base64, headers };
}

export function desktopGuiScope(scope: RuntimeScope, remote?: RemoteRuntimeTarget): RuntimeScope {
  if (!remote) return scope;
  return {
    hostID: JSON.stringify(['remote-gui', scope.hostID, scope.lease, remote.hubId, remote.hostId, remote.instanceId, remote.scopeGeneration]),
    lease: scope.lease,
  };
}

function sendRemoteGuiRequest(wire: GuiPluginWireRequest, scope: RuntimeScope, remote: RemoteRuntimeTarget, directory: string) {
  if (host.params?.remoteGui !== true || !remote.scopeGeneration) throw new Error('gui_network_unavailable');
  return desktopGuiWireCache.request(wire, desktopGuiScope(scope, remote), request =>
    sendGuiWireRequestRaw(remoteGuiFileRequest(request, directory), scope, remote));
}

function sendGuiWireRequest(
  wire: GuiPluginWireRequest,
  scope: RuntimeScope,
): Promise<DesktopGuiWireResponse> {
  return desktopGuiWireCache.request(wire, scope, sendGuiWireRequestRaw);
}

async function handleDesktopGuiDevice(
  method: string,
  input: Record<string, unknown>,
  surfaceId?: string,
  remote?: RemoteRuntimeTarget,
  previewDirectory?: string,
): Promise<unknown> {
  if (method === 'copy') {
    const textVal = typeof input.text === 'string' ? input.text : '';
    await Clipboard.writeText(textVal);
    return true;
  }
  if (method === 'openExternal' || method === 'openUrl') {
    const url = typeof input.url === 'string' ? input.url : '';
    if (!url || !/^(?:https?|mailto):/i.test(url)) {
      throw new Error('GUI_PLUGIN_INVALID_URL');
    }
    await openUrl(url);
    return true;
  }
  if (method === 'save') {
    const name = typeof input.name === 'string' ? input.name : '';
    const content = typeof input.content === 'string' ? input.content : '';
    if (
      !name.trim() ||
      name.length > 240 ||
      name === '.' ||
      name === '..' ||
      /[\\/]/.test(name) ||
      /[\u0000-\u001f\u007f]/.test(name) ||
      content.length > 32 * 1024 * 1024
    ) {
      throw new Error('GUI_PLUGIN_INVALID_INPUT');
    }
    const res = await native<{ saved?: boolean; cancelled?: boolean }>(
      'desktop.saveFile',
      { filename: name, content },
      { timeout: 0 },
    );
    return res?.saved === true;
  }
  if (method === 'capabilities') {
    return await native<Record<string, unknown>>('desktop.viewExport.capabilities');
  }
  if (method === 'exportPDF' || method === 'exportLongImage') {
    const payload = surfaceId ? { ...input, surfaceId } : input;
    const res = await native<{
      ok?: boolean;
      value?: unknown;
      error?: { code?: string; message?: string };
    }>(`desktop.viewExport.${method}`, payload, { timeout: 0 });
    if (res && res.ok === true) return res.value;
    throw new Error(res?.error?.code || 'EXPORT_RENDER_FAILED');
  }
  if (method === 'cancel') {
    const taskId = typeof input.taskId === 'string' ? input.taskId : '';
    return await native<boolean>('desktop.viewExport.cancel', { taskId });
  }
  if (method === 'openSession') {
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId : '';
    const directory =
      typeof input.directory === 'string'
        ? input.directory
        : previewDirectory ?? desktopCurrentDirectory(app.projects());
    if (sessionId) {
      const existing = remote ? undefined : app.sessions().find(s => s.id === sessionId);
      if (existing) {
        desktopOpenSession(existing);
        return true;
      }
      desktopOpenSession({
        kind: 'session',
        id: sessionId,
        title: typeof input.title === 'string' ? input.title : sessionId,
        directory,
        updated: Date.now(),
        ...(remote ? { remote } : {}),
      });
      return true;
    }
    return false;
  }
  if (method === 'openFile') {
    const filePath = typeof input.path === 'string' ? input.path : '';
    const directory =
      typeof input.directory === 'string'
        ? input.directory
        : previewDirectory ?? desktopCurrentDirectory(app.projects());
    if (filePath) {
      desktopOpenContextTab({
        id: `file:${filePath}`,
        kind: 'file',
        title: filePath.split('/').pop() || filePath,
        directory,
        path: filePath,
        ...(remote ? { remote } : {}),
      });
      return true;
    }
    return false;
  }
  if (method === 'toast' || method === 'toast.show') {
    const toastObj = record(input.toast);
    const title = typeof toastObj.title === 'string' ? toastObj.title.trim() : '';
    if (title) {
      const variant = typeof toastObj.variant === 'string' ? toastObj.variant : '';
      const kind =
        variant === 'success'
          ? 'success'
          : variant === 'error' || variant === 'destructive'
            ? 'error'
            : 'info';
      desktopShowToast(title, kind);
    }
    return true;
  }
  if (method === 'toast.dismiss') {
    desktopDismissToast();
    return true;
  }
  throw new Error('GUI_PLUGIN_UNSUPPORTED');
}

export function serializeDesktopGuiSurfaceBridgeKey(
  scope: RuntimeScope,
  intent: DesktopGuiPluginBridgeIntent,
  reloadRev: number,
  entryUrl: string,
): string {
  if (intent.kind === 'page') {
    return JSON.stringify([
      entryUrl,
      scope.hostID,
      scope.lease,
      reloadRev,
      'page',
      intent.pageKey,
      intent.directory ?? '',
    ]);
  }
  if (intent.kind === 'file') {
    return JSON.stringify([
      entryUrl,
      scope.hostID,
      scope.lease,
      reloadRev,
      'file',
      intent.directory,
      intent.path,
      intent.sessionId ?? '',
    ]);
  }
  if (intent.kind === 'work-status') {
    return JSON.stringify([
      entryUrl,
      scope.hostID,
      scope.lease,
      reloadRev,
      'work-status',
      intent.directory ?? '',
      intent.pluginIds ?? [],
    ]);
  }
  return JSON.stringify([
    entryUrl,
    scope.hostID,
    scope.lease,
    reloadRev,
    'catalog',
    intent.directory ?? '',
  ]);
}

function normalizeSurfaceIntent(
  intent: DesktopGuiPluginSurfaceIntent,
): DesktopGuiPluginBridgeIntent {
  if (intent.kind === 'work-status') return intent;
  if (intent.kind === 'page') {
    return {
      kind: 'page',
      pageKey: intent.pageKey,
      directory: intent.directory ?? (untracked(() => desktopCurrentDirectory(app.projects())) || undefined),
    };
  }
  const fallbackDir =
    intent.directory ||
    untracked(() => desktopCurrentDirectory(app.projects())) ||
    (intent.path.includes('/') ? intent.path.slice(0, intent.path.lastIndexOf('/')) || '/' : '/');
  return {
    kind: 'file',
    path: intent.path,
    directory: fallbackDir,
    ...(intent.sessionId ? { sessionId: intent.sessionId } : {}),
  };
}

function guiActionSvgDataUri(svg: string, color: string): string {
  const withXmlns = /\bxmlns=/.test(svg)
    ? svg
    : svg.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  return 'data:image/svg+xml,' + encodeURIComponent(withXmlns.replace(/currentColor/g, color));
}

function DesktopGuiPreviewActionGlyph(props: { action: () => GuiPreviewActionWire }) {
  const p = () => desktopPalette();
  return (
    <If
      when={props.action().kind === 'button' && (props.action() as Extract<GuiPreviewActionWire, { kind: 'button' }>).busy === true}
      else={
        <If
          when={!!props.action().iconSvg}
          else={<Icon name="more-2" size={15} color={p().foreground} />}
        >
          <Image
            src={guiActionSvgDataUri(props.action().iconSvg!, p().foreground)}
            fadeDuration={0}
            style={{ width: 15, height: 15 }}
          />
        </If>
      }
    >
      <DesktopSpinner size={14} color={p().foreground} />
    </If>
  );
}

/**
 * Shared Desktop Solid GUI plugin surface over NSH `<WebView>`.
 * Reused for both full-page plugin workspaces and Workbench file previews.
 */
export function DesktopGuiPluginSurface(props: {
  intent: DesktopGuiPluginSurfaceIntent;
  remote?: RemoteRuntimeTarget;
  onPhaseChange?: (phase: DesktopGuiPluginPhase) => void;
  onViewSource?: () => void;
  reloadTrigger?: () => number;
  testID?: string;
  workStatus?: () => GuiWorkStatusWireInput;
  visible?: () => boolean;
  revalidateToken?: () => number;
}) {
  const { desktopOpenPluginPage } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const isWorkStatus = props.intent.kind === 'work-status';
  const windowState = useDesktopWindowState();
  const hostRuntime = useHostRuntime();
  const readScope = hostRuntime?.runtimeScope ?? app.runtimeScope;
  const workStatusPluginIdsKey = isWorkStatus
    ? (props.intent.kind === 'work-status' ? (props.intent.pluginIds ?? []).join(',') : '')
    : '';
  const workStatusDirectory = props.intent.kind === 'work-status' ? props.intent.directory : '';
  const readWorkStatusHeightKey = () => {
    const input = props.workStatus ? untracked(props.workStatus) : undefined;
    return {
      directory: workStatusDirectory,
      sessionId: input?.sessionId ?? '',
      pluginIdsKey: workStatusPluginIdsKey,
      placement: input?.placement ?? 'inline',
    };
  };
  const readReservedWorkStatusHeight = (scope: RuntimeScope | null) =>
    isWorkStatus && scope ? desktopGuiWorkStatusHeightCache.read(scope, readWorkStatusHeightKey()) : 0;

  const [st, setSt] = createStore<{
    phase: DesktopGuiPluginPhase;
    serverInfo: DesktopGuiServerInfo | null;
    activeUrl: string;
    localReload: number;
    height: number;
    measured: boolean;
    reservedHeight: number;
    previewActions: GuiPreviewActionWire[];
  }>({
    phase: 'loading',
    serverInfo: untracked(guiServer.serverInfo),
    activeUrl: '',
    localReload: 0,
    height: 0,
    measured: false,
    reservedHeight: readReservedWorkStatusHeight(untracked(readScope)),
    previewActions: [],
  });
  const alive = createActive(undefined, false);
  const surfaceId = `desktop_gui_${++surfaceCounter}`;
  let webViewRef: WebViewRef | undefined;
  let currentHandler: ReturnType<typeof createDesktopGuiPluginBridgeHandler> | undefined;
  let activeBridgeKey = '';
  let loadGeneration = 0;
  let networkOwner: string | undefined;
  let lastWorkStatus = '';
  let lastWorkStatusAppearance: readonly unknown[] | undefined;
  let pendingPluginRefresh = false;

  const setPhase = (next: DesktopGuiPluginPhase) => {
    setSt('phase', next);
    props.onPhaseChange?.(next);
  };

  const dispatchPluginRefresh = () => {
    if (!alive() || !webViewRef) {
      pendingPluginRefresh = true;
      return;
    }
    const phase = untracked(st.phase);
    if (phase === 'loading') {
      pendingPluginRefresh = true;
      return;
    }
    if (isWorkStatus && props.visible && !untracked(props.visible)) {
      pendingPluginRefresh = true;
      return;
    }
    pendingPluginRefresh = false;
    webViewRef.postMessage('{"__yuriGuiRefresh":1}');
  };

  observeGuiPluginLiveRefresh({
    scope: readScope,
    active: alive,
    onRefresh: scope => {
      desktopGuiWireCache.invalidateFreshness(desktopGuiScope(scope, props.remote));
      dispatchPluginRefresh();
    },
  });

  const isFilePreview = props.intent.kind !== 'page' && props.intent.kind !== 'work-status';

  if (props.intent.kind === 'page') {
    const targetPageKey = props.intent.pageKey;
    cleanup(
      registerMountedPageCommandDispatcher(
        windowState.windowId,
        targetPageKey,
        (pluginId, commandId) => {
          if (!alive() || !webViewRef || untracked(st.phase) !== 'mounted') return false;
          webViewRef.postMessage(
            JSON.stringify({ __yuriGuiRunCommand: 1, pluginId, commandId }),
          );
          return true;
        },
      ),
    );
  }

  if (!isWorkStatus) {
    const offProgress = host.on('desktop.viewExport.progress', event => {
      if (!alive() || !webViewRef || !event) return;
      webViewRef.postMessage(JSON.stringify({ __yuriGuiDeviceProgress: 1, event }));
    });
    cleanup(() => {
      offProgress();
    });
  }

  cleanup(() => {
    activeBridgeKey = '';
    releaseGuiNetwork(networkOwner);
    currentHandler?.dispose();
    currentHandler = undefined;
  });

  // Ensure loopback server info is ready (no-op if already resolved)
  effect(() => {
    const info = guiServer.serverInfo();
    if (info?.ready) {
      untracked(() => setSt('serverInfo', info));
      return;
    }
    untracked(() => {
      void ensureDesktopGuiServerInfo().then(resolved => {
        if (!alive()) return;
        setSt('serverInfo', resolved);
        if (!resolved.ready) setPhase('error');
      });
    });
  });

  // Rebuild bridge handler and reload WebView in lockstep whenever connection scope, intent, or reload changes
  effect(() => {
    const scope = readScope();
    const info = st.serverInfo();
    const entryUrl = info?.ready && info.entryUrl ? info.entryUrl : '';
    const rev = st.localReload() + (props.reloadTrigger ? props.reloadTrigger() : 0);
    const bridgeIntent = normalizeSurfaceIntent(props.intent);
    const remote = bridgeIntent.kind === 'file' ? props.remote : undefined;
    const bridgeScope = scope && desktopGuiScope(scope, remote);
    const nextKey =
      bridgeScope && entryUrl
        ? serializeDesktopGuiSurfaceBridgeKey(bridgeScope, bridgeIntent, rev, entryUrl)
        : '';
    if (nextKey === activeBridgeKey) return;
    activeBridgeKey = nextKey;
    untracked(() => {
      currentHandler?.dispose();
      currentHandler = undefined;
      const nextGen = ++loadGeneration;
      if (host.params?.guiSocks === true || remote) {
        setSt('activeUrl', '');
        releaseGuiNetwork(networkOwner);
        networkOwner = undefined;
      }
      if (!scope || !bridgeScope || !entryUrl) {
        if (untracked(st.activeUrl)) setSt('activeUrl', '');
        return;
      }
      const modeParam = isWorkStatus ? '&mode=work-status' : '';
      const nextUrl = `${entryUrl}?surface=${encodeURIComponent(surfaceId)}&r=${nextGen}${modeParam}`;
      let handlerBootstrapped = false;
      setPhase('loading');
      setSt({ measured: false, reservedHeight: readReservedWorkStatusHeight(scope), previewActions: [] });
      lastWorkStatus = '';
      lastWorkStatusAppearance = undefined;
      pendingPluginRefresh = false;
      currentHandler = createDesktopGuiPluginBridgeHandler({
        scope: bridgeScope,
        owner: surfaceId,
        intent: bridgeIntent,
        isCurrent: () => alive() && sameRuntimeScope(scope, readScope()),
        onBootstrap: () => {
          handlerBootstrapped = true;
        },
        getThemeContext: () => {
          const theme = desktopGuiThemeContext();
          if (isWorkStatus) lastWorkStatusAppearance = [theme.mode, theme.locale, nativeAppearance.current()];
          return theme;
        },
        getLabels: desktopGuiLabels,
        getInitialWorkStatus: props.workStatus && (() => {
          const input = untracked(props.workStatus!);
          lastWorkStatus = JSON.stringify(input);
          return input;
        }),
        sendRequest: remote && bridgeIntent.kind === 'file'
          ? wire => sendRemoteGuiRequest(wire, scope, remote, bridgeIntent.directory)
          : sendGuiWireRequest,
        onState: next => {
          if (alive() && handlerBootstrapped) setPhase(next);
        },
        nativePreviewControls: isFilePreview,
        onPreviewActions: actions => {
          if (alive() && handlerBootstrapped) setSt('previewActions', actions);
        },
        onResize: height => {
          if (!alive() || !handlerBootstrapped) return;
          if (isWorkStatus) {
            // A hidden (display: none) panel collapses the WebView viewport and the plugin reflows to a
            // bogus tall height; keep the last visible measurement so reopening never flashes it.
            if (props.visible && !props.visible() && untracked(st.measured)) return;
            desktopGuiWorkStatusHeightCache.write(scope, readWorkStatusHeightKey(), height);
          }
          if (height !== untracked(st.height) || !untracked(st.measured)) {
            setSt({ height, measured: true });
          }
        },
        ...(isWorkStatus
          ? {
              onSwrRead: key => desktopGuiSwrCache.read(scope, key),
              onSwrWrite: (key, entry) => desktopGuiSwrCache.write(scope, key, entry),
            }
          : {}),
        onDevice: (method, input) => runWithDesktopWindowState(windowState, () => runWithHostRuntime(hostRuntime, () => {
          if (method === 'viewSource' && props.intent.kind === 'file' && props.onViewSource) {
            if (alive()) props.onViewSource();
            return Promise.resolve(true);
          }
          if (method === 'openPage' && typeof input.pageKey === 'string' && desktopGuiPluginPages().some(page => page.key === input.pageKey)) {
            desktopOpenPluginPage(input.pageKey);
            return Promise.resolve(true);
          }
          return handleDesktopGuiDevice(method, input, surfaceId, remote, bridgeIntent.directory);
        })),
      });
      if (host.params?.guiSocks !== true && !remote) setSt('activeUrl', nextUrl);
      else void acquireGuiNetwork(scope, remote).then(network => {
        if (!alive() || nextGen !== loadGeneration || !sameRuntimeScope(scope, readScope())) {
          releaseGuiNetwork(network.owner);
          return;
        }
        networkOwner = network.owner;
        setSt('activeUrl', nextUrl + network.suffix);
      }, () => {
        if (alive() && nextGen === loadGeneration) setPhase('error');
      });
    });
  });

  if (isWorkStatus && props.workStatus) {
    const workStatus = props.workStatus;
    const readVisible = props.visible ?? (() => true);
    const readRevalidateToken = props.revalidateToken ?? (() => 0);

    effect(() => {
      if (st.phase() !== 'mounted' || !webViewRef || !readVisible()) return;
      const serialized = JSON.stringify(workStatus());
      if (serialized === lastWorkStatus) return;
      lastWorkStatus = serialized;
      webViewRef.postMessage(`{"__yuriGuiWorkStatus":1,"input":${serialized}}`);
    });

    let lastVisibleSent: boolean | null = null;
    let hiddenSince = 0;
    let lastRevalidateToken = untracked(readRevalidateToken);
    let pendingRevalidate = false;
    effect(() => {
      const currentPhase = st.phase();
      const vis = readVisible();
      const token = readRevalidateToken();
      if (token !== lastRevalidateToken) {
        lastRevalidateToken = token;
        pendingRevalidate = true;
      }
      if (currentPhase !== 'mounted' || !webViewRef) {
        lastVisibleSent = null;
        return;
      }
      if (!vis) {
        if (lastVisibleSent !== false) {
          lastVisibleSent = false;
          hiddenSince = Date.now();
          webViewRef.postMessage('{"__yuriGuiWorkStatusVisibility":1,"visible":false}');
        }
        return;
      }
      const hiddenElapsed = hiddenSince > 0 ? Date.now() - hiddenSince : 0;
      const shouldRevalidate = pendingRevalidate || (lastVisibleSent === false && hiddenElapsed >= 15_000);
      if (lastVisibleSent !== true || shouldRevalidate) {
        lastVisibleSent = true;
        hiddenSince = 0;
        pendingRevalidate = false;
        webViewRef.postMessage(
          shouldRevalidate
            ? '{"__yuriGuiWorkStatusVisibility":1,"visible":true,"revalidate":true}'
            : '{"__yuriGuiWorkStatusVisibility":1,"visible":true}',
        );
      }
    });
  }

  const workStatusMounted = () => st.phase() === 'mounted' && st.height() > 0;
  const workStatusHeight = () => {
    const phase = st.phase();
    if (phase === 'mounted') return st.measured() ? st.height() : st.reservedHeight();
    if (phase === 'loading') return st.reservedHeight();
    return 0;
  };

  // Flush any plugin update that arrived while the surface was loading or hidden.
  effect(() => {
    const phase = st.phase();
    const vis = isWorkStatus && props.visible ? props.visible() : true;
    if (!pendingPluginRefresh || phase === 'loading' || !vis) return;
    untracked(() => {
      if (webViewRef && alive()) {
        pendingPluginRefresh = false;
        webViewRef.postMessage('{"__yuriGuiRefresh":1}');
      }
    });
  });

  // Live theme / appearance sync to mounted WebView without reloading plugin state
  effect(() => {
    const mode = (nativeAppearance.desktop?.()?.scheme() ?? colorScheme()) === 'dark' ? 'dark' : 'light';
    const appearance = nativeAppearance.current();
    const loc = currentLocaleTag();
    const currentPhase = st.phase();
    if (isWorkStatus && props.visible && !props.visible()) return;
    if (currentPhase !== 'mounted' && currentPhase !== 'source') return;
    untracked(() => {
      if (!webViewRef) return;
      if (isWorkStatus) {
        const next = [mode, loc, appearance];
        if (next.every((value, index) => value === lastWorkStatusAppearance?.[index])) return;
        lastWorkStatusAppearance = next;
      }
      webViewRef.postMessage(
        JSON.stringify({
          __yuriGuiAppearance: 1,
          locale: loc,
          mode,
          themeCSS: buildDesktopGuiThemeCSS(mode),
        }),
      );
    });
  });

  const invokePreviewAction = (actionId: string) => {
    if (!alive() || !webViewRef) return;
    webViewRef.postMessage(JSON.stringify({ __yuriGuiActionInvoke: 1, actionId }));
  };

  const floatingActionButtonStyle = () => ({
    width: 28,
    height: 28,
    borderRadius: 999,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
    padding: 0,
    backgroundColor: 'transparent',
    ...DESKTOP_BTN_TRANSITION,
  });

  const showNativeFloatingControls = () =>
    isFilePreview &&
    st.phase() === 'mounted' &&
    (st.previewActions().length > 0 || !!props.onViewSource);

  return (
    <View
      testID={props.testID ?? 'desktop-gui-plugin-surface'}
      style={isWorkStatus
        ? {
            height: workStatusHeight(),
            width: '100%',
            flexShrink: 0,
            overflow: 'hidden',
            ...(workStatusHeight() > 0
              ? {
                  position: 'relative' as const,
                  ...(workStatusMounted() ? {} : { pointerEvents: 'none' as const }),
                }
              : { position: 'absolute' as const, opacity: 0, pointerEvents: 'none' as const }),
            backgroundColor: 'transparent',
          }
        : { flex: 1, position: 'relative', backgroundColor: p().background }}
    >
      <If when={!!st.activeUrl() && !!readScope()}>
        <WebView
          ref={node => {
            webViewRef = node;
          }}
          src={st.activeUrl()}
          allowOrigin={st.serverInfo()?.origin}
          scrollable={isWorkStatus ? st.height() >= 600 : true}
          style={isWorkStatus
            ? {
                width: '100%',
                height: Math.max(1, st.height() || workStatusHeight()),
                flexShrink: 0,
                backgroundColor: 'transparent',
                opacity: workStatusMounted() ? 1 : 0,
              }
            : { flex: 1, width: '100%', height: '100%' }}
          onMessage={event => forwardBridgeMessage(currentHandler, event.data, alive, () => webViewRef)}
          onError={() => {
            if (alive()) setPhase('error');
          }}
        />
      </If>

      <If when={showNativeFloatingControls()}>
        <View
          testID="desktop-gui-preview-controls"
          style={{
            position: 'absolute',
            top: 12,
            right: 20,
            flexDirection: 'row',
            alignItems: 'center',
            padding: 3,
            gap: 2,
            ...desktopGlassToolbarCapsuleStyle(999),
          }}
        >
          <Each of={st.previewActions()} key={action => action.id}>
            {action => (
              <If
                when={action().kind === 'menu' && (action() as Extract<GuiPreviewActionWire, { kind: 'menu' }>).items.length > 0}
                else={
                  <Button
                    testID={`desktop-gui-preview-action-${action().id}`}
                    disabled={action().disabled === true}
                    accessibilityLabel={action().label}
                    tooltip={action().label || undefined}
                    style={floatingActionButtonStyle()}
                    hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                    activeStyle={{ backgroundColor: desktopGlassActiveFill(), transform: [{ scale: 0.94 }] }}
                    onPress={() => invokePreviewAction(action().id)}
                  >
                    <DesktopGuiPreviewActionGlyph action={action} />
                  </Button>
                }
              >
                <Menu
                  placement="bottom"
                  align="end"
                  offset={8}
                  popupStyle={{
                    ...desktopGlassPopoverStyle(14),
                    minWidth: 168,
                    padding: 4,
                    ...DESKTOP_GLASS_POPOVER_TRANSITION,
                  }}
                  popupStartingStyle={DESKTOP_GLASS_POPOVER_FADE_STYLE}
                  popupEndingStyle={DESKTOP_GLASS_POPOVER_FADE_STYLE}
                  trigger={
                    <Button
                      testID={`desktop-gui-preview-action-${action().id}`}
                      disabled={action().disabled === true}
                      accessibilityLabel={action().label}
                      tooltip={action().label || undefined}
                      style={floatingActionButtonStyle()}
                      hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                      activeStyle={{ backgroundColor: desktopGlassActiveFill(), transform: [{ scale: 0.94 }] }}
                    >
                      <DesktopGuiPreviewActionGlyph action={action} />
                    </Button>
                  }
                >
                  <Each
                    of={action().kind === 'menu' ? (action() as Extract<GuiPreviewActionWire, { kind: 'menu' }>).items : []}
                    key={item => item.id}
                  >
                    {item => (
                      <MenuItem
                        testID={`desktop-gui-preview-action-item-${item().id}`}
                        disabled={item().disabled === true}
                        class="min-h-8 flex-row items-center gap-2 rounded-lg px-2.5 disabled:opacity-45"
                        hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                        activeStyle={{ backgroundColor: desktopGlassActiveFill() }}
                        onSelect={() => invokePreviewAction(item().id)}
                      >
                        <If when={!!item().iconSvg}>
                          <Image
                            src={guiActionSvgDataUri(item().iconSvg!, p().foreground)}
                            fadeDuration={0}
                            style={{ width: 14, height: 14 }}
                          />
                        </If>
                        <Text style={{ fontSize: 13, color: p().foreground }}>
                          {item().label}
                        </Text>
                      </MenuItem>
                    )}
                  </Each>
                </Menu>
              </If>
            )}
          </Each>
          <If when={!!props.onViewSource}>
            <Button
              testID="desktop-gui-preview-view-source"
              accessibilityLabel={t('guiPlugins.preview.viewSource')}
              tooltip={t('guiPlugins.preview.viewSource')}
              style={floatingActionButtonStyle()}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              activeStyle={{ backgroundColor: desktopGlassActiveFill(), transform: [{ scale: 0.94 }] }}
              onPress={() => props.onViewSource?.()}
            >
              <Icon name="eye" size={15} color={p().foreground} />
            </Button>
          </If>
        </View>
      </If>

      <If when={!isWorkStatus && st.phase() === 'loading'}>
        <DesktopGuiPreviewLoading
          testID="desktop-gui-plugin-loading"
          onViewSource={props.intent.kind === 'file' ? props.onViewSource : undefined}
          style={{ ...OVERLAY_FILL_STYLE, backgroundColor: p().background }}
        />
      </If>

      <If when={!isWorkStatus && st.phase() === 'error'}>
        <View
          testID="desktop-gui-plugin-error"
          style={{ ...OVERLAY_FILL_STYLE, backgroundColor: p().background }}
        >
          <DesktopFilePreviewError
            message={t('guiPlugins.error')}
            retryTestID="desktop-gui-plugin-retry"
            retryLabel={t('contextPanel.preview.actions.retry')}
            onRetry={() => {
              const scope = untracked(readScope);
              if (scope) desktopGuiWireCache.invalidateFreshness(desktopGuiScope(scope, props.remote));
              if (!untracked(st.serverInfo)?.ready) {
                setPhase('loading');
                void ensureDesktopGuiServerInfo().then(resolved => {
                  if (!alive()) return;
                  setSt('serverInfo', resolved);
                  if (!resolved.ready) setPhase('error');
                });
                return;
              }
              setSt('localReload', v => v + 1);
            }}
            secondaryLabel={
              props.intent.kind === 'file' && props.onViewSource
                ? t('guiPlugins.preview.viewSource')
                : undefined
            }
            onSecondary={props.intent.kind === 'file' ? props.onViewSource : undefined}
          />
        </View>
      </If>
    </View>
  );
}

export function DesktopGuiWorkStatus(props: {
  directory: string;
  sessionId: string;
  input: () => GuiWorkStatusWireInput;
  visible?: () => boolean;
  revalidateToken?: () => number;
}) {
  const { desktopState } = useDesktopWindowActions();
  const ticket = computed(() => {
    const scope = app.runtimeScope();
    if (!scope || !sameRuntimeScope(scope, desktopState.guiWorkStatusScope())) return '';
    const pluginIds = desktopState.guiWorkStatusPluginIds();
    return JSON.stringify([scope.hostID, scope.lease, props.directory, props.sessionId, pluginIds]);
  });
  return (
    <Each of={ticket() ? [ticket()] : []} key={key => key}>
      {() => {
        const pluginIds = untracked(desktopState.guiWorkStatusPluginIds);
        return (
          <DesktopGuiPluginSurface
            intent={{
              kind: 'work-status',
              directory: props.directory,
              ...(pluginIds.length ? { pluginIds } : {}),
            }}
            workStatus={props.input}
            visible={props.visible}
            revalidateToken={props.revalidateToken}
            testID="desktop-gui-work-status"
          />
        );
      }}
    </Each>
  );
}

type CatalogProbeTicket = {
  id: string;
  key: string;
  scope: RuntimeScope;
  entryUrl: string;
  origin: string;
  directory?: string;
};

function DesktopGuiPluginCatalogProbeHost(props: { remote?: RemoteRuntimeTarget; directory?: string }) {
  const remote = props.remote;
  const { desktopCurrentDirectory } = useDesktopWindowActions();
  const { setState } = useDesktopWindowState();
  const [probe, setProbe] = createStore<{ ticket: CatalogProbeTicket | null; refreshTick: number }>({
    ticket: null,
    refreshTick: 0,
  });
  const alive = createActive(undefined, false);
  const lane = createScopeLane({ requireLifecycleActive: false });
  const probeTimer = createTimeout();
  let probeWebViewRef: WebViewRef | undefined;
  let probeHandler: ReturnType<typeof createDesktopGuiPluginBridgeHandler> | undefined;
  let activeBaseKey = '';
  let activeDiscoveryKey = '';
  let probeNetworkOwner: string | undefined;

  const stopProbe = () => {
    probeTimer.clear();
    releaseGuiNetwork(probeNetworkOwner);
    probeNetworkOwner = undefined;
    probeHandler?.dispose();
    probeHandler = undefined;
    probeWebViewRef = undefined;
    setProbe('ticket', null);
  };

  const failProbe = () => {
    if (!remote) setState('guiPluginsLoading', false);
    stopProbe();
  };

  cleanup(stopProbe);

  observeGuiPluginLiveRefresh({
    scope: () => lane.lane()?.scope ?? null,
    active: alive,
    onRefresh: scope => {
      desktopGuiWireCache.invalidateFreshness(desktopGuiScope(scope, remote));
      setProbe('refreshTick', v => v + 1);
    },
  });

  effect(() => {
    const activeLane = lane.lane();
    const loc = currentLocaleTag();
    const refreshTick = probe.refreshTick();

    if (!activeLane || !activeLane.scope) {
      untracked(() => {
        if (remote) {
          activeBaseKey = activeDiscoveryKey = '';
          stopProbe();
          return;
        }
        const prevHostId = activeBaseKey.split(':', 1)[0];
        if (prevHostId) {
          desktopGuiWireCache.purgeHost(prevHostId);
          desktopGuiSwrCache.purgeHost(prevHostId);
          desktopGuiWorkStatusHeightCache.purgeHost(prevHostId);
        }
        activeBaseKey = '';
        activeDiscoveryKey = '';
        stopProbe();
        setState({ guiPluginPages: [], guiPluginShortcuts: [], guiPluginsEnabledCount: 0, guiPluginsLoading: false, guiWorkStatusScope: null, guiWorkStatusPluginIds: [] });
      });
      return;
    }

    const hub = activeLane.scope;
    const scope = desktopGuiScope(hub, remote);
    const sendRequest = remote
      ? (wire: GuiPluginWireRequest) => sendRemoteGuiRequest(wire, hub, remote, props.directory ?? '')
      : sendGuiWireRequest;
    const baseKey = `${scope.hostID}:${scope.lease}:${activeLane.generation}:${loc}`;
    const key = `${baseKey}#${refreshTick}`;
    if (key === activeDiscoveryKey) return;
    const isHotRefresh = baseKey === activeBaseKey;
    activeBaseKey = baseKey;
    activeDiscoveryKey = key;

    untracked(() => {
      stopProbe();
      if (!remote) void primeGuiFileWhitelist(scope.hostID);
      if (!remote && !isHotRefresh) {
        setState({ guiPluginPages: [], guiPluginShortcuts: [], guiPluginsEnabledCount: 0, guiPluginsLoading: true, guiWorkStatusScope: null, guiWorkStatusPluginIds: [] });
      }

      const isCurrent = () => alive() && activeLane.current() && activeDiscoveryKey === key;
      void (async () => {
        try {
          const wireRes = await sendRequest({ method: 'GET', route: '/api/plugin', headers: {} }, scope);
          if (!isCurrent()) return;
          if (wireRes.status !== 200) {
            failProbe();
            return;
          }
          const raw: unknown = JSON.parse(decodeUtf8Base64(wireRes.base64));
          const inventory = readGuiPluginInventory(unwrapGuiEnvelope(raw));
          const activeGui = inventory.filter(
            item => item.features.gui && item.state.status === 'active',
          );
          if (activeGui.length === 0) {
            if (remote) {
              setRemoteGuiExtensions(scope.hostID, []);
              return;
            }
            // ZERO-COST FAST PATH: no GUI plugins installed/active -> skip server & WebView.
            setGuiFileWhitelist(scope.hostID, []);
            setProviderIcons(scope, app.runtimeScope);
            setChromeDecorationsCatalog(scope, app.runtimeScope);
            setState({
              guiPluginPages: [],
              guiPluginShortcuts: [],
              guiPluginsEnabledCount: 0,
              guiPluginsLoading: false,
              guiWorkStatusScope: null,
              guiWorkStatusPluginIds: [],
            });
            return;
          }
          if (!remote) setState('guiPluginsEnabledCount', activeGui.length);

          const info = await ensureDesktopGuiServerInfo();
          if (!isCurrent()) return;
          if (!info.ready || !info.entryUrl || !info.origin) {
            failProbe();
            return;
          }

          const ticketId = `desktop_catalog_${++surfaceCounter}`;
          const network = remote || host.params?.guiSocks === true ? await acquireGuiNetwork(hub, remote) : undefined;
          if (!isCurrent()) {
            releaseGuiNetwork(network?.owner);
            return;
          }
          probeNetworkOwner = network?.owner;
          const directory = props.directory || desktopCurrentDirectory(app.projects()) || undefined;
          let catalogSettled = false;
          probeHandler = createDesktopGuiPluginBridgeHandler({
            scope,
            owner: ticketId,
            intent: { kind: 'catalog', directory },
            isCurrent,
            getThemeContext: () => desktopGuiThemeContext(loc),
            getLabels: desktopGuiLabels,
            sendRequest,
            onCatalog: catalog => {
              if (!isCurrent()) return;
              catalogSettled = true;
              if (remote) {
                setRemoteGuiExtensions(scope.hostID, catalog.fileExtensions ?? []);
                probeTimer.schedule(stopProbe, 1500);
                return;
              }
              setGuiFileWhitelist(scope.hostID, catalog.fileExtensions ?? []);
              setProviderIcons(scope, app.runtimeScope, catalog.providerIcons);
              setChromeDecorationsCatalog(
                scope,
                app.runtimeScope,
                catalog.chromeDecorations,
                catalog.pluginThemes,
                catalog.pluginBranding,
              );
              setState({
                guiPluginPages: catalog.apps,
                guiPluginShortcuts: catalog.commandShortcuts ?? [],
                guiPluginsEnabledCount: catalog.enabledPluginCount,
                guiPluginsLoading: false,
                guiWorkStatusScope: catalog.hasWorkStatus ? scope : null,
                guiWorkStatusPluginIds: catalog.workStatusPluginIds,
              });
              // Wait for the probe WebView to confirm receipt via state='closed', with a bounded fallback.
              probeTimer.schedule(() => {
                if (alive() && activeDiscoveryKey === key) stopProbe();
              }, 1500);
            },
            onState: st => {
              if (!isCurrent()) return;
              if (catalogSettled) {
                if (st === 'closed') stopProbe();
                return;
              }
              if (st === 'error' || st === 'closed') failProbe();
            },
          });

          probeTimer.schedule(() => {
            if (isCurrent()) failProbe();
          }, 15_000);

          setProbe('ticket', {
            id: ticketId,
            key,
            scope,
            entryUrl: `${info.entryUrl}?probe=${encodeURIComponent(ticketId)}${network?.suffix ?? ''}`,
            origin: info.origin,
            directory,
          });
        } catch {
          if (isCurrent()) failProbe();
        }
      })();
    });
  });

  return (
    <If when={probe.ticket() !== null}>
      <View
        testID="desktop-gui-catalog-probe"
        style={{
          position: 'absolute',
          left: -9999,
          top: -9999,
          width: 1,
          height: 1,
          opacity: 0,
          pointerEvents: 'none',
        }}
      >
        <Each of={probe.ticket() ? [probe.ticket()!] : []} key={item => item.id}>
          {item => (
            <WebView
              ref={node => {
                probeWebViewRef = node;
              }}
              src={item().entryUrl}
              allowOrigin={item().origin}
              style={{ width: 1, height: 1 }}
              onMessage={event => forwardBridgeMessage(probeHandler, event.data, alive, () => probeWebViewRef)}
              onError={() => {
                if (alive()) failProbe();
              }}
            />
          )}
        </Each>
      </View>
    </If>
  );
}

/**
 * Mounted once inside the connected Desktop shell.
 * Fast path: calls `GET /api/plugin`; if 0 active GUI plugins exist, never starts
 * the Rust loopback server and never mounts any `<WebView>`.
 */
export function DesktopGuiPluginCatalogProbe() {
  const { setState, state } = useDesktopWindowState();
  const remoteCatalogs = computed(() => {
    const hub = app.runtimeScope();
    if (!hub || host.params?.remoteGui !== true) return [];
    const targets = new Map<string, { key: string; remote: RemoteRuntimeTarget; directory: string }>();
    for (const tab of state.contextTabs()) {
      if (tab.kind !== 'file' || !tab.remote?.scopeGeneration || !tab.directory) continue;
      if (classifyDesktopFilePreviewKind(tab.path) !== 'inspect' || /\.(md|markdown)$/i.test(tab.path)) continue;
      const key = desktopGuiScope(hub, tab.remote).hostID;
      if (!targets.has(key)) targets.set(key, { key, remote: tab.remote, directory: tab.directory });
    }
    return [...targets.values()];
  });
  const connKey = computed(() => {
    const conn = app.connection();
    return conn ? `${conn.id}:${conn.url}:${conn.authorizationID ?? ''}` : '';
  });

  effect(() => {
    if (!connKey()) {
      untracked(() => setState({ guiPluginPages: [], guiPluginShortcuts: [], guiPluginsEnabledCount: 0, guiPluginsLoading: false, guiWorkStatusScope: null, guiWorkStatusPluginIds: [] }));
    }
  });

  return (
    <Each of={connKey() ? [connKey()] : []} key={k => k}>
      {() => <>
        <DesktopGuiPluginCatalogProbeHost />
        <Each of={remoteCatalogs()} key={item => item.key}>{item => {
          const target = untracked(item);
          cleanup(retainRemoteGuiExtensions(target.key));
          return <DesktopGuiPluginCatalogProbeHost remote={target.remote} directory={target.directory} />;
        }}</Each>
      </>}
    </Each>
  );
}

/**
 * Main workspace view for an active GUI plugin page (`activeMainTab === 'plugin'`).
 * Matches Electron `GuiPluginPage.tsx`: renders directly inside a rounded WorkspaceSurface
 * without an extra duplicate native header bar (only showing window controls when needed).
 */
export function DesktopGuiPluginPageView(props: { pageKey: string }) {
  const { desktopCurrentDirectory, desktopState } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const hostRuntime = useHostRuntime();
  const [view, setView] = createStore({ reloadTrigger: 0 });
  const initialDirectory = untracked(() => desktopCurrentDirectory(app.projects()) || undefined);
  const page = computed(() =>
    desktopGuiPluginPages().find(item => item.key === props.pageKey) ?? null,
  );
  const title = computed(() => page()?.title ?? props.pageKey);
  const iconName = computed(() => resolveDesktopPluginIcon(page()?.icon));
  const sidebarCollapsed = () => !desktopState.sidebarOpen();

  return (
    <View
      testID={`desktop-plugin-page-${props.pageKey}`}
      style={{
        flex: 1,
        flexDirection: 'column',
        backgroundColor: p().sidebar,
        paddingTop: sidebarCollapsed() ? 0 : 6,
        paddingBottom: 6,
        paddingRight: 6,
        paddingLeft: sidebarCollapsed() ? 6 : 4,
      }}
    >
      {/* Keep the plugin webview below native caption buttons. */}
      <If when={sidebarCollapsed() || titleBarRightInset() > 0}>
        <View
          desktop={{ windowDrag: true }}
          style={{
            height: titleBarRightInset() > 0 ? DESKTOP_GEOMETRY.headerHeight : 36,
            paddingLeft: sidebarCollapsed() ? desktopLeftControlsClearance() : 8,
            paddingRight: 8 + titleBarRightInset(),
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexShrink: 0,
          }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1, minWidth: 0 }}>
            <Icon name={iconName()} size={14} color={p().mutedForeground} />
            <Text
              style={{
                fontSize: 13,
                fontWeight: '500',
                color: p().foreground,
                flex: 1,
                numberOfLines: 1,
                textOverflow: 'ellipsis',
              }}
            >
              {title()}
            </Text>
          </View>
          <View desktop={{ windowDrag: false }} style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
            <Button
              testID="desktop-plugin-page-reload"
              accessibilityLabel={t('filesView.tree.actions.refreshTitle')}
              style={{
                width: 24,
                height: 24,
                borderRadius: 6,
                alignItems: 'center',
                justifyContent: 'center',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: p().hover }}
              activeStyle={{ backgroundColor: p().selection }}
              onPress={() => {
                const scope = untracked(hostRuntime?.runtimeScope ?? app.runtimeScope);
                if (scope) desktopGuiWireCache.invalidateFreshness(scope);
                setView('reloadTrigger', v => v + 1);
              }}
            >
              <Icon name="refresh" size={13} color={p().mutedForeground} />
            </Button>
          </View>
        </View>
      </If>

      {/* Electron WorkspaceSurface container */}
      <View
        style={{
          flex: 1,
          minHeight: 0,
          minWidth: 0,
          borderRadius: DESKTOP_GEOMETRY.workspaceCardRadius,
          overflow: 'hidden',
          backgroundColor: p().workspaceSurface,
          borderWidth: 0.5,
          borderColor: p().workspaceRing,
          position: 'relative',
        }}
      >
        <DesktopGuiPluginSurface
          testID={`desktop-plugin-surface-${props.pageKey}`}
          intent={{
            kind: 'page',
            pageKey: props.pageKey,
            directory: initialDirectory,
          }}
          reloadTrigger={view.reloadTrigger}
        />
      </View>
    </View>
  );
}
