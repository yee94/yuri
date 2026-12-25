import { desktopWindowAcceptsKeys } from './desktop-window-keyboard';
import {
  cleanup,
  Clipboard,
  computed,
  effect,
  Image,
  keymap,
  locale,
  platform,
  Scroll,
  signal,
  Storage,
  Text,
  untracked,
  View,
  windowSize,
  type ViewRef,
} from 'nsh';
import { Button, Input, Popover } from 'nsh/base';
import { isAvailable as isDesktopAvailable, titleBar, windowState } from 'nsh/desktop';
import { windowsCaption } from './windows-caption';
import { desktopHostConnectionIcon } from '../ui/src/components/desktop/desktopHostConnectionIcon';
import {
  DEFAULT_OPEN_IN_APP_ID,
  OPEN_IN_ALWAYS_AVAILABLE_APP_IDS,
  OPEN_IN_APPS,
  type OpenInApp,
} from '../ui/src/lib/openInApps';
import { formatTimeForLocale } from '../ui/src/lib/time-format-core';
import { formatContextTokens } from '../ui/src/mobile/chat/mobileContextUsage';
import { scoreByFuzzyQuery } from '../ui/src/lib/search/fuzzySearch';
import { YuriMark, YuriWordmark } from './branding';
import { HeaderProviderLogo } from './chat-header-provider-logo';
import {
  createHeaderQuotas,
  headerQuotaReset,
  type HeaderQuotaSnapshot,
} from './chat-header-quota';
import { Icon } from './Icon';
import { language, t } from './i18n';
import {
  createActive,
  createQuery,
  createScopeLane,
  createStore,
  type ScopeLane,
  type ScopeLaneController,
} from './kit';
import { onLocalCompatibilityPreferenceSaved } from './local-compatibility-preferences';
import { list, record, text, type ChatTarget, type Connection } from './model';
import { native } from './runtime';
import { createUsageQuotaHelpers } from './settings-usage-quota';
import { app } from './state';
import { createHostUsageQuotaCache, usageHostCacheKey } from './usage-insights-cache';
import {
  extractSshErrorCode,
  formatSshErrorMessage,
  formatSshUpdateSummary,
  getSshStatuses,
  isSshPhaseConnected,
  retrySshHostUpdate,
  subscribeSshStatus,
  type SshHostStatus,
} from './desktop-ssh-core';
import {
  desktopInstanceChoices,
  openNewDesktopWindow,
  switchDesktopWindowConnection,
} from './desktop-window-manager';
import { openDesktopRemoteDesktopWindow } from './desktop-remote-desktop-window';
import {
  desktopState,
  desktopWorkStatusFits,
  useDesktopWindowState,
  type DesktopContextUsage,
  useDesktopWindowActions,
} from './desktop-state';
import { bindDesktopEscapeBlocker } from './desktop-abort-escape';
import {
  createDesktopSessionTitleMotion,
  DESKTOP_BTN_TRANSITION,
  DESKTOP_ICON_SPRING_ACTIVE_STYLE,
  DesktopHorizontalReveal,
  DesktopSpinner,
  desktopIconSpringHoverStyle,
  desktopSpringTransition,
} from './desktop-motion';
import {
  DESKTOP_BUTTON_ACTIVE_STYLE,
  DESKTOP_GEOMETRY,
  desktopButtonHoverStyle,
  desktopButtonStyle,
  desktopColorWithAlpha,
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  DESKTOP_GLASS_POPOVER_FADE_CLASS,
  DESKTOP_GLASS_POPOVER_TRANSITION,
  desktopGlassPopoverStyle,
  desktopGlassSelectionStyle,
  desktopGlassToolbarCapsuleActiveStyle,
  desktopGlassToolbarCapsuleHoverStyle,
  desktopGlassToolbarCapsuleStyle,
  desktopIconButtonHoverStyle,
  desktopIconButtonStyle,
  desktopPalette,
  desktopStageOpaqueColor,
} from './desktop-theme';
import { activeChromeHeaderScrimMode, DesktopChromeSlot } from './desktop-chrome-slot';
import { DesktopShortcutKbd } from './desktop-shortcuts';
import {
  formatDesktopShortcutDisplay,
  getEffectiveDesktopShortcutCombo,
} from './desktop-shortcut-registry';
import { NativeShimmerText } from './text-motion';
import { createSessionTitleGeneratingSignal } from './session-title-generation';
import { UsageRingGrid } from './usage-ring-grid';
import { clamp } from 'radashi';

const isMac = () => platform.os === 'macos';
const isWindows = () => platform.os === 'windows';

function isLoopbackHostUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

const FINDER_DEFAULT_ICON_DATA_URL =
  'data:image/png;base64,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';

const TERMINAL_DEFAULT_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAABGdBTUEAALGPC/xhBQAAACBjSFJNAAB6JgAAgIQAAPoAAACA6AAAdTAAAOpgAAA6mAAAF3CculE8AAAAeGVYSWZNTQAqAAAACAAEARoABQAAAAEAAAA+ARsABQAAAAEAAABGASgAAwAAAAEAAgAAh2kABAAAAAEAAABOAAAAAAAAAJAAAAABAAAAkAAAAAEAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAIKADAAQAAAABAAAAIAAAAAB+C9pSAAAACXBIWXMAABYlAAAWJQFJUiTwAAABnWlUWHRYTUw6Y29tLmFkb2JlLnhtcAAAAAAAPHg6eG1wbWV0YSB4bWxuczp4PSJhZG9iZTpuczptZXRhLyIgeDp4bXB0az0iWE1QIENvcmUgNi4wLjAiPgogICA8cmRmOlJERiB4bWxuczpyZGY9Imh0dHA6Ly93d3cudzMub3JnLzE5OTkvMDIvMjItcmRmLXN5bnRheC1ucyMiPgogICAgICA8cmRmOkRlc2NyaXB0aW9uIHJkZjphYm91dD0iIgogICAgICAgICAgICB4bWxuczpleGlmPSJodHRwOi8vbnMuYWRvYmUuY29tL2V4aWYvMS4wLyI+CiAgICAgICAgIDxleGlmOlBpeGVsWERpbWVuc2lvbj4yNTY8L2V4aWY6UGl4ZWxYRGltZW5zaW9uPgogICAgICAgICA8ZXhpZjpQaXhlbFlEaW1lbnNpb24+MjU2PC9leGlmOlBpeGVsWURpbWVuc2lvbj4KICAgICAgPC9yZGY6RGVzY3JpcHRpb24+CiAgIDwvcmRmOlJERj4KPC94OnhtcG1ldGE+Cl6wHhsAAAQzSURBVFgJ7VZNbBNHFH67Xv9RxwnBDqlUoQglcZK6qSIEJIQWAYJQoVY9IE5RTzn20FMvqdpDesq9B24+NdwthAJCkZChJg1JSOXYQIwQKQIaBdtENbs73t2+N8miGWOcpFHUHniyd97OvJ9v3nv7ZgDe038cAeVd/jOZjC94sKdfU+Bj24G9igpexwYPyiu2bauKqqqirkOTqmrjnIOyFsoyUKDocSCj/7mU7ujoMER5l68JYOFZ4YSiwPjd9O0jjx7ch1KhAJZVAcdx0LxDv3XetYKjggr4I4bzHo8G4aYmONjZBYf6+2dUzfd9PNowJajUZmef/PX5zcWl0rmvvnbQHrra+f/M+S+dqYXs2t3Hz09Ve5UicCmZ3NPb1Zv66btv+65dSULA64WGxkbw+Xx8V9XK9d4pWowxeFUqgW6acHroC/j5l0sLD/PZY98MDf3t6mouQ+On3X1H7/2e7rtOztHpgbY2+CAUgperq+D3+7cNgtLSEA7D0+VluDF5FS7cSff2HT56DF1dd/3KhQTWJ/lclsc8jIrk9IfRURgZGQEvRqNSWa8D2t1W/liXXK8Ro0i0lF0ExaPEXec0SgAqhrm3VCzwdS9GQNd1GBsbg0AgAIlEAlpbW7EYLVF/U56AagieiGwbuhERlSQApmEE8c/XKXxU0fF4HNowFfPz81Aul7edBjLGbeHITANsZga4g42HVAM2Y74KM/kSIQ/izgcHB2FiYgJmZmZ4MZpYULRG5PF4+Bx/2cLDxuhhYUqFLwGoWCaQEBGhNjAa4+Pj/J3SQA6pHpqbm/kcNitIJpOgaZIZvlbrQbZNJvcjSZOZDKhwRKLic4l2Pjc3B8FgkE+trKxAVUN0RWuOZNtCHyJJACj/bgREIZcnA9PT029SQM63unuywSOwUWOuTQmAhfmnlluPxIjUk6u1RrbJh0jyV0Ap2OZnJhrbjOcRqEqBBMDCAtltAORDJAkAVj2mWS5CUXinPDUx+oxFkgBYjO0qANu2wKoqQgkAfgW7C4AiYMmfoQSgwpjj7GYRUh/Q66SAmdisNxql227FfP1bXrRlVExdtCNHwDRLdPkgwmi8OUREhe3y1NLJFpEfbWMNvBRtSI2o+KqYi+zbx4NQwptMCO8E1HjEHYjKm/HknG5FZIsCG4lEoLS2lhP1JAB3bt1KH//s+GJPd3dPJpvlN5kwXiYIhHukisr1eAItXsm6YzGItrTcn5+dvS3qSQBSqVQhFouNnj039CsaCC7mcqDjgbNT6op1AtrU8Wo3Ojk5KaVAOptdR8PDwxf3t7SMvXjxvJNOPP31a35Krt8CXKl3j2SUDip/IAjRaBRaP9z/cHW18GMikbhcrVUTAAm1t7d/NDAwcDIUCvVqmtqkyLe3ajtvvTtg4x3SLpbLa3+kUr9N5fP55beE3k/8HyLwDx2/HIx7q3WfAAAAAElFTkSuQmCC';

type DesktopOpenInAppOption = OpenInApp & {
  iconDataUrl?: string;
  fallbackIconDataUrl?: string;
};

type InstalledAppWire = {
  name?: string;
  appName?: string;
  label?: string;
  iconDataUrl?: string;
};

type GitHubAccountEntry = {
  id: string;
  current?: boolean;
  source?: string;
  user?: {
    login?: string;
    name?: string;
    avatarUrl?: string;
  };
};

type GitHubAuthState = {
  connected: boolean;
  avatarUrl: string | null;
  login: string | null;
  accounts: GitHubAccountEntry[];
};

const EMPTY_GITHUB_AUTH: GitHubAuthState = {
  connected: false,
  avatarUrl: null,
  login: null,
  accounts: [],
};

const OPEN_IN_APP_STORAGE_KEY = 'openInAppId';

const glassPopoverTransition = (_origin: 'top left' | 'top right') => DESKTOP_GLASS_POPOVER_TRANSITION;

const glassMenuRowStyle = () => ({
  height: 30,
  paddingHorizontal: 8,
  borderRadius: 8,
  flexDirection: 'row' as const,
  alignItems: 'center' as const,
  gap: 8,
  ...DESKTOP_BTN_TRANSITION,
});

function GlassDivider(props: { marginVertical?: number; marginBottom?: number }) {
  return (
    <View
      style={{
        height: 0.5,
        backgroundColor: desktopGlassDividerColor(),
        ...(props.marginBottom !== undefined
          ? { marginBottom: props.marginBottom }
          : { marginVertical: props.marginVertical ?? 4 }),
        marginHorizontal: 6,
      }}
    />
  );
}

/** Connection-aware ScopeLane wrapper for persistent desktop titlebar controls. */
function createDesktopHostLane(active: () => boolean = () => true): ScopeLaneController {
  const [st, setSt] = createStore<{ ctrl: ScopeLaneController | null }>({ ctrl: null });
  const retireListeners = new Set<(prev: ScopeLane | null) => void>();
  const laneListeners = new Set<(next: ScopeLane | null) => void>();
  const connKey = computed(() => {
    const c = app.connection();
    return c ? `${c.id}\0${c.url}\0${c.authorizationID ?? ''}` : '';
  });

  effect(() => {
    if (!connKey()) {
      setSt('ctrl', null);
      return;
    }
    const next = untracked(() => createScopeLane({ active, requireLifecycleActive: false }));
    const u1 = next.onRetire(prev => retireListeners.forEach(fn => fn(prev)));
    const u2 = next.onLane(l => laneListeners.forEach(fn => fn(l)));
    setSt('ctrl', next);
    cleanup(() => { u1(); u2(); });
  });
  cleanup(() => { retireListeners.clear(); laneListeners.clear(); });

  return {
    lane: () => st.ctrl()?.lane() ?? null,
    current: () => st.ctrl()?.current() ?? false,
    displayCurrent: () => st.ctrl()?.displayCurrent() ?? false,
    active: () => st.ctrl()?.active() ?? false,
    get identityKey() { return untracked(st.ctrl)?.identityKey ?? ''; },
    capture: () => {
      const ctrl = untracked(st.ctrl);
      if (!ctrl) throw new Error('page_operation_stale');
      return ctrl.capture();
    },
    onRetire: fn => { retireListeners.add(fn); return () => retireListeners.delete(fn); },
    onLane: fn => { laneListeners.add(fn); return () => laneListeners.delete(fn); },
  };
}

