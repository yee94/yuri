import {
  Clipboard,
  cleanup,
  colorScheme,
  computed,
  effect,
  locale,
  openUrl,
  signal,
  Text,
  untracked,
  View,
  WebView,
  type WebViewRef,
} from 'nsh';
import { Button } from 'nsh/base';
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
  type GuiApp,
} from './gui-plugin-preview';
import { type GuiPluginWireRequest } from './gui-plugin-transport';
import { Icon } from './Icon';
import { language, t } from './i18n';
import { record } from './model';
import { native } from './runtime';
import { type RuntimeScope } from './runtime-scope';
import { app, captureHostRequest, epoch } from './state';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_SOLID_ACTIVE_STYLE,
  DesktopSpinner,
} from './desktop-motion';
import {
  createDesktopGuiPluginBridgeHandler,
  desktopCurrentDirectory,
  desktopOpenContextTab,
  desktopOpenSession,
  desktopState,
  resolveDesktopPluginIcon,
  type DesktopGuiPluginBridgeIntent,
  type DesktopGuiPluginPhase,
  type DesktopGuiWireResponse,
} from './desktop-state';
import { DESKTOP_GEOMETRY, desktopPalette } from './desktop-theme';
import { desktopLeftControlsClearance, DesktopWindowsWindowControls } from './desktop-titlebar';

export {
  createDesktopGuiPluginBridgeHandler,
  resolveDesktopPluginIcon,
  type DesktopGuiPluginBridgeIntent,
  type DesktopGuiPluginPhase,
  type DesktopGuiWireResponse,
};

