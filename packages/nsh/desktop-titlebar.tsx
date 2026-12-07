import {
  cleanup,
  Clipboard,
  computed,
  effect,
  Image,
  keymap,
  platform,
  Scroll,
  signal,
  Storage,
  Text,
  untracked,
  View,
  windowSize,
} from 'nsh';
import { Button, Input, Popover } from 'nsh/base';
import { isAvailable as isDesktopAvailable, titleBar } from 'nsh/desktop';
import { desktopHostConnectionIcon } from '../ui/src/components/desktop/desktopHostConnectionIcon';
import {
  DEFAULT_OPEN_IN_APP_ID,
  OPEN_IN_ALWAYS_AVAILABLE_APP_IDS,
  OPEN_IN_APPS,
  type OpenInApp,
} from '../ui/src/lib/openInApps';
import { formatContextTokens } from '../ui/src/mobile/chat/mobileContextUsage';
import { YuriMark } from './branding';
import { HeaderProviderLogo } from './chat-header-provider-logo';
import {
  createHeaderQuotas,
  headerQuotaReset,
  type HeaderQuotaSnapshot,
} from './chat-header-quota';
import { Icon } from './Icon';
import { t } from './i18n';
import { list, record, text } from './model';
import { native, request } from './runtime';
import { app, captureHostRequest, switchConnection } from './state';
import {
  desktopCurrentDirectory,
  desktopOpenAddConnection,
  desktopOpenCommandPalette,
  desktopOpenMainTab,
  desktopOpenNewSession,
  desktopOpenSession,
  desktopOpenSettings,
  desktopState,
  desktopToggleBottomTerminal,
  desktopToggleBrowserTab,
  desktopToggleContextPanel,
  desktopToggleContextUsageTab,
  desktopToggleSidebar,
  desktopToggleWorkStatus,
  desktopWorkStatusFits,
  type DesktopContextUsage,
} from './desktop-state';
import { DESKTOP_BTN_TRANSITION, DesktopSpinner } from './desktop-motion';
import {
  DESKTOP_GEOMETRY,
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassKbdStyle,
  desktopGlassPopoverStyle,
  desktopPalette,
} from './desktop-theme';
import { NativeShimmerText } from './text-motion';
import { readSessionTitleGeneration } from './text-motion-model';
import { UsageRingGrid } from './usage-ring-grid';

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
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAABGdBTUEAALGPC/xhBQAAACBjSFJNAAB6JgAAgIQAAPoAAACA6AAAdTAAAOpgAAA6mAAAF3CculE8AAAAeGVYSWZNTQAqAAAACAAEARoABQAAAAEAAAA+ARsABQAAAAEAAABGASgAAwAAAAEAAgAAh2kABAAAAAEAAABOAAAAAAAAAJAAAAABAAAAkAAAAAEAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAIKADAAQAAAABAAAAIAAAAAB+C9pSAAAACXBIWXMAABYlAAAWJQFJUiTwAAABnWlUWHRYTUw6Y29tLmFkb2JlLnhtcAAAAAAAPHg6eG1wbWV0YSB4bWxuczp4PSJhZG9iZTpuczptZXRhLyIgeDp4bXB0az0iWE1QIENvcmUgNi4wLjAiPgogICA8cmRmOlJERiB4bWxuczpyZGY9Imh0dHA6Ly93d3cudzMub3JnLzE5OTkvMDIvMjItcmRmLXN5bnRheC1ucyMiPgogICAgICA8cmRmOkRlc2NyaXB0aW9uIHJkZjphYm91dD0iIgogICAgICAgICAgICB4bWxuczpleGlmPSJodHRwOi8vbnMuYWRvYmUuY29tL2V4aWYvMS4wLyI+CiAgICAgICAgIDxleGlmOlBpeGVsWERpbWVuc2lvbj4yNTY8L2V4aWY6UGl4ZWxYRGltZW5zaW9uPgogICAgICAgICA8ZXhpZjpQaXhlbFlEaW1lbnNpb24+MjU2PC9leGlmOlBpeGVsWURpbWVuc2lvbj4KICAgICAgPC9yZGY6RGVzY3JpcHRpb24+CiAgIDwvcmRmOlJERj4KPC94OnhtcG1ldGE+Cl6wHhsAAAXaSURBVFgJ7VddbBRVFP5mdme6dOnu2tZawOAPjfxU+bGQYCRAsvw8qNGEQPTRJ0I0amL0wfjgA/HBR8KLD8YgDxJEUkVFxSYYTSRii6DQQCMGIQqlW7p0u+zMzo/fuTuzO9Nt0Td94CRn7pl7z5zznZ977y5wh/7jDGiz+T979qD5Ujbfd90xlll+stOF1uI40B1+4HhkjnZk9CgLQ9iXp2/BdcbgVc/h0sAgduywudJEMwLY9Of4ugtW5p3CpL7W1jTN88VmjdQYvnDKF1mczkYuNZLeCVg3X8fa9u+nqzUB2HRpdN2pSseRQknPoUL1Jo2ICTrPGcCzdwPdHENcAnicKRqcAk7cpL5J1r0JlAtPYV1XDETM/FtH3m19r+f5by+XjNX/xnmCX3/cCzydi4CKiC7lw+PArhGgoPPFq/6E0+9vwM6d5VBNpuv03cLNfeNTRh9KnJIiV2/PvSngycC5RD+dE5zb3g7s6QESzAZc2l6wuY9SnWIAxv10r81uU85Vt1FvtpEtlc/SMFUkUofeZ2IBta0DWDmXgkfbyTRz1qAYAMczOz3p1elOxYPyEllj421hdELViPO6Kudk3ia3UGe5ABDbvtnJZ52SdYmCZ3stdeexBabFdeAbYopEowtagVUZqFapBrtAGqpiVaFrGgyjZlrmTD5yEqoEJj4iFMuA62i6L3WPZkAiuHgarZ/vbWSBkTzO2rfTR4XOJVJhjfX44MBn+OTocVWbcF5MalxXPeVL6zYonoGo44YOtDI7qHC1lkL5nHnOc+tJRi3K6iygLNGMjt1A1XVV6iUzOvVtAvMlS2I/yBYlRf8MgA6szmXQ1jDfKhSgjft6DRtrkgarAiAw5nI9v2WDSn+Zxfd9DawGxIlPPQUg0A2HGABfEIYlCDU4+q0d8O+jRzHCCFYy+nu4BaeYAoksBCDrPYsXQQ6iitgiSQaS1FHHtMzFil4DpxTl4UhORSn4WOaaiGsbu4iFRkMnYQlEV0oSJQGQ4FyYgSRDjpqPZcCR6EOOWonIEsBqArAIQOMLzw0VXRRERF2VoA6Atk1+MzsASekMJYgaFEeHR4Cr85lNGntYzgKCYd/NSNIDCXr0ZJ2jwTsjSvEMzFQCCVmKHBRahn2DNb4rDRx8pnbXOOIg0JELLMHOF1AUkaRj1V8c2TookkMS83WK9QCVpRwtf5wCykQWRKDyJ44Ytc452QUV6inmN9IDIv/6y2+YLDuqTywBEHxv8rsoxQC4Fpf4cZ2pbJ4/huxXr0EvFmoRCrAIVymLQ3Eid0GJYPsPfISBLwdwi79YQnCqBNS7LQDP5qYSAKEDypOrX4WVWYLsFy+i9cwh6CUmUKIJI2Gq5cSbnLLw849D2Ld3L4olC1u3P0c1ow5Ozgixa3puWChONG1D3eLZUQOglvng+Vp5dBfseesx5/yHyI4cBTL3wsssRGs2g6/ppHijiMLoNSSMNHofy6Nn6SPsAR02nUoTtrDTSrdoi8CTni55rlOsCf1ypaDxlFMNU1epCV5XL6Y6dmOq+BeS48NIlq7Anpjg5dOFbPdDWLQyj/aubnUKSkMKi3NhkUd4kieYtbRbYS0bFAOQKI8NO363z1RJHmamtnlwhGksxV2w/gl29WRtm8kWtWUnRShLnQvXgDOXmLg2HzlvbDiyHD8Y517YP2i4FtueFPbB9FFqKcyobk4A5y7zquUFa7IXojyHoeXmAFcY755vaI6A56Xsofm/7+cmblBTpOldQ5vs3PJDVS+RVSAaus2SpJTO80t4NTNSOQfCDrtFkBevA0ME6HGvPdDpFlekzm7rf3nFQNRQEwBZTL9warObWfx21Uv1+fx1ERqVNampGoOHpF1tsdp07RnoGMxK1vT97rbK4IP6+Tc+fWXVsahaYGL6VO09d//GXHXr7jVeqmuppqU6ff4x0RO6lqRxgxHJpWKSlcw5eWfjq5rq/CdhaL5l6JWxjDc6bP7w5sn+/uMs2B36H2bgb6v9raK0+o9IAAAAAElFTkSuQmCC';