function platformOpenInApp(item: OpenInApp): OpenInApp {
  return isWindows() && item.id === 'finder'
    ? { ...item, label: 'Explorer', appName: 'File Explorer' }
    : item;
}

function fallbackAppIconFor(appEntry: OpenInApp): string | undefined {
  if (appEntry.id === 'finder' && !isWindows()) return FINDER_DEFAULT_ICON_DATA_URL;
  if (appEntry.id === 'terminal' && appEntry.label === 'Terminal') return TERMINAL_DEFAULT_ICON_DATA_URL;
  return undefined;
}

function defaultOpenInApps(): DesktopOpenInAppOption[] {
  return OPEN_IN_APPS.filter(item => OPEN_IN_ALWAYS_AVAILABLE_APP_IDS.has(item.id)).map(item => {
    const plat = platformOpenInApp(item);
    return { ...plat, fallbackIconDataUrl: fallbackAppIconFor(plat) };
  });
}

function mergeInstalledApps(installed: readonly InstalledAppWire[]): DesktopOpenInAppOption[] {
  const byName = new Map<string, InstalledAppWire>();
  for (const item of installed) if (item.name) byName.set(item.name, item);
  const merged = OPEN_IN_APPS.filter(
    item => byName.has(item.appName) || OPEN_IN_ALWAYS_AVAILABLE_APP_IDS.has(item.id),
  ).map(item => {
    const plat = platformOpenInApp(item);
    const hit = byName.get(item.appName) ?? byName.get(plat.appName);
    const resolved: OpenInApp =
      item.id === 'terminal' && hit?.appName && hit.label
        ? { ...plat, appName: hit.appName, label: hit.label }
        : plat;
    return { ...resolved, iconDataUrl: hit?.iconDataUrl || undefined, fallbackIconDataUrl: fallbackAppIconFor(resolved) };
  });
  return merged.length > 0 ? merged : defaultOpenInApps();
}

const [openInState, setOpenInState] = createStore({
  apps: defaultOpenInApps() as DesktopOpenInAppOption[],
  selectedId: DEFAULT_OPEN_IN_APP_ID as string,
  cacheStale: false,
  scanning: false,
});
let openInInitialized = false;
let openInScanFlight: Promise<void> | undefined;

async function refreshInstalledOpenInApps(force = false): Promise<void> {
  if (openInScanFlight && !force) return openInScanFlight;
  setOpenInState('scanning', true);
  const work = (async () => {
    try {
      const res = (await native('desktop.getInstalledApps', {
        apps: OPEN_IN_APPS.map(item => item.appName),
        force,
      })) as { apps?: InstalledAppWire[]; isCacheStale?: boolean } | null;
      if (res && Array.isArray(res.apps) && res.apps.length > 0) {
        setOpenInState({ apps: mergeInstalledApps(res.apps), cacheStale: Boolean(res.isCacheStale) });
      }
    } catch {
      // Keep always-available defaults (Finder/Explorer + Terminal) when native scan is unavailable.
    } finally {
      setOpenInState('scanning', false);
    }
  })();
  openInScanFlight = work;
  try {
    await work;
  } finally {
    if (openInScanFlight === work) openInScanFlight = undefined;
  }
}

function ensureOpenInAppsInitialized() {
  if (openInInitialized) return;
  openInInitialized = true;
  void Storage.getItem(OPEN_IN_APP_STORAGE_KEY)
    .then(stored => {
      if (stored && OPEN_IN_APPS.some(item => item.id === stored)) setOpenInState('selectedId', stored);
    })
    .catch(() => {});
  void refreshInstalledOpenInApps(false);
}

const DESKTOP_DEFAULT_LEFT_INSET = 12;
const MAC_SIDEBAR_TOPBAR_FULLSCREEN_PADDING_LEFT = 16;

function resolveTitleBarLeftInset(params: {
  isMac: boolean;
  isDesktopAvailable: boolean;
  zoomFactor: number;
  titleBarLeft: number;
  windowMode?: string | null;
}): number {
  const z = params.zoomFactor > 0 ? params.zoomFactor : 1;
  if (params.isDesktopAvailable) {
    if (params.titleBarLeft > 0) return Math.ceil((params.titleBarLeft + 8) / z);
    if (params.isMac && params.windowMode === 'fullScreen') return DESKTOP_DEFAULT_LEFT_INSET;
  }
  return params.isMac ? Math.ceil(78 / z) : DESKTOP_DEFAULT_LEFT_INSET;
}

function resolveSidebarTopBarPaddingLeft(params: {
  isMac: boolean;
  leftInset: number;
}): number {
  if (params.isMac) {
    return Math.max(MAC_SIDEBAR_TOPBAR_FULLSCREEN_PADDING_LEFT, params.leftInset - 16);
  }
  return Math.max(8, params.leftInset - 5);
}

function titleBarLeftInset(): number {
  const z = desktopState.zoomFactor();
  const mac = isMac();
  if (isDesktopAvailable) {
    const tb = titleBar();
    if (tb.left > 0) {
      return resolveTitleBarLeftInset({
        isMac: mac,
        isDesktopAvailable: true,
        zoomFactor: z,
        titleBarLeft: tb.left,
      });
    }
    return resolveTitleBarLeftInset({
      isMac: mac,
      isDesktopAvailable: true,
      zoomFactor: z,
      titleBarLeft: 0,
      windowMode: mac ? (windowState()?.mode ?? null) : null,
    });
  }
  return resolveTitleBarLeftInset({
    isMac: mac,
    isDesktopAvailable: false,
    zoomFactor: z,
    titleBarLeft: 0,
  });
}

// Matches the paddingLeft of the right workbench panel in desktop-workbench.tsx.
const WORKBENCH_PANEL_LEFT_INSET = 4;

export function titleBarRightInset(zoom?: number): number {
  const width = windowsCaption().right;
  return width ? Math.ceil(width / (zoom ?? desktopState.zoomFactor())) : 0;
}

export function desktopLeftControlsClearance(): number {
  return titleBarLeftInset() + (isWindows() ? 104 : 80);
}

export function DesktopTitlebarLeftControls(props: {
  onOpenAppMenu?: () => void;
  sidebarWidth?: () => number;
}) {
  const { desktopOpenCommandPalette, desktopState, desktopToggleSidebar } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const iconBtnStyle = () => ({
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
    ...desktopSpringTransition(),
  });
  const controlsWidth = () => (isWindows() ? 108 : 74);
  const dockedRight = () => desktopState.sidebarOpen();
  const collapsedLeft = () => Math.max(8, titleBarLeftInset() + (isMac() ? 2 : -4));
  const effectiveSidebarWidth = () => props.sidebarWidth?.() ?? desktopState.sidebarWidth();
  return (
    <View
      testID="desktop-titlebar-left-controls"
      desktop={{ windowDrag: false }}
      style={{
        position: 'absolute',
        left: dockedRight()
          ? Math.max(collapsedLeft(), effectiveSidebarWidth() - controlsWidth() - (isMac() ? 4 : 0))
          : collapsedLeft(),
        top: isMac() ? 7 : 0,
        zIndex: 30,
        height: isMac() ? 34 : DESKTOP_GEOMETRY.headerHeight,
        paddingLeft: dockedRight() ? 4 : 5,
        paddingRight: dockedRight() ? 10 : 5,
        flexDirection: 'row',
        alignItems: 'center',
        gap: dockedRight() ? 4 : 2,
        ...(!dockedRight() && isMac() ? desktopGlassToolbarCapsuleStyle(999) : {}),
      }}
    >
      <If when={isWindows()}>
        <Button
          testID="desktop-app-menu-button"
          accessibilityLabel={t('header.actions.openAppMenuAria')}
          style={iconBtnStyle()}
          hoverStyle={desktopIconSpringHoverStyle()}
          activeStyle={DESKTOP_ICON_SPRING_ACTIVE_STYLE}
          onPress={() => props.onOpenAppMenu?.()}
        >
          <Icon name="menu-2" size={17} color={p().mutedForeground} />
        </Button>
      </If>

      <Button
        testID="desktop-global-search-button"
        accessibilityLabel={t('helpDialog.item.openCommandPalette')}
        style={iconBtnStyle()}
        hoverStyle={desktopIconSpringHoverStyle()}
        activeStyle={DESKTOP_ICON_SPRING_ACTIVE_STYLE}
        onPress={() => desktopOpenCommandPalette(true)}
      >
        <Icon name="search" size={16} color={p().mutedForeground} />
      </Button>

      <Button
        testID="desktop-sidebar-toggle-button"
        accessibilityLabel={t('header.actions.openSessionsAria')}
        style={iconBtnStyle()}
        hoverStyle={desktopIconSpringHoverStyle()}
        activeStyle={DESKTOP_ICON_SPRING_ACTIVE_STYLE}
        onPress={desktopToggleSidebar}
      >
        <Icon name="layout-left" size={16} color={p().mutedForeground} />
      </Button>
    </View>
  );
}

const SIDEBAR_BRAND_STORAGE_PREFIX = 'sidebar-brand-transport-v1.';
const DEFAULT_SIDEBAR_BRAND_NAME = 'Yuri';

type DesktopSidebarBrandToken =
  | Readonly<{ id: string; kind: 'wordmark'; text: 'Yuri' }>
  | Readonly<{ id: string; kind: 'text'; text: string; accent: boolean }>;

type DesktopSidebarBrandModel = Readonly<{
  label: string;
  visible: boolean;
  showPortrait: boolean;
  tokens: readonly DesktopSidebarBrandToken[];
}>;

/** Decodes transport-scoped brand JSON while preserving explicit empty/whitespace choices. */
function parseStoredSidebarBrandName(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return DEFAULT_SIDEBAR_BRAND_NAME;
  try {
    const parsed = JSON.parse(raw) as { sidebarBrandName?: unknown };
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return DEFAULT_SIDEBAR_BRAND_NAME;
    if (parsed.sidebarBrandName === undefined) return DEFAULT_SIDEBAR_BRAND_NAME;
    if (typeof parsed.sidebarBrandName !== 'string') return DEFAULT_SIDEBAR_BRAND_NAME;
    return parsed.sidebarBrandName.slice(0, 64);
  } catch {
    return DEFAULT_SIDEBAR_BRAND_NAME;
  }
}

/** Projects configured brand copy into Electron SidebarBrandMark tokens and visibility. */
function resolveDesktopSidebarBrand(sidebarBrandName: string): DesktopSidebarBrandModel {
  const brandName = sidebarBrandName.trim();
  const brandWords = brandName ? brandName.split(/\s+/).filter(Boolean) : [];
  if (brandWords.length === 0) {
    return { label: '', visible: false, showPortrait: false, tokens: [] };
  }
  const hasYuriWordmark = brandWords.includes('Yuri');
  const showPortrait = brandName.includes('Yuri');
  const tokens: DesktopSidebarBrandToken[] = brandWords.map((word, index) =>
    word === 'Yuri'
      ? { id: `${index}:wordmark`, kind: 'wordmark', text: 'Yuri' }
      : { id: `${index}:text:${word}`, kind: 'text', text: word, accent: !hasYuriWordmark && index > 0 },
  );
  return {
    label: brandWords.join(' '),
    visible: true,
    showPortrait,
    tokens,
  };
}