export type DesktopGuiPluginSurfaceIntent =
  | { kind: 'page'; pageKey: string; directory?: string }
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
  const selected = language();
  if (selected && selected !== 'system') return guiNativeLocale(selected);
  try {
    return guiNativeLocale((typeof locale === 'function' ? locale() : '') || 'en');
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
  const lines = Object.entries(vars)
    .map(([key, val]) => `${key}: ${val};`)
    .join('\n');
  const uiStack =
    'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  const monoStack =
    '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
  return `:root {\n${lines}\n--font-sans: ${uiStack};\n--font-heading: ${uiStack};\n--font-family-sans: ${uiStack};\n--font-mono: ${monoStack};\n--font-family-mono: ${monoStack};\n--ui-regular-font-weight: 400;\n}\nbody { font-family: var(--font-sans); }\n${scrollbarCSS}`;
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

// ---- Singleton reactive desktop GUI plugin catalog state ----

export const desktopGuiPluginPages = signal<readonly GuiApp[]>([]);
export const desktopGuiPluginsEnabledCount = signal(0);
export const desktopGuiPluginsLoading = signal(false);
const desktopGuiServerInfo = signal<DesktopGuiServerInfo | null>(null);

export const desktopGuiPluginsAvailable = computed(
  () => desktopGuiPluginsEnabledCount() > 0 && desktopGuiServerInfo()?.ready === true,
);

let serverInfoFlight: Promise<DesktopGuiServerInfo> | null = null;

async function ensureDesktopGuiServerInfo(): Promise<DesktopGuiServerInfo> {
  const existing = untracked(desktopGuiServerInfo);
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
      if (info.ready) desktopGuiServerInfo.set(info);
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

async function sendGuiWireRequest(
  wire: GuiPluginWireRequest,
  scope: RuntimeScope,
): Promise<DesktopGuiWireResponse> {
  const raw = record(
    await native('runtime.request', {
      path: wire.route,
      method: wire.method,
      headers: wire.headers,
      ...(wire.body !== undefined ? { bodyText: wire.body } : {}),
      expectedHost: scope,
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

async function handleDesktopGuiDevice(
  method: string,
  input: Record<string, unknown>,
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
    return false;
  }
  if (method === 'openSession') {
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId : '';
    const directory =
      typeof input.directory === 'string'
        ? input.directory
        : desktopCurrentDirectory(app.projects());
    if (sessionId) {
      const existing = app.sessions().find(s => s.id === sessionId);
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
        : desktopCurrentDirectory(app.projects());
    if (filePath) {
      desktopOpenContextTab({
        id: `file:${filePath}`,
        kind: 'file',
        title: filePath.split('/').pop() || filePath,
        directory,
        path: filePath,
      });
      return true;
    }
    return false;
  }
  if (method === 'toast' || method === 'toast.show' || method === 'toast.dismiss') {
    return true;
  }
  throw new Error('GUI_PLUGIN_UNSUPPORTED');
}

function normalizeSurfaceIntent(
  intent: DesktopGuiPluginSurfaceIntent,
): DesktopGuiPluginBridgeIntent {
  if (intent.kind === 'page') {
    return {
      kind: 'page',
      pageKey: intent.pageKey,
      directory: intent.directory ?? (desktopCurrentDirectory(app.projects()) || undefined),
    };
  }
  const fallbackDir =
    intent.directory ||
    desktopCurrentDirectory(app.projects()) ||
    (intent.path.includes('/') ? intent.path.slice(0, intent.path.lastIndexOf('/')) || '/' : '/');
  return {
    kind: 'file',
    path: intent.path,
    directory: fallbackDir,
    ...(intent.sessionId ? { sessionId: intent.sessionId } : {}),
  };
}

/**
 * Shared Desktop Solid GUI plugin surface over NSH `<WebView>`.
 * Reused for both full-page plugin workspaces and Workbench file previews.
 */
export function DesktopGuiPluginSurface(props: {
  intent: DesktopGuiPluginSurfaceIntent;
  onPhaseChange?: (phase: DesktopGuiPluginPhase) => void;
  reloadTrigger?: () => number;
  testID?: string;
}) {
  const p = () => desktopPalette();
  const phase = signal<DesktopGuiPluginPhase>('loading');
  const serverInfo = signal<DesktopGuiServerInfo | null>(untracked(desktopGuiServerInfo));
  const localReload = signal(0);
  const surfaceId = `desktop_gui_${++surfaceCounter}`;
  let webViewRef: WebViewRef | undefined;
  let alive = true;
  let currentHandler: ReturnType<typeof createDesktopGuiPluginBridgeHandler> | undefined;

  const setPhase = (next: DesktopGuiPluginPhase) => {
    phase.set(next);
    props.onPhaseChange?.(next);
  };

  cleanup(() => {
    alive = false;
    currentHandler?.dispose();
    currentHandler = undefined;
  });

  // Ensure loopback server info is ready (no-op if already resolved)
  effect(() => {
    const info = desktopGuiServerInfo();
    if (info?.ready) {
      untracked(() => serverInfo.set(info));
      return;
    }
    untracked(() => {
      void ensureDesktopGuiServerInfo().then(resolved => {
        if (!alive) return;
        serverInfo.set(resolved);
        if (!resolved.ready) {
          setPhase('error');
        }
      });
    });
  });

  const srcUrl = computed(() => {
    const info = serverInfo();
    if (!info?.ready || !info.entryUrl) return '';
    const externalReload = props.reloadTrigger ? props.reloadTrigger() : 0;
    const rev = localReload() + externalReload;
    return `${info.entryUrl}?surface=${encodeURIComponent(surfaceId)}&r=${rev}`;
  });

  // Rebuild bridge handler whenever connection scope, intent, or reload changes
  effect(() => {
    const scope = app.runtimeScope();
    const url = srcUrl();
    const bridgeIntent = normalizeSurfaceIntent(props.intent);
    untracked(() => {
      currentHandler?.dispose();
      currentHandler = undefined;
      if (!scope || !url) return;
      setPhase('loading');
      currentHandler = createDesktopGuiPluginBridgeHandler({
        scope,
        owner: surfaceId,
        intent: bridgeIntent,
        getThemeContext: () => {
          const mode = colorScheme() === 'dark' ? 'dark' : 'light';
          return {
            locale: currentLocaleTag(),
            mode,
            themeCSS: buildDesktopGuiThemeCSS(mode),
          };
        },
        getLabels: desktopGuiLabels,
        sendRequest: sendGuiWireRequest,
        onState: next => {
          if (!alive) return;
          setPhase(next);
        },
        onDevice: handleDesktopGuiDevice,
      });
    });
  });

  // Live theme / appearance sync to mounted WebView without reloading plugin state
  effect(() => {
    const mode = colorScheme() === 'dark' ? 'dark' : 'light';
    nativeAppearance.current();
    const loc = currentLocaleTag();
    const currentPhase = phase();
    if (currentPhase !== 'mounted' && currentPhase !== 'source') return;
    untracked(() => {
      if (!webViewRef) return;
      const themeCSS = buildDesktopGuiThemeCSS(mode);
      webViewRef.postMessage(
        JSON.stringify({
          __yuriGuiAppearance: 1,
          locale: loc,
          mode,
          themeCSS,
        }),
      );
    });
  });

  const handleMessage = (event: { data: string }) => {
    const handler = currentHandler;
    if (!handler || !alive) return;
    void handler.handleEnvelope(event.data).then(reply => {
      if (!alive || !reply || !webViewRef) return;
      webViewRef.postMessage(reply);
    });
  };

  return (
    <View
      testID={props.testID ?? 'desktop-gui-plugin-surface'}
      style={{ flex: 1, position: 'relative', backgroundColor: p().background }}
    >
      <If when={!!srcUrl() && !!app.runtimeScope()}>
        <WebView
          ref={node => {
            webViewRef = node;
          }}
          src={srcUrl()}
          allowOrigin={serverInfo()?.origin}
          style={{ flex: 1, width: '100%', height: '100%' }}
          onMessage={handleMessage}
          onError={() => {
            if (alive) setPhase('error');
          }}
        />
      </If>

      <If when={phase() === 'loading'}>
        <View
          testID="desktop-gui-plugin-loading"
          style={{
            position: 'absolute',
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            alignItems: 'center',
            justifyContent: 'center',
            gap: 8,
            backgroundColor: p().background,
          }}
        >
          <DesktopSpinner name="loader-4" size={18} color={p().mutedForeground} spinning />
          <Text style={{ fontSize: 12, color: p().mutedForeground }}>
            {t('guiPlugins.preview.loadingTitle')}
          </Text>
        </View>
      </If>

      <If when={phase() === 'error'}>
        <View
          testID="desktop-gui-plugin-error"
          style={{
            position: 'absolute',
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            alignItems: 'center',
            justifyContent: 'center',
            padding: 24,
            backgroundColor: p().background,
          }}
        >
          <View
            style={{
              maxWidth: 360,
              padding: 20,
              borderRadius: 12,
              borderWidth: 1,
              borderColor: p().border,
              backgroundColor: p().card,
              alignItems: 'center',
              gap: 12,
            }}
          >
            <Icon name="alert" size={22} color={p().error} />
            <Text style={{ fontSize: 13, color: p().foreground, textAlign: 'center' }}>
              {t('guiPlugins.error')}
            </Text>
            <Button
              testID="desktop-gui-plugin-retry"
              style={{
                height: 30,
                paddingHorizontal: 14,
                borderRadius: 8,
                backgroundColor: p().buttonSolid,
                alignItems: 'center',
                justifyContent: 'center',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: p().buttonSolidHover }}
              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
              onPress={() => {
                setPhase('loading');
                localReload.update(v => v + 1);
              }}
            >
              <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                {t('contextPanel.preview.actions.retry')}
              </Text>
            </Button>
          </View>
        </View>
      </If>
    </View>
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

/**
 * Mounted once inside the connected Desktop shell.
 * Fast path: calls `GET /api/plugin`; if 0 active GUI plugins exist, never starts
 * the Rust loopback server and never mounts any `<WebView>`.
 */
export function DesktopGuiPluginCatalogProbe() {
  const probeTicket = signal<CatalogProbeTicket | null>(null);
  let probeWebViewRef: WebViewRef | undefined;
  let probeHandler: ReturnType<typeof createDesktopGuiPluginBridgeHandler> | undefined;
  let probeTimeout: ReturnType<typeof setTimeout> | undefined;
  let activeDiscoveryKey = '';
  let alive = true;

  const stopProbe = () => {
    clearTimeout(probeTimeout);
    probeTimeout = undefined;
    probeHandler?.dispose();
    probeHandler = undefined;
    probeWebViewRef = undefined;
    probeTicket.set(null);
  };

  cleanup(() => {
    alive = false;
    stopProbe();
  });

  effect(() => {
    const conn = app.connection();
    const scope = app.runtimeScope();
    const currentEpoch = epoch();
    const loc = currentLocaleTag();

    if (!conn || !scope) {
      untracked(() => {
        activeDiscoveryKey = '';
        stopProbe();
        desktopGuiPluginPages.set([]);
        desktopGuiPluginsEnabledCount.set(0);
        desktopGuiPluginsLoading.set(false);
      });
      return;
    }

    const key = `${conn.id}:${scope.lease}:${currentEpoch}:${loc}`;
    if (key === activeDiscoveryKey) return;
    activeDiscoveryKey = key;

    untracked(() => {
      stopProbe();
      desktopGuiPluginPages.set([]);
      desktopGuiPluginsEnabledCount.set(0);
      desktopGuiPluginsLoading.set(true);

      const req = captureHostRequest();
      void (async () => {
        try {
          const raw = await req('/api/plugin', 'GET');
          if (!alive || activeDiscoveryKey !== key) return;
          const inventory = readGuiPluginInventory(unwrapGuiEnvelope(raw));
          const activeGui = inventory.filter(
            item => item.features.gui && item.state.status === 'active',
          );
          desktopGuiPluginsEnabledCount.set(activeGui.length);
          if (activeGui.length === 0) {
            // ZERO-COST FAST PATH: no GUI plugins installed/active -> skip server & WebView.
            desktopGuiPluginsLoading.set(false);
            return;
          }

          const info = await ensureDesktopGuiServerInfo();
          if (!alive || activeDiscoveryKey !== key) return;
          if (!info.ready || !info.entryUrl || !info.origin) {
            desktopGuiPluginsLoading.set(false);
            return;
          }

          const ticketId = `desktop_catalog_${++surfaceCounter}`;
          const directory = desktopCurrentDirectory(app.projects()) || undefined;
          probeHandler = createDesktopGuiPluginBridgeHandler({
            scope,
            owner: ticketId,
            intent: { kind: 'catalog', directory },
            getThemeContext: () => {
              const mode = colorScheme() === 'dark' ? 'dark' : 'light';
              return {
                locale: loc,
                mode,
                themeCSS: buildDesktopGuiThemeCSS(mode),
              };
            },
            getLabels: desktopGuiLabels,
            sendRequest: sendGuiWireRequest,
            onCatalog: catalog => {
              if (!alive || activeDiscoveryKey !== key) return;
              desktopGuiPluginPages.set(catalog.apps);
              desktopGuiPluginsEnabledCount.set(catalog.enabledPluginCount);
              desktopGuiPluginsLoading.set(false);
              stopProbe();
            },
            onState: st => {
              if (!alive || activeDiscoveryKey !== key) return;
              if (st === 'error' || st === 'closed') {
                desktopGuiPluginsLoading.set(false);
                stopProbe();
              }
            },
          });

          probeTimeout = setTimeout(() => {
            if (!alive || activeDiscoveryKey !== key) return;
            desktopGuiPluginsLoading.set(false);
            stopProbe();
          }, 15_000);

          probeTicket.set({
            id: ticketId,
            key,
            scope,
            entryUrl: `${info.entryUrl}?probe=${encodeURIComponent(ticketId)}`,
            origin: info.origin,
            directory,
          });
        } catch {
          if (!alive || activeDiscoveryKey !== key) return;
          desktopGuiPluginsLoading.set(false);
          stopProbe();
        }
      })();
    });
  });

  return (
    <If when={probeTicket() !== null}>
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
        <Each of={probeTicket() ? [probeTicket()!] : []} key={item => item.id}>
          {item => (
            <WebView
              ref={node => {
                probeWebViewRef = node;
              }}
              src={item().entryUrl}
              allowOrigin={item().origin}
              style={{ width: 1, height: 1 }}
              onMessage={event => {
                const handler = probeHandler;
                if (!handler || !alive) return;
                void handler.handleEnvelope(event.data).then(reply => {
                  if (!alive || !reply || !probeWebViewRef) return;
                  probeWebViewRef.postMessage(reply);
                });
              }}
              onError={() => {
                if (alive) {
                  desktopGuiPluginsLoading.set(false);
                  stopProbe();
                }
              }}
            />
          )}
        </Each>
      </View>
    </If>
  );
}

/**
 * Main workspace view for an active GUI plugin page (`activeMainTab === 'plugin'`).
 * Matches Electron `GuiPluginPage.tsx`: renders directly inside a rounded WorkspaceSurface
 * without an extra duplicate native header bar (only showing window controls when needed).
 */
export function DesktopGuiPluginPageView(props: { pageKey: string }) {
  const p = () => desktopPalette();
  const reloadTrigger = signal(0);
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
      {/* Only show a slim drag bar when the sidebar is collapsed so macOS traffic lights stay clear */}
      <If when={sidebarCollapsed()}>
        <View
          desktop={{ windowDrag: true }}
          style={{
            height: 36,
            paddingLeft: desktopLeftControlsClearance(),
            paddingRight: 8,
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
              onPress={() => reloadTrigger.update(v => v + 1)}
            >
              <Icon name="refresh" size={13} color={p().mutedForeground} />
            </Button>
            <DesktopWindowsWindowControls />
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
        <If when={!sidebarCollapsed()}>
          <View style={{ position: 'absolute', top: 0, right: 0, zIndex: 25 }}>
            <DesktopWindowsWindowControls visible />
          </View>
        </If>
        <DesktopGuiPluginSurface
          testID={`desktop-plugin-surface-${props.pageKey}`}
          intent={{
            kind: 'page',
            pageKey: props.pageKey,
            directory: desktopCurrentDirectory(app.projects()) || undefined,
          }}
          reloadTrigger={reloadTrigger}
        />
      </View>
    </View>
  );
}