const TERMINAL_DEFAULT_ICON_DATA_URL =
  'data:image/png;base64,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';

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

const OPEN_IN_APP_STORAGE_KEY = 'openInAppId';

function platformOpenInApp(item: OpenInApp): OpenInApp {
  if (isWindows() && item.id === 'finder') {
    return { ...item, label: 'Explorer', appName: 'File Explorer' };
  }
  return item;
}

function fallbackAppIconFor(appEntry: OpenInApp): string | undefined {
  if (appEntry.id === 'finder' && !isWindows()) return FINDER_DEFAULT_ICON_DATA_URL;
  if (appEntry.id === 'terminal' && appEntry.label === 'Terminal') {
    return TERMINAL_DEFAULT_ICON_DATA_URL;
  }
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
  for (const item of installed) {
    if (item.name) byName.set(item.name, item);
  }
  const merged = OPEN_IN_APPS.filter(
    item => byName.has(item.appName) || OPEN_IN_ALWAYS_AVAILABLE_APP_IDS.has(item.id),
  ).map(item => {
    const plat = platformOpenInApp(item);
    const hit = byName.get(item.appName) ?? byName.get(plat.appName);
    const resolved: OpenInApp =
      item.id === 'terminal' && hit?.appName && hit.label
        ? { ...plat, appName: hit.appName, label: hit.label }
        : plat;
    return {
      ...resolved,
      iconDataUrl: hit?.iconDataUrl || undefined,
      fallbackIconDataUrl: fallbackAppIconFor(resolved),
    };
  });
  return merged.length > 0 ? merged : defaultOpenInApps();
}

const openInAppsList = signal<DesktopOpenInAppOption[]>(defaultOpenInApps());
const openInSelectedId = signal<string>(DEFAULT_OPEN_IN_APP_ID);
const openInCacheStale = signal(false);
const openInScanning = signal(false);
let openInInitialized = false;
let openInScanFlight: Promise<void> | undefined;

async function refreshInstalledOpenInApps(force = false): Promise<void> {
  if (openInScanFlight && !force) return openInScanFlight;
  openInScanning.set(true);
  const work = (async () => {
    try {
      const res = (await native('desktop.getInstalledApps', {
        apps: OPEN_IN_APPS.map(item => item.appName),
        force,
      })) as {
        apps?: InstalledAppWire[];
        isCacheStale?: boolean;
      } | null;
      if (res && Array.isArray(res.apps) && res.apps.length > 0) {
        openInAppsList.set(mergeInstalledApps(res.apps));
        openInCacheStale.set(Boolean(res.isCacheStale));
      }
    } catch {
      // Keep always-available defaults (Finder/Explorer + Terminal) when native scan is unavailable.
    } finally {
      openInScanning.set(false);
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
      if (stored && OPEN_IN_APPS.some(item => item.id === stored)) {
        openInSelectedId.set(stored);
      }
    })
    .catch(() => {});
  void refreshInstalledOpenInApps(false);
}

function titleBarLeftInset(): number {
  if (isDesktopAvailable) {
    const tb = titleBar();
    if (tb.left > 0) return tb.left + 8;
  }
  return isMac() ? 78 : 12;
}

function titleBarRightInset(): number {
  if (isDesktopAvailable) {
    const tb = titleBar();
    if (tb.right > 0) return tb.right;
  }
  return 0;
}

export function desktopLeftControlsClearance(): number {
  return titleBarLeftInset() + (isWindows() ? 104 : 72);
}

export function DesktopWindowsWindowControls(props: { visible?: boolean }) {
  const p = () => desktopPalette();
  const closeHovered = signal(false);
  const btnStyle = () => ({
    width: 44,
    height: DESKTOP_GEOMETRY.headerHeight,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
    ...DESKTOP_BTN_TRANSITION,
  });
  return (
    <If when={isWindows() && props.visible !== false}>
      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
        <View
          desktop={{ windowDrag: false, windowControl: 'minimize' }}
          style={btnStyle()}
          hoverStyle={{ backgroundColor: p().hover }}
        >
          <Icon name="subtract" size={14} color={p().foreground} />
        </View>
        <View
          desktop={{ windowDrag: false, windowControl: 'maximize' }}
          style={btnStyle()}
          hoverStyle={{ backgroundColor: p().hover }}
        >
          <Icon name="checkbox-blank" size={12} color={p().foreground} />
        </View>
        <View
          desktop={{ windowDrag: false, windowControl: 'close' }}
          onMouseEnter={() => closeHovered.set(true)}
          onMouseLeave={() => closeHovered.set(false)}
          style={btnStyle()}
          hoverStyle={{ backgroundColor: p().error }}
        >
          <Icon name="close" size={14} color={closeHovered() ? '#FFFFFF' : p().foreground} />
        </View>
      </View>
    </If>
  );
}

export function DesktopTitlebarLeftControls(props: {
  onOpenAppMenu?: () => void;
}) {
  const p = () => desktopPalette();
  const iconBtnStyle = () => ({
    width: 28,
    height: 28,
    borderRadius: 6,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
    ...DESKTOP_BTN_TRANSITION,
  });
  const controlsWidth = () => (isWindows() ? 108 : 74);
  const dockedRight = () => desktopState.sidebarOpen();
  return (
    <View
      testID="desktop-titlebar-left-controls"
      desktop={{ windowDrag: false }}
      style={{
        position: 'absolute',
        left: dockedRight()
          ? Math.max(titleBarLeftInset(), desktopState.sidebarWidth() - controlsWidth())
          : 0,
        top: 0,
        zIndex: 30,
        height: DESKTOP_GEOMETRY.headerHeight,
        paddingLeft: dockedRight() ? 4 : titleBarLeftInset(),
        paddingRight: dockedRight() ? 10 : 8,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
      }}
    >
      <If when={isWindows()}>
        <Button
          testID="desktop-app-menu-button"
          accessibilityLabel={t('header.actions.openAppMenuAria')}
          style={iconBtnStyle()}
          hoverStyle={{ backgroundColor: p().hover }}
          onPress={() => props.onOpenAppMenu?.()}
        >
          <Icon name="menu-2" size={17} color={p().mutedForeground} />
        </Button>
      </If>

      <Button
        testID="desktop-global-search-button"
        accessibilityLabel={t('helpDialog.item.openCommandPalette')}
        style={iconBtnStyle()}
        hoverStyle={{ backgroundColor: p().hover }}
        onPress={() => desktopOpenCommandPalette(true)}
      >
        <Icon name="search" size={16} color={p().mutedForeground} />
      </Button>

      <Button
        testID="desktop-sidebar-toggle-button"
        accessibilityLabel={t('header.actions.openSessionsAria')}
        style={iconBtnStyle()}
        hoverStyle={{ backgroundColor: p().hover }}
        onPress={desktopToggleSidebar}
      >
        <Icon name="layout-left" size={16} color={p().mutedForeground} />
      </Button>
    </View>
  );
}

export function DesktopSidebarTopBar() {
  const p = () => desktopPalette();
  const brandName = signal('Yuri');

  effect(() => {
    const transportID = app.connection()?.transportID;
    let cancelled = false;
    cleanup(() => {
      cancelled = true;
    });
    if (!transportID) {
      untracked(() => brandName.set('Yuri'));
      return;
    }
    void Storage.getItem(`sidebar-brand-transport-v1.${transportID}`)
      .then(raw => {
        if (cancelled) return;
        if (!raw) {
          brandName.set('Yuri');
          return;
        }
        try {
          const parsed = JSON.parse(raw) as { sidebarBrandName?: unknown };
          const next =
            typeof parsed.sidebarBrandName === 'string'
              ? parsed.sidebarBrandName.trim()
              : '';
          brandName.set(next || 'Yuri');
        } catch {
          brandName.set('Yuri');
        }
      })
      .catch(() => {
        if (!cancelled) brandName.set('Yuri');
      });
  });

  return (
    <View
      testID="desktop-sidebar-topbar"
      desktop={{ windowDrag: true }}
      style={{
        height: DESKTOP_GEOMETRY.headerHeight,
        flexShrink: 0,
        flexDirection: 'row',
        alignItems: 'center',
        paddingLeft: titleBarLeftInset(),
        paddingRight: isWindows() ? 114 : 80,
        overflow: 'hidden',
      }}
    >
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 6,
          minWidth: 0,
          flexShrink: 1,
        }}
      >
        <YuriMark pixelSize={18} decorative />
        <Text
          style={{
            fontSize: 13,
            fontWeight: '600',
            color: p().sidebarInk,
            flexShrink: 1,
            minWidth: 0,
            numberOfLines: 1,
            textOverflow: 'ellipsis',
          }}
        >
          {brandName()}
        </Text>
      </View>
    </View>
  );
}