export function DesktopSidebarTopBar() {
  const { desktopOpenSettings } = useDesktopWindowActions();
  const { windowId } = useDesktopWindowState();
  const p = () => desktopPalette();
  const rawBrandName = signal<string>(DEFAULT_SIDEBAR_BRAND_NAME);
  const storageKey = computed(() => {
    const transportID = app.connection()?.transportID;
    return transportID ? `${SIDEBAR_BRAND_STORAGE_PREFIX}${transportID}.${windowId}` : null;
  });

  let alive = true;
  let readVersion = 0;

  effect(() => {
    const key = storageKey();
    const version = ++readVersion;
    untracked(() => {
      rawBrandName.set(DEFAULT_SIDEBAR_BRAND_NAME);
      if (!key) {
        return;
      }
      void Promise.resolve(Storage.getItem(key))
        .then(raw => raw ?? Storage.getItem(key.slice(0, -windowId.length - 1)))
        .then(raw => {
          if (!alive || version !== readVersion) return;
          rawBrandName.set(parseStoredSidebarBrandName(raw));
        })
        .catch(() => {
          if (!alive || version !== readVersion) return;
          rawBrandName.set(DEFAULT_SIDEBAR_BRAND_NAME);
        });
    });
  });

  const stopSaved = onLocalCompatibilityPreferenceSaved((key, raw) => {
    if (!alive || key !== untracked(storageKey)) return;
    readVersion += 1;
    rawBrandName.set(parseStoredSidebarBrandName(raw));
  });
  cleanup(() => {
    alive = false;
    stopSaved();
  });

  const brand = computed(() => resolveDesktopSidebarBrand(rawBrandName()));

  return (
    <View
      testID="desktop-sidebar-topbar"
      desktop={{ windowDrag: true }}
      style={{
        height: isMac() ? 32 : DESKTOP_GEOMETRY.headerHeight,
        flexShrink: 0,
        flexDirection: 'row',
        alignItems: 'center',
        paddingLeft: resolveSidebarTopBarPaddingLeft({
          isMac: isMac(),
          leftInset: titleBarLeftInset(),
        }),
        paddingRight: isWindows() ? 114 : 68,
        overflow: 'hidden',
      }}
    >
      <If when={brand().visible}>
        <View desktop={{ windowDrag: false }} style={{ minWidth: 0, maxWidth: '100%', flexShrink: 1 }}>
          <Button
            testID="desktop-sidebar-brand-button"
            accessibilityLabel={t('layout.brand.editName')}
            style={{
              height: 24,
              paddingHorizontal: 4,
              borderRadius: 7,
              flexDirection: 'row',
              alignItems: 'center',
              gap: 3,
              minWidth: 0,
              maxWidth: '100%',
              flexShrink: 1,
              overflow: 'hidden',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
            activeStyle={{ backgroundColor: desktopGlassActiveFill() }}
            onPress={() => desktopOpenSettings({ page: 'general', target: 'appearance.sidebar-brand' })}
          >
            <If when={brand().showPortrait}>
              <YuriMark pixelSize={15} decorative testID="desktop-sidebar-brand-mark" style={{ flexShrink: 0 }} />
            </If>
            <Each of={brand().tokens} key={item => item.id}>
              {item => (
                <If
                  when={item().kind === 'wordmark'}
                  else={() => {
                    const token = item();
                    return (
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: '700',
                          letterSpacing: 0.96,
                          lineHeight: 14,
                          color: token.kind === 'text' && token.accent ? p().primary : p().sidebarInk,
                          flexShrink: 0,
                          numberOfLines: 1,
                        }}
                      >
                        {token.text}
                      </Text>
                    );
                  }}
                >
                  <YuriWordmark
                    pixelWidth={22}
                    decorative
                    testID="desktop-sidebar-brand-wordmark"
                    style={{ flexShrink: 0 }}
                  />
                </If>
              )}
            </Each>
          </Button>
        </View>
      </If>
    </View>
  );
}