function DesktopOpenInAppIcon(props: { app: DesktopOpenInAppOption }) {
  const p = () => desktopPalette();
  const failed = signal(false);
  effect(() => {
    props.app.iconDataUrl;
    props.app.fallbackIconDataUrl;
    untracked(() => failed.set(false));
  });
  const src = () => props.app.iconDataUrl || props.app.fallbackIconDataUrl;
  const initial = () => props.app.label.trim().slice(0, 1).toUpperCase() || '?';

  return (
    <If
      when={!!src() && !failed()}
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
          <Text style={{ fontSize: 9, fontWeight: '600', color: p().mutedForeground }}>
            {initial()}
          </Text>
        </View>
      )}
    >
      <Image
        src={src()!}
        fadeDuration={0}
        onError={() => failed.set(true)}
        style={{ width: 16, height: 16, borderRadius: 3 }}
      />
    </If>
  );
}

function DesktopOpenInAppButton(props: { directory: () => string }) {
  const p = () => desktopPalette();
  const menuOpen = signal(false);
  ensureOpenInAppsInitialized();

  const apps = () => openInAppsList();
  const selectedApp = computed<DesktopOpenInAppOption | null>(() => {
    const listItems = apps();
    const id = openInSelectedId();
    return (
      listItems.find(item => item.id === id) ??
      listItems.find(item => item.id === DEFAULT_OPEN_IN_APP_ID) ??
      listItems[0] ??
      null
    );
  });

  const openIn = (item: DesktopOpenInAppOption) => {
    const dir = props.directory();
    if (!dir) return;
    if (item.id === 'finder') {
      void native('desktop.revealInFolder', { path: dir }).catch(() => {
        void native('desktop.openInApp', {
          path: dir,
          app: item.appName,
          appId: item.id,
        }).catch(() => {});
      });
      return;
    }
    void native('desktop.openInApp', {
      path: dir,
      app: item.appName,
      appId: item.id,
    }).catch(() => {});
  };

  const selectAndOpen = (item: DesktopOpenInAppOption) => {
    menuOpen.set(false);
    openInSelectedId.set(item.id);
    void Storage.setItem(OPEN_IN_APP_STORAGE_KEY, item.id).catch(() => {});
    openIn(item);
  };

  const copyPath = () => {
    menuOpen.set(false);
    const dir = props.directory();
    if (dir) void Clipboard.writeText(dir).catch(() => {});
  };

  const rowStyle = () => ({
    height: 30,
    paddingHorizontal: 8,
    borderRadius: 8,
    flexDirection: 'row' as const,
    alignItems: 'center' as const,
    gap: 8,
    ...DESKTOP_BTN_TRANSITION,
  });

  const pillBorderColor = () =>
    p().dark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.12)';

  return (
    <View
      testID="desktop-header-open-in-app"
      style={{
        width: 48,
        height: 28,
        paddingHorizontal: 4,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: pillBorderColor(),
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: menuOpen() ? p().selection : 'transparent',
        ...DESKTOP_BTN_TRANSITION,
      }}
      hoverStyle={{ backgroundColor: menuOpen() ? p().selection : p().hover }}
    >
      <Button
        testID="desktop-header-open-in-app-launch"
        accessibilityLabel={
          selectedApp()
            ? t('openInApp.actions.openInAria', { app: selectedApp()!.label })
            : t('openInApp.actions.copyPath')
        }
        style={{
          width: 28,
          height: 26,
          alignItems: 'center',
          justifyContent: 'center',
          opacity: openInScanning() ? 0.65 : 1,
        }}
        onPress={() => {
          const item = selectedApp();
          if (item) openIn(item);
          else copyPath();
        }}
      >
        <If
          when={!!selectedApp()}
          else={() => <Icon name="file-copy" size={16} color={p().foreground} />}
        >
          <DesktopOpenInAppIcon app={selectedApp()!} />
        </If>
      </Button>

      <Popover
        open={menuOpen()}
        placement="bottom"
        align="end"
        offset={4}
        margin={8}
        closeOnEscape
        closeOnPressOutside
        onOpenChange={e => menuOpen.set(e.open)}
        popupStyle={{
          ...desktopGlassPopoverStyle(14),
          width: 224,
          maxHeight: 360,
          padding: 6,
          transformOrigin: 'top right',
          transitionProperty: 'opacity, transform',
          transitionDuration: '150ms',
          transitionTimingFunction: 'ease-out',
        }}
        popupStartingClass="opacity-0 scale-95"
        popupEndingClass="opacity-0 scale-95"
        trigger={
          <View
            testID="desktop-header-open-in-app-chevron"
            role="button"
            accessibilityLabel={t('openInApp.actions.chooseAppAria')}
            style={{
              width: 12,
              height: 26,
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Icon name="arrow-down-s" size={10} color={p().mutedForeground} />
          </View>
        }
      >
        <Scroll style={{ maxHeight: 344 }}>
          <View testID="desktop-header-open-in-app-menu" style={{ gap: 1 }}>
            <Button
              testID="desktop-open-in-app-copy-path"
              style={rowStyle()}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              onPress={copyPath}
            >
              <Icon name="file-copy" size={15} color={p().mutedForeground} />
              <Text style={{ flex: 1, fontSize: 13, color: p().foreground }}>
                {t('openInApp.actions.copyPath')}
              </Text>
            </Button>

            <View
              style={{
                height: 0.5,
                backgroundColor: desktopGlassDividerColor(),
                marginVertical: 4,
                marginHorizontal: 6,
              }}
            />

            <Each of={apps()} key={item => item.id}>
              {item => {
                const isSelected = () => selectedApp()?.id === item().id;
                return (
                  <Button
                    testID={`desktop-open-in-app-${item().id}`}
                    style={rowStyle()}
                    hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                    onPress={() => selectAndOpen(item())}
                  >
                    <DesktopOpenInAppIcon app={item()} />
                    <Text
                      style={{
                        flex: 1,
                        fontSize: 13,
                        color: p().foreground,
                        numberOfLines: 1,
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {item().label}
                    </Text>
                    <If when={isSelected()}>
                      <Icon name="check" size={14} color={p().primary} />
                    </If>
                  </Button>
                );
              }}
            </Each>

            <If when={openInCacheStale()}>
              <View
                style={{
                  height: 0.5,
                  backgroundColor: desktopGlassDividerColor(),
                  marginVertical: 4,
                  marginHorizontal: 6,
                }}
              />
              <Button
                style={rowStyle()}
                hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                onPress={() => {
                  menuOpen.set(false);
                  void refreshInstalledOpenInApps(true);
                }}
              >
                <Icon name="refresh" size={15} color={p().mutedForeground} />
                <Text style={{ flex: 1, fontSize: 13, color: p().foreground }}>
                  {t('openInApp.actions.refreshApps')}
                </Text>
              </Button>
            </If>
          </View>
        </Scroll>
      </Popover>
    </View>
  );
}

function DesktopGitHubControl() {
  const p = () => desktopPalette();
  const auth = signal<GitHubAuthState>({
    connected: false,
    avatarUrl: null,
    login: null,
    accounts: [],
  });
  const menuOpen = signal(false);
  const switching = signal(false);

  let loadSeq = 0;
  let alive = true;
  cleanup(() => {
    alive = false;
    loadSeq++;
  });

  function parseGitHubAuth(payload: unknown): GitHubAuthState {
    const raw = record(payload);
    const connected = raw.connected === true;
    const user = record(raw.user);
    const accounts: GitHubAccountEntry[] = list(raw.accounts).map(entry => {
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
    }).filter(entry => !!entry.id);
    return {
      connected,
      avatarUrl: connected ? text(user.avatarUrl) || null : null,
      login: connected ? text(user.login) || null : null,
      accounts,
    };
  }

  effect(() => {
    const conn = app.connection();
    if (!conn) {
      untracked(() =>
        auth.set({ connected: false, avatarUrl: null, login: null, accounts: [] }),
      );
      return;
    }
    const seq = ++loadSeq;
    const req = captureHostRequest();
    void req('/api/github/auth/status')
      .then(res => {
        if (!alive || seq !== loadSeq) return;
        auth.set(parseGitHubAuth(res));
      })
      .catch(() => {
        if (!alive || seq !== loadSeq) return;
        auth.set({ connected: false, avatarUrl: null, login: null, accounts: [] });
      });
  });

  const switchAccount = async (accountId: string) => {
    if (switching()) return;
    switching.set(true);
    try {
      const req = captureHostRequest();
      const res = await req('/api/github/auth/activate', 'POST', { accountId });
      if (alive) {
        auth.set(parseGitHubAuth(res));
        menuOpen.set(false);
      }
    } catch {
      // Ignore failed switch; keep current account.
    } finally {
      if (alive) switching.set(false);
    }
  };

  const avatarContent = () => (
    <If
      when={!!auth().avatarUrl}
      else={() => <Icon name="github-fill" size={14} color={p().foreground} />}
    >
      <Image
        src={auth().avatarUrl!}
        fadeDuration={0}
        style={{ width: 24, height: 24, borderRadius: 12, objectFit: 'cover' }}
      />
    </If>
  );

  return (
    <If when={auth().connected}>
      <If
        when={auth().accounts.length > 1}
        else={() => (
          <View
            testID="desktop-header-github-avatar"
            accessibilityLabel={
              auth().login
                ? t('header.github.connectedWithLogin', { login: auth().login! })
                : t('header.github.connected')
            }
            style={{
              width: 24,
              height: 24,
              borderRadius: 12,
              borderWidth: 1,
              borderColor: p().border,
              backgroundColor: p().muted,
              overflow: 'hidden',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            {avatarContent()}
          </View>
        )}
      >
        <Popover
          open={menuOpen()}
          placement="bottom"
          align="end"
          offset={4}
          margin={8}
          closeOnEscape
          closeOnPressOutside
          onOpenChange={e => menuOpen.set(e.open)}
          popupStyle={{
            ...desktopGlassPopoverStyle(14),
            width: 256,
            padding: 6,
            transformOrigin: 'top right',
            transitionProperty: 'opacity, transform',
            transitionDuration: '150ms',
            transitionTimingFunction: 'ease-out',
          }}
          popupStartingClass="opacity-0 scale-95"
          popupEndingClass="opacity-0 scale-95"
          trigger={
            <View
              testID="desktop-header-github-switcher"
              role="button"
              accessibilityLabel={
                auth().login
                  ? t('header.github.connectedWithLogin', { login: auth().login! })
                  : t('header.github.connected')
              }
              style={{
                width: 24,
                height: 24,
                borderRadius: 12,
                borderWidth: 1,
                borderColor: p().border,
                backgroundColor: p().muted,
                overflow: 'hidden',
                alignItems: 'center',
                justifyContent: 'center',
                opacity: switching() ? 0.5 : 1,
                ...DESKTOP_BTN_TRANSITION,
              }}
            >
              {avatarContent()}
            </View>
          }
        >
          <View style={{ gap: 2 }}>
            <Text
              style={{
                fontSize: 12,
                fontWeight: '600',
                color: p().foreground,
                paddingHorizontal: 8,
                paddingVertical: 6,
              }}
            >
              {t('header.github.accountsTitle')}
            </Text>
            <View
              style={{
                height: 0.5,
                backgroundColor: desktopGlassDividerColor(),
                marginBottom: 4,
                marginHorizontal: 6,
              }}
            />
            <Each of={auth().accounts} key={acc => acc.id}>
              {account => {
                const isCurrent = () => account().current === true;
                const sourceLabel = () =>
                  account().source === 'gh-cli'
                    ? t('header.github.accountSource.cli')
                    : t('header.github.accountSource.oauth');
                return (
                  <Button
                    style={{
                      paddingHorizontal: 8,
                      paddingVertical: 6,
                      borderRadius: 8,
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 8,
                      backgroundColor: isCurrent() ? desktopGlassActiveFill() : 'transparent',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                    onPress={() => {
                      if (!isCurrent()) void switchAccount(account().id);
                      else menuOpen.set(false);
                    }}
                  >
                    <View
                      style={{
                        width: 24,
                        height: 24,
                        borderRadius: 12,
                        borderWidth: 1,
                        borderColor: p().border,
                        backgroundColor: p().muted,
                        overflow: 'hidden',
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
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
                      <Text
                        style={{
                          fontSize: 13,
                          color: p().foreground,
                          numberOfLines: 1,
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {account().user?.name?.trim() || account().user?.login || 'GitHub'}
                      </Text>
                      <If when={!!account().user?.login}>
                        <Text
                          style={{
                            fontSize: 11,
                            color: p().mutedForeground,
                            numberOfLines: 1,
                            textOverflow: 'ellipsis',
                          }}
                        >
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

export function DesktopHeader(props: {
  sessionTitle?: string;
  contextUsage?: DesktopContextUsage | null;
  onRefresh?: () => void;
}) {
  const p = () => desktopPalette();
  const contextHover = signal(false);
  const switcherQuery = signal('');
  const switcherIndex = signal(0);
  const moreMenuOpen = signal(false);

  const leftSpacerWidth = () =>
    desktopState.sidebarOpen() ? 0 : desktopLeftControlsClearance();

  const activeChat = () => desktopState.activeChat();
  const activeConnection = () => app.connection();
  const activeDir = () => desktopCurrentDirectory(app.projects());

  const activeSession = computed(() => {
    const chat = activeChat();
    if (chat?.kind !== 'session') return null;
    return app.sessions().find(item => item.id === chat.id) ?? null;
  });

  const headerTitleExpired = signal(0);
  effect(() => {
    const { active, expiresAt } = readSessionTitleGeneration(activeSession()?.metadata);
    if (!active || expiresAt <= 0) return;
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) {
      untracked(() => headerTitleExpired.set(expiresAt));
      return;
    }
    const timer = setTimeout(() => headerTitleExpired.set(expiresAt), remaining);
    return () => clearTimeout(timer);
  });
  const headerTitleGenerating = computed(() => {
    const { active, expiresAt } = readSessionTitleGeneration(activeSession()?.metadata);
    return active && expiresAt > Date.now() && headerTitleExpired() !== expiresAt;
  });

  const headerTitle = computed(() => {
    if (desktopState.newSessionDraftOpen() && !activeChat()) {
      return t('sessions.switcher.draftTitle');
    }
    if (props.sessionTitle && props.sessionTitle.trim()) return props.sessionTitle;
    const chat = activeChat();
    if (chat?.title) return chat.title;
    const project = app.projects().find(item => item.path === activeDir());
    return project?.name ?? 'Yuri';
  });

  const filteredSessions = computed(() => {
    const q = switcherQuery().trim().toLowerCase();
    const listItems = app.sessions().slice(0, 40);
    if (!q) return listItems.slice(0, 12);
    return listItems
      .filter(s => s.title.toLowerCase().includes(q) || s.directory.toLowerCase().includes(q))
      .slice(0, 12);
  });

  const selectSwitcherSession = (
    session: (typeof app.sessions extends () => (infer T)[] ? T : never) | undefined,
  ) => {
    if (!session) return;
    switcherQuery.set('');
    switcherIndex.set(0);
    desktopState.sessionSwitcherOpen.set(false);
    desktopOpenSession(session);
  };

  effect(() => {
    switcherQuery();
    if (desktopState.sessionSwitcherOpen()) {
      untracked(() => switcherIndex.set(0));
    }
  });

  effect(() => {
    if (!desktopState.sessionSwitcherOpen()) return;
    const unbinds = [
      keymap.bind(
        'arrowdown',
        () => {
          const len = filteredSessions().length;
          if (len > 0) switcherIndex.set((switcherIndex() + 1) % len);
        },
        { when: 'always', repeat: true },
      ),
      keymap.bind(
        'arrowup',
        () => {
          const len = filteredSessions().length;
          if (len > 0) switcherIndex.set((switcherIndex() - 1 + len) % len);
        },
        { when: 'always', repeat: true },
      ),
      keymap.bind(
        'enter',
        () => {
          selectSwitcherSession(filteredSessions()[switcherIndex()]);
        },
        { when: 'always' },
      ),
    ];
    cleanup(() => {
      for (const unbind of unbinds) unbind();
    });
  });

  const runMoreAction = (action: () => void) => {
    moreMenuOpen.set(false);
    action();
  };

  const openServicesFromMenu = (tab: 'instance' | 'usage') => {
    moreMenuOpen.set(false);
    desktopState.servicesTab.set(tab);
    desktopState.servicesMenuOpen.set(true);
  };

  const popoverTransition = (origin: 'top left' | 'top right') => ({
    transformOrigin: origin,
    transitionProperty: 'opacity, transform' as const,
    transitionDuration: '150ms' as const,
    transitionTimingFunction: 'ease-out' as const,
  });

  const menuItemRowStyle = () => ({
    height: 30,
    paddingHorizontal: 8,
    borderRadius: 8,
    flexDirection: 'row' as const,
    alignItems: 'center' as const,
    gap: 8,
    ...DESKTOP_BTN_TRANSITION,
  });

  const isLocalHost = computed(() => {
    const conn = activeConnection();
    if (!conn) return true;
    if (conn.transport === 'relay') return false;
    return conn.id === 'local' || isLoopbackHostUrl(conn.url);
  });

  const currentInstanceLabel = () => {
    const conn = activeConnection();
    if (!conn || conn.id === 'local') return t('desktopHostSwitcher.instance.local');
    return conn.label || t('desktopHostSwitcher.title');
  };

  const isBrowserTabActive = computed(() => {
    if (!desktopState.contextPanelOpen()) return false;
    const activeId = desktopState.activeContextTabId();
    const tab = desktopState.contextTabs().find(item => item.id === activeId);
    return tab?.kind === 'browser';
  });

  const isContextTabActive = computed(() => {
    const chat = activeChat();
    if (!chat || chat.kind !== 'session') return false;
    return (
      desktopState.contextPanelOpen() &&
      desktopState.activeContextTabId() === `context:${chat.id}`
    );
  });

  const toggleContextUsageTab = () => {
    const chat = activeChat();
    if (!chat || chat.kind !== 'session') return;
    desktopToggleContextUsageTab(chat.id, chat.directory, t('contextPanel.mode.context'));
  };

  const workStatusFits = computed(() => desktopWorkStatusFits(windowSize().width));
  const workStatusSelected = computed(
    () =>
      (desktopState.workStatusPanelEnabled() && workStatusFits()) ||
      desktopState.workStatusOverlayOpen(),
  );

  const iconBtnStyle = (pressed = false) => ({
    width: 28,
    height: 28,
    borderRadius: 6,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
    backgroundColor: pressed ? p().selection : 'transparent',
    ...DESKTOP_BTN_TRANSITION,
  });

  const showHostButton = computed(() => {
    const conn = activeConnection();
    const hasSavedHosts = app.connections().some(c => c.id !== 'local');
    return !(isLocalHost() && (!conn || conn.id === 'local') && !hasSavedHosts);
  });

  const hostButtonIcon = computed(() => {
    const conn = activeConnection();
    return desktopHostConnectionIcon({
      isLocal: isLocalHost(),
      isSsh: false,
      isRelay: conn?.transport === 'relay',
    });
  });

  const showContextUsage = computed(
    () =>
      activeChat()?.kind === 'session' &&
      !activeChat()?.remote &&
      props.contextUsage != null,
  );

  // Subtle ContextUsageDisplay ring: 18x18 viewBox, strokeWidth 2, visible track & muted arc matching Electron
  const contextRingSrc = computed(() => {
    const usage = props.contextUsage;
    const progressPct = !usage || usage.pending ? 0 : Math.max(0, Math.min(100, usage.percentage));
    const size = 18;
    const strokeWidth = 2;
    const r = (size - strokeWidth) / 2;
    const c = 2 * Math.PI * r;
    const offset = c * (1 - progressPct / 100);
    const track = p().dark ? 'rgba(255, 255, 255, 0.20)' : 'rgba(0, 0, 0, 0.16)';
    const stroke = p().dark ? '#A0A0A0' : p().mutedForeground;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 ${size} ${size}"><circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="${track}" stroke-width="${strokeWidth}"/><circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="${stroke}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}" transform="rotate(-90 ${size / 2} ${size / 2})"/></svg>`;
    return `data:image/svg+xml,${encodeURIComponent(svg)}`;
  });

  const contextPercentText = computed(() => {
    const usage = props.contextUsage;
    if (!usage) return '';
    if (usage.pending) return t('contextUsage.pending');
    return `${Math.min(usage.percentage, 999).toFixed(1)}%`;
  });

  const contextUsedLimitText = computed(() => {
    const usage = props.contextUsage;
    if (!usage) return '';
    const used = usage.pending ? '—' : formatContextTokens(usage.totalTokens);
    const limit = formatContextTokens(usage.contextLimit);
    return `${used} / ${limit}`;
  });

  return (
    <View
      testID="desktop-header"
      desktop={{ windowDrag: true }}
      style={{
        height: DESKTOP_GEOMETRY.headerHeight,
        flexShrink: 0,
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: p().background,
        paddingLeft: 8,
        paddingRight: isWindows() && !desktopState.contextPanelOpen() ? titleBarRightInset() : 12,
      }}
    >
      <View
        desktop={{ windowDrag: false }}
        style={{
          width: leftSpacerWidth(),
          flexShrink: 0,
        }}
      />

      <View
        desktop={{ windowDrag: false }}
        style={{
          flex: 1,
          minWidth: 0,
          overflow: 'hidden',
          flexDirection: 'row',
          alignItems: 'center',
          gap: 6,
        }}
      >
        <Popover
          open={desktopState.sessionSwitcherOpen()}
          placement="bottom"
          align="start"
          offset={4}
          margin={8}
          closeOnEscape
          closeOnPressOutside
          onOpenChange={e => {
            if (!e.open) switcherQuery.set('');
            desktopState.sessionSwitcherOpen.set(e.open);
          }}
          popupStyle={{
            ...desktopGlassPopoverStyle(16),
            width: 320,
            maxHeight: 380,
            padding: 10,
            ...popoverTransition('top left'),
          }}
          popupStartingClass="opacity-0 scale-95"
          popupEndingClass="opacity-0 scale-95"
          trigger={
            <View
              testID="desktop-session-title-button"
              role="button"
              accessibilityLabel={t('sessions.switcher.openAria')}
              style={{
                height: 32,
                maxWidth: '100%',
                minWidth: 0,
                flexShrink: 1,
                paddingHorizontal: 10,
                borderRadius: 6,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 6,
                backgroundColor: desktopState.sessionSwitcherOpen() ? p().selection : 'transparent',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: p().hover }}
              activeStyle={{ backgroundColor: p().selection }}
            >
              <NativeShimmerText
                active={headerTitleGenerating()}
                text={headerTitle()}
                shimmerBaseColor={p().mutedForeground}
                highlightColor={p().foreground}
                style={{
                  fontSize: 14,
                  fontWeight: '400',
                  color: p().foreground,
                  flexShrink: 1,
                  minWidth: 0,
                  numberOfLines: 1,
                  textOverflow: 'ellipsis',
                }}
              />
            </View>
          }
        >
          <View testID="desktop-session-switcher-popover" style={{ gap: 6 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Input
                autoFocus
                value={switcherQuery()}
                onChange={e => switcherQuery.set(e.value)}
                onSubmit={() => selectSwitcherSession(filteredSessions()[switcherIndex()])}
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
                  switcherQuery.set('');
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
                    const isSelected = () =>
                      activeChat()?.kind === 'session' && activeChat()?.id === session().id;
                    const isFocused = () => switcherIndex() === idx();
                    return (
                      <Button
                        onMouseEnter={() => switcherIndex.set(idx())}
                        style={{
                          paddingHorizontal: 10,
                          paddingVertical: 7,
                          borderRadius: 10,
                          flexDirection: 'row',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          backgroundColor: isSelected()
                            ? desktopGlassActiveFill()
                            : isFocused()
                              ? desktopGlassHoverFill()
                              : 'transparent',
                          ...DESKTOP_BTN_TRANSITION,
                        }}
                        hoverStyle={{
                          backgroundColor: isSelected()
                            ? desktopGlassActiveFill()
                            : desktopGlassHoverFill(),
                        }}
                        onPress={() => selectSwitcherSession(session())}
                      >
                        <Text
                          style={{
                            fontSize: 13,
                            color: p().foreground,
                            flex: 1,
                            numberOfLines: 1,
                            textOverflow: 'ellipsis',
                          }}
                        >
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

        <If when={!!activeChat()?.remote}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 0 }}>
            <Icon name="computer" size={12} color={p().mutedForeground} />
            <Text
              style={{
                fontSize: 12,
                color: p().mutedForeground,
                maxWidth: 100,
                numberOfLines: 1,
                textOverflow: 'ellipsis',
              }}
            >
              {activeChat()?.remote?.hostId ?? ''}
            </Text>
          </View>
        </If>
      </View>

      {/* Top-Right Controls — exact 1:1 order and geometry with Electron Header.tsx:
          1. Session overflow menu (···)
          2. ContextUsageDisplay (subtle ring + hover/pressed % and used/limit)
          3. WorkStatusToggle (settings-2)
          4. OpenInAppButton (48x28 split pill with real app icon + chevron)
          5. DesktopCurrentHostButton (48x28 pill with connection-* icon + chevron) + Services Popover
          6. Right workbench panel toggle (folder-3)
          7. DesktopGitHubControl (24x24 circular avatar / account switcher)
          8. WindowsWindowControls (Windows only when right panel closed) */}
      <View
        desktop={{ windowDrag: false }}
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 4,
          flexShrink: 0,
          paddingLeft: 6,
        }}
      >
        {/* 1. Session overflow menu (···) */}
        <Popover
          open={moreMenuOpen()}
          placement="bottom"
          align="end"
          offset={4}
          margin={8}
          closeOnEscape
          closeOnPressOutside
          onOpenChange={e => moreMenuOpen.set(e.open)}
          popupStyle={{
            ...desktopGlassPopoverStyle(14),
            minWidth: 232,
            padding: 6,
            ...popoverTransition('top right'),
          }}
          popupStartingClass="opacity-0 scale-95"
          popupEndingClass="opacity-0 scale-95"
          trigger={
            <View
              testID="desktop-header-more-button"
              role="button"
              accessibilityLabel={t('header.actions.sessionMenuAria')}
              style={{
                width: 32,
                height: 32,
                borderRadius: 6,
                alignItems: 'center',
                justifyContent: 'center',
                backgroundColor: moreMenuOpen() ? p().selection : 'transparent',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: p().hover }}
              activeStyle={{ backgroundColor: p().selection }}
            >
              <Icon name="more-2" size={18} color={p().mutedForeground} />
            </View>
          }
        >
          <View testID="desktop-header-more-menu" style={{ gap: 1 }}>
            <Button
              testID="desktop-header-menu-services"
              style={menuItemRowStyle()}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              onPress={() => openServicesFromMenu('instance')}
            >
              <Icon name="stack" size={14} color={p().mutedForeground} />
              <Text
                style={{
                  flex: 1,
                  fontSize: 13,
                  color: p().foreground,
                  numberOfLines: 1,
                  textOverflow: 'ellipsis',
                }}
              >
                {t('header.actions.sessionMenu.servicesWithInstance', {
                  current: currentInstanceLabel(),
                })}
              </Text>
              <View style={{ ...desktopGlassKbdStyle(), paddingHorizontal: 5, paddingVertical: 1 }}>
                <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                  {keymap.label('mod+shift+s')}
                </Text>
              </View>
            </Button>

            <Button
              testID="desktop-header-menu-usage"
              style={menuItemRowStyle()}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              onPress={() => openServicesFromMenu('usage')}
            >
              <Icon name="timer" size={14} color={p().mutedForeground} />
              <Text style={{ flex: 1, fontSize: 13, color: p().foreground }}>
                {t('header.actions.sessionMenu.viewUsage')}
              </Text>
              <View style={{ ...desktopGlassKbdStyle(), paddingHorizontal: 5, paddingVertical: 1 }}>
                <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                  {keymap.label('mod+shift+c')}
                </Text>
              </View>
            </Button>

            <View
              style={{
                height: 0.5,
                backgroundColor: desktopGlassDividerColor(),
                marginVertical: 4,
                marginHorizontal: 6,
              }}
            />

            <Button
              testID="desktop-header-menu-terminal"
              style={menuItemRowStyle()}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              onPress={() => runMoreAction(desktopToggleBottomTerminal)}
            >
              <Icon name="terminal-box" size={14} color={p().mutedForeground} />
              <Text style={{ flex: 1, fontSize: 13, color: p().foreground }}>
                {t('header.actions.toggleTerminalPanel')}
              </Text>
              <View style={{ ...desktopGlassKbdStyle(), paddingHorizontal: 5, paddingVertical: 1 }}>
                <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                  {keymap.label('mod+j')}
                </Text>
              </View>
            </Button>

            <Button
              testID="desktop-header-menu-browser"
              style={menuItemRowStyle()}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              onPress={() =>
                runMoreAction(() =>
                  desktopToggleBrowserTab(activeDir(), t('contextPanel.mode.browser')),
                )
              }
            >
              <Icon name="global" size={14} color={p().mutedForeground} />
              <Text style={{ flex: 1, fontSize: 13, color: p().foreground }}>
                {t('contextPanel.browser.open')}
              </Text>
              <View style={{ ...desktopGlassKbdStyle(), paddingHorizontal: 5, paddingVertical: 1 }}>
                <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                  {keymap.label('mod+l')}
                </Text>
              </View>
              <If when={isBrowserTabActive()}>
                <Icon name="check" size={14} color={p().foreground} />
              </If>
            </Button>
          </View>
        </Popover>

        {/* 2. Subtle Context Usage Ring (reveals % + used / limit on hover or when open) */}
        <If when={showContextUsage()}>
          <Button
            testID="desktop-header-context-usage"
            accessibilityLabel={t('contextUsage.aria.label')}
            onMouseEnter={() => contextHover.set(true)}
            onMouseLeave={() => contextHover.set(false)}
            style={{
              height: 28,
              paddingHorizontal: 6,
              borderRadius: 6,
              flexDirection: 'row',
              alignItems: 'center',
              gap: 5,
              backgroundColor: isContextTabActive() ? p().hover : 'transparent',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: p().hover }}
            activeStyle={{ backgroundColor: p().selection }}
            onPress={toggleContextUsageTab}
          >
            <Image src={contextRingSrc()} fadeDuration={0} style={{ width: 16, height: 16 }} />
            <If when={contextHover() || isContextTabActive()}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().foreground }}>
                  {contextPercentText()}
                </Text>
                <Text style={{ fontSize: 11.5, color: p().mutedForeground }}>
                  {contextUsedLimitText()}
                </Text>
              </View>
            </If>
          </Button>
        </If>

        {/* 3. WorkStatusToggle (settings-2) */}
        <If when={activeChat()?.kind === 'session'}>
          <Button
            testID="desktop-header-work-status-toggle"
            accessibilityLabel={t('header.workStatusPanel.toggleAria')}
            style={{
              width: 28,
              height: 28,
              borderRadius: 6,
              alignItems: 'center',
              justifyContent: 'center',
              opacity: workStatusSelected() ? 1 : 0.55,
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: p().hover, opacity: 1 }}
            activeStyle={{ backgroundColor: p().selection }}
            onPress={() => desktopToggleWorkStatus(workStatusFits())}
          >
            <Icon
              name="settings-2"
              size={16}
              color={workStatusSelected() ? p().foreground : p().mutedForeground}
            />
          </Button>
        </If>

        {/* 4. OpenInAppButton (48x28 bordered split pill with real app icons) */}
        <If when={isLocalHost() && !!activeDir() && !activeChat()?.remote}>
          <DesktopOpenInAppButton directory={activeDir} />
        </If>

        {/* 5. DesktopCurrentHostButton + shared Services Popover (Instance / Usage / MCP) */}
        <Popover
          open={desktopState.servicesMenuOpen()}
          placement="bottom"
          align="end"
          offset={6}
          margin={10}
          closeOnEscape
          closeOnPressOutside
          onOpenChange={e => {
            if (e.open && showHostButton()) {
              desktopState.servicesTab.set('instance');
            }
            desktopState.servicesMenuOpen.set(e.open);
          }}
          popupStyle={{
            ...desktopGlassPopoverStyle(16),
            width: 416,
            maxHeight: 540,
            padding: 10,
            ...popoverTransition('top right'),
          }}
          popupStartingClass="opacity-0 scale-95"
          popupEndingClass="opacity-0 scale-95"
          trigger={
            <View
              testID="desktop-header-host-button"
              role={showHostButton() ? 'button' : undefined}
              accessibilityLabel={
                showHostButton()
                  ? t('header.actions.sessionMenu.servicesWithInstance', {
                      current: currentInstanceLabel(),
                    })
                  : undefined
              }
              style={
                showHostButton()
                  ? {
                      width: 48,
                      height: 28,
                      paddingHorizontal: 4,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: p().dark
                        ? 'rgba(255, 255, 255, 0.14)'
                        : 'rgba(0, 0, 0, 0.12)',
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'center',
                      backgroundColor: desktopState.servicesMenuOpen()
                        ? p().selection
                        : 'transparent',
                      ...DESKTOP_BTN_TRANSITION,
                    }
                  : {
                      width: 0,
                      height: 28,
                      overflow: 'hidden',
                      pointerEvents: 'none',
                    }
              }
              hoverStyle={showHostButton() ? { backgroundColor: p().hover } : undefined}
              activeStyle={showHostButton() ? { backgroundColor: p().selection } : undefined}
            >
              <If when={showHostButton()}>
                <View style={{ width: 28, height: 26, alignItems: 'center', justifyContent: 'center' }}>
                  <Icon name={hostButtonIcon()} size={20} color={p().mutedForeground} />
                </View>
                <View style={{ width: 12, height: 26, alignItems: 'center', justifyContent: 'center' }}>
                  <Icon name="arrow-down-s" size={10} color={p().mutedForeground} />
                </View>
              </If>
            </View>
          }
        >
          <View testID="desktop-services-popover">
            <DesktopServicesPopover directory={activeDir} onRefresh={props.onRefresh} />
          </View>
        </Popover>

        {/* 6. Right Sidebar / Workbench Panel toggle (folder-3) */}
        <Button
          testID="desktop-header-right-panel-button"
          accessibilityLabel={t('contextPanel.actions.togglePanel')}
          style={{
            ...iconBtnStyle(desktopState.contextPanelOpen()),
            opacity: desktopState.contextPanelOpen() ? 1 : 0.78,
          }}
          hoverStyle={{ backgroundColor: p().hover, opacity: 1 }}
          activeStyle={{ backgroundColor: p().selection }}
          onPress={desktopToggleContextPanel}
        >
          <Icon
            name="folder-3"
            size={16}
            color={desktopState.contextPanelOpen() ? p().foreground : p().mutedForeground}
          />
        </Button>

        {/* 7. GitHub account avatar / multi-account switcher */}
        <DesktopGitHubControl />

        {/* 8. Windows frameless window controls */}
        <DesktopWindowsWindowControls visible={!desktopState.contextPanelOpen()} />
      </View>
    </View>
  );
}

type ServicesMcpServer = {
  name: string;
  status: string;
  error?: string;
};

function DesktopServicesPopover(props: {
  directory: () => string;
  onRefresh?: () => void;
}) {
  const p = () => desktopPalette();
  const activeTab = () => desktopState.servicesTab();
  const mcpLoading = signal(false);
  const mcpServers = signal<ServicesMcpServer[]>([]);
  const mcpBusyName = signal<string | null>(null);

  const quotaSnapshot = signal<HeaderQuotaSnapshot>({
    loading: false,
    groups: [],
    errors: [],
    displayMode: 'usage',
    timeFormat: 'auto',
  });
  const quotaDisplayMode = signal<'usage' | 'remaining'>('usage');
  const quotaLastUpdated = signal<number | null>(null);
  let quotaController: ReturnType<typeof createHeaderQuotas> | undefined;
  let quotaScopeKey = '';
  let alive = true;
  cleanup(() => {
    alive = false;
    quotaController?.dispose();
    quotaController = undefined;
  });

  function ensureQuotaController() {
    const dir = props.directory();
    const conn = app.connection();
    const scopeKey = `${conn?.id ?? ''}:${conn?.authorizationID ?? ''}:${dir}`;
    if (quotaController && quotaScopeKey === scopeKey) return quotaController;
    quotaController?.dispose();
    quotaScopeKey = scopeKey;
    const req = captureHostRequest();
    quotaController = createHeaderQuotas({
      directory: dir,
      read: path => req(path),
      current: () => alive && desktopState.servicesMenuOpen(),
      changed: snap => {
        if (!alive) return;
        quotaSnapshot.set(snap);
        if (snap.loaded) {
          quotaDisplayMode.set(snap.displayMode);
          quotaLastUpdated.set(Date.now());
        }
      },
    });
    return quotaController;
  }

  async function loadMcpServers() {
    mcpLoading.set(true);
    try {
      const dir = props.directory();
      const qs = dir ? `?directory=${encodeURIComponent(dir)}` : '';
      const [statusRaw, configRaw] = await Promise.all([
        request(`/api/mcp/status${qs}`).catch(() => null),
        request(`/api/config/mcp${qs}`).catch(() => null),
      ]);
      const statusMap = record(statusRaw);
      const configMap = record(record(configRaw).mcp ?? configRaw);
      const names = new Set<string>([...Object.keys(statusMap), ...Object.keys(configMap)]);
      const listItems: ServicesMcpServer[] = [];
      for (const name of Array.from(names).sort((a, b) => a.localeCompare(b))) {
        const entry = record(statusMap[name]);
        const status = text(entry.status) || 'disconnected';
        const err = text(entry.error);
        listItems.push({ name, status, error: err || undefined });
      }
      mcpServers.set(listItems);
    } catch {
      mcpServers.set([]);
    } finally {
      mcpLoading.set(false);
    }
  }

  async function toggleMcpServer(server: ServicesMcpServer) {
    mcpBusyName.set(server.name);
    const connected = server.status === 'connected';
    const dir = props.directory();
    const qs = dir ? `?directory=${encodeURIComponent(dir)}` : '';
    try {
      await request(
        `/api/mcp/${encodeURIComponent(server.name)}/${connected ? 'disconnect' : 'connect'}${qs}`,
        'POST',
      );
      await loadMcpServers();
    } catch {
      // User can inspect full MCP settings on failure.
    } finally {
      mcpBusyName.set(null);
    }
  }

  effect(() => {
    const tab = activeTab();
    const open = desktopState.servicesMenuOpen();
    if (!open) return;
    if (tab === 'mcp') void loadMcpServers();
    if (tab === 'usage') void ensureQuotaController().refresh(false);
  });

  const lastUpdatedLabel = computed(() => {
    const ts = quotaLastUpdated();
    if (!ts) return '-';
    try {
      const pref = quotaSnapshot().timeFormat;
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
              backgroundColor: activeTab() === id ? desktopGlassActiveFill() : 'transparent',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{
              backgroundColor:
                activeTab() === id ? desktopGlassActiveFill() : desktopGlassHoverFill(),
            }}
            onPress={() => desktopState.servicesTab.set(id)}
          >
            <Icon
              name={icon}
              size={14}
              color={activeTab() === id ? p().foreground : p().mutedForeground}
            />
            <Text
              style={{
                fontSize: 12.5,
                fontWeight: activeTab() === id ? '500' : '400',
                color: activeTab() === id ? p().foreground : p().mutedForeground,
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
              <Each of={app.connections()} key={c => c.id}>
                {conn => {
                  const selected = () => app.connection()?.id === conn().id;
                  const connIcon = () =>
                    desktopHostConnectionIcon({
                      isLocal:
                        conn().transport !== 'relay' &&
                        (conn().id === 'local' || isLoopbackHostUrl(conn().url)),
                      isSsh: false,
                      isRelay: conn().transport === 'relay',
                    });
                  return (
                    <Button
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 8,
                        borderRadius: 10,
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 10,
                        backgroundColor: selected() ? desktopGlassActiveFill() : 'transparent',
                        borderWidth: 0,
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{
                        backgroundColor: selected()
                          ? desktopGlassActiveFill()
                          : desktopGlassHoverFill(),
                      }}
                      onPress={() => {
                        desktopState.servicesMenuOpen.set(false);
                        if (!selected()) {
                          if (conn().id === 'local') {
                            void native('desktop.localServer.ensure', { select: true })
                              .then(() => switchConnection('local'))
                              .catch(() => switchConnection(conn().id));
                          } else {
                            void switchConnection(conn().id);
                          }
                        } else {
                          props.onRefresh?.();
                        }
                      }}
                    >
                      <Icon
                        name={connIcon()}
                        size={18}
                        color={selected() && app.online() ? p().foreground : p().mutedForeground}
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
                          {conn().id === 'local'
                            ? t('desktopHostSwitcher.instance.local')
                            : conn().label}
                        </Text>
                        <Text
                          style={{
                            fontSize: 11,
                            color: p().mutedForeground,
                            numberOfLines: 1,
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {conn().url}
                        </Text>
                      </View>
                      <If when={selected()}>
                        <Icon name="check" size={14} color={p().primary} />
                      </If>
                    </Button>
                  );
                }}
              </Each>
            </View>
          </Scroll>
          <View style={{ flexDirection: 'row', gap: 8, paddingTop: 4 }}>
            <Button
              style={{
                flex: 1,
                height: 32,
                borderRadius: 8,
                backgroundColor: p().buttonSolid,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: p().buttonSolidHover }}
              onPress={() => desktopOpenAddConnection()}
            >
              <Icon name="add" size={14} color={p().foreground} />
              <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                {t('desktopHostSwitcher.actions.addInstance')}
              </Text>
            </Button>
            <Button
              accessibilityLabel={t('sessions.sidebar.footer.actions.settings')}
              style={{
                height: 32,
                paddingHorizontal: 10,
                borderRadius: 8,
                backgroundColor: p().buttonSolid,
                alignItems: 'center',
                justifyContent: 'center',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: p().buttonSolidHover }}
              onPress={() => {
                desktopState.servicesMenuOpen.set(false);
                desktopOpenSettings({ page: 'instances' });
              }}
            >
              <Icon name="settings-3" size={14} color={p().foreground} />
            </Button>
          </View>
        </View>
      </If>

      {/* Usage / Rate Limits Tab — aligned with Electron DesktopServicesMenu */}
      <If when={activeTab() === 'usage'}>
        <View style={{ gap: 8 }}>
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              paddingBottom: 6,
              borderBottomWidth: 0.5,
              borderBottomColor: desktopGlassDividerColor(),
            }}
          >
            <View style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'baseline', gap: 6 }}>
              <Text style={{ fontSize: 13, fontWeight: '600', color: p().foreground }}>
                {t('header.services.rateLimits')}
              </Text>
              <Text
                style={{
                  fontSize: 11,
                  color: p().mutedForeground,
                  numberOfLines: 1,
                  textOverflow: 'ellipsis',
                }}
              >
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
                      borderRadius: 5,
                      alignItems: 'center',
                      justifyContent: 'center',
                      backgroundColor:
                        quotaDisplayMode() === mode ? desktopGlassActiveFill() : 'transparent',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{
                      backgroundColor:
                        quotaDisplayMode() === mode
                          ? desktopGlassActiveFill()
                          : desktopGlassHoverFill(),
                    }}
                    onPress={() => quotaDisplayMode.set(mode)}
                  >
                    <Text
                      style={{
                        fontSize: 11,
                        fontWeight: quotaDisplayMode() === mode ? '500' : '400',
                        color:
                          quotaDisplayMode() === mode ? p().foreground : p().mutedForeground,
                      }}
                    >
                      {label}
                    </Text>
                  </Button>
                ))}
              </View>
              <Button
                accessibilityLabel={t('header.services.refreshRateLimitsAria')}
                style={{
                  width: 26,
                  height: 26,
                  borderRadius: 6,
                  alignItems: 'center',
                  justifyContent: 'center',
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                onPress={() => void ensureQuotaController().refresh(true)}
              >
                <If
                  when={quotaSnapshot().loading}
                  else={() => <Icon name="refresh" size={14} color={p().mutedForeground} />}
                >
                  <DesktopSpinner size={13} color={p().mutedForeground} />
                </If>
              </Button>
            </View>
          </View>

          <If when={quotaSnapshot().loading && quotaSnapshot().groups.length === 0}>
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
                paddingVertical: 18,
              }}
            >
              <DesktopSpinner size={14} color={p().mutedForeground} />
              <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                {t('common.loading')}
              </Text>
            </View>
          </If>

          <If when={!quotaSnapshot().loading && quotaSnapshot().groups.length === 0}>
            <View style={{ paddingVertical: 16, alignItems: 'center' }}>
              <Text style={{ fontSize: 12.5, color: p().mutedForeground }}>
                {t('header.services.noRateLimits')}
              </Text>
            </View>
          </If>

          <If when={quotaSnapshot().groups.length > 0}>
            <Scroll style={{ maxHeight: 330 }}>
              <View style={{ gap: 8 }}>
                <Each of={quotaSnapshot().groups} key={g => g.id}>
                  {group => (
                    <View
                      style={{
                        borderRadius: 12,
                        backgroundColor: desktopGlassInsetFill(),
                        padding: 12,
                        gap: 8,
                      }}
                    >
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                        <HeaderProviderLogo providerID={group().logoID} />
                        <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground }}>
                          {group().name}
                        </Text>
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
                          items={group().rows.map(row => ({
                            key: `${group().id}-${row.key}`,
                            label: row.label,
                            subtitle: row.subtitle,
                            window: row.window,
                            accountHeading: row.accountHeading,
                            stale: row.stale,
                            accountError: row.accountError,
                          }))}
                          displayMode={quotaDisplayMode()}
                          formatReset={win =>
                            headerQuotaReset(win, quotaSnapshot().timeFormat)
                          }
                          resetsAt={when => t('header.services.resetsAt', { when })}
                          staleLabel={t('settings.usage.magpie.cached')}
                        />
                      </If>
                    </View>
                  )}
                </Each>
              </View>
            </Scroll>
          </If>

          <Button
            style={{
              height: 32,
              borderRadius: 8,
              backgroundColor: p().buttonSolid,
              alignItems: 'center',
              justifyContent: 'center',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: p().buttonSolidHover }}
            onPress={() => {
              desktopState.servicesMenuOpen.set(false);
              desktopOpenMainTab('usage');
            }}
          >
            <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
              {t('usageInsights.title')}
            </Text>
          </Button>
        </View>
      </If>

      {/* MCP Tab */}
      <If when={activeTab() === 'mcp'}>
        <View style={{ gap: 8 }}>
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              paddingBottom: 6,
              borderBottomWidth: 0.5,
              borderBottomColor: desktopGlassDividerColor(),
            }}
          >
            <View style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'baseline', gap: 6 }}>
              <Text style={{ fontSize: 13, fontWeight: '600', color: p().foreground }}>
                {t('mcpDropdown.title')}
              </Text>
              <If when={!!dirBasename()}>
                <Text
                  style={{
                    fontSize: 11,
                    color: p().mutedForeground,
                    numberOfLines: 1,
                    textOverflow: 'ellipsis',
                  }}
                >
                  {dirBasename()}
                </Text>
              </If>
            </View>
            <Button
              accessibilityLabel={t('mcpDropdown.actions.refreshAria')}
              style={{
                width: 26,
                height: 26,
                borderRadius: 6,
                alignItems: 'center',
                justifyContent: 'center',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              onPress={() => void loadMcpServers()}
            >
              <If
                when={mcpLoading()}
                else={() => <Icon name="refresh" size={14} color={p().mutedForeground} />}
              >
                <DesktopSpinner size={13} color={p().mutedForeground} />
              </If>
            </Button>
          </View>

          <If when={mcpLoading() && mcpServers().length === 0}>
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
                paddingVertical: 14,
              }}
            >
              <DesktopSpinner size={14} color={p().mutedForeground} />
              <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                {t('common.loading')}
              </Text>
            </View>
          </If>

          <If when={mcpServers().length > 0}>
            <Scroll style={{ maxHeight: 300 }}>
              <View style={{ gap: 4 }}>
                <Each of={mcpServers()} key={s => s.name}>
                  {srv => {
                    const isConnected = () => srv().status === 'connected';
                    const isBusy = () => mcpBusyName() === srv().name;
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
                          <Text
                            style={{
                              fontSize: 11,
                              color: p().mutedForeground,
                              numberOfLines: 1,
                              textOverflow: 'ellipsis',
                            }}
                          >
                            {srv().error || srv().status}
                          </Text>
                        </View>
                        <Button
                          style={{
                            height: 24,
                            paddingHorizontal: 8,
                            borderRadius: 6,
                            backgroundColor: p().buttonSolid,
                            alignItems: 'center',
                            justifyContent: 'center',
                            ...DESKTOP_BTN_TRANSITION,
                          }}
                          hoverStyle={{ backgroundColor: p().buttonSolidHover }}
                          onPress={() => {
                            if (!isBusy()) void toggleMcpServer(srv());
                          }}
                        >
                          <If
                            when={isBusy()}
                            else={
                              <Text style={{ fontSize: 11, color: p().foreground }}>
                                {isConnected() ? '×' : '✓'}
                              </Text>
                            }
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

          <Button
            style={{
              height: 32,
              borderRadius: 8,
              backgroundColor: p().buttonSolid,
              alignItems: 'center',
              justifyContent: 'center',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: p().buttonSolidHover }}
            onPress={() => {
              desktopState.servicesMenuOpen.set(false);
              desktopOpenSettings({ page: 'mcp' });
            }}
          >
            <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
              {t('sessions.sidebar.footer.actions.settings')}
            </Text>
          </Button>
        </View>
      </If>
    </View>
  );
}