function DesktopOpenInAppIcon(props: { app: DesktopOpenInAppOption }) {
  const p = () => desktopPalette();
  const [st, setSt] = createStore({ failed: false });
  effect(() => {
    props.app.iconDataUrl;
    props.app.fallbackIconDataUrl;
    untracked(() => setSt('failed', false));
  });
  const src = () => props.app.iconDataUrl || props.app.fallbackIconDataUrl;
  const initial = () => props.app.label.trim().slice(0, 1).toUpperCase() || '?';

  return (
    <If
      when={!!src() && !st.failed()}
      else={() => (
        <View
          style={{
            width: 16,
            height: 16,
            borderRadius: 4,
            backgroundColor: p().muted,
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <Text style={{ fontSize: 9, fontWeight: '600', color: p().mutedForeground }}>{initial()}</Text>
        </View>
      )}
    >
      <Image src={src()!} fadeDuration={0} onError={() => setSt('failed', true)} style={{ width: 16, height: 16, borderRadius: 3 }} />
    </If>
  );
}

function DesktopOpenInAppButton(props: { directory: () => string }) {
  const p = () => desktopPalette();
  const [st, setSt] = createStore({ menuOpen: false, activeIndex: 0 });
  const menuRowRefs = new Map<number, ViewRef>();
  ensureOpenInAppsInitialized();

  const apps = openInState.apps;
  const selectedApp = computed<DesktopOpenInAppOption | null>(() => {
    const listItems = apps();
    const id = openInState.selectedId();
    return listItems.find(item => item.id === id) ?? listItems.find(item => item.id === DEFAULT_OPEN_IN_APP_ID) ?? listItems[0] ?? null;
  });

  const openIn = (item: DesktopOpenInAppOption) => {
    const dir = props.directory();
    if (!dir) return;
    const launch = () => native('desktop.openInApp', { path: dir, app: item.appName, appId: item.id }).catch(() => {});
    if (item.id === 'finder') {
      void native('desktop.revealInFolder', { path: dir }).catch(() => void launch());
      return;
    }
    void launch();
  };

  const selectAndOpen = (item: DesktopOpenInAppOption) => {
    setSt('menuOpen', false);
    setOpenInState('selectedId', item.id);
    void Storage.setItem(OPEN_IN_APP_STORAGE_KEY, item.id).catch(() => {});
    openIn(item);
  };

  const copyPath = () => {
    setSt('menuOpen', false);
    const dir = props.directory();
    if (dir) void Clipboard.writeText(dir).catch(() => {});
  };

  const menuItemCount = computed(() => 1 + apps().length + (openInState.cacheStale() ? 1 : 0));

  effect(() => {
    if (!st.menuOpen()) return;
    if (!desktopWindowAcceptsKeys()) return;
    const step = (delta: number) => {
      const len = menuItemCount();
      if (len > 0) setSt('activeIndex', prev => (prev + delta + len) % len);
    };
    const confirm = () => {
      const idx = st.activeIndex();
      if (idx === 0) {
        copyPath();
        return;
      }
      const listItems = apps();
      if (idx >= 1 && idx <= listItems.length) {
        selectAndOpen(listItems[idx - 1]!);
        return;
      }
      if (openInState.cacheStale() && idx === listItems.length + 1) {
        setSt('menuOpen', false);
        void refreshInstalledOpenInApps(true);
      }
    };
    cleanup(keymap.bind({ up: () => step(-1), down: () => step(1) }, { when: 'always', repeat: true, overFocused: true }));
    cleanup(keymap.bind({ enter: confirm, escape: () => setSt('menuOpen', false) }, { when: 'always', overFocused: true }));
  });

  const openInWin = useDesktopWindowState();
  bindDesktopEscapeBlocker(() => openInWin.windowId, () => st.menuOpen());

  effect(() => {
    if (!st.menuOpen()) return;
    const idx = st.activeIndex();
    untracked(() => {
      menuRowRefs.get(idx)?.reveal({ vertical: 'nearest', animated: false });
    });
  });

  return (
    <View
      testID="desktop-header-open-in-app"
      style={{
        width: 44,
        height: 28,
        paddingHorizontal: 3,
        ...desktopGlassSelectionStyle(st.menuOpen(), 14),
        borderWidth: 0,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        ...DESKTOP_BTN_TRANSITION,
      }}
      hoverStyle={st.menuOpen() ? undefined : { backgroundColor: desktopGlassHoverFill() }}
    >
      <Button
        testID="desktop-header-open-in-app-launch"
        accessibilityLabel={
          selectedApp() ? t('openInApp.actions.openInAria', { app: selectedApp()!.label }) : t('openInApp.actions.copyPath')
        }
        style={{ width: 28, height: 26, alignItems: 'center', justifyContent: 'center', opacity: openInState.scanning() ? 0.65 : 1 }}
        onPress={() => {
          const item = selectedApp();
          if (item) openIn(item);
          else copyPath();
        }}
      >
        <If when={!!selectedApp()} else={() => <Icon name="file-copy" size={16} color={p().foreground} />}>
          <DesktopOpenInAppIcon app={selectedApp()!} />
        </If>
      </Button>

      <Popover
        open={st.menuOpen()}
        placement="bottom"
        align="end"
        offset={4}
        margin={8}
        closeOnEscape
        closeOnPressOutside
        onOpenChange={e => {
          if (e.open) {
            const listItems = apps();
            const selIdx = listItems.findIndex(item => item.id === selectedApp()?.id);
            setSt({ menuOpen: true, activeIndex: selIdx >= 0 ? selIdx + 1 : 0 });
          } else {
            setSt('menuOpen', false);
          }
        }}
        popupStyle={{ ...desktopGlassPopoverStyle(14), width: 224, maxHeight: 360, padding: 6, ...glassPopoverTransition('top right') }}
        popupStartingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
        popupEndingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
        trigger={
          <View
            testID="desktop-header-open-in-app-chevron"
            role="button"
            accessibilityLabel={t('openInApp.actions.chooseAppAria')}
            style={{ width: 12, height: 26, alignItems: 'center', justifyContent: 'center' }}
          >
            <Icon name="arrow-down-s" size={10} color={p().mutedForeground} />
          </View>
        }
      >
        <Scroll style={{ maxHeight: 344 }}>
          <View testID="desktop-header-open-in-app-menu" style={{ gap: 1 }}>
            <Button
              ref={node => {
                if (node) menuRowRefs.set(0, node);
                else menuRowRefs.delete(0);
              }}
              testID="desktop-open-in-app-copy-path"
              style={{
                ...glassMenuRowStyle(),
                ...desktopGlassSelectionStyle(st.activeIndex() === 0, 8),
              }}
              hoverStyle={st.activeIndex() === 0 ? undefined : { backgroundColor: desktopGlassHoverFill() }}
              onMouseEnter={() => setSt('activeIndex', 0)}
              onPress={copyPath}
            >
              <Icon name="file-copy" size={15} color={p().mutedForeground} />
              <Text style={{ flex: 1, fontSize: 13, color: p().foreground }}>{t('openInApp.actions.copyPath')}</Text>
            </Button>

            <GlassDivider />

            <Each of={apps()} key={item => item.id}>
              {(item, idx) => {
                const rowIndex = () => idx() + 1;
                const focused = () => st.activeIndex() === rowIndex();
                return (
                  <Button
                    ref={node => {
                      const i = rowIndex();
                      if (node) menuRowRefs.set(i, node);
                      else menuRowRefs.delete(i);
                    }}
                    testID={`desktop-open-in-app-${item().id}`}
                    style={{
                      ...glassMenuRowStyle(),
                      ...desktopGlassSelectionStyle(focused(), 8),
                    }}
                    hoverStyle={focused() ? undefined : { backgroundColor: desktopGlassHoverFill() }}
                    onMouseEnter={() => setSt('activeIndex', rowIndex())}
                    onPress={() => selectAndOpen(item())}
                  >
                    <DesktopOpenInAppIcon app={item()} />
                    <Text style={{ flex: 1, fontSize: 13, color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                      {item().label}
                    </Text>
                    <If when={selectedApp()?.id === item().id}>
                      <Icon name="check" size={14} color={p().primary} />
                    </If>
                  </Button>
                );
              }}
            </Each>

            <If when={openInState.cacheStale()}>
              <GlassDivider />
              <Button
                ref={node => {
                  const i = apps().length + 1;
                  if (node) menuRowRefs.set(i, node);
                  else menuRowRefs.delete(i);
                }}
                style={{
                  ...glassMenuRowStyle(),
                  ...desktopGlassSelectionStyle(st.activeIndex() === apps().length + 1, 8),
                }}
                hoverStyle={
                  st.activeIndex() === apps().length + 1 ? undefined : { backgroundColor: desktopGlassHoverFill() }
                }
                onMouseEnter={() => setSt('activeIndex', apps().length + 1)}
                onPress={() => {
                  setSt('menuOpen', false);
                  void refreshInstalledOpenInApps(true);
                }}
              >
                <Icon name="refresh" size={15} color={p().mutedForeground} />
                <Text style={{ flex: 1, fontSize: 13, color: p().foreground }}>{t('openInApp.actions.refreshApps')}</Text>
              </Button>
            </If>
          </View>
        </Scroll>
      </Popover>
    </View>
  );
}

function parseGitHubAuth(payload: unknown): GitHubAuthState {
  const raw = record(payload);
  const connected = raw.connected === true;
  const user = record(raw.user);
  const accounts: GitHubAccountEntry[] = list(raw.accounts)
    .map(entry => {
      const u = record(entry.user);
      return {
        id: text(entry.id),
        current: entry.current === true,
        source: text(entry.source) || undefined,
        user: {
          login: text(u.login) || undefined,
          name: text(u.name) || undefined,
          avatarUrl: text(u.avatarUrl) || undefined,
        },
      };
    })
    .filter(entry => !!entry.id);
  return {
    connected,
    avatarUrl: connected ? text(user.avatarUrl) || null : null,
    login: connected ? text(user.login) || null : null,
    accounts,
  };
}

function DesktopGitHubControl() {
  const p = () => desktopPalette();
  const alive = createActive(() => true, false);
  const hostLane = createDesktopHostLane(alive);
  const [st, setSt] = createStore({ menuOpen: false, switching: false });

  const authQuery = createQuery<GitHubAuthState>({
    lane: hostLane,
    key: () => {
      const conn = app.connection();
      return conn ? ['desktop-github-auth', conn.id, conn.url, conn.authorizationID ?? ''] : null;
    },
    initialData: EMPTY_GITHUB_AUTH,
    keepPreviousData: false,
    staleTime: 0,
    queryFn: async ({ request }) => {
      try {
        return parseGitHubAuth(await request('/api/github/auth/status'));
      } catch {
        return EMPTY_GITHUB_AUTH;
      }
    },
  });
  const auth = () => authQuery.data() ?? EMPTY_GITHUB_AUTH;

  const switchAccount = async (accountId: string) => {
    if (st.switching()) return;
    setSt('switching', true);
    try {
      const lane = hostLane.capture();
      const res = await lane.request('/api/github/auth/activate', 'POST', { accountId });
      if (lane.current()) {
        authQuery.setData(parseGitHubAuth(res));
        setSt('menuOpen', false);
      }
    } catch {
      // Ignore failed switch; keep current account.
    } finally {
      if (alive()) setSt('switching', false);
    }
  };

  const githubWin = useDesktopWindowState();
  bindDesktopEscapeBlocker(() => githubWin.windowId, () => st.menuOpen());

  const avatarFrameStyle = () => ({
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 0,
    backgroundColor: desktopGlassInsetFill(),
    overflow: 'hidden' as const,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
  });

  const connectedAria = () =>
    auth().login ? t('header.github.connectedWithLogin', { login: auth().login! }) : t('header.github.connected');

  const avatarContent = () => (
    <If when={!!auth().avatarUrl} else={() => <Icon name="github-fill" size={14} color={p().foreground} />}>
      <Image src={auth().avatarUrl!} fadeDuration={0} style={{ width: 24, height: 24, borderRadius: 12, objectFit: 'cover' }} />
    </If>
  );

  return (
    <If when={auth().connected}>
      <If
        when={auth().accounts.length > 1}
        else={() => (
          <View testID="desktop-header-github-avatar" accessibilityLabel={connectedAria()} style={avatarFrameStyle()}>
            {avatarContent()}
          </View>
        )}
      >
        <Popover
          open={st.menuOpen()}
          placement="bottom"
          align="end"
          offset={4}
          margin={8}
          closeOnEscape
          closeOnPressOutside
          onOpenChange={e => setSt('menuOpen', e.open)}
          popupStyle={{ ...desktopGlassPopoverStyle(14), width: 256, padding: 6, ...glassPopoverTransition('top right') }}
          popupStartingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
          popupEndingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
          trigger={
            <View
              testID="desktop-header-github-switcher"
              role="button"
              accessibilityLabel={connectedAria()}
              style={{ ...avatarFrameStyle(), opacity: st.switching() ? 0.5 : 1, ...DESKTOP_BTN_TRANSITION }}
            >
              {avatarContent()}
            </View>
          }
        >
          <View style={{ gap: 2 }}>
            <Text style={{ fontSize: 12, fontWeight: '600', color: p().foreground, paddingHorizontal: 8, paddingVertical: 6 }}>
              {t('header.github.accountsTitle')}
            </Text>
            <GlassDivider marginBottom={4} />
            <Each of={auth().accounts} key={acc => acc.id}>
              {account => {
                const isCurrent = () => account().current === true;
                const sourceLabel = () =>
                  account().source === 'gh-cli' ? t('header.github.accountSource.cli') : t('header.github.accountSource.oauth');
                return (
                  <Button
                    style={{
                      paddingHorizontal: 8,
                      paddingVertical: 6,
                      ...desktopGlassSelectionStyle(isCurrent(), 8),
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 8,
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={isCurrent() ? undefined : { backgroundColor: desktopGlassHoverFill() }}
                    onPress={() => {
                      if (!isCurrent()) void switchAccount(account().id);
                      else setSt('menuOpen', false);
                    }}
                  >
                    <View style={avatarFrameStyle()}>
                      <If
                        when={!!account().user?.avatarUrl}
                        else={() => <Icon name="github-fill" size={12} color={p().mutedForeground} />}
                      >
                        <Image
                          src={account().user!.avatarUrl!}
                          fadeDuration={0}
                          style={{ width: 24, height: 24, borderRadius: 12, objectFit: 'cover' }}
                        />
                      </If>
                    </View>
                    <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                      <Text style={{ fontSize: 13, color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                        {account().user?.name?.trim() || account().user?.login || 'GitHub'}
                      </Text>
                      <If when={!!account().user?.login}>
                        <Text style={{ fontSize: 11, color: p().mutedForeground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                          {`${account().user!.login!} · ${sourceLabel()}`}
                        </Text>
                      </If>
                    </View>
                    <If when={isCurrent()}>
                      <Icon name="check" size={14} color={p().primary} />
                    </If>
                  </Button>
                );
              }}
            </Each>
          </View>
        </Popover>
      </If>
    </If>
  );
}

export function resolveDesktopHeaderRemoteHostLabel(
  chat: Pick<ChatTarget, 'kind' | 'remote' | 'remoteProject'> | null | undefined,
  connections: readonly Pick<Connection, 'id' | 'label' | 'sshHostId'>[] = [],
): string {
  if (!chat || chat.kind !== 'session' || !chat.remote) return '';
  const hostId = chat.remote.hostId.trim();
  const projectHostLabel = chat.remoteProject?.hostLabel?.trim() ?? '';
  if (hostId) {
    const matched = connections.find(
      conn =>
        conn.id !== 'local' &&
        (conn.sshHostId === hostId || conn.id === hostId || conn.id === `ssh:${hostId}`),
    );
    const connLabel = matched?.label?.trim() ?? '';
    if (connLabel && connLabel !== hostId) return connLabel;
    if (projectHostLabel && projectHostLabel !== hostId) return projectHostLabel;
    if (connLabel) return connLabel;
  }
  return projectHostLabel || hostId;
}

export function DesktopHeader(props: {
  sessionTitle?: string;
  contextUsage?: DesktopContextUsage | null;
  onRefresh?: () => void;
}) {
  const {
    desktopCurrentDirectory,
    desktopOpenNewSession,
    desktopOpenSession,
    desktopRequestComposerFocus,
    desktopState,
    desktopToggleBottomTerminal,
    desktopToggleBrowserTab,
    desktopToggleContextPanel,
    desktopToggleContextUsageTab,
    desktopToggleWorkStatus,
  } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const [header, setHeader] = createStore({
    switcherQuery: '',
    switcherIndex: 0,
    moreMenuOpen: false,
  });

  const headerWin = useDesktopWindowState();
  bindDesktopEscapeBlocker(() => headerWin.windowId, () => header.moreMenuOpen());

  const leftSpacerWidth = () => (desktopState.sidebarOpen() ? 0 : desktopLeftControlsClearance());
  const activeChat = () => desktopState.activeChat();
  const activeConnection = () => app.connection();
  const activeDir = () => desktopCurrentDirectory(app.projects());

  const activeSession = computed(() => {
    const chat = activeChat();
    return chat?.kind === 'session' ? (app.sessions().find(item => item.id === chat.id) ?? null) : null;
  });

  const headerTitleGenerating = createSessionTitleGeneratingSignal(() => activeSession()?.metadata);

  const headerTitle = computed(() => {
    if (desktopState.newSessionDraftOpen() && !activeChat()) return t('sessions.switcher.draftTitle');
    if (props.sessionTitle && props.sessionTitle.trim()) return props.sessionTitle;
    const chat = activeChat();
    if (chat?.title) return chat.title;
    return app.projects().find(item => item.path === activeDir())?.name ?? 'Yuri';
  });

  const remoteHostLabel = computed(() =>
    resolveDesktopHeaderRemoteHostLabel(activeChat(), app.connections()),
  );

  const headerSessionIdentityKey = computed(() => {
    const chat = activeChat();
    if (desktopState.newSessionDraftOpen() && !chat) return 'draft';
    if (!chat) return 'none';
    return `${chat.kind}:${chat.id}:${chat.directory}`;
  });
  const headerTitleMotion = createDesktopSessionTitleMotion(headerSessionIdentityKey);

  const filteredSessions = computed(() => {
    const q = header.switcherQuery().trim();
    const listItems = app.sessions();
    if (!q) return listItems.slice(0, 12);
    return scoreByFuzzyQuery(listItems, q, s => [s.title, s.directory], { limit: 12 }).map(entry => entry.item);
  });

  let focusComposerAfterSwitcherClose = false;

  const selectSwitcherSession = (
    session: (typeof app.sessions extends () => (infer T)[] ? T : never) | undefined,
  ) => {
    if (!session) return;
    focusComposerAfterSwitcherClose = true;
    setHeader({ switcherQuery: '', switcherIndex: 0 });
    desktopState.sessionSwitcherOpen.set(false);
    desktopOpenSession(session);
  };

  effect(() => {
    header.switcherQuery();
    if (desktopState.sessionSwitcherOpen()) untracked(() => setHeader('switcherIndex', 0));
  });

  const switcherRowRefs = new Map<string, ViewRef>();

  effect(() => {
    if (!desktopState.sessionSwitcherOpen()) return;
    if (!desktopWindowAcceptsKeys()) return;
    const step = (delta: number) => {
      const len = filteredSessions().length;
      if (len > 0) setHeader('switcherIndex', prev => (prev + delta + len) % len);
    };
    const unbinds = [
      keymap.bind({ down: () => step(1), up: () => step(-1) }, { when: 'always', repeat: true, overFocused: true }),
      keymap.bind(
        {
          enter: () => selectSwitcherSession(filteredSessions()[header.switcherIndex()]),
          escape: () => {
            setHeader('switcherQuery', '');
            desktopState.sessionSwitcherOpen.set(false);
          },
        },
        { when: 'always', overFocused: true },
      ),
    ];
    cleanup(() => { for (const unbind of unbinds) unbind(); });
  });

  effect(() => {
    if (!desktopState.sessionSwitcherOpen()) return;
    const item = filteredSessions()[header.switcherIndex()];
    if (!item) return;
    untracked(() => {
      switcherRowRefs.get(item.id)?.reveal({ vertical: 'nearest', animated: false });
    });
  });

  const runMoreAction = (action: () => void) => {
    setHeader('moreMenuOpen', false);
    action();
  };

  const openServicesFromMenu = (tab: 'instance' | 'usage') => {
    setHeader('moreMenuOpen', false);
    desktopState.servicesTab.set(tab);
    desktopState.servicesMenuOpen.set(true);
  };

  const isLocalHost = computed(() => {
    const conn = activeConnection();
    if (!conn) return true;
    return conn.transport !== 'relay' && (conn.id === 'local' || isLoopbackHostUrl(conn.url));
  });

  const currentInstanceLabel = () => {
    const conn = activeConnection();
    if (!conn || conn.id === 'local') return t('desktopHostSwitcher.instance.local');
    return conn.label || t('desktopHostSwitcher.title');
  };

  const isBrowserTabActive = computed(() => {
    if (!desktopState.contextPanelOpen()) return false;
    const activeId = desktopState.activeContextTabId();
    return desktopState.contextTabs().find(item => item.id === activeId)?.kind === 'browser';
  });

  const isContextTabActive = computed(() => {
    const chat = activeChat();
    return chat?.kind === 'session' && desktopState.contextPanelOpen() && desktopState.activeContextTabId() === `context:${chat.id}`;
  });

  const toggleContextUsageTab = () => {
    const chat = activeChat();
    if (chat?.kind === 'session') desktopToggleContextUsageTab(chat.id, chat.directory, t('contextPanel.mode.context'));
  };

  const rightToolbarHovered = signal(false);
  const contextUsageExpanded = computed(
    () => rightToolbarHovered() || header.moreMenuOpen() || isContextTabActive(),
  );

  const workStatusFits = computed(() => desktopWorkStatusFits(windowSize().width));
  const workStatusSelected = computed(
    () => (desktopState.workStatusPanelEnabled() && workStatusFits()) || desktopState.workStatusOverlayOpen(),
  );

  const toolbarInk = () => isMac() && !p().dark ? p().foreground : p().mutedForeground;
  const iconBtnStyle = (pressed = false) => ({
    width: 28,
    height: 28,
    ...desktopGlassSelectionStyle(pressed, 14),
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
    ...DESKTOP_BTN_TRANSITION,
  });

  const showHostButton = computed(() => {
    const conn = activeConnection();
    const hasSavedHosts = app.connections().some(c => c.id !== 'local');
    return !(isLocalHost() && (!conn || conn.id === 'local') && !hasSavedHosts);
  });

  const hostButtonIcon = computed(() =>
    desktopHostConnectionIcon({
      isLocal: isLocalHost(),
      isSsh: activeConnection()?.transport === 'ssh',
      isRelay: activeConnection()?.transport === 'relay',
    }),
  );

  const showContextUsage = computed(
    () => activeChat()?.kind === 'session' && !activeChat()?.remote && props.contextUsage != null,
  );

  // Subtle ContextUsageDisplay ring: 18x18 viewBox, strokeWidth 2, visible track & muted arc matching Electron
  const contextRingSrc = computed(() => {
    const usage = props.contextUsage;
    const progressPct = !usage || usage.pending ? 0 : clamp(usage.percentage, 0, 100);
    const size = 18, strokeWidth = 2, r = (size - strokeWidth) / 2, c = 2 * Math.PI * r;
    const offset = c * (1 - progressPct / 100);
    const track = p().dark ? 'rgba(255, 255, 255, 0.20)' : 'rgba(0, 0, 0, 0.16)';
    const stroke = p().dark ? '#A0A0A0' : toolbarInk();
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 ${size} ${size}"><circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="${track}" stroke-width="${strokeWidth}"/><circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="${stroke}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}" transform="rotate(-90 ${size / 2} ${size / 2})"/></svg>`;
    return `data:image/svg+xml,${encodeURIComponent(svg)}`;
  });

  const contextPercentText = computed(() => {
    const usage = props.contextUsage;
    if (!usage) return '';
    return usage.pending ? t('contextUsage.pending') : `${Math.min(usage.percentage, 999).toFixed(1)}%`;
  });

  const contextUsedLimitText = computed(() => {
    const usage = props.contextUsage;
    if (!usage) return '';
    const used = usage.pending ? '—' : formatContextTokens(usage.totalTokens);
    return `${used} / ${formatContextTokens(usage.contextLimit)}`;
  });

  return (
    <View
      testID="desktop-header"
      desktop={{ windowDrag: true }}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        zIndex: 20,
        height: DESKTOP_GEOMETRY.headerHeight,
        flexShrink: 0,
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: 'transparent',
        paddingLeft: desktopState.sidebarOpen() ? 0 : 10,
        paddingRight:
          (DESKTOP_GEOMETRY.headerHeight - 34) / 2 -
          (!isWindows() && desktopState.contextPanelOpen() ? WORKBENCH_PANEL_LEFT_INSET : 0) +
          titleBarRightInset(),
      }}
    >
      {/* Soft top edge fade so scrolled messages glide beneath the floating Liquid Glass pills */}
      <If when={(activeChromeHeaderScrimMode() ?? 'default') !== 'none'}>
        <View
          accessible={false}
          accessibilityElementsHidden
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            height: p().dark ? 62 : 56,
            pointerEvents: 'none',
            backgroundImage: (() => {
              const subtle = activeChromeHeaderScrimMode() === 'subtle';
              if (subtle) {
                const base = p().dark ? p().background : desktopStageOpaqueColor();
                const topAlpha = p().dark ? 0.34 : 0.28;
                const midAlpha = p().dark ? 0.14 : 0.12;
                return `linear-gradient(to bottom, ${desktopColorWithAlpha(base, topAlpha)} 0%, ${desktopColorWithAlpha(base, midAlpha)} 45%, ${desktopColorWithAlpha(base, 0)} 100%)`;
              }
              return p().dark
                ? `linear-gradient(to bottom, ${desktopColorWithAlpha(p().background, 0.98)} 0%, ${desktopColorWithAlpha(p().background, 0.94)} 14%, ${desktopColorWithAlpha(p().background, 0.56)} 58%, ${desktopColorWithAlpha(p().background, 0)} 100%)`
                : `linear-gradient(to bottom, ${desktopColorWithAlpha(desktopStageOpaqueColor(), 0.92)} 0%, ${desktopColorWithAlpha(desktopStageOpaqueColor(), 0.68)} 34%, ${desktopColorWithAlpha(desktopStageOpaqueColor(), 0.24)} 74%, ${desktopColorWithAlpha(desktopStageOpaqueColor(), 0)} 100%)`;
            })(),
          }}
        />
      </If>
      <DesktopChromeSlot
        slot="header.backdrop"
        containerStyle={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, overflow: 'hidden', pointerEvents: 'none' }}
      />
      <View desktop={{ windowDrag: false }} style={{ width: leftSpacerWidth(), flexShrink: 0 }} />

      <View
        desktop={{ windowDrag: true }}
        style={{ flex: 1, minWidth: 0, overflow: 'visible', flexDirection: 'row', alignItems: 'center', gap: 6 }}
      >
        <Popover
          open={desktopState.sessionSwitcherOpen()}
          placement="bottom"
          align="start"
          offset={6}
          margin={8}
          closeOnEscape
          closeOnPressOutside
          onOpenChange={e => {
            if (e.open) focusComposerAfterSwitcherClose = false;
            else setHeader('switcherQuery', '');
            desktopState.sessionSwitcherOpen.set(e.open);
          }}
          onClose={() => {
            if (!focusComposerAfterSwitcherClose) return;
            focusComposerAfterSwitcherClose = false;
            desktopRequestComposerFocus();
          }}
          popupStyle={{ ...desktopGlassPopoverStyle(16), width: 320, maxHeight: 380, padding: 10, ...glassPopoverTransition('top left') }}
          popupStartingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
          popupEndingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
          trigger={
            <View
              testID="desktop-session-title-button"
              desktop={{ windowDrag: false }}
              role="button"
              accessibilityLabel={t('sessions.switcher.openAria')}
              style={{
                ...desktopGlassToolbarCapsuleStyle(999, { active: desktopState.sessionSwitcherOpen() }),
                height: 32,
                maxWidth: '100%',
                minWidth: 0,
                flexShrink: 1,
                paddingHorizontal: 13,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 6,
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={desktopGlassToolbarCapsuleHoverStyle(desktopState.sessionSwitcherOpen())}
              activeStyle={desktopGlassToolbarCapsuleActiveStyle()}
            >
              <DesktopChromeSlot slot="titlebar.leading" />
              <View style={{ ...headerTitleMotion.style, flexShrink: 1, minWidth: 0 }}>
                <NativeShimmerText
                  active={headerTitleGenerating()}
                  text={headerTitle()}
                  shimmerBaseColor={p().mutedForeground}
                  highlightColor={p().foreground}
                  style={{
                    fontSize: 13.5,
                    fontWeight: '500',
                    color: p().foreground,
                    flexShrink: 1,
                    minWidth: 0,
                    numberOfLines: 1,
                    textOverflow: 'ellipsis',
                  }}
                />
              </View>
              <If when={!!remoteHostLabel()}>
                <View
                  testID="desktop-header-remote-host"
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 6,
                    flexShrink: 0,
                    minWidth: 0,
                  }}
                >
                  <View
                    style={{
                      width: 1,
                      height: 12,
                      backgroundColor: desktopGlassDividerColor(),
                      flexShrink: 0,
                    }}
                  />
                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 4,
                      minWidth: 0,
                      maxWidth: 160,
                    }}
                  >
                    <Icon name="computer" size={12} color={p().mutedForeground} />
                    <Text
                      style={{
                        fontSize: 12,
                        color: p().mutedForeground,
                        flexShrink: 1,
                        minWidth: 0,
                        numberOfLines: 1,
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {remoteHostLabel()}
                    </Text>
                  </View>
                </View>
              </If>
            </View>
          }
        >
          <View testID="desktop-session-switcher-popover" style={{ gap: 6 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Input
                autoFocus
                value={header.switcherQuery()}
                onChange={e => setHeader('switcherQuery', e.value)}
                onSubmit={() => selectSwitcherSession(filteredSessions()[header.switcherIndex()])}
                placeholder={t('sessions.switcher.openAria')}
                style={{
                  flex: 1,
                  height: 32,
                  paddingHorizontal: 10,
                  borderRadius: 10,
                  borderWidth: 0,
                  backgroundColor: desktopGlassInsetFill(),
                  color: p().foreground,
                  fontSize: 13,
                }}
              />
              <Button
                accessibilityLabel={t('sessions.sidebar.header.actions.newSession')}
                style={{
                  height: 32,
                  paddingHorizontal: 9,
                  borderRadius: 10,
                  backgroundColor: desktopGlassInsetFill(),
                  alignItems: 'center',
                  justifyContent: 'center',
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                onPress={() => {
                  focusComposerAfterSwitcherClose = true;
                  setHeader('switcherQuery', '');
                  desktopState.sessionSwitcherOpen.set(false);
                  desktopOpenNewSession();
                }}
              >
                <Icon name="add" size={15} color={p().foreground} />
              </Button>
            </View>
            <Scroll style={{ maxHeight: 310 }}>
              <View style={{ gap: 2 }}>
                <Each of={filteredSessions()} key={s => s.id}>
                  {(session, idx) => {
                    const isSelected = () => activeChat()?.kind === 'session' && activeChat()?.id === session().id;
                    const isFocused = () => header.switcherIndex() === idx();
                    return (
                      <Button
                        ref={node => {
                          const id = session().id;
                          if (node) switcherRowRefs.set(id, node);
                          else switcherRowRefs.delete(id);
                        }}
                        onMouseEnter={() => setHeader('switcherIndex', idx())}
                        style={{
                          paddingHorizontal: 10,
                          paddingVertical: 7,
                          ...desktopGlassSelectionStyle(isSelected(), 10),
                          ...(!isSelected() && isFocused() ? { backgroundColor: desktopGlassHoverFill() } : {}),
                          flexDirection: 'row',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          ...DESKTOP_BTN_TRANSITION,
                        }}
                        hoverStyle={isSelected() ? undefined : { backgroundColor: desktopGlassHoverFill() }}
                        onPress={() => selectSwitcherSession(session())}
                      >
                        <Text style={{ fontSize: 13, color: p().foreground, flex: 1, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                          {session().title || t('sessions.switcher.draftTitle')}
                        </Text>
                      </Button>
                    );
                  }}
                </Each>
              </View>
            </Scroll>
          </View>
        </Popover>
      </View>

      {/* Top-Right Controls:
          1. ContextUsageDisplay (subtle ring + hover/pressed % and used/limit)
          2. WorkStatusToggle (settings-2)
          3. OpenInAppButton (48x28 split pill with real app icon + chevron)
          4. DesktopCurrentHostButton (48x28 pill with connection-* icon + chevron) + Services Popover
          5. Right workbench panel toggle (folder-3)
          6. DesktopGitHubControl (24x24 circular avatar / account switcher)
          7. Session overflow menu (···) */}
      <View
        desktop={{ windowDrag: false }}
        style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0, paddingLeft: 8 }}
      >
        <View
          testID="desktop-header-right-capsule"
          onMouseEnter={() => rightToolbarHovered.set(true)}
          onMouseLeave={() => rightToolbarHovered.set(false)}
          style={{
            ...desktopGlassToolbarCapsuleStyle(999),
            height: 34,
            paddingHorizontal: 5,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 2,
          }}
        >
        {/* 1. Subtle Context Usage Ring (reveals % + used / limit on hover or when open) */}
        <If when={showContextUsage()}>
          <DesktopContextUsagePill
            ringSrc={contextRingSrc}
            percentText={contextPercentText}
            usedLimitText={contextUsedLimitText}
            active={isContextTabActive}
            expanded={contextUsageExpanded}
            onPress={toggleContextUsageTab}
          />
        </If>

        {/* 2. WorkStatusToggle (settings-2) */}
        <If when={activeChat()?.kind === 'session'}>
          <Button
            testID="desktop-header-work-status-toggle"
            accessibilityLabel={t('header.workStatusPanel.toggleAria')}
            style={{ ...iconBtnStyle(workStatusSelected()), ...desktopSpringTransition(), opacity: workStatusSelected() ? 1 : 0.65 }}
            hoverStyle={workStatusSelected() ? undefined : desktopIconSpringHoverStyle(desktopGlassHoverFill())}
            activeStyle={desktopGlassToolbarCapsuleActiveStyle()}
            onPress={() => desktopToggleWorkStatus(workStatusFits())}
          >
            <Icon name="settings-2" size={16} color={workStatusSelected() ? p().foreground : toolbarInk()} />
          </Button>
        </If>

        {/* 3. OpenInAppButton (48x28 bordered split pill with real app icons) */}
        <If when={isLocalHost() && !!activeDir() && !activeChat()?.remote}>
          <DesktopOpenInAppButton directory={activeDir} />
        </If>

        {/* 4. DesktopCurrentHostButton + shared Services Popover (Instance / Usage / MCP) */}
        <Popover
          open={desktopState.servicesMenuOpen()}
          placement="bottom"
          align="end"
          offset={6}
          margin={10}
          closeOnEscape
          closeOnPressOutside
          onOpenChange={e => {
            if (e.open && showHostButton()) desktopState.servicesTab.set('instance');
            desktopState.servicesMenuOpen.set(e.open);
          }}
          popupStyle={{ ...desktopGlassPopoverStyle(16), width: 416, maxHeight: 540, padding: 10, ...glassPopoverTransition('top right') }}
          popupStartingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
          popupEndingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
          trigger={
            <View
              testID="desktop-header-host-button"
              role={showHostButton() ? 'button' : undefined}
              accessibilityLabel={
                showHostButton()
                  ? t('header.actions.sessionMenu.servicesWithInstance', { current: currentInstanceLabel() })
                  : undefined
              }
              style={
                showHostButton()
                  ? {
                      width: 44,
                      height: 28,
                      paddingHorizontal: 3,
                      ...desktopGlassSelectionStyle(desktopState.servicesMenuOpen(), 14),
                      borderWidth: 0,
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'center',
                      ...DESKTOP_BTN_TRANSITION,
                    }
                  : { width: 0, height: 28, overflow: 'hidden', pointerEvents: 'none' }
              }
              hoverStyle={showHostButton() && !desktopState.servicesMenuOpen() ? { backgroundColor: desktopGlassHoverFill() } : undefined}
              activeStyle={showHostButton() ? desktopGlassToolbarCapsuleActiveStyle() : undefined}
            >
              <If when={showHostButton()}>
                <View style={{ width: 28, height: 26, alignItems: 'center', justifyContent: 'center' }}>
                  <Icon name={hostButtonIcon()} size={20} color={toolbarInk()} />
                </View>
                <View style={{ width: 12, height: 26, alignItems: 'center', justifyContent: 'center' }}>
                  <Icon name="arrow-down-s" size={10} color={toolbarInk()} />
                </View>
              </If>
            </View>
          }
        >
          <View testID="desktop-services-popover">
            <DesktopServicesPopover directory={activeDir} onRefresh={props.onRefresh} />
          </View>
        </Popover>

        {/* 5. Right Sidebar / Workbench Panel toggle (folder-3) */}
        <Button
          testID="desktop-header-right-panel-button"
          accessibilityLabel={t('contextPanel.actions.togglePanel')}
          style={{ ...iconBtnStyle(desktopState.contextPanelOpen()), ...desktopSpringTransition(), opacity: desktopState.contextPanelOpen() ? 1 : 0.78 }}
          hoverStyle={desktopState.contextPanelOpen() ? undefined : desktopIconSpringHoverStyle(desktopGlassHoverFill())}
          activeStyle={desktopGlassToolbarCapsuleActiveStyle()}
          onPress={desktopToggleContextPanel}
        >
          <Icon name="folder-3" size={16} color={desktopState.contextPanelOpen() ? p().foreground : toolbarInk()} />
        </Button>

        {/* 6. GitHub account avatar / multi-account switcher */}
        <DesktopGitHubControl />

        {/* 7. Session overflow menu (···) */}
        <Popover
          open={header.moreMenuOpen()}
          placement="bottom"
          align="end"
          offset={6}
          margin={8}
          closeOnEscape
          closeOnPressOutside
          onOpenChange={e => setHeader('moreMenuOpen', e.open)}
          popupStyle={{ ...desktopGlassPopoverStyle(14), minWidth: 232, maxWidth: 320, padding: 6, ...glassPopoverTransition('top right') }}
          popupStartingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
          popupEndingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
          trigger={
            <View
              testID="desktop-header-more-button"
              role="button"
              accessibilityLabel={t('header.actions.sessionMenuAria')}
              style={{
                width: 28,
                height: 28,
                ...desktopGlassSelectionStyle(header.moreMenuOpen(), 14),
                alignItems: 'center',
                justifyContent: 'center',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={header.moreMenuOpen() ? undefined : { backgroundColor: desktopGlassHoverFill() }}
              activeStyle={desktopGlassToolbarCapsuleActiveStyle()}
            >
              <Icon name="more-2" size={17} color={toolbarInk()} />
            </View>
          }
        >
          <View testID="desktop-header-more-menu" style={{ gap: 1 }}>
            <Button
              testID="desktop-header-menu-services"
              style={glassMenuRowStyle()}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              onPress={() => openServicesFromMenu('instance')}
            >
              <Icon name="stack" size={14} color={p().mutedForeground} />
              <Text style={{ flex: 1, minWidth: 0, fontSize: 13, color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                {t('header.actions.sessionMenu.servicesWithInstance', { current: currentInstanceLabel() })}
              </Text>
              <DesktopShortcutKbd
                shortcut={formatDesktopShortcutDisplay(getEffectiveDesktopShortcutCombo('toggle_services_menu'))}
                variant="hint"
              />
            </Button>

            <Button
              testID="desktop-header-menu-usage"
              style={glassMenuRowStyle()}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              onPress={() => openServicesFromMenu('usage')}
            >
              <Icon name="timer" size={14} color={p().mutedForeground} />
              <Text style={{ flex: 1, minWidth: 0, fontSize: 13, color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                {t('header.actions.sessionMenu.viewUsage')}
              </Text>
              <DesktopShortcutKbd
                shortcut={formatDesktopShortcutDisplay(getEffectiveDesktopShortcutCombo('open_usage'))}
                variant="hint"
              />
            </Button>

            <GlassDivider />

            <Button
              testID="desktop-header-menu-terminal"
              style={glassMenuRowStyle()}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              onPress={() => runMoreAction(desktopToggleBottomTerminal)}
            >
              <Icon name="terminal-box" size={14} color={p().mutedForeground} />
              <Text style={{ flex: 1, minWidth: 0, fontSize: 13, color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                {t('header.actions.toggleTerminalPanel')}
              </Text>
              <DesktopShortcutKbd
                shortcut={formatDesktopShortcutDisplay(getEffectiveDesktopShortcutCombo('toggle_terminal'))}
                variant="hint"
              />
            </Button>

            <Button
              testID="desktop-header-menu-browser"
              style={{ ...glassMenuRowStyle(), ...desktopGlassSelectionStyle(isBrowserTabActive(), 8) }}
              hoverStyle={isBrowserTabActive() ? undefined : { backgroundColor: desktopGlassHoverFill() }}
              onPress={() =>
                runMoreAction(() =>
                  desktopToggleBrowserTab(
                    activeDir(),
                    t('contextPanel.mode.browser'),
                    undefined,
                    activeChat()?.remote ?? desktopState.draftRemoteProject()?.remote,
                  ),
                )
              }
            >
              <Icon name="global" size={14} color={p().mutedForeground} />
              <Text style={{ flex: 1, minWidth: 0, fontSize: 13, color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                {t('contextPanel.browser.open')}
              </Text>
              <DesktopShortcutKbd
                shortcut={formatDesktopShortcutDisplay(getEffectiveDesktopShortcutCombo('open_browser_panel'))}
                variant="hint"
              />
              <If when={isBrowserTabActive()}>
                <Icon name="check" size={14} color={p().foreground} />
              </If>
            </Button>
          </View>
        </Popover>
        </View>

      </View>
    </View>
  );
}

function DesktopContextUsagePill(props: {
  ringSrc: () => string;
  percentText: () => string;
  usedLimitText: () => string;
  active: () => boolean;
  expanded: () => boolean;
  onPress: () => void;
}) {
  const p = () => desktopPalette();

  return (
    <Button
      testID="desktop-header-context-usage"
      accessibilityLabel={t('contextUsage.aria.label')}
      style={{
        height: 28,
        paddingHorizontal: 7,
        ...desktopGlassSelectionStyle(props.active(), 14),
        flexDirection: 'row',
        alignItems: 'center',
        ...DESKTOP_BTN_TRANSITION,
      }}
      hoverStyle={props.active() ? undefined : { backgroundColor: desktopGlassHoverFill() }}
      activeStyle={desktopGlassToolbarCapsuleActiveStyle()}
      onPress={props.onPress}
    >
      <Image src={props.ringSrc()} fadeDuration={0} style={{ width: 16, height: 16 }} />
      <DesktopHorizontalReveal
        testID="desktop-header-context-usage-details"
        open={props.expanded}
        gap={5}
        style={{ gap: 6 }}
      >
        <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().foreground, flexShrink: 0, numberOfLines: 1 }}>
          {props.percentText()}
        </Text>
        <Text style={{ fontSize: 11.5, color: p().mutedForeground, flexShrink: 0, numberOfLines: 1 }}>
          {props.usedLimitText()}
        </Text>
      </DesktopHorizontalReveal>
    </Button>
  );
}

type ServicesMcpServer = {
  name: string;
  status: string;
  error?: string;
};

const titlebarIntlLocale = () => (language() === 'system' ? locale() : language());
const { formatWindowLabel: formatTitlebarQuotaWindowLabel } = createUsageQuotaHelpers({
  t,
  formatTimeForPreference: (time, pref, opts) => formatTimeForLocale(time, pref, titlebarIntlLocale(), opts),
  formatDateTimeForPreference: (time, pref, opts) =>
    new Date(time).toLocaleString(titlebarIntlLocale(), {
      ...opts,
      hour12: pref === 'auto' ? opts.hour12 : pref === '12h',
    }),
});

const INITIAL_QUOTA_SNAPSHOT: HeaderQuotaSnapshot = {
  loading: false,
  groups: [],
  errors: [],
  displayMode: 'usage',
  timeFormat: 'auto',
};

function DesktopServicesPopover(props: {
  directory: () => string;
  onRefresh?: () => void;
}) {
  const {
    owner,
    desktopOpenAddConnection,
    desktopOpenMainTab,
    desktopOpenSettings,
    desktopShowToast,
    desktopState,
  } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const activeTab = () => desktopState.servicesTab();
  const detailInk = () => isMac() ? desktopColorWithAlpha(p().foreground, 0.78) : p().mutedForeground;
  const alive = createActive(() => true, false);
  const hostLane = createDesktopHostLane(alive);

  const [st, setSt] = createStore({
    mcpBusyName: null as string | null,
    quotaSnapshot: INITIAL_QUOTA_SNAPSHOT,
    quotaDisplayMode: 'usage' as 'usage' | 'remaining',
    quotaModePinned: false,
    quotaLastUpdated: null as number | null,
  });

  let quotaController: ReturnType<typeof createHeaderQuotas> | undefined;
  let quotaScopeKey = '';
  let quotaHostKey: string | null = null;
  cleanup(() => {
    quotaController?.dispose();
    quotaController = undefined;
  });

  function ensureQuotaController() {
    const lane = hostLane.lane();
    const conn = app.connection();
    if (!lane?.current() || !conn) return undefined;
    const dir = props.directory();
    const hostKey = usageHostCacheKey(conn);
    const scopeKey = `${hostKey ?? conn.id}:${dir}:${lane.generation}`;
    if (quotaController && quotaScopeKey === scopeKey) return quotaController;
    const hostChanged = quotaHostKey !== hostKey;
    quotaController?.dispose();
    quotaScopeKey = scopeKey;
    quotaHostKey = hostKey;
    if (hostChanged) {
      setSt({ quotaSnapshot: INITIAL_QUOTA_SNAPSHOT, quotaLastUpdated: null, quotaModePinned: false });
    }
    const quotaCache = createHostUsageQuotaCache(hostKey);
    quotaController = createHeaderQuotas({
      directory: dir,
      cache: quotaCache,
      read: path => lane.request(path),
      write: (path, method, body) => lane.request(path, method, body),
      current: () => alive() && desktopState.servicesMenuOpen() && lane.current(),
      changed: snap => {
        if (!alive()) return;
        setSt(
          snap.loaded
            ? {
                quotaSnapshot: snap,
                ...(!st.quotaModePinned() ? { quotaDisplayMode: snap.displayMode } : {}),
                ...(snap.updatedAt !== undefined
                  ? { quotaLastUpdated: snap.updatedAt }
                  : !snap.loading
                    ? { quotaLastUpdated: Date.now() }
                    : {}),
              }
            : { quotaSnapshot: snap },
        );
      },
    });
    return quotaController;
  }

  const refreshingQuotaKeys = () => st.quotaSnapshot().refreshingKeys ?? [];

  const mcpQuery = createQuery<ServicesMcpServer[]>({
    lane: hostLane,
    key: () => {
      const conn = app.connection();
      return desktopState.servicesMenuOpen() && activeTab() === 'mcp' && conn
        ? ['desktop-services-mcp', conn.id, props.directory()]
        : null;
    },
    initialData: [],
    staleTime: 0,
    queryFn: async ({ request }) => {
      const dir = props.directory();
      const qs = dir ? `?directory=${encodeURIComponent(dir)}` : '';
      const [statusRaw, configRaw] = await Promise.all([
        request(`/api/mcp/status${qs}`).catch(() => null),
        request(`/api/config/mcp${qs}`).catch(() => null),
      ]);
      const statusMap = record(statusRaw);
      const configMap = record(record(configRaw).mcp ?? configRaw);
      const names = new Set<string>([...Object.keys(statusMap), ...Object.keys(configMap)]);
      return Array.from(names)
        .sort((a, b) => a.localeCompare(b))
        .map(name => {
          const entry = record(statusMap[name]);
          const err = text(entry.error);
          return { name, status: text(entry.status) || 'disconnected', error: err || undefined };
        });
    },
  });

  const mcpServers = () => mcpQuery.data() ?? [];
  const mcpLoading = mcpQuery.isFetching;

  async function toggleMcpServer(server: ServicesMcpServer) {
    setSt('mcpBusyName', server.name);
    const connected = server.status === 'connected';
    const dir = props.directory();
    const qs = dir ? `?directory=${encodeURIComponent(dir)}` : '';
    try {
      const lane = hostLane.capture();
      await lane.request(
        `/api/mcp/${encodeURIComponent(server.name)}/${connected ? 'disconnect' : 'connect'}${qs}`,
        'POST',
      );
      if (lane.current()) await mcpQuery.refetch(true);
    } catch {
      // User can inspect full MCP settings on failure.
    } finally {
      if (alive()) setSt('mcpBusyName', null);
    }
  }

  effect(() => {
    const tab = activeTab();
    const open = desktopState.servicesMenuOpen();
    const lane = hostLane.lane();
    if (!open || !lane?.current()) return;
    if (tab === 'usage') void ensureQuotaController()?.refresh(false);
  });

  const lastUpdatedLabel = computed(() => {
    const ts = st.quotaLastUpdated();
    if (!ts) return '-';
    try {
      const pref = st.quotaSnapshot().timeFormat;
      const clock = {
        hour: 'numeric' as const,
        minute: '2-digit' as const,
        ...(pref === 'auto' ? {} : { hour12: pref === '12h' }),
      };
      return new Intl.DateTimeFormat(undefined, clock).format(new Date(ts));
    } catch {
      return '-';
    }
  });

  const dirBasename = computed(() => {
    const dir = props.directory();
    if (!dir) return '';
    const parts = dir.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || dir;
  });

  const sectionHeaderStyle = () => ({
    flexDirection: 'row' as const,
    alignItems: 'center' as const,
    justifyContent: 'space-between' as const,
    gap: 8,
    paddingBottom: 6,
    borderBottomWidth: 0.5,
    borderBottomColor: desktopGlassDividerColor(),
  });

  const refreshBtnStyle = () => ({
    ...desktopIconButtonStyle('ghost', 'sm'),
  });

  const footerRowContainerStyle = () => ({
    flexDirection: 'row' as const,
    alignItems: 'center' as const,
    justifyContent: 'space-between' as const,
    gap: 8,
    paddingTop: 6,
    marginTop: 2,
    borderTopWidth: 0.5,
    borderTopColor: desktopGlassDividerColor(),
  });

  const [sshStatuses, setSshStatuses] = createStore({
    map: {} as Record<string, SshHostStatus>,
  });
  effect(() => {
    const conn = app.connection();
    if (conn?.transport !== 'ssh' && !app.connections().some(c => c.transport === 'ssh')) return;
    untracked(() => {
      void getSshStatuses()
        .then(map => {
          if (alive()) setSshStatuses('map', map);
        })
        .catch(() => {});
    });
  });
  cleanup(
    subscribeSshStatus(status => {
      if (!alive()) return;
      setSshStatuses('map', prev => ({ ...prev, [status.id]: status }));
    }),
  );

  return (
    <View style={{ gap: 10 }}>
      {/* Top Segmented Tab Strip matching Electron SortableTabsStrip active-pill */}
      <View
        style={{
          flexDirection: 'row',
          backgroundColor: desktopGlassInsetFill(),
          borderRadius: 10,
          padding: 2,
          gap: 2,
        }}
      >
        {(
          [
            ['instance', t('layout.services.instance'), 'connection-local' as const],
            ['usage', t('layout.services.usage'), 'timer' as const],
            ['mcp', 'MCP', 'mcp' as const],
          ] as const
        ).map(([id, label, icon]) => (
          <Button
            testID={`desktop-services-tab-${id}`}
            style={{
              flex: 1,
              height: 30,
              borderRadius: 8,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 6,
              ...desktopGlassSelectionStyle(activeTab() === id, 8),
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={activeTab() === id ? undefined : { backgroundColor: desktopGlassHoverFill() }}
            onPress={() => desktopState.servicesTab.set(id)}
          >
            <Icon name={icon} size={14} color={activeTab() === id ? p().foreground : detailInk()} />
            <Text
              style={{
                fontSize: 12.5,
                fontWeight: activeTab() === id ? '500' : '400',
                color: activeTab() === id ? p().foreground : detailInk(),
              }}
            >
              {label}
            </Text>
          </Button>
        ))}
      </View>

      {/* Instance Tab */}
      <If when={activeTab() === 'instance'}>
        <View style={{ gap: 6 }}>
          <Scroll style={{ maxHeight: 320 }}>
            <View style={{ gap: 4 }}>
              <Each of={desktopInstanceChoices()} key={c => c.id}>
                {conn => {
                  const selected = () => app.connection()?.id === conn().id;
                  const label = () => conn().id === 'local' ? t('desktopHostSwitcher.instance.local') : conn().label;
                  const sshHostId = () => conn().sshHostId ?? (conn().id.startsWith('ssh:') ? conn().id.slice(4) : undefined);
                  const sshStatus = () => {
                    const sid = sshHostId();
                    return sid ? sshStatuses.map()[sid] : undefined;
                  };
                  const connectionDetail = () => {
                    const st = sshStatus();
                    return (st ? formatSshUpdateSummary(st) : '') || conn().url;
                  };
                  const connIcon = () =>
                    desktopHostConnectionIcon({
                      isLocal:
                        conn().transport !== 'relay' &&
                        conn().transport !== 'ssh' &&
                        (conn().id === 'local' || isLoopbackHostUrl(conn().url)),
                      isSsh: conn().transport === 'ssh',
                      isRelay: conn().transport === 'relay',
                    });
                  return (
                    <View
                      testID={`desktop-services-row-${conn().id}`}
                      style={{
                        ...desktopGlassSelectionStyle(selected(), 10),
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 4,
                        paddingRight: 4,
                      }}
                    >
                      <Button
                        testID={`desktop-services-switch-${conn().id}`}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          paddingHorizontal: 10,
                          paddingVertical: 8,
                          borderRadius: 10,
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: 10,
                          backgroundColor: 'transparent',
                          borderWidth: 0,
                          ...DESKTOP_BTN_TRANSITION,
                        }}
                        hoverStyle={{ backgroundColor: selected() ? 'transparent' : desktopGlassHoverFill() }}
                        onPress={() => {
                          desktopState.servicesMenuOpen.set(false);
                          // Re-selecting Local must also check and recover the owned Gateway.
                          if (!selected() || conn().id === 'local') {
                            const target = conn();
                            const targetLabel = label();
                            const sid = sshHostId();
                            if (sid && !isSshPhaseConnected(sshStatus()?.phase)) {
                              desktopShowToast(
                                t('desktopHostSwitcher.startup.connectingTo', { host: target.label || sid }),
                                'info',
                              );
                            }
                            void switchDesktopWindowConnection(target.id, owner).catch(err => {
                              desktopShowToast(
                                sid
                                  ? formatSshErrorMessage(extractSshErrorCode(err))
                                  : t('desktopHostSwitcher.toast.instanceUnreachable', { host: targetLabel }),
                                'error',
                              );
                            });
                          } else {
                            props.onRefresh?.();
                          }
                        }}
                      >
                        <Icon
                          name={connIcon()}
                          size={18}
                          color={selected() && app.online() ? p().foreground : detailInk()}
                        />
                        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                          <Text
                            style={{
                              fontSize: 13,
                              fontWeight: '500',
                              color: p().foreground,
                              numberOfLines: 1,
                              textOverflow: 'ellipsis',
                            }}
                          >
                            {label()}
                          </Text>
                          <If when={!!connectionDetail()}>
                            <Text style={{ fontSize: 11, color: detailInk(), numberOfLines: 1, textOverflow: 'ellipsis' }}>
                              {connectionDetail()}
                            </Text>
                          </If>
                        </View>
                        <If when={selected()}>
                          <Icon name="check" size={14} color={p().primary} />
                        </If>
                      </Button>
                      <If when={sshStatus()?.backgroundUpdate?.state === 'failed' && !!sshHostId()}>
                        <Button
                          testID={`desktop-services-ssh-retry-${conn().id}`}
                          accessibilityLabel={t('desktopHostSwitcher.actions.retry')}
                          style={{
                            width: 26,
                            height: 26,
                            borderRadius: 6,
                            alignItems: 'center',
                            justifyContent: 'center',
                            ...DESKTOP_BTN_TRANSITION,
                          }}
                          hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                          onPress={() => {
                            const sid = sshHostId();
                            if (sid) void retrySshHostUpdate(sid).catch(() => {});
                          }}
                        >
                          <Icon name="refresh" size={13} color={p().error} />
                        </Button>
                      </If>
                      <If when={conn().id !== 'local'}>
                        <Button
                          testID={`desktop-services-remote-desktop-${conn().id}`}
                          accessibilityLabel={t('remoteDesktop.title')}
                          tooltip={t('remoteDesktop.title')}
                          style={{
                            width: 26,
                            height: 26,
                            borderRadius: 6,
                            alignItems: 'center',
                            justifyContent: 'center',
                            ...DESKTOP_BTN_TRANSITION,
                          }}
                          hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                          onPress={() => {
                            desktopState.servicesMenuOpen.set(false);
                            openDesktopRemoteDesktopWindow({ hostId: conn().id, label: label() });
                          }}
                        >
                          <Icon name="computer" size={13} color={detailInk()} />
                        </Button>
                      </If>
                      <Button
                        testID={`desktop-services-open-window-${conn().id}`}
                        accessibilityLabel={t('desktopHostSwitcher.actions.openInNewWindow')}
                        style={{
                          width: 26,
                          height: 26,
                          borderRadius: 6,
                          alignItems: 'center',
                          justifyContent: 'center',
                          ...DESKTOP_BTN_TRANSITION,
                        }}
                        hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                        onPress={() => {
                          desktopState.servicesMenuOpen.set(false);
                          openNewDesktopWindow({ connectionId: conn().id });
                        }}
                      >
                        <Icon name="external-link" size={13} color={detailInk()} />
                      </Button>
                    </View>
                  );
                }}
              </Each>
            </View>
          </Scroll>
          <View style={footerRowContainerStyle()}>
            <Button
              style={{
                ...desktopButtonStyle('ghost', 'sm'),
                paddingHorizontal: 8,
                gap: 6,
              }}
              hoverStyle={desktopButtonHoverStyle('ghost')}
              activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
              onPress={() => desktopOpenAddConnection()}
            >
              <Icon name="add" size={14} color={detailInk()} />
              <Text style={{ fontSize: 12.5, fontWeight: '500', color: p().foreground }}>
                {t('desktopHostSwitcher.actions.addInstance')}
              </Text>
            </Button>
            <Button
              accessibilityLabel={t('sessions.sidebar.footer.actions.settings')}
              style={desktopIconButtonStyle('ghost', 'md')}
              hoverStyle={desktopIconButtonHoverStyle('ghost')}
              activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
              onPress={() => {
                desktopState.servicesMenuOpen.set(false);
                desktopOpenSettings({ page: 'instances' });
              }}
            >
              <Icon name="settings-3" size={14} color={detailInk()} />
            </Button>
          </View>
        </View>
      </If>

      {/* Usage / Rate Limits Tab — aligned with Electron DesktopServicesMenu */}
      <If when={activeTab() === 'usage'}>
        <View style={{ gap: 8 }}>
          <View style={sectionHeaderStyle()}>
            <View style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'baseline', gap: 6 }}>
              <Text style={{ fontSize: 13, fontWeight: '600', color: p().foreground }}>
                {t('header.services.rateLimits')}
              </Text>
              <Text style={{ fontSize: 11, color: p().mutedForeground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                {t('header.services.lastUpdated', { time: lastUpdatedLabel() })}
              </Text>
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <View
                style={{
                  flexDirection: 'row',
                  backgroundColor: desktopGlassInsetFill(),
                  borderRadius: 7,
                  padding: 2,
                  gap: 2,
                }}
              >
                {(
                  [
                    ['usage', t('header.services.used')],
                    ['remaining', t('header.services.remaining')],
                  ] as const
                ).map(([mode, label]) => (
                  <Button
                    style={{
                      height: 22,
                      paddingHorizontal: 7,
                      ...desktopGlassSelectionStyle(st.quotaDisplayMode() === mode, 5),
                      alignItems: 'center',
                      justifyContent: 'center',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={st.quotaDisplayMode() === mode ? undefined : { backgroundColor: desktopGlassHoverFill() }}
                    onPress={() => setSt({ quotaDisplayMode: mode, quotaModePinned: true })}
                  >
                    <Text
                      style={{
                        fontSize: 11,
                        fontWeight: st.quotaDisplayMode() === mode ? '500' : '400',
                        color: st.quotaDisplayMode() === mode ? p().foreground : p().mutedForeground,
                      }}
                    >
                      {label}
                    </Text>
                  </Button>
                ))}
              </View>
              <Button
                accessibilityLabel={t('header.services.refreshRateLimitsAria')}
                style={refreshBtnStyle()}
                hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                onPress={() => void ensureQuotaController()?.refresh(true)}
              >
                <If
                  when={st.quotaSnapshot().loading}
                  else={() => <Icon name="refresh" size={14} color={p().mutedForeground} />}
                >
                  <DesktopSpinner size={13} color={p().mutedForeground} />
                </If>
              </Button>
            </View>
          </View>

          <If when={st.quotaSnapshot().loading && st.quotaSnapshot().groups.length === 0}>
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingVertical: 18 }}>
              <DesktopSpinner size={14} color={p().mutedForeground} />
              <Text style={{ fontSize: 12, color: p().mutedForeground }}>{t('common.loading')}</Text>
            </View>
          </If>

          <If when={!st.quotaSnapshot().loading && st.quotaSnapshot().groups.length === 0}>
            <View style={{ paddingVertical: 16, alignItems: 'center' }}>
              <Text style={{ fontSize: 12.5, color: p().mutedForeground }}>{t('header.services.noRateLimits')}</Text>
            </View>
          </If>

          <If when={st.quotaSnapshot().groups.length > 0}>
            <Scroll style={{ maxHeight: 330 }}>
              <View style={{ gap: 8 }}>
                <Each of={st.quotaSnapshot().groups} key={g => g.id}>
                  {group => {
                    const multi = () => group().rows.some(r => !!r.accountHeading);
                    const cardRefreshKey = () => (!multi() ? (group().refreshKey ?? null) : null);
                    const cardRefreshing = () => {
                      const k = cardRefreshKey();
                      return !!k && refreshingQuotaKeys().includes(k);
                    };
                    return (
                      <View style={{ borderRadius: 12, backgroundColor: desktopGlassInsetFill(), padding: 12, gap: 8 }}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                          <HeaderProviderLogo providerID={group().logoID} />
                          <Text
                            style={{
                              flex: 1,
                              minWidth: 0,
                              fontSize: 13,
                              fontWeight: '500',
                              color: p().foreground,
                              numberOfLines: 1,
                              textOverflow: 'ellipsis',
                            }}
                          >
                            {group().name}
                          </Text>
                          <If when={!!cardRefreshKey()}>
                            <Button
                              testID={`desktop-services-quota-refresh-${group().id}`}
                              disabled={cardRefreshing()}
                              tooltip={t('usageInsights.actions.refreshProvider', { provider: group().name })}
                              accessibilityLabel={t('usageInsights.actions.refreshProvider', { provider: group().name })}
                              style={{
                                width: 24,
                                height: 24,
                                borderRadius: 999,
                                alignItems: 'center',
                                justifyContent: 'center',
                                flexShrink: 0,
                                opacity: cardRefreshing() ? 0.45 : 1,
                                ...DESKTOP_BTN_TRANSITION,
                              }}
                              hoverStyle={cardRefreshing() ? undefined : { backgroundColor: desktopGlassHoverFill() }}
                              onPress={() => {
                                const k = cardRefreshKey();
                                if (k) void ensureQuotaController()?.refreshMagpieItem(k);
                              }}
                            >
                              <If
                                when={cardRefreshing()}
                                else={() => <Icon name="refresh" size={12.5} color={p().mutedForeground} />}
                              >
                                <DesktopSpinner name="refresh" size={12.5} color={p().mutedForeground} />
                              </If>
                            </Button>
                          </If>
                        </View>
                        <If
                          when={group().rows.length > 0}
                          else={() => (
                            <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                              {group().error ?? t('header.services.noRateLimitsReported')}
                            </Text>
                          )}
                        >
                          <UsageRingGrid
                            layout="chat-header"
                            testIDPrefix={`desktop-services-quota-${group().id}`}
                            active={desktopState.servicesMenuOpen() && activeTab() === 'usage'}
                            items={group().rows.map(row => ({
                              key: `${group().id}-${row.key}`,
                              label: formatTitlebarQuotaWindowLabel(row.label),
                              subtitle: row.subtitle,
                              window: row.window,
                              accountHeading: row.accountHeading,
                              refreshKey: row.refreshKey,
                              stale: row.stale || !!group().error || !!row.accountError,
                              accountError: row.accountError,
                            }))}
                            displayMode={st.quotaDisplayMode()}
                            formatReset={win => headerQuotaReset(win, st.quotaSnapshot().timeFormat)}
                            resetsAt={when => t('header.services.resetsAt', { when })}
                            staleLabel={t('settings.usage.magpie.cached')}
                            canRefreshSection={multi() ? s => !!s.refreshKey : undefined}
                            isSectionRefreshing={s =>
                              !!s.refreshKey &&
                              (refreshingQuotaKeys().includes(s.refreshKey) ||
                                (!!group().refreshKey && refreshingQuotaKeys().includes(group().refreshKey!)))
                            }
                            sectionRefreshLabel={s =>
                              t('usageInsights.actions.refreshAccount', { account: s.heading || group().name })
                            }
                            onRefreshSection={
                              multi()
                                ? s => {
                                    if (s.refreshKey) void ensureQuotaController()?.refreshMagpieItem(s.refreshKey);
                                  }
                                : undefined
                            }
                          />
                        </If>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </Scroll>
          </If>

          <If when={Boolean(st.quotaSnapshot().itemError)}>
            <View
              testID="desktop-services-quota-item-error"
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 6,
                paddingHorizontal: 10,
                paddingVertical: 7,
                borderRadius: 10,
                backgroundColor: desktopColorWithAlpha(p().error, p().dark ? 0.16 : 0.1),
              }}
            >
              <Icon name="error-warning" size={13} color={p().error} />
              <Text style={{ flex: 1, minWidth: 0, fontSize: 11.5, color: p().error }}>
                {st.quotaSnapshot().itemError ?? ''}
              </Text>
            </View>
          </If>

          <View style={footerRowContainerStyle()}>
            <Button
              style={{
                ...desktopButtonStyle('ghost', 'sm'),
                paddingHorizontal: 8,
                gap: 6,
              }}
              hoverStyle={desktopButtonHoverStyle('ghost')}
              activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
              onPress={() => {
                desktopState.servicesMenuOpen.set(false);
                desktopOpenMainTab('usage');
              }}
            >
              <Icon name="bar-chart-2" size={14} color={p().mutedForeground} />
              <Text style={{ fontSize: 12.5, fontWeight: '500', color: p().foreground }}>{t('usageInsights.title')}</Text>
              <Icon name="arrow-right-s" size={14} color={p().mutedForeground} />
            </Button>
          </View>
        </View>
      </If>

      {/* MCP Tab */}
      <If when={activeTab() === 'mcp'}>
        <View style={{ gap: 8 }}>
          <View style={sectionHeaderStyle()}>
            <View style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'baseline', gap: 6 }}>
              <Text style={{ fontSize: 13, fontWeight: '600', color: p().foreground }}>{t('mcpDropdown.title')}</Text>
              <If when={!!dirBasename()}>
                <Text style={{ fontSize: 11, color: p().mutedForeground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                  {dirBasename()}
                </Text>
              </If>
            </View>
            <Button
              accessibilityLabel={t('mcpDropdown.actions.refreshAria')}
              style={refreshBtnStyle()}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              onPress={() => void mcpQuery.refetch(true)}
            >
              <If when={mcpLoading()} else={() => <Icon name="refresh" size={14} color={p().mutedForeground} />}>
                <DesktopSpinner size={13} color={p().mutedForeground} />
              </If>
            </Button>
          </View>

          <If when={mcpLoading() && mcpServers().length === 0}>
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingVertical: 14 }}>
              <DesktopSpinner size={14} color={p().mutedForeground} />
              <Text style={{ fontSize: 12, color: p().mutedForeground }}>{t('common.loading')}</Text>
            </View>
          </If>

          <If when={mcpServers().length > 0}>
            <Scroll style={{ maxHeight: 300 }}>
              <View style={{ gap: 4 }}>
                <Each of={mcpServers()} key={s => s.name}>
                  {srv => {
                    const isConnected = () => srv().status === 'connected';
                    const isBusy = () => st.mcpBusyName() === srv().name;
                    return (
                      <View
                        style={{
                          paddingHorizontal: 10,
                          paddingVertical: 8,
                          borderRadius: 10,
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: 8,
                          backgroundColor: desktopGlassInsetFill(),
                          borderWidth: 0,
                        }}
                      >
                        <View
                          style={{
                            width: 7,
                            height: 7,
                            borderRadius: 4,
                            backgroundColor: isConnected()
                              ? p().success
                              : srv().status === 'failed'
                                ? p().error
                                : p().mutedForeground,
                          }}
                        />
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Text
                            style={{
                              fontSize: 12.5,
                              fontWeight: '500',
                              color: p().foreground,
                              numberOfLines: 1,
                              textOverflow: 'ellipsis',
                            }}
                          >
                            {srv().name}
                          </Text>
                          <Text style={{ fontSize: 11, color: p().mutedForeground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                            {srv().error || srv().status}
                          </Text>
                        </View>
                        <Button
                          style={desktopIconButtonStyle('ghost', 'sm')}
                          hoverStyle={desktopIconButtonHoverStyle('ghost')}
                          activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                          onPress={() => { if (!isBusy()) void toggleMcpServer(srv()); }}
                        >
                          <If
                            when={isBusy()}
                            else={<Text style={{ fontSize: 12, color: p().mutedForeground }}>{isConnected() ? '×' : '✓'}</Text>}
                          >
                            <DesktopSpinner size={11} color={p().foreground} />
                          </If>
                        </Button>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </Scroll>
          </If>

          <If when={!mcpLoading() && mcpServers().length === 0}>
            <View style={{ paddingVertical: 14, alignItems: 'center' }}>
              <Text style={{ fontSize: 12.5, color: p().mutedForeground }}>
                {t('mcpDropdown.empty.configureInConfig')}
              </Text>
            </View>
          </If>

          <View style={footerRowContainerStyle()}>
            <Button
              style={{
                ...desktopButtonStyle('ghost', 'sm'),
                paddingHorizontal: 8,
                gap: 6,
              }}
              hoverStyle={desktopButtonHoverStyle('ghost')}
              activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
              onPress={() => {
                desktopState.servicesMenuOpen.set(false);
                desktopOpenSettings({ page: 'mcp' });
              }}
            >
              <Icon name="settings-3" size={14} color={p().mutedForeground} />
              <Text style={{ fontSize: 12.5, fontWeight: '500', color: p().foreground }}>
                {t('sessions.sidebar.footer.actions.settings')}
              </Text>
              <Icon name="arrow-right-s" size={14} color={p().mutedForeground} />
            </Button>
          </View>
        </View>
      </If>
    </View>
  );
}
