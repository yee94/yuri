import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, net as electronNet, Notification, powerMonitor, powerSaveBlocker, protocol, screen, session, shell, webContents } from 'electron';
import contextMenu from 'electron-context-menu';
import log from 'electron-log/main.js';
import dgram from 'node:dgram';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { DesktopOta } from './desktop-ota.mjs';
import { DEEP_LINK_PROTOCOLS, isAppDeepLink } from './deep-link-protocol.mjs';
import { createSessionLinkProbe } from './session-link-probe.mjs';
import { LEGACY_UI_PROTOCOL, prepareDesktopMigration, migrateDesktopOrigin } from './brand-migration.mjs';
import { loadDesktopBackend } from './desktop-backend.mjs';
import { createDesktopRemoteHostsAdapter } from './remote-hosts.mjs';
import { registerBrowserRelayNetwork } from './browser-relay-network.mjs';
import { nativeNotificationIdentity } from './notification-identity.mjs';
import { importHostBrandData } from '@yuriai/web/server/lib/brand-migration.js';
import { isBinaryFile } from '@yuriai/web/server/lib/fs/binary-file.js';
import { DesktopInstaller } from './desktop-installer.mjs';
import { createDesktopUpdateAdapter } from './host-update.mjs';
import { createRemoteDesktopAdapter } from './remote-desktop.mjs';
import electronUpdater from 'electron-updater';
import { ElectronSshManager, planOpenCodeConfigSync, parseSshCommand } from './ssh-manager.mjs';
import { createSessionConnections } from './session-connections.mjs';
import { buildSshEditorUrl, sshEditorAppIds } from './ssh-editor.mjs';
import { createDirectConfigSyncController, createDirectTargetExecutor } from './direct-config-sync.mjs';
import { probeHostAuthentication } from './host-auth-probe.mjs';
import { createSettingsStore } from './settings-store.mjs';
import { createTrayController } from './tray.mjs';
import {
  syncTargetIdForRelayServer,
} from './sync-run-store.mjs';
import {
  OPENCODE_CONFIG_SYNC_ALLOWLIST,
  collectLocalTarBuffer,
  extractTarGzBuffer,
  finalizeLocalSyncDestination,
  prepareLocalSyncDestination,
} from '@yuriai/web/server/lib/config-sync/index.js';
import { resolveManagedOpenCodeCwd } from './opencode-cwd.mjs';
import { sanitizeRuntimeRequestHeaders } from './runtime-request-headers.mjs';
import { resolveQuitInterception } from './quit-confirmation.mjs';
import { createQuitShortcut, QUIT_SHORTCUT_INTERVAL_MS } from './quit-shortcut.mjs';
import { isRemoteIpcCommandAllowed } from './ipc-command-gate.mjs';
import { checkGitHubStar, starGitHubRepository } from './github-star.mjs';
import { getMenuLabels, normalizeMenuLocale } from './menu-i18n.mjs';
let desktopBackendPromise;
const getDesktopBackend = () => desktopBackendPromise ??= loadDesktopBackend(desktopOta?.backendDirectory);
const mintOutsideFileGrant = async (...args) => (await getDesktopBackend()).mintOutsideFileGrant(...args);
import {
  UI_PROTOCOL,
  isPackagedUiUrl,
  packagedUiOrigin,
  sameUrlIdentity,
  urlIdentityKey,
} from './url-identity.mjs';
import {
  ASSET_PROTOCOL,
  ASSET_SCHEME_PRIVILEGES,
  createVirtualAssetRegistry,
} from './virtual-asset-protocol.mjs';
import { createImageDiskCache } from './image-disk-cache.mjs';
import { createPreviewLoopbackGateway } from './preview-loopback-gateway.mjs';
import { createGuiPluginMainHost } from './gui-plugin-host.mjs';
import { createPluginDockIcons } from './plugin-dock-icons.mjs';
import { isGuiPluginUiUrl } from './gui-plugin-origin.mjs';
import { createSetupTourWindowHost, requiresStartupSetupTour } from './setup-tour-window.mjs';
import { createViewExportHost, isViewExportSender } from './view-export.mjs';
import { createMenuShortcuts, isMenuShortcutSender } from './menu-shortcuts.mjs';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const isDev = process.env.YURI_ELECTRON_DEV === '1' || !app.isPackaged;

const PACKAGED_APP_USER_MODEL_ID = 'dev.yuri.desktop';
const DEV_APP_USER_MODEL_ID = 'dev.yuri.desktop.dev';
const PREVIEW_APP_USER_MODEL_ID = 'dev.yuri.desktop.preview';
// Build-time define from bundle-main.mjs (defaults to release when undefined).
const BUILD_TIME_DESKTOP_PROFILE = typeof __YURI_DESKTOP_PROFILE__ === 'string'
  ? __YURI_DESKTOP_PROFILE__
  : null;
// Side-by-side preview builds (distinct appId/productName) must not share the
// production single-instance lock or userData, or they exit(0) while Yuri runs.
const resolveDesktopProfileId = () => {
  if (BUILD_TIME_DESKTOP_PROFILE === 'preview' || BUILD_TIME_DESKTOP_PROFILE === 'release') {
    return BUILD_TIME_DESKTOP_PROFILE;
  }
  const envProfile = String(process.env.YURI_DESKTOP_PROFILE || '').trim().toLowerCase();
  if (envProfile === 'preview' || envProfile === 'assistant-preview' || envProfile === 'assistant_preview') {
    return 'preview';
  }
  if (envProfile === 'release' || envProfile === 'default' || envProfile === 'production') {
    return 'release';
  }
  const initialName = typeof app.getName === 'function' ? app.getName() : '';
  const haystack = `${initialName}\n${process.execPath || ''}`;
  if (/yuri[\s-]*preview/i.test(haystack) || /assistant[\s-]*preview/i.test(haystack)) {
    return 'preview';
  }
  return 'release';
};
const desktopProfileId = resolveDesktopProfileId();
const isPreviewDesktop = desktopProfileId === 'preview';
const APP_USER_MODEL_ID = isDev
  ? DEV_APP_USER_MODEL_ID
  : isPreviewDesktop
    ? PREVIEW_APP_USER_MODEL_ID
    : PACKAGED_APP_USER_MODEL_ID;
const BACKGROUND_START_ARG = '--background';

/**
 * Copy shared OpenCode auth/config into an isolated XDG tree once (dev only).
 * Existing isolated files are never overwritten.
 */
const seedSharedOpenCodeIntoIsolatedXdg = ({ xdgDataHome, xdgConfigHome }) => {
  const copyFileIfMissing = (source, target) => {
    if (!source || !target || !fs.existsSync(source) || fs.existsSync(target)) return;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  };
  const copyDirIfMissing = (source, target) => {
    if (!source || !target || !fs.existsSync(source) || fs.existsSync(target)) return;
    fs.cpSync(source, target, { recursive: true, errorOnExist: false, force: false });
  };
  try {
    const home = os.homedir();
    // Auth + session-adjacent store OpenCode keeps under XDG_DATA_HOME/opencode.
    copyFileIfMissing(
      path.join(home, '.local', 'share', 'opencode', 'auth.json'),
      path.join(xdgDataHome, 'opencode', 'auth.json'),
    );
    // Global OpenCode config (models, agents, plugins). Do not copy huge caches.
    copyDirIfMissing(
      path.join(home, '.config', 'opencode'),
      path.join(xdgConfigHome, 'opencode'),
    );
  } catch {
    // Best-effort seed; dev can still prompt for providers if missing.
  }
};

const getLoginItemOptions = () => {
  if (process.platform === 'win32') {
    return {
      path: process.execPath,
      args: [BACKGROUND_START_ARG],
      name: APP_USER_MODEL_ID,
    };
  }
  return {};
};

const readLoginItemSettings = () => {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return null;
  try {
    return app.getLoginItemSettings(getLoginItemOptions());
  } catch {
    return null;
  }
};

const shouldStartInBackground = (loginItemSettings = readLoginItemSettings()) => {
  return (
    process.argv.includes(BACKGROUND_START_ARG) ||
    loginItemSettings?.wasOpenedAtLogin === true ||
    loginItemSettings?.wasOpenedAsHidden === true
  );
};

// Set the product name early so electron-log derives its log directory as
// ~/Library/Logs/Yuri/ (not ~/Library/Logs/@yuriai/electron/).
// Preview builds keep a distinct name so SingletonLock/userData stay isolated.
app.setName(isPreviewDesktop ? 'Yuri Preview' : 'Yuri');
app.setPath('userData', path.join(app.getPath('appData'), 'Yuri'));
if (process.platform === 'linux') {
  app.setDesktopName(isPreviewDesktop ? 'yuri-preview.desktop' : 'yuri.desktop');
}
if (isDev) {
  app.setPath('userData', path.join(app.getPath('appData'), 'Yuri Dev'));
} else if (isPreviewDesktop) {
  app.setPath('userData', path.join(app.getPath('appData'), 'Yuri Preview'));
}
// Preview (and dev) must not share release-app Yuri state:
// - YURI_DATA_DIR: assistants.sqlite, settings, relay claim, …
// - YURI_MANAGED_PROCESS_REGISTRY: managed OpenCode process bookkeeping
//
// Preview intentionally shares the user's global OpenCode config/session store
// (~/.config/opencode, ~/.local/share/opencode) so QA can use real sessions and
// provider auth without a one-time seed copy. Dev still isolates XDG so local
// HMR work does not write into the user's production OpenCode DB.
if (isPreviewDesktop || isDev) {
  const isolatedRoot = path.join(app.getPath('userData'), 'yuri-data');
  if (!process.env.YURI_DATA_DIR?.trim()) {
    process.env.YURI_DATA_DIR = isolatedRoot;
  }
  const dataDir = process.env.YURI_DATA_DIR;
  if (!process.env.YURI_MANAGED_PROCESS_REGISTRY?.trim()) {
    process.env.YURI_MANAGED_PROCESS_REGISTRY = path.join(dataDir, 'managed-opencode');
  }
  if (isDev) {
    if (!process.env.XDG_DATA_HOME?.trim()) {
      process.env.XDG_DATA_HOME = path.join(dataDir, 'xdg-data');
    }
    if (!process.env.XDG_CONFIG_HOME?.trim()) {
      process.env.XDG_CONFIG_HOME = path.join(dataDir, 'xdg-config');
    }
    if (!process.env.XDG_CACHE_HOME?.trim()) {
      process.env.XDG_CACHE_HOME = path.join(dataDir, 'xdg-cache');
    }
    seedSharedOpenCodeIntoIsolatedXdg({
      xdgDataHome: process.env.XDG_DATA_HOME,
      xdgConfigHome: process.env.XDG_CONFIG_HOME,
    });
  }
}
app.setAppUserModelId(APP_USER_MODEL_ID);
app.commandLine.appendSwitch('proxy-bypass-list', '<-loopback>');

protocol.registerSchemesAsPrivileged([
  { scheme: LEGACY_UI_PROTOCOL, privileges: { standard: true, secure: true, supportFetchAPI: true } },
  {
    scheme: UI_PROTOCOL,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
  {
    scheme: ASSET_PROTOCOL,
    privileges: { ...ASSET_SCHEME_PRIVILEGES },
  },
]);

if (!app.requestSingleInstanceLock()) {
  // Silent exit is intentional for same-app second instances. Preview builds
  // use a separate userData path so they no longer collide with production.
  app.exit(0);
  process.exit(0);
}

let desktopMigration;
let desktopMigrationInProgress = false;
try {
  desktopMigration = prepareDesktopMigration({
    appData: app.getPath('appData'), userData: app.getPath('userData'),
    profile: isDev ? 'dev' : isPreviewDesktop ? 'preview' : 'release',
    migrateHostData: importHostBrandData,
  });
} catch (error) {
  dialog.showErrorBox('Yuri — data import failed', `${error.message}\nPrevious data is preserved. Close the previous application and restart Yuri to retry.`);
  app.exit(1);
  process.exit(1);
}

try {
  process.chdir(os.homedir());
} catch {
}

log.initialize();
log.transports.file.maxSize = 5 * 1024 * 1024;
log.transports.file.level = 'info';
log.transports.console.level = isDev ? 'debug' : 'warn';

// The in-process web server shares this process and uses plain console calls.
// Development preserves those diagnostics. Packaged builds retain warning and
// error persistence while making chatty diagnostic levels no-ops, avoiding
// file I/O when the renderer's DevTools are closed.
Object.assign(console, isDev
  ? log.functions
  : {
      debug: () => {},
      log: () => {},
      info: () => {},
      trace: () => {},
      group: () => {},
      groupCollapsed: () => {},
      groupEnd: () => {},
      warn: (...args) => log.warn(...args),
      error: (...args) => log.error(...args),
    });

const LOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
try {
  const logPath = log.transports.file.getFile().path;
  const logDir = path.dirname(logPath);
  const cutoff = Date.now() - LOG_MAX_AGE_MS;
  for (const entry of fs.readdirSync(logDir)) {
    const candidate = path.join(logDir, entry);
    try {
      const info = fs.statSync(candidate);
      if (info.isFile() && info.mtimeMs < cutoff) {
        fs.unlinkSync(candidate);
      }
    } catch {
    }
  }
} catch {
}

for (const scheme of DEEP_LINK_PROTOCOLS) {
  try {
    if (!app.isDefaultProtocolClient(scheme)) {
      app.setAsDefaultProtocolClient(scheme);
    }
  } catch (error) {
    // log.* not yet initialized at this point; fall back to console.
    console.warn('[electron] failed to register deep-link protocol:', error);
  }
}

const readAppMetadata = () => {
  const candidates = [
    path.join(__dirname, 'package.json'),
    path.join(__dirname, '..', 'package.json'),
    path.join(app.getAppPath?.() || '', 'package.json'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const raw = fs.readFileSync(candidate, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed?.name === '@yuriai/electron' && typeof parsed.version === 'string') {
        return { name: parsed.name, version: parsed.version };
      }
    } catch {
    }
  }
  return { name: '@yuriai/electron', version: app.getVersion() };
};

const APP_METADATA = readAppMetadata();
const APP_VERSION = APP_METADATA.version;

const DEFAULT_DESKTOP_PORT = 57123;
const LOOPBACK_BIND_HOST = '127.0.0.1';
const LAN_BIND_HOST = '0.0.0.0';
const MIN_WINDOW_WIDTH = 800;
const MIN_WINDOW_HEIGHT = 520;
const MIN_RESTORE_WINDOW_WIDTH = 900;
const MIN_RESTORE_WINDOW_HEIGHT = 560;
const MINI_CHAT_WINDOW_WIDTH = 520;
const MINI_CHAT_WINDOW_HEIGHT = 760;
const MINI_CHAT_MIN_WINDOW_WIDTH = 360;
const MINI_CHAT_MIN_WINDOW_HEIGHT = 480;
const MAX_CAPTURE_PAGE_RECT_AREA = 4_000_000;
const LOCAL_HOST_ID = 'local';
const LOCAL_DESKTOP_CLIENT_KIND = 'desktop-local';
const LOCAL_DESKTOP_CLIENT_DEDUPE_KEY = 'desktop-local';
// Remote hosts get a regular 'desktop' client (NOT 'desktop-local' — that kind
// grants whole-server device management and must never be issued to a desktop
// connecting to someone else's server).
const REMOTE_DESKTOP_CLIENT_KIND = 'desktop';
const ENV_OVERRIDE_HOST_ID = '__env';
const GITHUB_REPOSITORY = Object.freeze({ owner: 'yee94', repo: 'yuri' });
const GITHUB_REPOSITORY_URL = `https://github.com/${GITHUB_REPOSITORY.owner}/${GITHUB_REPOSITORY.repo}`;
// Fallback release notes: same update-service origin as the desktop feed
// (deploy-authoritative /CHANGELOG.md), not a GitHub branch-pinned raw URL.
const GITHUB_BUG_REPORT_URL = `${GITHUB_REPOSITORY_URL}/issues/new?template=bug_report.yml`;
const GITHUB_FEATURE_REQUEST_URL = `${GITHUB_REPOSITORY_URL}/issues/new?template=feature_request.yml`;
const COMMUNITY_URL = `${GITHUB_REPOSITORY_URL}/discussions`;
const INSTALLED_APPS_CACHE_TTL_SECS = 60 * 60 * 24;
const INSTALLED_APPS_CACHE_FILE = 'discovered-apps.json';

const state = {
  serverHandle: null,
  sidecarUrl: null,
  localOrigin: null,
  localUiOrigin: null,
  apiBaseUrl: null,
  clientToken: null,
  requestHeaders: {},
  bootOutcome: null,
  initScript: null,
  mainWindow: null,
  quitRequested: false,
  quitConfirmed: false,
  quitInProgress: false,
  quitConfirmationPending: false,
  backgroundShutdownComplete: false,
  shutdownPromise: null,
  sshShutdownPromise: null,
  installingUpdate: false,
  unreachableHosts: new Set(),
  windowCounter: 1,
  focusedWindowIds: new Set(),
  windowGeometryRevisions: new Map(),
  windowGeometryTimers: new Map(),
  miniChatWindowsBySession: new Map(),
  sshStatuses: new Map(),
  sshLogs: new Map(),
  trayController: null,
  lastFocusedWindowId: null,
  keepAwakeBlockerId: null,
  // Shared Chromium zoom factor across windows for this app session.
  webviewZoomFactor: 1,
};

const WEBVIEW_ZOOM_MIN = 0.5;
const WEBVIEW_ZOOM_MAX = 3;
const WEBVIEW_ZOOM_STEP = 0.1;
const WEBVIEW_ZOOM_DEFAULT = 1;

const clampWebviewZoomFactor = (factor) => {
  if (!Number.isFinite(factor)) return WEBVIEW_ZOOM_DEFAULT;
  return Math.min(WEBVIEW_ZOOM_MAX, Math.max(WEBVIEW_ZOOM_MIN, Math.round(factor * 100) / 100));
};

const applyWebviewZoomFactor = (webContentsTarget, factor) => {
  if (!webContentsTarget || webContentsTarget.isDestroyed?.()) {
    return state.webviewZoomFactor;
  }
  const next = clampWebviewZoomFactor(factor);
  state.webviewZoomFactor = next;
  try {
    webContentsTarget.setZoomFactor(next);
  } catch {
    // ignore zoom API failures on destroyed contents
  }
  return next;
};

const adjustWebviewZoomFactor = (webContentsTarget, delta) => {
  const current = (() => {
    try {
      return webContentsTarget?.getZoomFactor?.() ?? state.webviewZoomFactor;
    } catch {
      return state.webviewZoomFactor;
    }
  })();
  return applyWebviewZoomFactor(webContentsTarget, current + delta);
};

const setDesktopKeepAwakeActive = (enabled) => {
  const currentId = state.keepAwakeBlockerId;
  const isActive = Number.isInteger(currentId) && powerSaveBlocker.isStarted(currentId);

  if (enabled) {
    if (!isActive) {
      state.keepAwakeBlockerId = powerSaveBlocker.start('prevent-app-suspension');
    }
    return Number.isInteger(state.keepAwakeBlockerId) && powerSaveBlocker.isStarted(state.keepAwakeBlockerId);
  }

  if (isActive) {
    powerSaveBlocker.stop(currentId);
  }
  state.keepAwakeBlockerId = null;
  return false;
};

const readDesktopKeepAwakeStatus = () => {
  const enabled = readSettingsRoot().desktopKeepAwakeEnabled === true;
  const currentId = state.keepAwakeBlockerId;
  const active = Number.isInteger(currentId) && powerSaveBlocker.isStarted(currentId);
  return { supported: true, enabled, active };
};

const readDesktopMinimizeToTrayStatus = () => {
  const supported = process.platform === 'win32';
  return {
    supported,
    enabled: supported && readSettingsRoot().desktopMinimizeToTrayEnabled === true,
  };
};

const shouldHideMainWindowToTray = (browserWindow) => {
  if (process.platform !== 'win32') return false;
  if (!state.trayController) return false;
  if (!browserWindow || browserWindow.isDestroyed()) return false;
  if (browserWindow.__yuriMiniChat === true) return false;
  return readSettingsRoot().desktopMinimizeToTrayEnabled === true;
};

const quitRisk = {
  hasRunningScheduledTasks: false,
  hasEnabledScheduledTasks: false,
  runningScheduledTasksCount: 0,
  enabledScheduledTasksCount: 0,
};

const shouldRequireQuitConfirmation = () =>
  quitRisk.hasRunningScheduledTasks
  || quitRisk.hasEnabledScheduledTasks;

const quitConfirmationMessage = () => {
  const reasons = [];
  if (quitRisk.runningScheduledTasksCount > 0) {
    reasons.push(`${quitRisk.runningScheduledTasksCount} running schedule${quitRisk.runningScheduledTasksCount === 1 ? '' : 's'}`);
  }
  if (quitRisk.enabledScheduledTasksCount > 0) {
    reasons.push(`${quitRisk.enabledScheduledTasksCount} enabled schedule${quitRisk.enabledScheduledTasksCount === 1 ? '' : 's'}`);
  }
  if (reasons.length === 0) {
    return 'Background processes (sidecar, SSH sessions) will be stopped.';
  }
  return `Yuri detected ${reasons.join(', ')}. Quitting now will stop sidecar/background processes and may interrupt pending work.`;
};

const shutdownBackgroundServices = async () => {
  await windowStateWrite;
  await shutdownInProcessServer();
};

const shutdownSshSessions = async () => {
  if (state.sshShutdownPromise) {
    await state.sshShutdownPromise;
    return;
  }

  state.sshShutdownPromise = sshManager.shutdownAll().catch((error) => {
    log.warn('[electron] failed to stop SSH sessions:', error);
  }).finally(() => {
    state.sshShutdownPromise = null;
  });

  await state.sshShutdownPromise;
};

const prepareForQuit = ({ installingUpdate = false } = {}) => {
  quitShortcut.cancel();
  clearTimeout(desktopOtaReadyTimer);
  state.quitRequested = true;
  state.quitConfirmed = true;
  state.installingUpdate = installingUpdate;
  state.quitConfirmationPending = false;

  if (state.trayController) {
    try {
      state.trayController.destroy();
    } catch {
    }
    state.trayController = null;
  }

  if (state.mainWindow && !state.mainWindow.isDestroyed()) {
    try {
      debounceWindowStatePersist(state.mainWindow, true);
    } catch {
    }
  }

  windowSessionFrozen = true;

  setDesktopKeepAwakeActive(false);

};

const performConfirmedQuit = async () => {
  if (state.quitInProgress) return state.shutdownPromise;
  state.quitInProgress = true;

  prepareForQuit();
  await shutdownBackgroundServices();
  app.exit(0);
};

const quitShortcut = createQuitShortcut({
  quit: () => void performConfirmedQuit(),
  showHint: (contents) => {
    if (!contents || contents.isDestroyed()) return;
    contents.send('yuri:quit-hint', {
      message: getMenuLabels(menuLocale).quitShortcutHint,
      duration: QUIT_SHORTCUT_INTERVAL_MS,
    });
  },
  hideHint: (contents) => {
    if (contents && !contents.isDestroyed()) contents.send('yuri:quit-hint', null);
  },
});

// Hard-stop signals (`Ctrl+C` on `electron:dev`, an external `kill`/SIGTERM,
// terminal close) await the shared in-process server teardown before exiting.
// The startup reaper remains the backstop for an unhandled hard crash (SIGKILL).
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    void shutdownBackgroundServices().catch((error) => {
      log.warn(`[electron] ${signal} shutdown failed:`, error);
    }).finally(() => {
      app.exit(0);
    });
  });
}

const requestQuitWithConfirmation = async () => {
  if (state.quitConfirmationPending) {
    return;
  }
  state.quitConfirmationPending = true;

  await refreshQuitRiskFlags();

  if (!shouldRequireQuitConfirmation()) {
    void performConfirmedQuit();
    return;
  }

  const windows = BrowserWindow.getAllWindows().filter((window) => !window.isDestroyed());
  const visible = windows.find((window) => window.isVisible());
  if (!visible) {
    const hidden = windows.find((window) => !window.isVisible());
    if (hidden) {
      hidden.show();
      hidden.focus();
    }
  }

  try {
    const result = await dialog.showMessageBox({
      type: 'warning',
      title: 'Quit Yuri?',
      message: 'Quit Yuri?',
      detail: quitConfirmationMessage(),
      buttons: ['Quit', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
    });
    state.quitConfirmationPending = false;
    if (result.response === 0) {
      void performConfirmedQuit();
    }
  } catch (error) {
    state.quitConfirmationPending = false;
    log.warn('[electron] quit confirmation dialog failed:', error);
  }
};

const refreshQuitRiskFlags = async () => {
  if (state.serverHandle && typeof state.serverHandle.getQuitRiskStatus === 'function') {
    try {
      const status = await state.serverHandle.getQuitRiskStatus();
      const scheduled = status?.scheduledTasks;
      if (scheduled && typeof scheduled === 'object') {
        const enabledCount = Number(scheduled.enabledScheduledTasksCount ?? 0);
        const runningCount = Number(scheduled.runningScheduledTasksCount ?? 0);
        quitRisk.enabledScheduledTasksCount = Number.isFinite(enabledCount) ? enabledCount : 0;
        quitRisk.runningScheduledTasksCount = Number.isFinite(runningCount) ? runningCount : 0;
        quitRisk.hasEnabledScheduledTasks = Boolean(scheduled.hasEnabledScheduledTasks) || quitRisk.enabledScheduledTasksCount > 0;
        quitRisk.hasRunningScheduledTasks = Boolean(scheduled.hasRunningScheduledTasks) || quitRisk.runningScheduledTasksCount > 0;
      }
      return;
    } catch {
    }
  }

  const base = typeof state.sidecarUrl === 'string' ? state.sidecarUrl.trim().replace(/\/$/, '') : '';
  if (!base) return;

  const scheduledUrl = `${base}/api/yuri/scheduled-tasks/status`;

  const fetchJson = async (url) => {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      if (!response.ok) return null;
      return await response.json();
    } catch {
      return null;
    }
  };

  const scheduled = await fetchJson(scheduledUrl);

  if (scheduled && typeof scheduled === 'object') {
    const enabledCount = Number(scheduled.enabledScheduledTasksCount ?? 0);
    const runningCount = Number(scheduled.runningScheduledTasksCount ?? 0);
    quitRisk.enabledScheduledTasksCount = Number.isFinite(enabledCount) ? enabledCount : 0;
    quitRisk.runningScheduledTasksCount = Number.isFinite(runningCount) ? runningCount : 0;
    quitRisk.hasEnabledScheduledTasks = Boolean(scheduled.hasEnabledScheduledTasks) || quitRisk.enabledScheduledTasksCount > 0;
    quitRisk.hasRunningScheduledTasks = Boolean(scheduled.hasRunningScheduledTasks) || quitRisk.runningScheduledTasksCount > 0;
  }
};

const settingsFilePath = () => {
  if (typeof process.env.YURI_DATA_DIR === 'string' && process.env.YURI_DATA_DIR.trim()) {
    return path.join(process.env.YURI_DATA_DIR.trim(), 'settings.json');
  }
  return path.join(os.homedir(), '.config', 'yuri', 'settings.json');
};

// Shared process-local settings mutation chain for main, ssh-manager, and the
// in-process web settings-runtime. Without one chain, concurrent RMW writers
// overwrite sibling fields (hosts vs projects vs window state).
const settingsStore = createSettingsStore({ resolveFilePath: settingsFilePath });
const remoteDesktopApprovalsStore = createSettingsStore({
  resolveFilePath: () => path.join(app.getPath('userData'), 'remote-desktop-approvals.json'),
});
const remoteDesktopAdapter = createRemoteDesktopAdapter({ approvalsStore: remoteDesktopApprovalsStore });
const readSettingsRoot = () => settingsStore.readRoot();
const mutateSettingsRoot = (mutator) => settingsStore.mutate(mutator);
const getLocalSyncExecutor = () => createDirectTargetExecutor({ host: {
  apiUrl: state.sidecarUrl || state.localOrigin,
  clientToken: readDesktopLocalClientToken(),
} });

const sshManager = new ElectronSshManager({
  settingsFilePath: settingsFilePath(),
  settingsStore,
  appVersion: APP_VERSION,
  getLocalSyncExecutor,
  emit: (event, detail) => {
    emitToAllWindows(event, detail);
    // App-level broadcasts reach only the main window, but every window bound
    // to this SSH Host must learn about a replacement token to stay signed in.
    if (event !== 'yuri:ssh-instance-status' || !detail?.id) return;
    const main = resolveMainWindowTarget();
    for (const win of BrowserWindow.getAllWindows()) {
      if (win !== main && !win.isDestroyed() && desktopWindowHostId(win) === detail.id) emitToWindow(win, event, detail);
    }
  },
});

const directConfigSync = createDirectConfigSyncController({
  getLocalExecutor: getLocalSyncExecutor,
  syncRunStore: sshManager.syncRunStore,
  runExclusiveForTarget: (targetId, stage, work) => sshManager.runExclusiveForTarget(targetId, stage, work),
});

const resolveStoredDesktopHost = (hostId) => {
  const id = String(hostId || '').trim();
  if (!id) return null;
  const hosts = Array.isArray(readSettingsRoot().desktopHosts) ? readSettingsRoot().desktopHosts : [];
  return hosts.find((entry) => entry?.id === id) || null;
};

// Stable per-install identifier for this desktop, persisted in settings. Used as
// the client dedupe key on remote hosts so re-authenticating (e.g. after a login
// session expires) reuses the same "Yuri Desktop" record instead of
// piling up a new one each time. Different desktops get different ids.
// Display-only device metadata shown in a server's device list ("macOS",
// app version). Never used for auth decisions.
const desktopDeviceMetadata = () => {
  const platformMap = { darwin: 'macos', win32: 'windows', linux: 'linux' };
  const devicePlatform = platformMap[process.platform];
  let appVersion;
  try {
    appVersion = app.getVersion();
  } catch {
    appVersion = undefined;
  }
  return {
    ...(devicePlatform ? { devicePlatform } : {}),
    ...(appVersion ? { appVersion } : {}),
  };
};

const getOrCreateDesktopInstallId = async () => {
  const existing = readSettingsRoot().desktopInstallId;
  if (typeof existing === 'string' && existing.trim()) return existing.trim();
  const generated = globalThis.crypto.randomUUID();
  await mutateSettingsRoot((root) => {
    // Race guard: keep an id another writer may have already persisted.
    if (typeof root.desktopInstallId === 'string' && root.desktopInstallId.trim()) return root;
    root.desktopInstallId = generated;
    return root;
  });
  const after = readSettingsRoot().desktopInstallId;
  return typeof after === 'string' && after.trim() ? after.trim() : generated;
};

const normalizeHostUrl = (raw) => {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return null;
  }
};

const sanitizeHostUrlForStorage = (raw) => normalizeHostUrl(raw);
const sanitizeClientTokenForStorage = (raw) => {
  const token = typeof raw === 'string' ? raw.trim() : '';
  return token.length > 0 ? token : null;
};

const sameOrigin = (left, right) => {
  if (!left || !right) return false;
  try {
    return new URL(left).origin === new URL(right).origin;
  } catch {
    return false;
  }
};

const shouldUseSameOriginDevProxy = (uiUrl, apiBaseUrl) => (
  isDev
  && uiUrl
  && apiBaseUrl
  && !shouldUsePackagedUi()
  && !sameOrigin(uiUrl, apiBaseUrl)
  && isLocalRuntimeUrl(apiBaseUrl)
);

const buildRendererRuntimeConfig = (uiUrl, runtimeConfig = {}) => {
  const apiBaseUrl = typeof runtimeConfig.apiBaseUrl === 'string' ? runtimeConfig.apiBaseUrl : (state.apiBaseUrl || '');
  const clientToken = typeof runtimeConfig.clientToken === 'string' ? runtimeConfig.clientToken : (state.clientToken || '');
  const requestHeaders = sanitizeRuntimeRequestHeaders(runtimeConfig.requestHeaders || state.requestHeaders || {});
  // Relay-capable hosts have no injectable HTTP base: the renderer reads this
  // host id, probes the direct leg, and falls back to the E2EE tunnel itself.
  const relayHostId = typeof runtimeConfig.relayHostId === 'string' ? runtimeConfig.relayHostId : '';
  if (shouldUseSameOriginDevProxy(uiUrl, apiBaseUrl)) {
    return { apiBaseUrl: '', clientToken: '', requestHeaders: {}, relayHostId };
  }
  return { apiBaseUrl, clientToken, requestHeaders, relayHostId };
};

const readDesktopLocalClientToken = () => {
  return sanitizeClientTokenForStorage(readSettingsRoot().desktopLocalClientToken) || '';
};

const isMachineLocalHostname = (hostname) => {
  const clean = String(hostname || '').replace(/^\[|\]$/g, '');
  if (!clean) return false;
  if (clean === 'localhost' || clean === '127.0.0.1' || clean === '::1' || clean === '0.0.0.0' || clean === '::') {
    return true;
  }
  try {
    return Object.values(os.networkInterfaces()).some((entries) =>
      (entries || []).some((entry) => entry?.address === clean));
  } catch {
    return false;
  }
};

const isLocalRuntimeUrl = (targetUrl) => {
  const localUrl = state.sidecarUrl || state.localOrigin || '';
  if (!localUrl) return false;
  if (sameOrigin(targetUrl, localUrl)) return true;
  // The embedded server bound to 0.0.0.0 for LAN access is still THIS
  // machine's server when addressed via any of its own interfaces on the same
  // port — the minted client token must carry the desktop-local kind, or the
  // server's client-create gate rejects it (the "Local — Auth required" +
  // unreachable-screen regression).
  try {
    const target = new URL(targetUrl);
    const local = new URL(localUrl);
    const portOf = (url) => url.port || (url.protocol === 'https:' ? '443' : '80');
    return portOf(target) === portOf(local) && isMachineLocalHostname(target.hostname);
  } catch {
    return false;
  }
};

// A relay host is reached over the E2EE tunnel: it has no http(s) apiUrl, only a
// { relayUrl (ws/wss), serverId, hostEncPubJwk } descriptor. The relay grant is a
// one-time pairing artifact and is never persisted.
const sanitizeHostRelayForStorage = (value) => {
  if (!value || typeof value !== 'object') return null;
  const relayUrl = typeof value.relayUrl === 'string' ? value.relayUrl.trim() : '';
  const serverId = typeof value.serverId === 'string' ? value.serverId.trim() : '';
  const jwk = value.hostEncPubJwk;
  if (!relayUrl || !serverId || !jwk || typeof jwk !== 'object' || Array.isArray(jwk)) return null;
  // Minimal EC public JWK shape check so a malformed descriptor is rejected at
  // storage time instead of surfacing later as a tunnel handshake failure.
  if (typeof jwk.kty !== 'string' || typeof jwk.crv !== 'string' || typeof jwk.x !== 'string') return null;
  try {
    const parsed = new URL(relayUrl);
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return null;
  } catch {
    return null;
  }
  return { relayUrl, serverId, hostEncPubJwk: jwk };
};

// Shared storage shape for a persisted host. A host may carry a direct HTTP
// transport, a relay transport, or BOTH (a multi-transport device: direct on
// the home network, relay away — mirrors the mobile connection model). Returns
// null for entries that can't be stored (missing id, reserved 'local', or no
// usable transport at all).
const buildStoredHostEntry = (entry, sshInstanceIds) => {
  const id = typeof entry?.id === 'string' ? entry.id.trim() : '';
  if (!id || id === LOCAL_HOST_ID) return null;
  const clientToken = sanitizeClientTokenForStorage(entry?.clientToken);
  const requestHeaders = sanitizeRuntimeRequestHeaders(entry?.requestHeaders);
  const headerFields = Object.keys(requestHeaders).length > 0 ? { requestHeaders } : {};
  const tokenField = clientToken ? { clientToken } : {};
  const labelRaw = typeof entry?.label === 'string' && entry.label.trim() ? entry.label.trim() : '';

  const relay = sshInstanceIds.has(id) && entry?.source !== 'connect-link'
    ? null
    : sanitizeHostRelayForStorage(entry?.relay);
  const relayField = relay ? { relay } : {};
  const sourceField = entry?.source === 'connect-link' ? { source: 'connect-link' } : {};
  const directUrl = sanitizeHostUrlForStorage(entry?.url);
  const apiUrl = directUrl ? (sanitizeHostUrlForStorage(entry?.apiUrl) || directUrl) : null;

  if (directUrl) {
    return { id, label: labelRaw || directUrl, url: directUrl, apiUrl, ...tokenField, ...headerFields, ...relayField, ...sourceField };
  }
  if (relay) {
    const url = `relay://${relay.serverId}`;
    return { id, label: labelRaw || url, url, ...tokenField, ...headerFields, relay, ...sourceField };
  }
  return null;
};

const readDesktopHostsConfig = () => {
  const root = readSettingsRoot();
  const hostsRaw = Array.isArray(root.desktopHosts) ? root.desktopHosts : [];
  const sshInstanceIds = new Set((Array.isArray(root.desktopSshInstances) ? root.desktopSshInstances : []).map((entry) => entry?.id));
  const hosts = hostsRaw
    .map((entry) => buildStoredHostEntry(entry, sshInstanceIds))
    .filter(Boolean);

  return {
    hosts,
    sshHostIds: hosts.filter((host) => sshInstanceIds.has(host.id)).map((host) => host.id),
    defaultHostId: typeof root.desktopDefaultHostId === 'string' && root.desktopDefaultHostId.trim()
      ? root.desktopDefaultHostId.trim()
      : null,
    initialHostChoiceCompleted: root.desktopInitialHostChoiceCompleted === true,
  };
};

const writeDesktopHostsConfig = async (config) => {
  await mutateSettingsRoot((root) => {
    const sshInstanceIds = new Set((Array.isArray(root.desktopSshInstances) ? root.desktopSshInstances : []).map((entry) => entry?.id));
    root.desktopHosts = Array.isArray(config?.hosts)
      ? config.hosts
          .map((entry) => buildStoredHostEntry(entry, sshInstanceIds))
          .filter(Boolean)
      : [];
    root.desktopDefaultHostId = typeof config?.defaultHostId === 'string' && config.defaultHostId.trim()
      ? config.defaultHostId.trim()
      : null;
    if (typeof config?.initialHostChoiceCompleted === 'boolean') {
      root.desktopInitialHostChoiceCompleted = config.initialHostChoiceCompleted;
    }
    if (Object.prototype.hasOwnProperty.call(config || {}, 'localClientToken')) {
      const localClientToken = sanitizeClientTokenForStorage(config.localClientToken);
      if (localClientToken) {
        root.desktopLocalClientToken = localClientToken;
      } else {
        delete root.desktopLocalClientToken;
      }
    }
  });
};

const readWindowState = () => {
  const stateValue = readWindowStates()[0] || readSettingsRoot().desktopWindowState;
  return stateValue && typeof stateValue === 'object' ? stateValue : null;
};

const readWindowStates = () => {
  const entries = readSettingsRoot().desktopWindowStates;
  if (!Array.isArray(entries)) return [];
  return entries.filter((entry) => entry && typeof entry.hostId === 'string' && entry.hostId
    && Number.isFinite(entry.width) && Number.isFinite(entry.height)
    && entry.width > 0 && entry.height > 0).map((entry) => ({
    hostId: entry.hostId,
    route: desktopWindowRoute(entry.route),
    x: entry.x, y: entry.y, width: entry.width, height: entry.height,
    maximized: entry.maximized === true, fullscreen: entry.fullscreen === true,
  }));
};

const desktopWindowRoute = (value) => {
  if (typeof value !== 'string') return '/index.html';
  try {
    const url = new URL(value, 'https://window.invalid');
    const route = url.pathname;
    if (!/^\/(session|new|assistant|schedule|settings|plugins)(\/|$)/.test(route)) return '/index.html';
    const remote = ['hubId', 'hostId', 'instanceId'].some((key) => url.searchParams.has(key));
    if (!remote || !/^\/(session|new)(\/|$)/.test(route)) return route;
    const query = url.searchParams;
    const fields = ['hubId', 'hostId', 'directory', 'instanceId', 'projectId'];
    for (const key of [...query.keys()]) if (!fields.includes(key)) query.delete(key);
    for (const key of fields) {
      const field = url.searchParams.get(key);
      if (['hubId', 'hostId', 'directory'].includes(key) && !field) return '/index.html';
      if (field !== null) {
        if (!field.trim() || /[\x00-\x1f]/.test(field) || field.length > 16_384) return '/index.html';
        query.set(key, field);
      }
    }
    return `${route}?${query}`;
  } catch {
    return '/index.html';
  }
};

const desktopWindowHostId = (browserWindow) => {
  if (browserWindow.__yuriHostId) return browserWindow.__yuriHostId;
  const runtime = browserWindow.__yuriRuntimeConfig || {};
  if (runtime.relayHostId) return runtime.relayHostId;
  const apiBaseUrl = runtime.apiBaseUrl;
  if (!apiBaseUrl || isLocalRuntimeUrl(apiBaseUrl)) return 'local';
  return readDesktopHostsConfig().hosts.find((host) => normalizeHostUrl(host.apiUrl || host.url) === normalizeHostUrl(apiBaseUrl))?.id || null;
};

let restoringWindowSession = false;
let windowSessionFrozen = false;
let windowStateWrite = Promise.resolve();

const clampWindowBoundsToVisibleWorkArea = (bounds) => {
  const width = Math.max(MIN_RESTORE_WINDOW_WIDTH, Math.round(Number(bounds?.width) || 0));
  const height = Math.max(MIN_RESTORE_WINDOW_HEIGHT, Math.round(Number(bounds?.height) || 0));
  const x = Math.round(Number(bounds?.x));
  const y = Math.round(Number(bounds?.y));

  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return { width, height };
  }

  try {
    const display = screen.getDisplayMatching({ x, y, width, height }) || screen.getPrimaryDisplay();
    const workArea = display.workArea;
    const clampedWidth = Math.min(width, Math.max(MIN_WINDOW_WIDTH, workArea.width));
    const clampedHeight = Math.min(height, Math.max(MIN_WINDOW_HEIGHT, workArea.height));
    const maxX = workArea.x + workArea.width - clampedWidth;
    const maxY = workArea.y + workArea.height - clampedHeight;

    return {
      x: clampedWidth >= workArea.width ? workArea.x : Math.min(Math.max(x, workArea.x), maxX),
      y: clampedHeight >= workArea.height ? workArea.y : Math.min(Math.max(y, workArea.y), maxY),
      width: clampedWidth,
      height: clampedHeight,
    };
  } catch {
    return { x, y, width, height };
  }
};

const writeWindowState = async (browserWindow) => {
  if (!browserWindow || browserWindow.isDestroyed()) return;
  if (restoringWindowSession || windowSessionFrozen) return;
  if (state.bootOutcome?.status === 'not-configured') return;
  const windows = BrowserWindow.getAllWindows().filter((window) => !window.isDestroyed()
    && window.__yuriMiniChat !== true
    && typeof window.__yuriLabel === 'string' && window.__yuriLabel.startsWith('main'));
  if (state.mainWindow) windows.sort((a, b) => Number(b.id === state.mainWindow.id) - Number(a.id === state.mainWindow.id));
  const entries = windows.flatMap((window) => {
    const hostId = desktopWindowHostId(window);
    if (!hostId) return [];
    const bounds = window.getNormalBounds();
    return [{
      hostId, route: desktopWindowRoute(window.webContents.getURL() || window.__yuriRestoreRoute),
      x: bounds.x, y: bounds.y,
      width: Math.max(bounds.width, MIN_WINDOW_WIDTH), height: Math.max(bounds.height, MIN_WINDOW_HEIGHT),
      maximized: window.isMaximized(), fullscreen: window.isFullScreen(),
    }];
  });
  if (entries.length === 0) return;
  windowStateWrite = mutateSettingsRoot((root) => {
    root.desktopWindowStates = entries;
    const { hostId: _hostId, route: _route, ...geometry } = entries[0];
    root.desktopWindowState = geometry;
  });
  await windowStateWrite;
};

const debounceWindowStatePersist = (browserWindow, immediate = false) => {
  if (!browserWindow || browserWindow.isDestroyed()) return;
  const key = String(browserWindow.id);
  const revision = (state.windowGeometryRevisions.get(key) || 0) + 1;
  state.windowGeometryRevisions.set(key, revision);

  const existingTimer = state.windowGeometryTimers.get(key);
  if (existingTimer) {
    clearTimeout(existingTimer);
    state.windowGeometryTimers.delete(key);
  }

  const persist = async () => {
    if (state.windowGeometryRevisions.get(key) !== revision) return;
    state.windowGeometryTimers.delete(key);
    await writeWindowState(browserWindow).catch((error) => log.warn('[electron] failed to save window session', error));
  };

  if (immediate) {
    void persist();
    return;
  }

  const timer = setTimeout(() => {
    void persist();
  }, 300);
  state.windowGeometryTimers.set(key, timer);
};

const buildHealthUrl = (url) => {
  try {
    const parsed = new URL(url);
    parsed.pathname = `${parsed.pathname.replace(/\/$/, '') || ''}/health`;
    return parsed.toString();
  } catch {
    return null;
  }
};

const buildVersionUrl = (url) => {
  try {
    const parsed = new URL(url);
    parsed.pathname = `${parsed.pathname.replace(/\/$/, '') || ''}/api/version`;
    return parsed.toString();
  } catch {
    return null;
  }
};

const classifyVersionPayload = (payload) => {
  const compatibility = payload?.compatibility;
  if (!payload || payload.status !== 'ok' || !compatibility || typeof compatibility !== 'object') {
    return 'wrong-service';
  }

  if (!Array.isArray(compatibility.capabilities) || !compatibility.capabilities.includes('api.runtime-url.v1')) {
    return 'incompatible';
  }

  if (compatibility.apiVersion !== 1 || compatibility.minClientApiVersion > 1) {
    return 'update-recommended';
  }

  return 'ok';
};

const fetchVersionPayload = async (versionUrl, { headers, timeoutMs }) => {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  try {
    return await fetch(versionUrl, { signal: timeoutSignal, headers });
  } catch (error) {
    if (timeoutSignal.aborted) {
      throw error;
    }
    return await Promise.race([
      electronNet.fetch(versionUrl, { headers }),
      new Promise((_, reject) => setTimeout(() => reject(error), timeoutMs)),
    ]);
  }
};

const probeHostWithTimeout = async (url, timeoutMs, clientToken = '', requestHeaders = {}, expectedServerId = '') => {
  const versionUrl = buildVersionUrl(url);
  if (!versionUrl) {
    throw new Error('Invalid URL');
  }

  const started = Date.now();

  // Identity gate for learned/untrusted addresses: verify the UNAUTHENTICATED
  // /health identity before the token-carrying version fetch, so the bearer
  // token is never sent to a re-assigned address that now belongs to a
  // different machine. Missing/failed identity is not proof of this Host:
  // keep the pinned relay instead of adopting an unverified direct candidate.
  if (typeof expectedServerId === 'string' && expectedServerId.trim()) {
    const healthUrl = buildHealthUrl(url);
    if (healthUrl) {
      try {
        const response = await fetch(healthUrl, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: 'application/json' }, redirect: 'error' });
        if (!response.ok) return { status: 'unreachable', latencyMs: Date.now() - started };
        const payload = await response.json().catch(() => null);
        const reported = typeof payload?.serverId === 'string' ? payload.serverId.trim() : '';
        if (reported !== expectedServerId.trim()) {
          return { status: 'wrong-service', latencyMs: Date.now() - started };
        }
      } catch {
        return { status: 'unreachable', latencyMs: Date.now() - started };
      }
    }
  }

  try {
    const headers = { ...sanitizeRuntimeRequestHeaders(requestHeaders), Accept: 'application/json' };
    const token = typeof clientToken === 'string' ? clientToken.trim() : '';
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const response = await fetchVersionPayload(versionUrl, { headers, timeoutMs });
    const status = response.status;
    if (status === 401 || status === 403) {
      return { status: 'auth', latencyMs: Date.now() - started };
    }
    if (status < 200 || status >= 300) {
      return { status: 'unreachable', latencyMs: Date.now() - started };
    }
    const payload = await response.json().catch(() => null);
    const versionStatus = classifyVersionPayload(payload);
    if (versionStatus === 'ok' || versionStatus === 'update-recommended') {
      const authStatus = await probeHostAuthentication(url, { headers, timeoutMs });
      if (authStatus !== 'ok') return { status: authStatus, latencyMs: Date.now() - started };
    }
    return {
      status: versionStatus,
      latencyMs: Date.now() - started,
    };
  } catch {
    return { status: 'unreachable', latencyMs: Date.now() - started };
  }
};

const resolveStoredClientTokenForUrl = (targetUrl, config = readDesktopHostsConfig()) => {
  const normalizedTarget = normalizeHostUrl(targetUrl);
  if (!normalizedTarget) return '';
  if (isLocalRuntimeUrl(normalizedTarget)) {
    return readDesktopLocalClientToken();
  }
  for (const host of config.hosts || []) {
    const hostUrl = normalizeHostUrl(host?.url || '');
    const apiUrl = normalizeHostUrl(host?.apiUrl || host?.url || '');
    if (normalizedTarget === hostUrl || normalizedTarget === apiUrl) {
      return sanitizeClientTokenForStorage(host?.clientToken);
    }
  }
  return '';
};

const waitForHealth = async (url, timeoutMs = 20_000, initialPollMs = 250, maxPollMs = 2000) => {
  const deadline = Date.now() + timeoutMs;
  let pollMs = initialPollMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(buildHealthUrl(url), { signal: AbortSignal.timeout(Math.min(pollMs * 4, 1500)) });
      if (response.ok) {
        return true;
      }
    } catch {
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    pollMs = Math.min(pollMs * 2, maxPollMs);
  }
  return false;
};

const pickUnusedPort = async (host = '127.0.0.1') => {
  const net = await import('node:net');
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, host, () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
};

const isPortFree = async (port, host = '127.0.0.1') => {
  if (!Number.isFinite(port) || port <= 0) return false;
  const net = await import('node:net');
  return await new Promise((resolve) => {
    const test = net.createServer();
    const done = (value) => {
      try { test.close(); } catch {}
      resolve(value);
    };
    test.once('error', () => done(false));
    test.listen(port, host, () => done(true));
  });
};

// Return the LAN IPv4 of the interface that routes to the public internet.
// UDP "connect" is a kernel-side route lookup — no packet actually goes out —
// and it picks the same interface as a real outbound connection, which is what
// a phone on the same Wi-Fi needs to reach us. Falls back to scanning
// os.networkInterfaces() if the socket trick fails (e.g. no default route).
const detectLanIPv4Address = async () => {
  const ip = await new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const finish = (value) => {
      try { socket.close(); } catch {}
      resolve(value);
    };
    socket.once('error', () => finish(null));
    try {
      socket.connect(80, '8.8.8.8', (error) => {
        if (error) return finish(null);
        try {
          const addr = socket.address();
          finish(addr && typeof addr.address === 'string' ? addr.address : null);
        } catch {
          finish(null);
        }
      });
    } catch {
      finish(null);
    }
  });
  if (ip && ip !== '0.0.0.0' && !ip.startsWith('127.')) return ip;

  for (const entries of Object.values(os.networkInterfaces() || {})) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal && entry.address) {
        return entry.address;
      }
    }
  }
  return null;
};

const buildLocalUrl = (port) => `http://127.0.0.1:${port}`;

const resourceRoot = () => isDev ? path.join(__dirname, 'resources') : process.resourcesPath;
let desktopOta = null;
let desktopInstaller = null;
let desktopUpdateKind = 'ota';
let desktopOtaReadyTimer = null;
const resolveWebDistDir = () => desktopOta?.assetDirectory ?? path.join(resourceRoot(), 'web-dist');
const shouldUsePackagedUi = () => {
  if (process.env.YURI_ELECTRON_LOAD_SERVER_UI === '1') return false;
  if (process.env.YURI_ELECTRON_USE_BUNDLED_UI === '1') return true;
  return app.isPackaged;
};
const buildPackagedUiUrl = (pathname = '/index.html') => new URL(pathname, `${packagedUiOrigin()}/`).toString();

const injectRuntimeConfigIntoHtml = (html) => {
  const apiBaseUrl = state.apiBaseUrl || state.sidecarUrl || '';
  const localOrigin = state.localOrigin || state.sidecarUrl || '';
  const initScript = `<script>if(window.__YURI_LOCAL_ORIGIN__===undefined){window.__YURI_LOCAL_ORIGIN__=${JSON.stringify(localOrigin)};}if(window.__YURI_API_BASE_URL__===undefined){window.__YURI_API_BASE_URL__=${JSON.stringify(apiBaseUrl)};}if(window.__YURI_CLIENT_TOKEN__===undefined&&${JSON.stringify(state.clientToken || '')}){window.__YURI_CLIENT_TOKEN__=${JSON.stringify(state.clientToken || '')};}</script>`;
  if (html.includes('<head>')) return html.replace('<head>', `<head>${initScript}`);
  if (html.includes('</head>')) return html.replace('</head>', `${initScript}</head>`);
  return `${initScript}${html}`;
};

const registerPackagedUiProtocol = () => {
  if (!shouldUsePackagedUi()) return;
  protocol.handle(UI_PROTOCOL, async (request) => {
    const distPath = resolveWebDistDir();
    let requestedPath = '/index.html';
    try {
      const url = new URL(request.url);
      requestedPath = decodeURIComponent(url.pathname || '/index.html');
    } catch {
      requestedPath = '/index.html';
    }
    const normalized = path.normalize(requestedPath).replace(/^([/\\])+/, '');
    const candidate = path.join(distPath, normalized || 'index.html');
    const relative = path.relative(distPath, candidate);
    const isInsideDist = relative && !relative.startsWith('..') && !path.isAbsolute(relative);
    const filePath = isInsideDist ? candidate : path.join(distPath, 'index.html');
    try {
      const info = await fsp.stat(filePath);
      if (info.isFile()) {
        if (filePath.endsWith('.html')) {
          const html = await fsp.readFile(filePath, 'utf8');
          const body = injectRuntimeConfigIntoHtml(html);
          return new Response(body, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
        }
        return electronNet.fetch(pathToFileURL(filePath).toString());
      }
    } catch {
    }
    const indexPath = path.join(distPath, 'index.html');
    const html = await fsp.readFile(indexPath, 'utf8');
    const body = injectRuntimeConfigIntoHtml(html);
    return new Response(body, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  });
};

// Virtual image assets: renderer pushes opaque binary chunks; protocol.handle
// returns a ReadableStream. Separate scheme from yuri-ui so the static
// UI handler is untouched. Local-page IPC only (see isLocalSender gates below).
const virtualAssetRegistry = createVirtualAssetRegistry();
const imageDiskCache = createImageDiskCache({ directory: path.join(app.getPath('userData'), 'image-cache-v1') });

const registerVirtualAssetProtocol = () => {
  protocol.handle(ASSET_PROTOCOL, (request) => new URL(request.url).hostname === 'cache'
    ? imageDiskCache.handleRequest(request)
    : virtualAssetRegistry.handleRequest(request));
};

// Preview loopback gateway (Relay + Electron): unauthenticated 127.0.0.1 front
// door for iframe GET/HEAD and WS upgrade under /api/preview/proxy/ only.
// Owner renderer runtimeFetch / openRuntimeWebSocket the same path (tunnel +
// tokens). No Relay keys in main. One owner webContents per gateway;
// multi-window does not share ownership.
/** @type {Electron.WebContents | null} */
let previewGatewayOwner = null;
/** @type {ReturnType<typeof createPreviewLoopbackGateway> | null} */
let previewLoopbackGateway = null;

const clearPreviewGatewayOwner = (webContents) => {
  if (!previewGatewayOwner) return;
  // Only clear when the destroyed/released contents is still the active owner
  // (ownership may have transferred to another window).
  if (webContents && previewGatewayOwner !== webContents) return;
  previewGatewayOwner = null;
  try {
    previewLoopbackGateway?.markOwnerGone();
  } catch {
    // ignore
  }
};

const emitPreviewGatewayToOwner = (event, detail) => {
  if (!previewGatewayOwner || previewGatewayOwner.isDestroyed()) {
    return false;
  }
  try {
    previewGatewayOwner.send('yuri:emit', { event, detail });
    return true;
  } catch {
    return false;
  }
};

const getOrCreatePreviewLoopbackGateway = () => {
  if (previewLoopbackGateway) return previewLoopbackGateway;
  previewLoopbackGateway = createPreviewLoopbackGateway({
    sendToOwner: (payload) => {
      if (!previewGatewayOwner || previewGatewayOwner.isDestroyed()) {
        return false;
      }
      // Never log path/query (tokens). Payload is method + path only.
      return emitPreviewGatewayToOwner('yuri:preview-gateway-request', payload);
    },
    sendWsOpenToOwner: (payload) => {
      if (!previewGatewayOwner || previewGatewayOwner.isDestroyed()) {
        return false;
      }
      // Never log path/query (tokens).
      return emitPreviewGatewayToOwner('yuri:preview-gateway-ws-open', payload);
    },
    sendWsMessageToOwner: (payload) => {
      if (!previewGatewayOwner || previewGatewayOwner.isDestroyed()) {
        return false;
      }
      return emitPreviewGatewayToOwner('yuri:preview-gateway-ws-message', payload);
    },
    sendWsCloseToOwner: (payload) => {
      if (!previewGatewayOwner || previewGatewayOwner.isDestroyed()) {
        return false;
      }
      return emitPreviewGatewayToOwner('yuri:preview-gateway-ws-close', payload);
    },
    onClientAbort: (requestId) => {
      emitPreviewGatewayToOwner('yuri:preview-gateway-abort', { requestId });
    },
  });
  return previewLoopbackGateway;
};

const bindPreviewGatewayOwner = (webContents) => {
  if (!webContents || webContents.isDestroyed()) {
    throw new Error('preview gateway owner is required');
  }
  previewGatewayOwner = webContents;
  previewLoopbackGateway?.markOwnerPresent();
  webContents.once('destroyed', () => {
    clearPreviewGatewayOwner(webContents);
  });
};

const normalizeNotificationInput = (raw) => {
  if (!raw || typeof raw !== 'object') return {};
  // UI IPC path wraps in { payload: {...} }; sidecar stdout path is flat.
  if (raw.payload && typeof raw.payload === 'object') {
    return { ...raw, ...raw.payload };
  }
  return raw;
};

const isAnyWindowFocused = () =>
  BrowserWindow.getAllWindows().some(
    (window) => !window.isDestroyed() && window.isFocused(),
  );

const focusForegroundWindow = (preferredWindow) => {
  const windows = BrowserWindow.getAllWindows().filter((window) => !window.isDestroyed());
  if (windows.length === 0) return;
  const target = preferredWindow !== undefined ? preferredWindow : state.mainWindow && !state.mainWindow.isDestroyed()
    ? state.mainWindow
    : windows.find((window) => window.isVisible()) || windows[0];
  if (!target || target.isDestroyed()) return;
  // macOS: bring the app to foreground FIRST. When the window is minimized
  // to the Dock or hidden via Cmd+H, the app is in the background, and
  // subsequent window.show/restore/focus calls won't pull it forward
  // unless app.focus runs first.
  if (process.platform === 'darwin') app.focus({ steal: true });
  if (target.isMinimized()) target.restore();
  target.show();
  target.focus();
  if (typeof target.moveTop === 'function') target.moveTop();
};

// Keep references to live notifications so they aren't garbage-collected
// before the OS fires click/close. On macOS, losing the JS reference causes
// click events to silently stop firing after ~1 min.
// See https://blog.bloomca.me/2025/02/22/electron-mac-notifications
const activeNotifications = new Set();
const nativeNotificationClaims = new Map();
const NATIVE_NOTIFICATION_DEDUPE_TTL_MS = 5000;

const claimNativeNotification = (payload, owner) => {
  const key = nativeNotificationIdentity(payload, owner?.id ?? 'local');
  if (!key) return true;

  const now = Date.now();
  for (const [claimKey, claimedAt] of nativeNotificationClaims) {
    if (now - claimedAt > NATIVE_NOTIFICATION_DEDUPE_TTL_MS) {
      nativeNotificationClaims.delete(claimKey);
    }
  }

  const claimedAt = nativeNotificationClaims.get(key) ?? 0;
  if (now - claimedAt < NATIVE_NOTIFICATION_DEDUPE_TTL_MS) {
    return false;
  }

  nativeNotificationClaims.set(key, now);
  return true;
};

const maybeShowNativeNotification = (rawInput, sourceWindow) => {
  const payload = normalizeNotificationInput(rawInput);
  // In-process backend notifications belong to the local host, even when the
  // main window is displaying a remote instance. IPC notifications own a window.
  const owner = sourceWindow ?? BrowserWindow.getAllWindows().find((window) =>
    !window.isDestroyed() && window.__yuriMiniChat !== true && !window.__yuriSetupTour
    && !window.__yuriRuntimeConfig?.relayHostId
    && sameOrigin(window.__yuriRuntimeConfig?.apiBaseUrl || state.localOrigin, state.sidecarUrl));
  const ownerRuntime = owner?.__yuriRuntimeConfig;
  const requireHidden = Boolean(payload.requireHidden ?? payload.require_hidden);

  if (requireHidden && isAnyWindowFocused()) {
    return;
  }

  if (!Notification.isSupported()) {
    return;
  }

  if (!claimNativeNotification(payload, owner)) {
    return;
  }

  const title = typeof payload.title === 'string' && payload.title.trim()
    ? payload.title.trim()
    : 'Yuri';
  const body = typeof payload.body === 'string' ? payload.body : '';
  const sessionId = typeof payload.sessionId === 'string' && payload.sessionId.trim()
    ? payload.sessionId.trim()
    : null;
  const assistantID = typeof payload.assistantID === 'string' && payload.assistantID.trim()
    ? payload.assistantID.trim()
    : null;
  const directory = typeof payload.directory === 'string' && payload.directory.trim()
    ? payload.directory.trim()
    : null;

  const notification = new Notification({
    title,
    body,
    silent: false,
    ...(process.platform === 'darwin' ? { sound: 'Glass' } : {}),
  });

  activeNotifications.add(notification);
  const release = () => { activeNotifications.delete(notification); };

  notification.on('click', () => {
    if (!owner || owner.isDestroyed() || owner.__yuriRuntimeConfig !== ownerRuntime) {
      release();
      return;
    }
    focusForegroundWindow(owner);
    if (assistantID) {
      emitToWindow(owner, 'yuri:open-assistant', { assistantID });
    } else if (sessionId) {
      emitToWindow(owner, 'yuri:open-session', { sessionId, directory,
        ...(payload.hostId ? { hostId: payload.hostId, hubId: payload.hubId } : {}) });
    }
    release();
  });
  notification.on('close', release);
  notification.on('failed', release);

  notification.show();
};

const mapUpdaterProgressEvent = (payload) => ({
  event: payload.event,
  data: payload.data,
});

const SHELL_ENV_TIMEOUT_MS = 5_000;
let cachedShellEnv = null;
let shellEnvProbed = false;

const isNushell = (shell) => {
  const name = path.basename(shell).toLowerCase();
  return name === 'nu' || name === 'nu.exe';
};

const parseShellEnv = (buf) => {
  const result = {};
  for (const line of buf.toString('utf8').split('\0')) {
    if (!line) continue;
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    result[line.slice(0, idx)] = line.slice(idx + 1);
  }
  return result;
};

const probeShellEnv = (shell, mode) => {
  const result = spawnSync(shell, [mode, '-c', 'env -0'], {
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: SHELL_ENV_TIMEOUT_MS,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) return null;
  const env = parseShellEnv(result.stdout);
  return Object.keys(env).length > 0 ? env : null;
};

const queryWindowsRegistryValue = (key, name) => {
  const result = spawnSync('reg.exe', ['query', key, '/v', name], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.error || result.status !== 0) return '';
  const line = String(result.stdout || '')
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.toLowerCase().startsWith(name.toLowerCase()));
  if (!line) return '';
  const match = line.match(/^\S+\s+REG_\S+\s+(.+)$/);
  return match?.[1]?.trim() || '';
};

const expandWindowsEnvRefs = (value) => String(value || '').replace(/%([^%]+)%/g, (_match, key) => process.env[key] || '');

const loadWindowsEnv = () => {
  const machinePath = queryWindowsRegistryValue('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment', 'Path');
  const userPath = queryWindowsRegistryValue('HKCU\\Environment', 'Path');
  const homeDir = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
  const appData = process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
  const commonPaths = [
    path.join(homeDir, '.opencode', 'bin'),
    path.join(homeDir, '.bun', 'bin'),
    path.join(homeDir, '.local', 'bin'),
    path.join(localAppData, 'Programs', 'Microsoft VS Code', 'bin'),
    path.join(localAppData, 'Programs', 'Cursor', 'resources', 'app', 'bin'),
    path.join(appData, 'npm'),
  ];
  return {
    PATH: [machinePath, userPath, process.env.PATH, ...commonPaths]
      .map(expandWindowsEnvRefs)
      .filter(Boolean)
      .join(path.delimiter),
  };
};

// Finder-launched apps on macOS inherit a minimal PATH (no /opt/homebrew, mise, asdf, etc.).
// Probe the user's login shell once so the sidecar sees the same PATH / tool env as `$SHELL -il`.
const loadShellEnv = () => {
  if (shellEnvProbed) return cachedShellEnv;
  shellEnvProbed = true;
  if (process.platform === 'win32') {
    cachedShellEnv = loadWindowsEnv();
    return cachedShellEnv;
  }
  const shell = process.env.SHELL || '/bin/sh';
  if (isNushell(shell)) return null;
  cachedShellEnv = probeShellEnv(shell, '-il') || probeShellEnv(shell, '-l');
  return cachedShellEnv;
};

// Merge the user's login-shell env (PATH, etc.) into this process before we
import { pathLooksUserConfigured, mergePathValues } from '@yuriai/web/server/lib/opencode/path-utils.js';

// import/start the server in-process. The server and its children (opencode
// CLI, git, etc.) inherit process.env directly now — there is no sidecar
// subprocess to hand a custom env to.
const inheritUserShellEnv = () => {
  const shellEnv = loadShellEnv();
  if (!shellEnv) return;

  const homeDir = os.homedir();
  const currentPath = process.env.PATH || '';
  const delimiter = process.platform === 'win32' ? ';' : ':';
  const currentPathLooksUserConfigured = pathLooksUserConfigured(currentPath, homeDir, delimiter);

  for (const [key, value] of Object.entries(shellEnv)) {
    if (key === 'PATH') continue;
    if (typeof process.env[key] === 'undefined') {
      process.env[key] = value;
    }
  }

  const shellPath = typeof shellEnv.PATH === 'string' ? shellEnv.PATH : '';
  if ((process.platform === 'win32' || !currentPathLooksUserConfigured) && shellPath) {
    process.env.PATH = mergePathValues(shellPath, currentPath, delimiter);
  }
};

const spawnLocalServer = async () => {
  inheritUserShellEnv();

  const settings = readSettingsRoot();
  const storedPort = Number.isFinite(settings.desktopLocalPort) ? settings.desktopLocalPort : null;
  // When the user enables "Desktop Network Access" we bind on all interfaces
  // so phones/tablets on the same Wi-Fi can reach the app. UI shows a clear
  // warning and persists the flag via /api/config/settings.
  const lanAccessEnabled = settings.desktopLanAccessEnabled === true;
  setDesktopKeepAwakeActive(settings.desktopKeepAwakeEnabled === true);
  const desktopUiPassword = typeof settings.desktopUiPassword === 'string' ? settings.desktopUiPassword.trim() : '';
  const lanAccessBlockedByMissingPassword = lanAccessEnabled && !desktopUiPassword;
  const effectiveLanAccessEnabled = lanAccessEnabled && !lanAccessBlockedByMissingPassword;
  const bindHost = effectiveLanAccessEnabled ? LAN_BIND_HOST : LOOPBACK_BIND_HOST;
  if (lanAccessBlockedByMissingPassword) {
    log.warn('[desktop] LAN access was requested without a desktop UI password; starting on loopback only.');
  }

  // Probe before starting the server — main() in the server module sets up a
  // lot of global state before binding, and calling it twice after a listen
  // failure would double-wire runtimes. Pick a known-free port in one shot.
  const candidates = [storedPort, DEFAULT_DESKTOP_PORT].filter((v) => Number.isFinite(v) && v > 0);
  let chosenPort = 0;
  for (const candidate of candidates) {
    if (await isPortFree(candidate, bindHost)) {
      chosenPort = candidate;
      break;
    }
  }
  if (chosenPort === 0) {
    chosenPort = await pickUnusedPort(bindHost);
  }

  // The server module reads ENV_DESKTOP_NOTIFY / YURI_DIST_DIR /
  // YURI_RUNTIME at import time (top-level const), so these must be
  // set before the first import. After this point, the same env is used by
  // both the Electron main and the server running inside it.
  process.env.YURI_HOST = bindHost;
  process.env.YURI_DESKTOP_LAN_ACCESS_ACTIVE = effectiveLanAccessEnabled ? 'true' : 'false';
  if (lanAccessBlockedByMissingPassword) {
    process.env.YURI_DESKTOP_LAN_ACCESS_BLOCKED_REASON = 'missing-password';
  } else {
    delete process.env.YURI_DESKTOP_LAN_ACCESS_BLOCKED_REASON;
  }
  process.env.YURI_DIST_DIR = resolveWebDistDir();
  process.env.YURI_RUNTIME = 'desktop';
  // OpenCode uses process cwd as a fallback directory; app userData would make
  // packaged desktop look like a separate empty workspace.
  process.env.YURI_OPENCODE_CWD = resolveManagedOpenCodeCwd({
    env: process.env,
    homedir: () => os.homedir(),
  });
  process.env.YURI_DESKTOP_NOTIFY = 'true';
  if (desktopUiPassword) {
    process.env.YURI_UI_PASSWORD = desktopUiPassword;
  } else {
    delete process.env.YURI_UI_PASSWORD;
  }
  process.env.YURI_SKIP_API_COMPRESSION = process.env.YURI_SKIP_API_COMPRESSION || 'true';
  process.env.NO_PROXY = process.env.NO_PROXY || 'localhost,127.0.0.1';
  process.env.no_proxy = process.env.no_proxy || 'localhost,127.0.0.1';

  process.env.YURI_DIST_DIR = resolveWebDistDir();
  const backend = await getDesktopBackend();
  const { startWebUiServer } = backend;

  const handle = await startWebUiServer({
    remoteHostsAdapter: createDesktopRemoteHostsAdapter({ readHosts: readDesktopHostsConfig, sshManager,
      subscribe: settingsStore.subscribe }),
    remoteConnectionsAdapter: createSessionConnections({ sshManager, getLocalExecutor: getLocalSyncExecutor,
      getLocalHost: () => ({ apiUrl: state.sidecarUrl || state.localOrigin, clientToken: readDesktopLocalClientToken() }) }),
    remoteDesktopAdapter,
    hostUpdateStateFile: path.join(app.getPath('userData'), 'host-update.json'),
    getHostUpdateVersion: () => desktopOta?.version ?? APP_VERSION,
    hostUpdateAdapter: createDesktopUpdateAdapter({
      getOperation: () => desktopLocalUpdateOperation,
      getOta: () => desktopOta, getInstaller: () => desktopInstaller,
      isSupported: app.isPackaged && !isPreviewDesktop,
      isBusy: () => state.installingUpdate || desktopUpdateActionBusy || Boolean(desktopDownloadTask),
      download: async (kind) => { await downloadPendingUpdate({ remote: true, kind }); },
      restart: async () => {
        if (desktopUpdateKind === 'installer') desktopInstaller.assertPending();
        else await desktopOta.assertPending();
        prepareDesktopUpdateRestart();
        await completeDesktopRestart(true);
      },
    }),
    port: chosenPort,
    host: bindHost,
    uiPassword: desktopUiPassword || null,
    attachSignals: false,
    exitOnShutdown: false,
    apiOnly: false,
    onDesktopNotification: (payload) => maybeShowNativeNotification(payload),
    getIsWindowFocused: isAnyWindowFocused,
    // Prefer the active API base; fall back to the local sidecar so session-index
    // / message-queue runtime keys stay stable between server listen and the
    // later activateMainWindow assignment (empty → local-managed-opencode miss).
    getDesktopRuntimeConfig: () => ({
      apiBaseUrl: state.apiBaseUrl || state.sidecarUrl || '',
      requestHeaders: sanitizeRuntimeRequestHeaders(state.requestHeaders || {}),
    }),
    // Share Electron's settings mutation chain so web persistSettings cannot
    // race main/ssh-manager read-modify-write on the same settings.json.
    settingsPersistLock: settingsStore.runExclusive,
    sessionIndexDbPath: path.join(app.getPath('userData'), 'session-index.sqlite'),
    messageQueueDbPath: path.join(app.getPath('userData'), 'message-queue.sqlite'),
    transcriptCacheDbPath: path.join(app.getPath('userData'), 'transcript-cache.sqlite'),
  });

  const port = handle.getPort();
  const url = buildLocalUrl(port);

  state.serverHandle = handle;
  state.sidecarUrl = url;

  const clientToken = await handle.ensureDesktopLocalClientToken(readDesktopLocalClientToken());
  await mutateSettingsRoot((root) => {
    root.desktopLocalPort = port;
    root.desktopLocalClientToken = clientToken;
  });

  return url;
};

const shutdownInProcessServer = () => {
  if (state.shutdownPromise) return state.shutdownPromise;

  const handle = state.serverHandle;
  state.serverHandle = null;
  state.sidecarUrl = null;
  setDesktopKeepAwakeActive(false);

  // Do not snapshot a numeric managed pid before stop for a post-failure killer.
  // handle.stop() already runs child.close() (SIGTERM→SIGKILL). A delayed kill of
  // a pre-captured pid can murder a recycled OS process after close succeeds and
  // a later stop stage fails. Orphan recovery stays with the managed-process reaper.

  state.shutdownPromise = (async () => {
    try {
      await viewExportHost.dispose();
      await guiPluginHost.dispose();
      if (handle) {
        await handle.stop({ exitProcess: false, forceCloseConnections: true });
      }
    } catch (error) {
      log.warn('[electron] graceful in-process web server shutdown failed:', error);
    } finally {
      await shutdownSshSessions();
      state.backgroundShutdownComplete = true;
    }
  })();

  return state.shutdownPromise;
};

const macosMajorVersion = () => {
  if (process.platform !== 'darwin') return 0;
  const result = spawnSync('/usr/bin/sw_vers', ['-productVersion'], { encoding: 'utf8' });
  const raw = (result.stdout || '').trim();
  const [majorRaw, minorRaw] = raw.split('.');
  const major = Number.parseInt(majorRaw || '0', 10);
  const minor = Number.parseInt(minorRaw || '0', 10);
  return major === 10 ? minor : major;
};

const buildInitScript = (localOrigin, bootOutcome, apiBaseUrl = '', clientToken = '', requestHeaders = {}) => {
  const home = JSON.stringify(os.homedir() || '');
  const local = JSON.stringify(localOrigin || '');
  const apiBase = JSON.stringify(apiBaseUrl || '');
  const token = JSON.stringify(clientToken || '');
  const headers = JSON.stringify(sanitizeRuntimeRequestHeaders(requestHeaders));
  const packagedOrigin = JSON.stringify(packagedUiOrigin());
  const macVersion = macosMajorVersion();
  const outcome = JSON.stringify(bootOutcome ?? null);
  // contextBridge-exposed keys are non-writable. Reassigning them throws (or
  // no-ops under a single try/catch), which used to abort before boot outcome
  // was written — leaving New Window / re-shown windows stuck on the splash.
  // Assign each key independently and never clobber values preload already set.
  return [
    '(function(){',
    'var __yuri_set=function(k,v){try{if(window[k]===undefined){window[k]=v;}}catch(_e){}};',
    `try{var __yuri_local=${local};var __yuri_api=${apiBase};var __yuri_headers=${headers};var __yuri_packaged=${packagedOrigin};var __yuri_origin=window.location&&window.location.origin||'';var __yuri_protocol=window.location&&window.location.protocol||'';var __yuri_host=window.location&&window.location.hostname||'';var __yuri_is_packaged=__yuri_origin===__yuri_packaged||__yuri_protocol==='yuri-ui:'||(__yuri_protocol==='yuri-ui:'&&__yuri_host==='app');var __yuri_is_local=false;try{__yuri_is_local=!!(__yuri_local&&__yuri_origin===new URL(__yuri_local).origin);}catch(_l){}__yuri_set('__YURI_MACOS_MAJOR__',${macVersion});__yuri_set('__YURI_LOCAL_ORIGIN__',__yuri_local);__yuri_set('__YURI_API_BASE_URL__',__yuri_api);if(__yuri_is_local||__yuri_is_packaged){__yuri_set('__YURI_HOME__',${home});__yuri_set('__YURI_RUNTIME_HEADERS__',__yuri_headers);}if((__yuri_is_local||__yuri_is_packaged)&&${token}){__yuri_set('__YURI_CLIENT_TOKEN__',${token});}var __yuri_bo=${outcome};if(__yuri_bo){try{window.__YURI_DESKTOP_BOOT_OUTCOME__=__yuri_bo;}catch(_bo){}}}catch(_e){}`,
    '}())',
  ].join('');
};

/**
 * Keep per-window init scripts aligned with the latest boot outcome.
 *
 * First-launch onboarding persists the local host choice via desktop_hosts_set,
 * then reloads. If windows still hold a stale not-configured script, the reload
 * re-injects the chooser and the UI never reaches main. Main windows follow
 * state.initScript; mini-chat windows keep their runtime config but pick up the
 * current bootOutcome.
 */
const syncWindowInitScriptsFromState = () => {
  const localOrigin = state.localOrigin || state.sidecarUrl || '';
  const mainScript = state.initScript || buildInitScript(
    localOrigin,
    state.bootOutcome,
    state.apiBaseUrl || '',
    state.clientToken || '',
    state.requestHeaders || {},
  );
  if (!state.initScript) {
    state.initScript = mainScript;
  }

  for (const browserWindow of BrowserWindow.getAllWindows()) {
    if (!browserWindow || browserWindow.isDestroyed()) continue;
    if (browserWindow.__yuriHostId && browserWindow.__yuriBootOutcome?.status !== 'not-configured') {
      const runtime = browserWindow.__yuriRuntimeConfig || {};
      browserWindow.__yuriInitScript = buildInitScript(localOrigin, browserWindow.__yuriBootOutcome, runtime.apiBaseUrl, runtime.clientToken, runtime.requestHeaders);
      continue;
    }
    if (browserWindow.__yuriMiniChat === true) {
      const runtimeConfig = browserWindow.__yuriRuntimeConfig || {};
      browserWindow.__yuriInitScript = buildInitScript(
        localOrigin,
        state.bootOutcome,
        runtimeConfig.apiBaseUrl || state.apiBaseUrl || '',
        runtimeConfig.clientToken || state.clientToken || '',
        runtimeConfig.requestHeaders || state.requestHeaders || {},
      );
      continue;
    }
    browserWindow.__yuriInitScript = mainScript;
  }
};

/** Resolve the init script that should run for a given window on navigation. */
const resolveWindowInitScript = (browserWindow) => {
  if (browserWindow?.__yuriMiniChat === true || browserWindow?.__yuriHostId) {
    return browserWindow.__yuriInitScript || state.initScript;
  }
  // Prefer process-level state so reloads after desktop_hosts_set (first-launch
  // local choice) never re-inject a stale not-configured boot outcome.
  return state.initScript || browserWindow?.__yuriInitScript || null;
};

const computeBootOutcome = ({ envTargetUrl, probe, config, localAvailable }) => {
  if (envTargetUrl) {
    const status = probe?.status === 'unreachable'
      ? 'unreachable'
      : probe?.status === 'incompatible'
        ? 'incompatible'
        : probe?.status === 'wrong-service'
          ? 'wrong-service'
          : 'ok';
    return { target: 'remote', status, hostId: ENV_OVERRIDE_HOST_ID, url: envTargetUrl };
  }

  const defaultId = config.defaultHostId || '';
  if (!defaultId) {
    return { target: null, status: 'not-configured' };
  }

  if (defaultId === LOCAL_HOST_ID) {
    return localAvailable
      ? { target: 'local', status: 'ok' }
      : { target: 'local', status: 'unreachable' };
  }

  const host = config.hosts.find((entry) => entry.id === defaultId);
  if (!host) {
    return { target: 'remote', status: 'missing', hostId: defaultId };
  }

  const status = probe?.status === 'unreachable'
    ? 'unreachable'
    : probe?.status === 'incompatible'
      ? 'incompatible'
      : probe?.status === 'wrong-service'
        ? 'wrong-service'
        : 'ok';
  return { target: 'remote', status, hostId: host.id, url: host.apiUrl || host.url };
};

const buildStartupSplashHtml = (hostId = readWindowStates()[0]?.hostId || readDesktopHostsConfig().defaultHostId) => {
  const settings = readSettingsRoot();
  const connectingRemote = Boolean(process.env.YURI_SERVER_URL || (hostId && hostId !== LOCAL_HOST_ID));
  const status = connectingRemote ? getMenuLabels(normalizeMenuLocale(app.getLocale())).startupConnectingRemote : '';
  const splashBgLight = typeof settings.splashBgLight === 'string' ? settings.splashBgLight.trim() : '#FFFCF0';
  const splashFgLight = typeof settings.splashFgLight === 'string' ? settings.splashFgLight.trim() : '#100F0F';
  const splashBgDark = typeof settings.splashBgDark === 'string' ? settings.splashBgDark.trim() : '#1a1a1a';
  const splashFgDark = typeof settings.splashFgDark === 'string' ? settings.splashFgDark.trim() : '#CCCCCCdd';
  const logo = fs.readFileSync(path.join(resourceRoot(), 'icons/source/yuri-mark-black.svg'), 'utf8')
    .replaceAll('#000000', 'var(--splash-logo-fill)');

  return `<!doctype html>
  <html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <style>
      :root { color-scheme: light dark; }
      :root {
        --splash-background: ${splashBgLight};
        --splash-stroke: ${splashFgLight};
        --splash-face-fill: rgba(0, 0, 0, 0.15);
        --splash-cell-fill: rgba(0, 0, 0, 0.4);
        --splash-logo-fill: var(--splash-stroke);
      }
      body {
        margin: 0;
        font-family: "SF Pro Text", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
        display: grid;
        place-items: center;
        height: 100vh;
        background: var(--splash-background);
        color: var(--splash-stroke);
      }
      @media (prefers-color-scheme: dark) {
        :root {
          --splash-background: ${splashBgDark};
          --splash-stroke: ${splashFgDark};
          --splash-face-fill: rgba(255, 255, 255, 0.15);
          --splash-cell-fill: rgba(255, 255, 255, 0.35);
        }
      }
      @supports (color: color-mix(in srgb, white 50%, transparent)) {
        :root {
          --splash-face-fill: color-mix(in srgb, var(--splash-stroke) 15%, transparent);
          --splash-cell-fill: color-mix(in srgb, var(--splash-stroke) 35%, transparent);
        }
      }
      .stack {
        position: relative;
        display: grid;
        justify-items: center;
      }
      .stack > svg {
        display: block;
        width: 120px;
        height: 120px;
      }
      .startup-status {
        position: absolute;
        top: calc(100% + 24px);
        width: min(360px, 85vw);
        text-align: center;
        font-size: 13px;
      }
    </style>
  </head>
  <body>
    <div class="stack">
      ${logo.replace('<svg ', '<svg role="img" aria-label="Yuri" ')}
      <div class="startup-status" role="status">${status}</div>
    </div>
  </body>
  </html>`;
};

const isBenignNavigationAbort = (error) => {
  if (!error || typeof error !== 'object') {
    return false;
  }

  if (error.errno === -3) {
    return true;
  }

  const message = typeof error.message === 'string' ? error.message : '';
  return message.includes('ERR_ABORTED') || message.includes(' (-3) loading ');
};

const navigateWindow = async (browserWindow, url, { allowAbort = false } = {}) => {
  try {
    await browserWindow.loadURL(url);
  } catch (error) {
    if (allowAbort && isBenignNavigationAbort(error)) {
      return;
    }
    throw error;
  }
};

const extractCookieHeader = (response) => {
  const getSetCookie = typeof response.headers?.getSetCookie === 'function'
    ? response.headers.getSetCookie.bind(response.headers)
    : null;
  const cookies = getSetCookie ? getSetCookie() : [];
  const rawCookies = cookies.length > 0
    ? cookies
    : String(response.headers?.get?.('set-cookie') || '').split(/,(?=\s*[^;,=]+=[^;,]+)/);
  return rawCookies
    .map((cookie) => String(cookie || '').split(';')[0].trim())
    .filter(Boolean)
    .join('; ');
};

const loginRemoteAndIssueClientToken = async ({ url, password, trustDevice, requestHeaders }) => {
  const baseUrl = normalizeHostUrl(String(url || ''));
  const candidatePassword = typeof password === 'string' ? password : '';
  const safeRequestHeaders = sanitizeRuntimeRequestHeaders(requestHeaders || {});
  if (!baseUrl) throw new Error('Invalid URL');
  if (!candidatePassword) throw new Error('Password is required');

  // Stable client identity so re-login reuses the same device record. Local
  // uses the fixed desktop-local identity; remote uses this install's id with a
  // regular 'desktop' kind.
  const clientIdentity = isLocalRuntimeUrl(baseUrl)
    ? { clientKind: LOCAL_DESKTOP_CLIENT_KIND, dedupeKey: LOCAL_DESKTOP_CLIENT_DEDUPE_KEY, ...desktopDeviceMetadata() }
    : { clientKind: REMOTE_DESKTOP_CLIENT_KIND, dedupeKey: `desktop:${await getOrCreateDesktopInstallId()}`, ...desktopDeviceMetadata() };

  const loginResponse = await fetch(new URL('/auth/session', `${baseUrl}/`).toString(), {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    headers: {
      ...safeRequestHeaders,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      password: candidatePassword,
      trustDevice: trustDevice === true,
      issueClientToken: true,
      clientLabel: 'Yuri Desktop',
      ...clientIdentity,
    }),
  });
  if (!loginResponse.ok) {
    return { ok: false, status: loginResponse.status };
  }

  const loginPayload = await loginResponse.json().catch(() => null);
  if (typeof loginPayload?.clientToken === 'string' && loginPayload.clientToken.trim()) {
    return { ok: true, token: loginPayload.clientToken.trim() };
  }

  const cookie = extractCookieHeader(loginResponse);
  if (!cookie) {
    return { ok: false, status: 401 };
  }

  const tokenResponse = await fetch(new URL('/api/client-auth/clients', `${baseUrl}/`).toString(), {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    headers: {
      ...safeRequestHeaders,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Cookie: cookie,
    },
    body: JSON.stringify({
      label: 'Yuri Desktop',
      ...clientIdentity,
    }),
  });
  if (!tokenResponse.ok) {
    return { ok: false, status: tokenResponse.status };
  }
  const tokenPayload = await tokenResponse.json().catch(() => null);
  const token = typeof tokenPayload?.token === 'string' ? tokenPayload.token.trim() : '';
  return token ? { ok: true, token } : { ok: false, status: 500 };
};

const pushBootOutcomeToWindow = (browserWindow, bootOutcome = state.bootOutcome) => {
  if (!browserWindow || browserWindow.isDestroyed()) return;
  try {
    browserWindow.webContents.send('yuri:boot-outcome', bootOutcome ?? null);
  } catch {
    // Window may be mid-teardown.
  }
};

const pushBootOutcomeToAllWindows = (bootOutcome = state.bootOutcome) => {
  for (const browserWindow of BrowserWindow.getAllWindows()) {
    pushBootOutcomeToWindow(browserWindow, bootOutcome);
  }
};

const emitToWindow = (browserWindow, event, detail) => {
  if (!browserWindow || browserWindow.isDestroyed()) return;
  browserWindow.webContents.send('yuri:emit', { event, detail });
};

// Single-main-window semantics: app-level events (host deep links,
// updater progress, SSH status, …) go to the main window only.
// Additional windows may be attached to a different host instance — routing a
// session/project open to every window would replay it against the wrong
// server. Mini-chat windows are ephemeral and never inherit main status.
const resolveMainWindowTarget = () => {
  if (state.mainWindow && !state.mainWindow.isDestroyed()) {
    return state.mainWindow;
  }
  // Main window closed: promote the oldest surviving primary window so
  // broadcasts keep landing on exactly one surface (succession by creation
  // order — BrowserWindow.getAllWindows() returns windows in creation order).
  const successor = BrowserWindow.getAllWindows().find(
    (window) => !window.isDestroyed() && window.__yuriMiniChat !== true && !window.__yuriSetupTour,
  );
  state.mainWindow = successor || null;
  return state.mainWindow;
};

const emitToAllWindows = (event, detail) => {
  emitToWindow(resolveMainWindowTarget(), event, detail);
};

// macOS vibrancy: the native NSVisualEffectView needs a moment to settle after
// the window is shown/restored. Until then the renderer keeps the sidebar solid
// to avoid a flash of raw transparency; once ready it switches to the
// translucent overlay. We toggle this readiness over the same IPC bridge.
// Apply vibrancy to a live, on-screen window. Done after show (not in the
// BrowserWindow constructor) because macOS otherwise leaves the material
// uncomposited on a cold launch until the window gets a state change.
const hasMultipleAppWindows = () => BrowserWindow.getAllWindows()
  .filter((window) => !window.isDestroyed() && window.__yuriLabel).length > 1;

const applyMacVibrancy = (browserWindow) => {
  if (process.platform !== 'darwin' || !browserWindow || browserWindow.isDestroyed()) return;
  if (!browserWindow.__yuriUseVibrancy || hasMultipleAppWindows() || browserWindow.isFullScreen()) return;
  try {
    browserWindow.setVibrancy('sidebar');
  } catch {}
};

const setMacVibrancyReady = (browserWindow, ready) => {
  if (process.platform !== 'darwin' || !browserWindow || browserWindow.isDestroyed()) return;
  const suppressed = hasMultipleAppWindows() || browserWindow.isFullScreen();
  emitToWindow(browserWindow, 'yuri:vibrancy-ready', {
    ready: ready && browserWindow.__yuriUseVibrancy && !suppressed,
    suppressed,
  });
};

const scheduleMacVibrancyReady = (browserWindow, delayMs = 160) => {
  if (process.platform !== 'darwin' || !browserWindow || browserWindow.isDestroyed()) return;
  setMacVibrancyReady(browserWindow, false);
  const timer = setTimeout(() => {
    if (browserWindow.isDestroyed() || browserWindow.isMinimized() || !browserWindow.isVisible()) return;
    setMacVibrancyReady(browserWindow, true);
  }, delayMs);
  if (typeof timer?.unref === 'function') timer.unref();
};

const presentBrowserWindow = (browserWindow, { useVibrancy = false } = {}) => {
  if (!browserWindow || browserWindow.isDestroyed()) return;
  browserWindow.show();
  browserWindow.focus();
  // Apply vibrancy to a live, on-screen window (constructor-time vibrancy
  // leaves the material uncomposited on a cold launch until a state change).
  if (useVibrancy) {
    applyMacVibrancy(browserWindow);
    scheduleMacVibrancyReady(browserWindow, 180);
  }
};

const syncMacWindowVibrancy = () => {
  if (process.platform !== 'darwin') return;
  const suppressed = hasMultipleAppWindows();
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed() || !window.__yuriLabel) continue;
    if (!suppressed && window.__yuriThemeSource) {
      nativeTheme.themeSource = window.__yuriThemeSource;
    }
    setMacVibrancyReady(window, false);
    if (suppressed || window.isFullScreen()) {
      try {
        window.setVibrancy(null);
      } catch (error) {
        log.warn('[electron] failed to disable window vibrancy', error);
      }
    } else if (window.__yuriUseVibrancy && window.isVisible() && !window.isMinimized()) {
      applyMacVibrancy(window);
      scheduleMacVibrancyReady(window);
    }
  }
};

const trackMacWindowVibrancy = (browserWindow, useVibrancy) => {
  if (process.platform !== 'darwin') return;
  browserWindow.__yuriUseVibrancy = useVibrancy;
  browserWindow.on('closed', syncMacWindowVibrancy);
  browserWindow.on('show', syncMacWindowVibrancy);
  browserWindow.on('restore', syncMacWindowVibrancy);
  browserWindow.on('enter-full-screen', syncMacWindowVibrancy);
  browserWindow.on('leave-full-screen', syncMacWindowVibrancy);
  browserWindow.webContents.on('dom-ready', syncMacWindowVibrancy);
  syncMacWindowVibrancy();
};


const setTaskbarProgress = (value) => {
  if (process.platform !== 'win32') return;
  for (const browserWindow of BrowserWindow.getAllWindows()) {
    if (!browserWindow.isDestroyed()) {
      browserWindow.setProgressBar(value);
    }
  }
};

const pendingDeepLinks = [];
// macOS can deliver `open-url` before Electron reaches `ready`. The link is
// safe to parse and queue then, but creating a window starts the local server.
// Let the normal startup path own that first initialization so it cannot race
// a second `openMainWindow()` call and bind the server port twice.
let initialStartupComplete = false;
let startupSetupPending = false;
let startupSetupHandoff = null;
let pendingDeepLinkFlushTimer = null;

// Resolve a workspace path from OpenCode-aligned query keys (`directory`),
// legacy mobile (`dir`), CodeX-style (`path`), or a path-form URL segment.
const resolveDeepLinkDirectory = (url, pathValue = '') => {
  const fromQuery = url.searchParams.get('directory')
    || url.searchParams.get('dir')
    || url.searchParams.get('path')
    || '';
  const trimmedQuery = typeof fromQuery === 'string' ? fromQuery.trim() : '';
  if (trimmedQuery) return trimmedQuery;
  return typeof pathValue === 'string' ? pathValue.trim() : '';
};

const parseDeepLink = (raw) => {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (!isAppDeepLink(trimmed)) return null;
    const type = url.hostname;
    if (!type) return null;
    const segments = url.pathname.split('/').filter(Boolean);
    const value = segments.length > 0
      ? decodeURIComponent(segments.join('/'))
      : '';
    // OpenCode: opencode://new-session?directory=…&prompt=…
    // Yuri keeps the same query shape under yuri://.
    const directory = resolveDeepLinkDirectory(url, value);
    const prompt = (url.searchParams.get('prompt') || '').trim();
    return { type, value, directory, prompt, raw: trimmed };
  } catch {
    return null;
  }
};

const decodeBase64UrlJson = (value) => {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const json = Buffer.from(value.trim(), 'base64url').toString('utf8');
    return JSON.parse(json);
  } catch {
    return null;
  }
};

const parseConnectPairingDeepLinkPayload = (raw) => {
  if (typeof raw !== 'string') return null;
  try {
    const url = new URL(raw.trim());
    if (!isAppDeepLink(raw) || url.hostname !== 'connect') return null;
    if (url.searchParams.get('v') !== '2') return null;
    const payload = decodeBase64UrlJson(url.searchParams.get('p') || '');
    if (!payload || payload.v !== 2 || typeof payload !== 'object') return null;
    const pairingId = typeof payload.pairingId === 'string' ? payload.pairingId.trim() : '';
    const secret = typeof payload.secret === 'string' ? payload.secret.trim() : '';
    if (!pairingId || !secret) return null;
    const candidates = Array.isArray(payload.candidates)
      ? payload.candidates.flatMap((candidate) => {
        if (!candidate || typeof candidate !== 'object') return [];
        const type = candidate.type === 'lan' || candidate.type === 'tunnel' || candidate.type === 'relay'
          ? candidate.type
          : null;
        const candidateUrl = normalizeHostUrl(candidate.url || '');
        if (!type || !candidateUrl) return [];
        const priority = Number.isFinite(candidate.priority) ? candidate.priority : 100;
        return [{ type, url: candidateUrl, priority }];
      })
      : [];
    if (candidates.length === 0) return null;
    const expiresAt = typeof payload.expiresAt === 'string' ? payload.expiresAt.trim() : '';
    if (expiresAt) {
      const expiresTime = Date.parse(expiresAt);
      if (!Number.isFinite(expiresTime) || expiresTime <= Date.now()) return null;
    }
    return {
      pairingId,
      secret,
      label: typeof payload.label === 'string' && payload.label.trim() ? payload.label.trim() : 'Yuri',
      fingerprint: typeof payload.fingerprint === 'string' && payload.fingerprint.trim() ? payload.fingerprint.trim() : '',
      expiresAt: expiresAt || null,
      candidates: candidates.sort((left, right) => left.priority - right.priority),
    };
  } catch {
    return null;
  }
};

const importConnectDeepLink = async (payload) => {
  if (!payload?.serverUrl || !payload?.token) return null;
  const serverUrl = normalizeHostUrl(payload.serverUrl);
  if (!serverUrl) return null;
  const config = readDesktopHostsConfig();
  const existing = config.hosts.find((host) => {
    const hostUrl = normalizeHostUrl(host?.url || '');
    const apiUrl = normalizeHostUrl(host?.apiUrl || host?.url || '');
    return serverUrl === hostUrl || serverUrl === apiUrl;
  });

  const id = existing?.id || `host-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const importedHost = {
    ...(existing || {}),
    id,
    label: payload.label || existing?.label || serverUrl,
    url: serverUrl,
    apiUrl: serverUrl,
    clientToken: payload.token,
  };
  const hosts = existing
    ? config.hosts.map((host) => (host.id === existing.id ? importedHost : host))
    : [importedHost, ...config.hosts];
  await writeDesktopHostsConfig({
    ...config,
    hosts,
    defaultHostId: config.defaultHostId || id,
    initialHostChoiceCompleted: true,
  });
  return id;
};

const requestJsonWithTimeout = async (url, init = {}, timeoutMs = 8000) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const data = await response.json().catch(() => null);
    return { ok: response.ok, status: response.status, data };
  } finally {
    clearTimeout(timer);
  }
};

const selectPairingCandidateUrl = async (payload) => {
  for (const candidate of payload.candidates || []) {
    try {
      const health = await requestJsonWithTimeout(`${candidate.url.replace(/\/+$/g, '')}/health`, { method: 'GET' }, 3500);
      if (health.ok) return candidate.url.replace(/\/+$/g, '');
    } catch {
    }
  }
  return null;
};

const redeemConnectPairingDeepLink = async (payload, serverUrl) => {
  const response = await requestJsonWithTimeout(`${serverUrl.replace(/\/+$/g, '')}/api/client-auth/pairing/redeem`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      pairingId: payload.pairingId,
      secret: payload.secret,
      clientLabel: 'Yuri Desktop',
      clientKind: 'desktop',
      deviceName: 'Yuri Desktop',
      ...desktopDeviceMetadata(),
      dedupeKey: `desktop:${await getOrCreateDesktopInstallId()}`,
    }),
  });
  if (!response.ok || !response.data || typeof response.data.clientToken !== 'string') return null;
  return {
    serverUrl,
    token: sanitizeClientTokenForStorage(response.data.clientToken),
    label: payload.label || response.data?.server?.label || serverUrl,
  };
};

const switchToHostById = async (rawId) => {
  const id = typeof rawId === 'string' ? rawId.trim() : '';
  if (!id) return;
  const config = readDesktopHostsConfig();
  let targetUrl = null;
  let apiBaseUrl = null;
  let clientToken = '';
  let requestHeaders = {};
  if (id === LOCAL_HOST_ID) {
    targetUrl = shouldUsePackagedUi() ? buildPackagedUiUrl('/index.html') : (state.sidecarUrl || state.localOrigin);
    apiBaseUrl = state.sidecarUrl;
    clientToken = readDesktopLocalClientToken();
    requestHeaders = {};
  } else {
    const host = config.hosts.find((entry) => entry.id === id);
    if (!host) {
      log.warn('[electron] deep-link host not found:', id);
      return;
    }
    targetUrl = shouldUsePackagedUi() ? buildPackagedUiUrl('/index.html') : (state.localUiOrigin || state.sidecarUrl || state.localOrigin);
    apiBaseUrl = host.apiUrl || host.url;
    clientToken = host.clientToken || '';
    requestHeaders = sanitizeRuntimeRequestHeaders(host.requestHeaders || {});
  }
  if (!targetUrl || !apiBaseUrl) {
    log.warn('[electron] deep-link host has no target URL:', id);
    return;
  }
  const bootOutcome = id === LOCAL_HOST_ID
    ? { target: 'local', status: 'ok' }
    : { target: 'remote', status: 'ok', hostId: id, url: apiBaseUrl };
  log.info('[electron] switching to host', { id, bootOutcome });
  await activateMainWindow(targetUrl, state.localOrigin, bootOutcome, { apiBaseUrl, clientToken, requestHeaders });
};

const confirmConnectDeepLink = async (payload) => {
  // A connect deep-link can be triggered from a browser/email/chat with no
  // in-app interaction. Importing it stores a client token and points all of
  // this app's API traffic at the given server, so require explicit consent
  // BEFORE writing anything to the hosts config. Never surface the token.
  const visible = BrowserWindow.getAllWindows().find((window) => !window.isDestroyed() && window.isVisible());
  if (visible) {
    visible.show();
    visible.focus();
  }
  const options = {
    type: 'warning',
    title: 'Connect to Yuri server?',
    message: `Connect to "${payload.label}"?`,
    detail:
      `This will add ${payload.serverUrl} as a remote instance and route this app's activity ` +
      'through it. Only continue if you trust this server and started the connection yourself.',
    buttons: ['Connect', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  };
  try {
    const result = visible
      ? await dialog.showMessageBox(visible, options)
      : await dialog.showMessageBox(options);
    return result.response === 0;
  } catch (error) {
    log.warn('[electron] connect deep-link confirmation failed:', error);
    return false;
  }
};

const isLocalWorkspaceDeepLink = (link) =>
  Boolean(link?.raw) && ['session', 'new-session', 'new', 'project', 'open-project'].includes(link.type);

const resolveLocalDeepLinkWindow = () => {
  const existing = BrowserWindow.getAllWindows().find((window) =>
    !window.isDestroyed() && window.__yuriLabel && window.__yuriMiniChat !== true
    && !window.__yuriRuntimeConfig?.relayHostId
    && sameOrigin(window.__yuriRuntimeConfig?.apiBaseUrl, state.sidecarUrl));
  if (existing) return existing;
  const url = shouldUsePackagedUi()
    ? buildPackagedUiUrl('/index.html')
    : (state.localUiOrigin || state.sidecarUrl || state.localOrigin);
  return createBrowserWindow({
    label: nextWindowLabel(),
    restoreGeometry: false,
    url,
    runtimeConfig: {
      apiBaseUrl: state.sidecarUrl,
      clientToken: readDesktopLocalClientToken(),
      requestHeaders: {},
    },
  });
};

const isSessionLinkProbeWindow = (window) =>
  !window.isDestroyed() && Boolean(window.__yuriLabel) && window.__yuriMiniChat !== true
  && Boolean(window.__yuriRuntimeConfig) && !guiPluginHost.isWindowOnly(window.webContents);

let sessionLinkRevision = 0;

// External session links name only an id. Each open workspace window checks its
// own runtime; exactly one owning runtime receives the link, otherwise the local
// Hub window resolves it (Remote Project lookup) with the probe outcome attached.
const routeSessionDeepLink = async (link) => {
  const revision = ++sessionLinkRevision;
  const windows = BrowserWindow.getAllWindows().filter(isSessionLinkProbeWindow);
  const result = await sessionLinkProbe.locate(windows, link.value).catch(() => ({ outcome: 'unconfirmed' }));
  if (revision !== sessionLinkRevision) return;
  if (result.outcome === 'found' && !result.window.isDestroyed()) {
    log.info('[electron] session deep-link located in an open window');
    if (result.window.isMinimized()) result.window.restore();
    result.window.show();
    result.window.focus();
    emitToWindow(result.window, 'yuri:open-session-link', { sessionId: link.value, directory: result.directory });
    return;
  }
  dispatchDeepLink({ ...link, sessionProbe: result.outcome === 'found' ? 'unconfirmed' : result.outcome });
};

const dispatchDeepLink = (link) => {
  if (!link) return;
  if (link.type === 'session' && link.raw && link.value && !link.sessionProbe) {
    if (!initialStartupComplete) {
      pendingDeepLinks.push(link);
      return;
    }
    void routeSessionDeepLink(link);
    return;
  }
  let target;
  if (isLocalWorkspaceDeepLink(link)) {
    if (!initialStartupComplete) {
      pendingDeepLinks.push(link);
      return;
    }
    target = resolveLocalDeepLinkWindow();
    if (target.webContents.isLoading()) {
      pendingDeepLinks.push(link);
      schedulePendingDeepLinkFlush();
      return;
    }
    if (target.isMinimized()) target.restore();
    target.show();
    target.focus();
  }
  const emit = (event, detail) => emitToWindow(target || resolveMainWindowTarget(), event, detail);
  log.info('[electron] dispatching deep-link', { type: link.type, valueLen: link.value?.length || 0 });
  if (link.type === 'connect') {
    const pairingPayload = parseConnectPairingDeepLinkPayload(link.raw);
    if (pairingPayload) {
      const previewUrl = pairingPayload.candidates[0]?.url || pairingPayload.label;
      void confirmConnectDeepLink({
        serverUrl: previewUrl,
        token: 'pairing-v2',
        label: pairingPayload.fingerprint ? `${pairingPayload.label} (${pairingPayload.fingerprint})` : pairingPayload.label,
      }).then(async (confirmed) => {
        if (!confirmed) {
          log.info('[electron] connect pairing deep-link declined by user');
          return;
        }
        const serverUrl = await selectPairingCandidateUrl(pairingPayload);
        if (!serverUrl) {
          log.warn('[electron] connect pairing deep-link has no reachable candidate');
          return;
        }
        const importedPayload = await redeemConnectPairingDeepLink(pairingPayload, serverUrl).catch((error) => {
          log.warn('[electron] connect pairing redeem failed:', error);
          return null;
        });
        if (!importedPayload?.token) {
          log.warn('[electron] connect pairing redeem returned no client token');
          return;
        }
        const id = await importConnectDeepLink(importedPayload);
        if (id) void switchToHostById(id);
      });
      return;
    }
    log.warn('[electron] invalid connect deep-link payload');
    return;
  }
  if (link.type === 'session' && link.value) {
    const probe = link.sessionProbe === 'ambiguous' || link.sessionProbe === 'unconfirmed' ? { probe: link.sessionProbe } : {};
    emit('yuri:open-session-link', { sessionId: link.value, directory: link.directory === link.value ? '' : link.directory, ...probe });
    return;
  }
  // Align with OpenCode: yuri://new-session?directory=${path}&prompt=…
  // Also accept bare `new` (mobile vocabulary) and path-form fallbacks.
  if (link.type === 'new-session' || link.type === 'new') {
    emit('yuri:open-draft-session', {
      directory: link.directory || '',
      projectId: '',
      initialPrompt: link.prompt || '',
    });
    return;
  }
  // Align with OpenCode open-project?directory=…; keep legacy project/<path>.
  if (link.type === 'project' || link.type === 'open-project') {
    const projectPath = link.directory || link.value || '';
    if (!projectPath) {
      log.warn('[electron] open-project deep-link missing directory');
      return;
    }
    emit('yuri:open-project', { projectPath });
    return;
  }
  if (link.type === 'host' && link.value) {
    void switchToHostById(link.value);
    return;
  }
  log.warn('[electron] unknown deep-link action:', link.type);
};

const flushPendingDeepLinks = () => {
  for (const link of pendingDeepLinks.splice(0)) {
    if (isLocalWorkspaceDeepLink(link) || isMainWindowReadyForDeepLink()) dispatchDeepLink(link);
    else pendingDeepLinks.push(link);
  }
};

const isMainWindowReadyForDeepLink = () =>
  Boolean(state.mainWindow)
  && !state.mainWindow.isDestroyed()
  && !state.mainWindow.webContents.isLoading();

const schedulePendingDeepLinkFlush = () => {
  if (!initialStartupComplete || pendingDeepLinks.length === 0 || pendingDeepLinkFlushTimer) return;
  pendingDeepLinkFlushTimer = setTimeout(() => {
    pendingDeepLinkFlushTimer = null;
    flushPendingDeepLinks();
    schedulePendingDeepLinkFlush();
  }, 400);
  if (typeof pendingDeepLinkFlushTimer?.unref === 'function') pendingDeepLinkFlushTimer.unref();
};

const handleDeepLinks = (urls) => {
  for (const raw of urls) {
    const parsed = parseDeepLink(raw);
    if (!parsed) continue;
    if (initialStartupComplete && (isLocalWorkspaceDeepLink(parsed) || isMainWindowReadyForDeepLink())) {
      dispatchDeepLink(parsed);
    } else {
      pendingDeepLinks.push(parsed);
    }
  }
  schedulePendingDeepLinkFlush();
};

const extractInitialDeepLinks = () =>
  process.argv.filter(isAppDeepLink);

const dispatchDomEventToWindow = (browserWindow, event, detail) => {
  if (!browserWindow || browserWindow.isDestroyed()) return;

  const eventLiteral = JSON.stringify(event);
  const script = detail === undefined
    ? `window.dispatchEvent(new Event(${eventLiteral}));`
    : `window.dispatchEvent(new CustomEvent(${eventLiteral}, { detail: ${JSON.stringify(detail)} }));`;

  void browserWindow.webContents.executeJavaScript(script, true).catch(() => {});
};

const getMenuTargetWindow = () => {
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && !focused.isDestroyed()) return focused;
  if (state.mainWindow && !state.mainWindow.isDestroyed()) return state.mainWindow;
  const [firstWindow] = BrowserWindow.getAllWindows();
  return firstWindow && !firstWindow.isDestroyed() ? firstWindow : null;
};

const dispatchMenuAction = (action) => {
  const target = getMenuTargetWindow();
  emitToWindow(target, 'yuri:menu-action', action);
  dispatchDomEventToWindow(target, 'yuri:menu-action', action);
};

// Mini-chat draft windows are not deduplicated, so this must reach the renderer
// exactly once — emitToWindow alone (no DOM-event double dispatch). The renderer
// resolves the active directory/project and opens the window.
const dispatchOpenMiniChat = (browserWindow) => {
  const target = browserWindow && !browserWindow.isDestroyed() ? browserWindow : getMenuTargetWindow();
  if (target) emitToWindow(target, 'yuri:open-mini-chat');
};

const dispatchCheckForUpdates = () => {
  emitToAllWindows('yuri:check-for-updates');
  for (const browserWindow of BrowserWindow.getAllWindows()) {
    dispatchDomEventToWindow(browserWindow, 'yuri:check-for-updates');
  }
};

const reloadMenuTargetWindow = () => {
  const target = getMenuTargetWindow();
  if (!target || target.isDestroyed()) return;
  target.webContents.reload();
};

const openDevToolsForMenuTarget = () => {
  const target = getMenuTargetWindow();
  if (!target || target.isDestroyed()) return;
  target.webContents.toggleDevTools();
};

const copyFromMenuTarget = () => {
  const target = getMenuTargetWindow();
  if (!target || target.isDestroyed()) return;

  const contents = target.webContents;
  if (contents.isDevToolsFocused()) {
    const devToolsContents = contents.devToolsWebContents;
    if (devToolsContents && !devToolsContents.isDestroyed()) {
      devToolsContents.copy();
    }
    return;
  }

  contents.copy();
  dispatchMenuAction('copy');
};

const relaunchFromMenu = async () => {
  prepareForQuit();
  await shutdownBackgroundServices();
  app.relaunch();
  app.exit(0);
};

const nextWindowLabel = () => {
  const value = state.windowCounter++;
  return value === 1 ? 'main' : `main-${value}`;
};

const readThemeSource = () => {
  const settings = readSettingsRoot();
  // themeMode is the user's intent; themeVariant is only the resolved
  // concrete appearance at persist time. When mode === 'system', we must
  // follow the OS even if variant was saved as a specific value.
  if (settings.themeMode === 'system' || settings.useSystemTheme === true) return 'system';
  if (settings.themeMode === 'light') return 'light';
  if (settings.themeMode === 'dark') return 'dark';
  if (settings.themeVariant === 'light') return 'light';
  if (settings.themeVariant === 'dark') return 'dark';
  return 'system';
};

let currentDockIconPath;
let pluginDockIcon;
const syncMacDockIcon = () => {
  if (process.platform !== 'darwin' || !app.dock || isPreviewDesktop) return;
  if (pluginDockIcon) return;
  const variant = nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
  const iconPath = path.join(resourceRoot(), 'icons', 'source', `yuri-icon-${variant}-1024.png`);
  if (iconPath === currentDockIconPath) return;
  try {
    if (!fs.existsSync(iconPath)) throw new Error(`Missing ${variant} Dock icon`);
    app.dock.setIcon(iconPath);
    currentDockIconPath = iconPath;
  } catch (error) {
    log.warn('[electron] failed to update Dock icon', error);
  }
};

const getWindowIconPath = () => {
  if (process.platform !== 'win32' && process.platform !== 'linux') return undefined;
  const iconFileName = process.platform === 'linux' ? 'icon.png' : 'icon.ico';
  const iconPath = isDev
    ? path.join(__dirname, 'resources', 'icons', iconFileName)
    : path.join(process.resourcesPath, 'icons', iconFileName);
  return fs.existsSync(iconPath) ? iconPath : undefined;
};

const canUseTitleBarOverlay = (browserWindow) => (
  process.platform === 'win32' &&
  Boolean(browserWindow?.__yuriTitleBarOverlayEnabled) &&
  typeof browserWindow.setTitleBarOverlay === 'function' &&
  !browserWindow.isDestroyed()
);

const createBrowserWindow = ({ label, restoreGeometry, savedState, url, runtimeConfig = {} }) => {
  const saved = savedState || (restoreGeometry ? readWindowState() : null);
  const useSaved = saved && typeof saved.width === 'number' && typeof saved.height === 'number';
  const restoredBounds = useSaved ? clampWindowBoundsToVisibleWorkArea(saved) : null;
  const desktopLocalOrigin = state.localOrigin || state.sidecarUrl || '';
  const rendererRuntimeConfig = buildRendererRuntimeConfig(url, runtimeConfig);
  const windowHostId = runtimeConfig.hostId || runtimeConfig.relayHostId
    || (runtimeConfig.apiBaseUrl ? desktopWindowHostId({ __yuriRuntimeConfig: runtimeConfig }) : null);
  const windowBootOutcome = runtimeConfig.bootOutcome || (windowHostId
    ? computeBootOutcome({ envTargetUrl: null, probe: null, config: { ...readDesktopHostsConfig(), defaultHostId: windowHostId }, localAvailable: true })
    : state.bootOutcome);
  const desktopApiBaseUrl = rendererRuntimeConfig.apiBaseUrl;
  const desktopClientToken = rendererRuntimeConfig.clientToken;
  const desktopRequestHeaders = rendererRuntimeConfig.requestHeaders || {};
  const desktopHome = os.homedir() || '';
  const desktopMacosMajor = String(macosMajorVersion());
  const usesFramelessChrome = process.platform === 'win32' || process.platform === 'linux';
  const usesCustomTitleBar = process.platform === 'darwin' || usesFramelessChrome;
  // macOS vibrancy, on by default; users can disable it (Appearance settings).
  const useVibrancy = process.platform === 'darwin' && readSettingsRoot().desktopVibrancy !== false;
  const titleBarOverlayEnabled = false;
  const autoHidesNativeMenuBar = process.platform !== 'darwin';
  const windowIconPath = getWindowIconPath();
  const options = {
    title: 'Yuri',
    ...(Number.isFinite(restoredBounds?.x) && Number.isFinite(restoredBounds?.y)
      ? { x: restoredBounds.x, y: restoredBounds.y }
      : {}),
    width: restoredBounds?.width ?? 1280,
    height: restoredBounds?.height ?? 800,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    icon: windowIconPath,
    show: false,
    backgroundColor: useVibrancy ? '#00000000' : '#1a1a1a',
    // Vibrancy is applied after the window is shown (see applyMacVibrancy), not
    // here: setting it in the constructor leaves the material uncomposited on a
    // cold launch until a window event. No `transparent: true` either — vibrancy
    // alone is enough and composites reliably once applied to a live window.
    frame: usesFramelessChrome ? false : undefined,
    autoHideMenuBar: autoHidesNativeMenuBar,
    // Electron's hiddenInset adds its own extra inset, which leaves the controls
    // visibly lower than the app header. Use a plain hidden title bar instead.
    titleBarStyle: usesCustomTitleBar ? 'hidden' : 'default',
    titleBarOverlay: titleBarOverlayEnabled,
    trafficLightPosition: process.platform === 'darwin' ? { x: 16, y: 17 } : undefined,
    webPreferences: {
      additionalArguments: [
        `--yuri-application-id=${APP_USER_MODEL_ID}`,
        `--yuri-local-origin=${desktopLocalOrigin}`,
        `--yuri-api-base-url=${desktopApiBaseUrl}`,
        `--yuri-client-token=${desktopClientToken}`,
        `--yuri-runtime-headers=${JSON.stringify(desktopRequestHeaders)}`,
        `--yuri-home=${desktopHome}`,
        `--yuri-macos-major=${desktopMacosMajor}`,
        `--yuri-packaged=${app.isPackaged ? '1' : '0'}`,
        `--yuri-mac-vibrancy=${useVibrancy ? '1' : '0'}`,
        `--yuri-boot-outcome=${JSON.stringify(windowBootOutcome || null)}`,
        `--yuri-relay-host-id=${rendererRuntimeConfig.relayHostId || ''}`,
      ],
      preload: isDev ? path.join(__dirname, 'preload.mjs') : path.join(app.getAppPath(), 'preload.mjs'),
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      // sandbox must stay off: the preload uses contextBridge + ipcRenderer
      // from Electron's Node layer. contextIsolation + nodeIntegration:false
      // keep the renderer world walled off from Node. Do NOT flip to true —
      // the preload would fail to load and the desktop bridge would be unavailable.
      sandbox: false,
    },
  };

  const browserWindow = new BrowserWindow(options);
  browserWindow.__yuriLabel = label || nextWindowLabel();
  browserWindow.__yuriHostId = windowHostId;
  browserWindow.__yuriRestoreRoute = saved?.route;
  trackMacWindowVibrancy(browserWindow, useVibrancy);
  browserWindow.__yuriRuntimeConfig = { apiBaseUrl: desktopApiBaseUrl, clientToken: desktopClientToken, requestHeaders: desktopRequestHeaders, relayHostId: rendererRuntimeConfig.relayHostId };
  browserWindow.__yuriBootOutcome = windowBootOutcome;
  browserWindow.__yuriInitScript = buildInitScript(desktopLocalOrigin, browserWindow.__yuriBootOutcome, desktopApiBaseUrl, desktopClientToken, desktopRequestHeaders);
  browserWindow.__yuriTitleBarOverlayEnabled = titleBarOverlayEnabled;

  browserWindow.webContents.on('console-message', (_event, ...args) => {
    const details = args[0];
    const message = details && typeof details === 'object'
      ? details.message
      : args[1];
    if (typeof message !== 'string') return;
    if (message.includes('[refresh-debug]')) {
      log.warn(`[renderer:${browserWindow.__yuriLabel}] ${message}`);
      return;
    }
    if (isDev && message.includes('[session-load]')) {
      console.log(`[renderer:${browserWindow.__yuriLabel}] ${message}`);
    }
  });

  if (useSaved && saved.maximized) {
    browserWindow.maximize();
  }
  if (useSaved && saved.fullscreen) browserWindow.setFullScreen(true);

  browserWindow.on('focus', () => {
    state.focusedWindowIds.add(browserWindow.id);
  });
  browserWindow.on('blur', () => {
    state.focusedWindowIds.delete(browserWindow.id);
  });

  // Traffic lights disappear during dock-restore animation when using
  // titleBarStyle:'hidden' + custom trafficLightPosition. macOS caches a
  // snapshot of the window at miniaturize time and plays it during the
  // genie-restore animation. We re-assert button position on 'minimize'
  // (before the snapshot) and 'restore'/'show'/'focus' to cover other
  // transient reset states AppKit puts the buttons in.
  if (process.platform === 'darwin') {
    const refreshTrafficLights = () => {
      if (browserWindow.isDestroyed()) return;
      try {
        browserWindow.setWindowButtonVisibility(true);
        browserWindow.setTrafficLightPosition({ x: 16, y: 17 });
      } catch {}
    };
    browserWindow.on('minimize', () => {
      refreshTrafficLights();
      setMacVibrancyReady(browserWindow, false);
    });
    browserWindow.on('restore', () => {
      refreshTrafficLights();
      setTimeout(refreshTrafficLights, 250);
      scheduleMacVibrancyReady(browserWindow, 180);
    });
    // Only suppress vibrancy around the minimize/restore cycle (it flashes raw
    // transparency during the genie animation). A plain show — cold launch from
    // the dock, un-hide — must NOT suppress, or the sidebar gets stuck solid
    // when the post-show `ready` re-enable is skipped while the window is still
    // animating in.
    browserWindow.on('show', refreshTrafficLights);
    browserWindow.on('focus', refreshTrafficLights);
  }

  browserWindow.on('resize', () => {
    if (process.platform === 'darwin') {
      emitToWindow(browserWindow, 'yuri:window-resized');
    }
    debounceWindowStatePersist(browserWindow, false);
  });
  browserWindow.on('maximize', () => {
    emitToWindow(browserWindow, 'yuri:window-maximized-changed', { maximized: true });
    debounceWindowStatePersist(browserWindow, false);
  });
  browserWindow.on('unmaximize', () => {
    emitToWindow(browserWindow, 'yuri:window-maximized-changed', { maximized: false });
    debounceWindowStatePersist(browserWindow, false);
  });
  browserWindow.on('enter-full-screen', () => debounceWindowStatePersist(browserWindow, false));
  browserWindow.on('leave-full-screen', () => debounceWindowStatePersist(browserWindow, false));
  browserWindow.on('move', () => {
    debounceWindowStatePersist(browserWindow, false);
  });
  browserWindow.on('minimize', (event) => {
    if (!shouldHideMainWindowToTray(browserWindow)) return;
    debounceWindowStatePersist(browserWindow, true);
    event.preventDefault();
    browserWindow.hide();
  });
  browserWindow.on('close', (event) => {
    if (!state.quitRequested && shouldHideMainWindowToTray(browserWindow)) {
      debounceWindowStatePersist(browserWindow, true);
      event.preventDefault();
      browserWindow.hide();
      return;
    }

    if (process.platform === 'darwin' && !state.quitRequested) {
      const remainingVisible = BrowserWindow.getAllWindows().filter(
        (window) => !window.isDestroyed() && window.isVisible(),
      ).length;

      if (remainingVisible <= 1) {
        debounceWindowStatePersist(browserWindow, true);
        event.preventDefault();
        if (browserWindow.isFullScreen()) {
          // Hiding a native-fullscreen window leaves its Space black on macOS;
          // leave fullscreen first and hide once the transition finishes.
          browserWindow.once('leave-full-screen', () => {
            if (!browserWindow.isDestroyed()) browserWindow.hide();
          });
          browserWindow.setFullScreen(false);
          return;
        }
        browserWindow.hide();
        return;
      }
    }

    debounceWindowStatePersist(browserWindow, true);
  });
  browserWindow.on('closed', () => {
    state.focusedWindowIds.delete(browserWindow.id);
    if (state.mainWindow && browserWindow.id === state.mainWindow.id) {
      state.mainWindow = null;
      // Main-window succession: promote the next surviving primary window so
      // single-main-window broadcasts keep working after the original closes.
      resolveMainWindowTarget();
    }
    if (!state.quitRequested && state.mainWindow) debounceWindowStatePersist(state.mainWindow, true);
    if (BrowserWindow.getAllWindows().length === 0) {
      if (process.platform !== 'darwin') {
        if (state.installingUpdate) {
          app.quit();
        } else {
          void performConfirmedQuit();
        }
      }
    }
  });

  // Any navigation target that isn't our own UI (local server / configured
  // desktop hosts) should open in the user's default browser, not spawn
  // another Electron window loading arbitrary web content.
  const isAllowedNavigationUrl = (raw) => {
    try {
      const url = new URL(raw);
      if (url.protocol === 'devtools:') return true;
      // Packaged UI: match host, not origin (origin is the string "null").
      if (url.protocol === `${UI_PROTOCOL}:`) {
        return isPackagedUiUrl(url)
          || (state.localUiOrigin ? sameUrlIdentity(url, state.localUiOrigin) : false);
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
      if (state.localOrigin && sameUrlIdentity(url, state.localOrigin)) return true;
      if (state.localUiOrigin && sameUrlIdentity(url, state.localUiOrigin)) return true;
      if (state.sidecarUrl && sameUrlIdentity(url, state.sidecarUrl)) return true;
      const hosts = readDesktopHostsConfig()?.hosts || [];
      for (const entry of hosts) {
        if (typeof entry?.url !== 'string') continue;
        if (sameUrlIdentity(url, entry.url)) return true;
      }
      return false;
    } catch {
      return false;
    }
  };

  browserWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedNavigationUrl(url)) {
      return { action: 'allow' };
    }
    void shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });

  browserWindow.webContents.on('will-navigate', (event, url) => {
    log.warn('[refresh-debug] will-navigate', {
      window: browserWindow.__yuriLabel,
      protocol: (() => {
        try { return new URL(url).protocol; } catch { return 'invalid'; }
      })(),
    });
    if (isAllowedNavigationUrl(url)) return;
    event.preventDefault();
    void shell.openExternal(url).catch(() => {});
  });

  // Restore session zoom; Mod+=/-/0 keyboard zoom. Do NOT call
  // setVisualZoomLevelLimits here: on macOS with Electron 41 it breaks the
  // window's compositor surface (layoutViewport collapses to 0×0 and every
  // pixel composites opaque/blank). The first window only survived because it
  // navigates splash → app, which resets the broken state; additional windows
  // that navigate once stay permanently black. Keyboard zoom still works
  // without explicit visual-zoom limits.
  applyWebviewZoomFactor(browserWindow.webContents, state.webviewZoomFactor);
  browserWindow.webContents.on('zoom-changed', () => {
    // Pinch/trackpad zoom is applied by Chromium — just remember the factor.
    try {
      state.webviewZoomFactor = clampWebviewZoomFactor(browserWindow.webContents.getZoomFactor());
    } catch {
      // ignore destroyed contents
    }
  });

  browserWindow.webContents.on('dom-ready', () => {
    const initScript = resolveWindowInitScript(browserWindow);
    if (initScript) {
      void browserWindow.webContents.executeJavaScript(initScript).catch(() => {});
    }
  });

  browserWindow.webContents.on('did-finish-load', () => {
    log.warn('[refresh-debug] did-finish-load', {
      window: browserWindow.__yuriLabel,
      route: (() => {
        try {
          const url = new URL(browserWindow.webContents.getURL());
          return url.protocol === 'data:' ? url.protocol : url.pathname;
        } catch {
          return 'invalid';
        }
      })(),
    });
    // Navigation/reload resets Chromium zoom — re-apply the session factor.
    applyWebviewZoomFactor(browserWindow.webContents, state.webviewZoomFactor);
    schedulePendingDeepLinkFlush();
    debounceWindowStatePersist(browserWindow, false);
  });
  browserWindow.webContents.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
    if (isMainFrame) debounceWindowStatePersist(browserWindow, false);
  });
  browserWindow.webContents.on('render-process-gone', (_event, details) => {
    log.error('[refresh-debug] render-process-gone', {
      window: browserWindow.__yuriLabel,
      reason: details.reason,
      exitCode: details.exitCode,
    });
  });
  browserWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    log.error('[refresh-debug] did-fail-load', {
      window: browserWindow.__yuriLabel,
      errorCode,
      errorDescription,
      protocol: (() => {
        try { return new URL(validatedURL).protocol; } catch { return 'invalid'; }
      })(),
      isMainFrame,
    });
  });

  browserWindow.once('ready-to-show', () => {
    presentBrowserWindow(browserWindow, { useVibrancy });
  });

  if (url) {
    void navigateWindow(browserWindow, url);
  } else {
    void navigateWindow(
      browserWindow,
      `data:text/html;charset=utf-8,${encodeURIComponent(buildStartupSplashHtml(windowHostId || undefined))}`,
      { allowAbort: true },
    );
  }

  return browserWindow;
};

const activateMainWindow = async (url, localOrigin, bootOutcome, runtimeConfig = {}) => {
  if (startupSetupPending) {
    setupTourWindowHost.focusStartup();
    return null;
  }
  state.localOrigin = localOrigin;
  state.apiBaseUrl = typeof runtimeConfig.apiBaseUrl === 'string' ? runtimeConfig.apiBaseUrl : state.apiBaseUrl;
  state.clientToken = typeof runtimeConfig.clientToken === 'string' ? runtimeConfig.clientToken : '';
  state.requestHeaders = sanitizeRuntimeRequestHeaders(runtimeConfig.requestHeaders || {});
  state.bootOutcome = bootOutcome ?? null;
  const rendererRuntimeConfig = buildRendererRuntimeConfig(url, {
    apiBaseUrl: state.apiBaseUrl || '',
    clientToken: state.clientToken || '',
    requestHeaders: state.requestHeaders || {},
    relayHostId: runtimeConfig.relayHostId,
  });
  state.initScript = buildInitScript(
    localOrigin,
    state.bootOutcome,
    rendererRuntimeConfig.apiBaseUrl,
    rendererRuntimeConfig.clientToken,
    rendererRuntimeConfig.requestHeaders,
  );

  const mainWindow = state.mainWindow;
  if (mainWindow && !mainWindow.isDestroyed()) {
    guiPluginHost.invalidateWindow(mainWindow.webContents);
    viewExportHost.invalidateOwner(mainWindow.webContents);
    mainWindow.__yuriRuntimeConfig = rendererRuntimeConfig;
    mainWindow.__yuriHostId = runtimeConfig.hostId || mainWindow.__yuriHostId;
    mainWindow.__yuriBootOutcome = bootOutcome;
    mainWindow.__yuriInitScript = state.initScript;
    await navigateWindow(mainWindow, url, { allowAbort: true });
    mainWindow.show();
    mainWindow.focus();
    return mainWindow;
  }

  state.mainWindow = createBrowserWindow({
    label: 'main',
    restoreGeometry: true,
    url,
    runtimeConfig,
  });
  return state.mainWindow;
};

const openMainWindow = async () => {
  if (startupSetupPending || state.quitRequested) {
    setupTourWindowHost.focusStartup();
    return null;
  }
  if (!state.localOrigin) {
    const { initialUrl, localOrigin, bootOutcome, apiBaseUrl, clientToken, requestHeaders } = await resolveInitialUrl();
    return activateMainWindow(initialUrl, localOrigin, bootOutcome, { apiBaseUrl, clientToken, requestHeaders });
  }

  const config = readDesktopHostsConfig();
  const localUiUrl = shouldUsePackagedUi() ? buildPackagedUiUrl('/index.html') : (state.localUiOrigin || state.sidecarUrl || state.localOrigin);
  const host = config.defaultHostId && config.defaultHostId !== LOCAL_HOST_ID
    ? config.hosts.find((entry) => entry.id === config.defaultHostId)
    : null;
  const relayHost = host && host.relay && typeof host.relay === 'object' ? host : null;
  if (relayHost) {
    // Relay hosts have no reachable HTTP base. Boot the LOCAL UI with the local
    // runtime; the renderer re-opens the E2EE tunnel on startup by reading the
    // relay descriptor + token from desktopHosts and calling
    // switchRuntimeEndpoint({ relay }).
    const localApiBaseUrl = state.sidecarUrl || state.apiBaseUrl || state.localOrigin || '';
    const localToken = resolveStoredClientTokenForUrl(localApiBaseUrl, config) || state.clientToken || '';
    return activateMainWindow(localUiUrl, state.localOrigin, state.bootOutcome, {
      apiBaseUrl: localApiBaseUrl,
      clientToken: localToken,
      requestHeaders: {},
    });
  }
  const apiBaseUrl = host?.apiUrl || host?.url || state.sidecarUrl || state.apiBaseUrl || '';
  const clientToken = host?.clientToken || resolveStoredClientTokenForUrl(apiBaseUrl, config) || state.clientToken || '';
  const requestHeaders = sanitizeRuntimeRequestHeaders(host?.requestHeaders || {});
  return activateMainWindow(localUiUrl, state.localOrigin, state.bootOutcome, { apiBaseUrl, clientToken, requestHeaders });
};

const createAdditionalWindow = async (url, runtimeConfig = {}) => {
  if (startupSetupPending) {
    setupTourWindowHost.focusStartup();
    return null;
  }
  if (!state.localOrigin) {
    return null;
  }
  const browserWindow = createBrowserWindow({
    label: nextWindowLabel(),
    restoreGeometry: false,
    url,
    runtimeConfig,
  });
  return browserWindow;
};

const buildMiniChatUrl = ({ mode, sessionId, assistantID, directory, projectId }) => {
  const base = state.localUiOrigin || state.localOrigin || state.sidecarUrl;
  if (!base) {
    throw new Error('Local UI is not available');
  }

  const url = new URL(shouldUsePackagedUi() ? buildPackagedUiUrl('/mini-chat.html') : '/mini-chat.html', base);
  url.searchParams.set('mode', mode === 'assistant' ? 'assistant' : mode === 'session' ? 'session' : 'draft');
  if (mode === 'assistant' && assistantID) url.searchParams.set('assistantID', assistantID);
  if (sessionId) url.searchParams.set('sessionId', sessionId);
  if (directory) url.searchParams.set('directory', directory);
  if (projectId) url.searchParams.set('projectId', projectId);
  return url.toString();
};

const miniChatSessionWindowKey = (runtimeConfig, sessionId) => {
  const runtimeKey = normalizeHostUrl(runtimeConfig?.apiBaseUrl || state.apiBaseUrl || state.localOrigin || state.sidecarUrl || '') || 'local';
  return `${runtimeKey}\n${sessionId}`;
};

const getWindowRuntimeConfig = (browserWindow) => {
  const fallback = {
    apiBaseUrl: state.apiBaseUrl || state.localOrigin || state.sidecarUrl || '',
    clientToken: state.clientToken || '',
    requestHeaders: state.requestHeaders || {},
  };
  if (!browserWindow || browserWindow.isDestroyed()) return fallback;
  const config = browserWindow.__yuriRuntimeConfig;
  return {
    apiBaseUrl: typeof config?.apiBaseUrl === 'string' ? config.apiBaseUrl : fallback.apiBaseUrl,
    clientToken: typeof config?.clientToken === 'string' ? config.clientToken : fallback.clientToken,
    requestHeaders: sanitizeRuntimeRequestHeaders(config?.requestHeaders || fallback.requestHeaders),
  };
};

const createMiniChatWindow = async ({ mode, sessionId = '', assistantID = '', directory = '', projectId = '', runtimeConfig = {} } = {}) => {
  if (startupSetupPending) {
    setupTourWindowHost.focusStartup();
    return null;
  }
  const effectiveRuntimeConfig = {
    apiBaseUrl: normalizeHostUrl(runtimeConfig.apiBaseUrl || state.apiBaseUrl || state.localOrigin || state.sidecarUrl || ''),
    clientToken: sanitizeClientTokenForStorage(runtimeConfig.clientToken ?? state.clientToken ?? ''),
    requestHeaders: sanitizeRuntimeRequestHeaders(runtimeConfig.requestHeaders || state.requestHeaders || {}),
  };
  const sessionWindowKey = mode === 'assistant' && assistantID
    ? miniChatSessionWindowKey(effectiveRuntimeConfig, `assistant:${assistantID}`)
    : mode === 'session' && sessionId ? miniChatSessionWindowKey(effectiveRuntimeConfig, sessionId) : '';
  if (sessionWindowKey) {
    const existing = state.miniChatWindowsBySession.get(sessionWindowKey);
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) existing.restore();
      existing.show();
      existing.focus();
      return existing;
    }
    state.miniChatWindowsBySession.delete(sessionWindowKey);
  }

  const desktopLocalOrigin = state.localOrigin || '';
  const desktopApiBaseUrl = effectiveRuntimeConfig.apiBaseUrl || '';
  const desktopClientToken = effectiveRuntimeConfig.clientToken || '';
  const desktopRequestHeaders = effectiveRuntimeConfig.requestHeaders || {};
  const desktopHome = os.homedir() || '';
  const desktopMacosMajor = String(macosMajorVersion());
  const usesFramelessChrome = process.platform === 'win32' || process.platform === 'linux';
  // macOS vibrancy, on by default; users can disable it (Appearance settings).
  const useVibrancy = process.platform === 'darwin' && readSettingsRoot().desktopVibrancy !== false;
  const browserWindow = new BrowserWindow({
    title: 'Yuri Mini Chat',
    width: MINI_CHAT_WINDOW_WIDTH,
    height: MINI_CHAT_WINDOW_HEIGHT,
    minWidth: MINI_CHAT_MIN_WINDOW_WIDTH,
    minHeight: MINI_CHAT_MIN_WINDOW_HEIGHT,
    icon: getWindowIconPath(),
    show: false,
    backgroundColor: useVibrancy ? '#00000000' : '#1a1a1a',
    // Vibrancy is applied after the window is shown (see applyMacVibrancy), not
    // here: setting it in the constructor leaves the material uncomposited on a
    // cold launch until a window event. No `transparent: true` either — vibrancy
    // alone is enough and composites reliably once applied to a live window.
    frame: usesFramelessChrome ? false : undefined,
    autoHideMenuBar: process.platform !== 'darwin',
    titleBarStyle: process.platform === 'darwin' || usesFramelessChrome ? 'hidden' : 'default',
    trafficLightPosition: process.platform === 'darwin' ? { x: 16, y: 17 } : undefined,
    webPreferences: {
      additionalArguments: [
        `--yuri-application-id=${APP_USER_MODEL_ID}`,
        `--yuri-local-origin=${desktopLocalOrigin}`,
        `--yuri-api-base-url=${desktopApiBaseUrl}`,
        `--yuri-client-token=${desktopClientToken}`,
        `--yuri-runtime-headers=${JSON.stringify(desktopRequestHeaders)}`,
        `--yuri-home=${desktopHome}`,
        `--yuri-macos-major=${desktopMacosMajor}`,
        `--yuri-packaged=${app.isPackaged ? '1' : '0'}`,
      ],
      preload: isDev ? path.join(__dirname, 'preload.mjs') : path.join(app.getAppPath(), 'preload.mjs'),
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      // sandbox must stay off
      sandbox: false,
    },
  });
  browserWindow.__yuriLabel = nextWindowLabel();
  trackMacWindowVibrancy(browserWindow, useVibrancy);
  browserWindow.__yuriRuntimeConfig = effectiveRuntimeConfig;
  browserWindow.__yuriInitScript = buildInitScript(desktopLocalOrigin, state.bootOutcome, desktopApiBaseUrl, desktopClientToken, desktopRequestHeaders);
  browserWindow.__yuriMiniChat = true;
  browserWindow.__yuriMiniChatAssistantID = mode === 'assistant' ? assistantID : '';
  browserWindow.__yuriMiniChatSessionId = sessionWindowKey;
  browserWindow.__yuriPinned = false;

  if (sessionWindowKey) {
    state.miniChatWindowsBySession.set(sessionWindowKey, browserWindow);
  }

  browserWindow.on('closed', () => {
    if (browserWindow.__yuriMiniChatSessionId) {
      const existing = state.miniChatWindowsBySession.get(browserWindow.__yuriMiniChatSessionId);
      if (existing?.id === browserWindow.id) {
        state.miniChatWindowsBySession.delete(browserWindow.__yuriMiniChatSessionId);
      }
    }
  });

  if (process.platform === 'darwin') {
    const refreshTrafficLights = () => {
      if (browserWindow.isDestroyed()) return;
      try {
        browserWindow.setWindowButtonVisibility(true);
        browserWindow.setTrafficLightPosition({ x: 16, y: 17 });
      } catch {}
    };
    // Suppress vibrancy only around minimize/restore, never on a plain show.
    browserWindow.on('show', refreshTrafficLights);
    browserWindow.on('focus', refreshTrafficLights);
    browserWindow.on('minimize', () => setMacVibrancyReady(browserWindow, false));
    browserWindow.on('restore', () => scheduleMacVibrancyReady(browserWindow, 180));
  }

  browserWindow.once('ready-to-show', () => {
    presentBrowserWindow(browserWindow, { useVibrancy });
  });

  browserWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  browserWindow.webContents.on('will-navigate', (event, url) => {
    try {
      if (shouldUsePackagedUi() ? isPackagedUiUrl(url) : sameUrlIdentity(url, state.localOrigin || state.sidecarUrl || '')) {
        return;
      }
    } catch {
    }
    event.preventDefault();
    void shell.openExternal(url).catch(() => {});
  });
  browserWindow.webContents.on('dom-ready', () => {
    const initScript = resolveWindowInitScript(browserWindow);
    if (initScript) {
      void browserWindow.webContents.executeJavaScript(initScript).catch(() => {});
    }
  });

  try {
    await navigateWindow(browserWindow, buildMiniChatUrl({ mode, sessionId, assistantID, directory, projectId }));
  } catch (error) {
    if (!browserWindow.isDestroyed()) browserWindow.destroy();
    throw error;
  }
  return browserWindow;
};

const focusAssistantMiniChatTarget = async (browserWindow, args) => {
  const runtimeConfig = getWindowRuntimeConfig(browserWindow);
  const assistantID = typeof args.assistantID === 'string' ? args.assistantID.trim() : '';
  const sessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
  const taskID = typeof args.taskID === 'string' ? args.taskID.trim() : '';
  const projectID = typeof args.projectID === 'string' ? args.projectID.trim() : '';
  const directory = typeof args.directory === 'string' ? args.directory.trim() : '';
  const remoteTarget = args.target;
  if (remoteTarget !== undefined && (!remoteTarget || typeof remoteTarget !== 'object' || Array.isArray(remoteTarget) || !sessionId || !directory
    || ['hubId', 'hostId', 'instanceId'].some((key) => typeof remoteTarget[key] !== 'string'
      || !remoteTarget[key].trim() || remoteTarget[key] !== remoteTarget[key].trim()
      || remoteTarget[key].length > 512 || /[\x00-\x1f]/.test(remoteTarget[key])))) {
    throw new Error('Invalid remote session target');
  }
  const route = taskID && projectID ? `/schedule/tasks/${encodeURIComponent(projectID)}/${encodeURIComponent(taskID)}`
    : sessionId ? `/session/${encodeURIComponent(sessionId)}`
    : `/assistant/${encodeURIComponent(assistantID || browserWindow.__yuriMiniChatAssistantID || '')}`;
  const runtimeKey = miniChatSessionWindowKey(runtimeConfig, '');
  let target = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed()
    && candidate.__yuriLabel
    && candidate.__yuriMiniChat !== true
    && !candidate.__yuriRuntimeConfig?.relayHostId
    && miniChatSessionWindowKey(getWindowRuntimeConfig(candidate), '') === runtimeKey);
  if (!target) {
    const url = new URL(shouldUsePackagedUi() ? buildPackagedUiUrl(route) : route, state.localUiOrigin || state.localOrigin || state.sidecarUrl);
    if (directory) url.searchParams.set('directory', directory);
    if (remoteTarget) for (const key of ['hubId', 'hostId', 'instanceId']) url.searchParams.set(key, remoteTarget[key]);
    target = await createAdditionalWindow(url.toString(), runtimeConfig);
    if (!target) throw new Error('Main window is not available');
  } else if (target.webContents.isLoading()) {
    const url = new URL(shouldUsePackagedUi() ? buildPackagedUiUrl(route) : route, state.localUiOrigin || state.localOrigin || state.sidecarUrl);
    if (directory) url.searchParams.set('directory', directory);
    if (remoteTarget) for (const key of ['hubId', 'hostId', 'instanceId']) url.searchParams.set(key, remoteTarget[key]);
    await navigateWindow(target, url.toString());
  } else if (taskID && projectID) {
    emitToWindow(target, 'yuri:open-scheduled-task', { projectID, taskID });
  } else if (sessionId) {
    emitToWindow(target, 'yuri:open-session', { sessionId, directory,
      ...(remoteTarget ? { hubId: remoteTarget.hubId, hostId: remoteTarget.hostId, instanceId: remoteTarget.instanceId } : {}) });
  } else {
    emitToWindow(target, 'yuri:open-assistant', { assistantID: assistantID || browserWindow.__yuriMiniChatAssistantID });
  }
  if (target.isMinimized()) target.restore();
  target.show();
  target.focus();
  return { focused: true };
};

const setMiniChatPinned = (browserWindow, pinned) => {
  if (!browserWindow || browserWindow.isDestroyed()) {
    throw new Error('Window is not available');
  }
  if (browserWindow.__yuriMiniChat !== true) {
    throw new Error('Pinning is only available for Mini Chat windows');
  }
  const nextPinned = pinned === true;
  if (nextPinned) {
    browserWindow.setAlwaysOnTop(true, 'floating');
  } else {
    browserWindow.setAlwaysOnTop(false);
    if (process.platform === 'darwin') {
      browserWindow.setVisibleOnAllWorkspaces(false);
    }
  }
  browserWindow.__yuriPinned = nextPinned;
  return { pinned: nextPinned };
};

const resolveMiniChatRuntimeConfig = (browserWindow, args = {}) => {
  const windowConfig = getWindowRuntimeConfig(browserWindow);
  const argApiBaseUrl = typeof args.apiBaseUrl === 'string' ? args.apiBaseUrl : '';
  const targetUrl = normalizeHostUrl(argApiBaseUrl || windowConfig.apiBaseUrl || state.apiBaseUrl || state.localOrigin || state.sidecarUrl || '');
  const providedToken = sanitizeClientTokenForStorage(args.clientToken);
  const storedToken = targetUrl ? resolveStoredClientTokenForUrl(targetUrl) : '';
  const windowToken = targetUrl && sameOrigin(windowConfig.apiBaseUrl, targetUrl) ? windowConfig.clientToken : '';
  const windowHeaders = targetUrl && sameOrigin(windowConfig.apiBaseUrl, targetUrl) ? windowConfig.requestHeaders : {};
  return {
    apiBaseUrl: targetUrl,
    clientToken: providedToken || windowToken || storedToken || '',
    requestHeaders: sanitizeRuntimeRequestHeaders(args.requestHeaders || windowHeaders || {}),
  };
};

const resolveDesktopStartupTarget = async (hostId, { localUrl, localUiUrl, localOrigin, restoreSession = false }) => {
  let config = readDesktopHostsConfig();
  let host = config.hosts.find((entry) => entry.id === hostId);
  let probe = null;
  if (host && (!restoreSession || !host.relay) && sshManager.readInstances().instances.some((entry) => entry.id === hostId)) {
    if (restoreSession) {
      probe = await probeHostWithTimeout(host.apiUrl || host.url, 2_000, host.clientToken || '', sanitizeRuntimeRequestHeaders(host.requestHeaders || {}));
    }
    if (!probe || !['ok', 'update-recommended'].includes(probe.status)) {
      try {
        await sshManager.ensureConnected(hostId);
        config = readDesktopHostsConfig();
        host = config.hosts.find((entry) => entry.id === hostId);
        probe = null;
      } catch {
        probe = { status: 'unreachable' };
      }
    }
  }
  const relayHostId = host?.relay && !probe ? host.id : '';
  const apiBaseUrl = host && !relayHostId ? (host.apiUrl || host.url) : localUrl;
  const clientToken = host && !relayHostId ? (host.clientToken || '') : readDesktopLocalClientToken();
  const requestHeaders = host && !relayHostId ? sanitizeRuntimeRequestHeaders(host.requestHeaders || {}) : {};
  if (host && !relayHostId && !probe) {
    probe = await probeHostWithTimeout(apiBaseUrl, 2_000, clientToken, requestHeaders);
    if (probe.status === 'unreachable') probe = await probeHostWithTimeout(apiBaseUrl, 10_000, clientToken, requestHeaders);
  }
  const initialUrl = localUiUrl;
  return {
    initialUrl, localOrigin, localUiUrl, apiBaseUrl, clientToken, requestHeaders, relayHostId, hostId,
    bootOutcome: computeBootOutcome({ envTargetUrl: null, probe, config: { ...config, defaultHostId: hostId }, localAvailable: Boolean(localUrl) }),
  };
};

const restoreAdditionalDesktopWindows = async (entries, local, windows) => {
  await Promise.all(entries.map(async (entry, index) => {
    const browserWindow = windows[index];
    if (browserWindow.isDestroyed() || state.quitRequested) return;
    const target = await resolveDesktopStartupTarget(entry.hostId, { ...local, restoreSession: true });
    if (browserWindow.isDestroyed() || state.quitRequested) return;
    const url = new URL(shouldUsePackagedUi() ? buildPackagedUiUrl(entry.route) : entry.route, target.initialUrl).toString();
    const runtime = buildRendererRuntimeConfig(url, target);
    browserWindow.__yuriRuntimeConfig = runtime;
    browserWindow.__yuriHostId = target.hostId;
    browserWindow.__yuriBootOutcome = target.bootOutcome;
    browserWindow.__yuriInitScript = buildInitScript(local.localOrigin, target.bootOutcome, runtime.apiBaseUrl, runtime.clientToken, runtime.requestHeaders);
    await navigateWindow(browserWindow, url, { allowAbort: true });
  }));
};

const resolveInitialUrl = async ({ deferWindowRestore = false } = {}) => {
  const hmrApiPort = process.env.YURI_HMR_API_PORT || '3901';
  const hmrUiPort = process.env.YURI_HMR_UI_PORT || '5173';
  const hmrApiUrl = `http://127.0.0.1:${hmrApiPort}`;
  const hmrUiUrl = `http://127.0.0.1:${hmrUiPort}`;
  const localUrl = isDev && await waitForHealth(hmrApiUrl, 5_000, 100)
    ? hmrApiUrl
    : await spawnLocalServer();

  const localUiUrl = shouldUsePackagedUi()
    ? buildPackagedUiUrl('/index.html')
    : isDev && await waitForHealth(hmrUiUrl, 8_000, 100)
    ? hmrUiUrl
    : localUrl;

  // Never store URL.origin for yuri-ui — it is the string "null".
  state.localUiOrigin = shouldUsePackagedUi()
    ? packagedUiOrigin()
    : (urlIdentityKey(localUiUrl) || new URL(localUiUrl).origin);

  state.sidecarUrl = localUrl;
  const localAvailable = Boolean(localUrl);

  const localOrigin = urlIdentityKey(localUrl) || new URL(localUrl).origin;
  let initialUrl = localUiUrl;
  let apiBaseUrl = localUrl;
  let clientToken = readDesktopLocalClientToken();
  let requestHeaders = {};
  let remoteProbe = null;

  const envTarget = normalizeHostUrl(process.env.YURI_SERVER_URL || '');
  const config = readDesktopHostsConfig();
  if (!envTarget) {
    const savedWindow = readWindowStates()[0];
    if (savedWindow && deferWindowRestore) {
      return { initialUrl, localOrigin, localUiUrl, apiBaseUrl, clientToken, requestHeaders };
    }
    const hostId = savedWindow?.hostId || config.defaultHostId;
    return resolveDesktopStartupTarget(hostId, { localUrl, localUiUrl, localOrigin, restoreSession: Boolean(savedWindow) });
  }
  if (envTarget) {
    apiBaseUrl = envTarget;
    clientToken = '';
    requestHeaders = {};
    initialUrl = shouldUsePackagedUi() ? localUiUrl : envTarget;
  }

  if (apiBaseUrl && apiBaseUrl !== localUrl) {
    remoteProbe = await probeHostWithTimeout(apiBaseUrl, 2_000, clientToken, requestHeaders);
    if (remoteProbe.status === 'unreachable') {
      remoteProbe = await probeHostWithTimeout(apiBaseUrl, 10_000, clientToken, requestHeaders);
    }
    if (remoteProbe.status === 'unreachable') {
      state.unreachableHosts.add(apiBaseUrl);
      apiBaseUrl = localUrl;
      clientToken = readDesktopLocalClientToken();
      requestHeaders = {};
      initialUrl = localUiUrl;
    }
  }

  const bootOutcome = computeBootOutcome({
    envTargetUrl: envTarget || null,
    probe: remoteProbe,
    config,
    localAvailable,
  });

  return { initialUrl, localOrigin, localUiUrl, bootOutcome, apiBaseUrl, clientToken, requestHeaders };
};

let desktopUpdateActionBusy = false;
let desktopLocalUpdateOperation = null;
let desktopDownloadTask = null;
let desktopUpdateProgress = null;
let desktopLastUpdateInfo = null;
const desktopDownloadSnapshot = () => ({
  downloading: Boolean(desktopDownloadTask),
  progress: desktopDownloadTask ? desktopUpdateProgress : null,
});
const busyTargetVersion = () => {
  if (!desktopDownloadTask) return null;
  if (desktopUpdateKind === 'installer') return desktopInstaller?.version ?? null;
  return desktopOta?.decision?.ota?.bundle?.releaseVersion ?? null;
};
const prepareDesktopUpdateRestart = () => {
  state.quitRequested = true;
  state.installingUpdate = true;
  state.quitConfirmationPending = false;
  if (state.mainWindow && !state.mainWindow.isDestroyed()) {
    try { debounceWindowStatePersist(state.mainWindow, true); } catch { /* Window teardown can already be in progress. */ }
  }
};
const completeDesktopRestart = async (applyUpdate) => {
  prepareForQuit({ installingUpdate: applyUpdate });
  await shutdownBackgroundServices();
  if (applyUpdate && desktopUpdateKind === 'installer') {
    desktopInstaller.install();
    return;
  }
  app.relaunch({ args: process.argv.slice(1).filter((arg) => arg !== BACKGROUND_START_ARG) });
  app.exit(0);
};
const beginLocalUpdateOperation = (status) => {
  desktopLocalUpdateOperation = {
    id: globalThis.crypto.randomUUID(), planId: '',
    version: desktopUpdateKind === 'installer' ? desktopInstaller?.version ?? APP_VERSION : desktopOta?.decision?.ota?.bundle?.releaseVersion ?? APP_VERSION,
    channel: desktopOta?.state.channel ?? (APP_VERSION.includes('-') ? 'beta' : 'stable'),
    kind: desktopUpdateKind === 'installer' ? 'installer' : 'ota', status, progress: null, error: null,
  };
};
const downloadPendingUpdate = async ({ remote = false, kind } = {}) => {
  if (!desktopOta) throw new Error('Desktop OTA requires a packaged app');
  if (state.installingUpdate) throw new Error('An update is already being installed');
  // Multiple windows share one download: later callers join the running task.
  if (desktopDownloadTask) return desktopDownloadTask;
  const downloadKind = kind ?? desktopUpdateKind;
  desktopUpdateKind = downloadKind;
  const run = (async () => {
    if (!remote) beginLocalUpdateOperation('downloading');
    desktopUpdateProgress = null;
    emitToAllWindows('yuri:update-progress', mapUpdaterProgressEvent({ event: 'Started', data: {} }));
    if (downloadKind === 'installer') await desktopInstaller.download();
    else await desktopOta.download();
    emitToAllWindows('yuri:update-progress', mapUpdaterProgressEvent({ event: 'Finished', data: {} }));
    emitToAllWindows('yuri:update-ready', { version: downloadKind === 'installer' ? desktopInstaller.version : desktopOta.state.queued?.releaseVersion, downloaded: true });
  })();
  const task = run.finally(() => {
    if (desktopDownloadTask === task) desktopDownloadTask = null;
    if (!remote) desktopLocalUpdateOperation = null;
    desktopUpdateProgress = null;
    setTaskbarProgress(-1);
  });
  desktopDownloadTask = task;
  return task;
};

const buildInstalledAppsCachePath = () => path.join(path.dirname(settingsFilePath()), INSTALLED_APPS_CACHE_FILE);

// Async variants. sips + mdfind via spawnSync blocked the Electron main event
// loop for 2-3s on boot (22 OPEN_IN_APPS × ~200 ms each). Use execFile promises
// so each child-process wait yields to the loop and the UI stays responsive.
const pathExists = async (candidate) => {
  try {
    await fsp.access(candidate);
    return true;
  } catch {
    return false;
  }
};

const resolveAppBundlePath = async (appName) => {
  if (process.platform !== 'darwin') return null;
  const bundleName = appName.endsWith('.app') ? appName : `${appName}.app`;
  const candidates = [
    `/Applications/${bundleName}`,
    `/System/Applications/${bundleName}`,
    `/System/Applications/Utilities/${bundleName}`,
    path.join(os.homedir(), 'Applications', bundleName),
  ];
  for (const candidate of candidates) {
    if (await pathExists(candidate)) return candidate;
  }
  try {
    const { stdout } = await execFileAsync('mdfind', ['-name', bundleName], { encoding: 'utf8' });
    const first = (stdout || '').split('\n').map((line) => line.trim()).find(Boolean);
    return first || null;
  } catch {
    return null;
  }
};

const isAppBundleInstalled = async (appName) => Boolean(await resolveAppBundlePath(appName));

const iconToDataUrl = async (iconPath, appName) => {
  if (!iconPath || !(await pathExists(iconPath))) return null;
  const safeName = String(appName || 'app').replace(/[^a-z0-9]/gi, '_');
  const tempPath = path.join(os.tmpdir(), `yuri-icon-${safeName}-${Date.now()}.png`);
  try {
    await execFileAsync('sips', ['-s', 'format', 'png', '-Z', '32', iconPath, '--out', tempPath], { stdio: 'ignore' });
  } catch {
    return null;
  }
  if (!(await pathExists(tempPath))) return null;
  try {
    const bytes = await fsp.readFile(tempPath);
    return `data:image/png;base64,${bytes.toString('base64')}`;
  } finally {
    await fsp.rm(tempPath, { force: true }).catch(() => {});
  }
};

const resolveAppIconPath = async (appPath) => {
  if (!appPath || !(await pathExists(appPath))) return null;
  const resourcesPath = path.join(appPath, 'Contents', 'Resources');
  if (!(await pathExists(resourcesPath))) return null;
  let entries;
  try {
    entries = await fsp.readdir(resourcesPath);
  } catch {
    return null;
  }
  const iconFiles = entries.filter((entry) => entry.toLowerCase().endsWith('.icns'));
  if (iconFiles.length === 0) return null;
  // Bundles that ship a document icon (Wu, for example) put it next to the app
  // icon; only accept it when it clearly belongs to this app.
  const appStem = path.basename(appPath, '.app').toLowerCase();
  const appIcon = iconFiles.find((entry) => entry.toLowerCase() === `${appStem}.icns`)
    ?? iconFiles.find((entry) => entry.toLowerCase() !== 'document.icns');
  const icon = appIcon ?? iconFiles[0];
  return path.join(resourcesPath, icon);
};

const buildInstalledApps = async (apps) => {
  const seen = new Set();
  const names = apps
    .map((raw) => String(raw || '').trim())
    .filter((raw) => raw && !seen.has(raw) && seen.add(raw));
  const results = [];
  for (const name of names) {
    const appPath = await resolveAppBundlePath(name);
    if (!appPath) continue;
    const iconDataUrl = await iconToDataUrl(await resolveAppIconPath(appPath), name);
    results.push({ name, iconDataUrl });
  }
  return results;
};

const resolveDefaultTerminal = async () => {
  try {
    const { stdout } = await execFileAsync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', `
      ObjC.import('AppKit');
      const url = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.fileURLWithPath('/bin/zsh'));
      const bundle = $.NSBundle.bundleWithURL(url);
      JSON.stringify({
        appName: ObjC.unwrap(url.path),
        label: ObjC.unwrap(bundle.objectForInfoDictionaryKey('CFBundleDisplayName'))
          || ObjC.unwrap(bundle.objectForInfoDictionaryKey('CFBundleName'))
      });
    `], { encoding: 'utf8', timeout: 3000 });
    const terminal = JSON.parse(stdout);
    if (typeof terminal.appName === 'string' && path.isAbsolute(terminal.appName)
      && terminal.appName.endsWith('.app') && await pathExists(terminal.appName)) {
      return {
        appName: terminal.appName,
        label: typeof terminal.label === 'string' && terminal.label.trim()
          ? terminal.label.trim() : path.basename(terminal.appName, '.app'),
      };
    }
  } catch {
  }
  return { appName: 'Terminal', label: 'Terminal' };
};

const withDefaultTerminal = async (apps) => {
  if (process.platform !== 'darwin') return apps;
  const terminal = await resolveDefaultTerminal();
  const previous = apps.find((entry) => entry.name === 'Terminal');
  const iconDataUrl = previous?.appName === terminal.appName && previous.iconDataUrl
    ? previous.iconDataUrl
    : await iconToDataUrl(await resolveAppIconPath(
      path.isAbsolute(terminal.appName) ? terminal.appName : await resolveAppBundlePath(terminal.appName)
    ), terminal.label);
  const entry = { name: 'Terminal', ...terminal, iconDataUrl };
  return previous
    ? apps.map((app) => app.name === 'Terminal' ? entry : app)
    : [...apps, entry];
};

const parseSshConfigImports = () => {
  const sshConfigPath = path.join(os.homedir(), '.ssh', 'config');
  if (!fs.existsSync(sshConfigPath)) return [];
  const lines = fs.readFileSync(sshConfigPath, 'utf8').split(/\r?\n/);
  const results = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || !trimmed.toLowerCase().startsWith('host ')) {
      continue;
    }
    const hosts = trimmed.slice(5).trim().split(/\s+/).filter(Boolean);
    for (const host of hosts) {
      results.push({
        host,
        pattern: /[*?]/.test(host),
        source: sshConfigPath,
        sshCommand: `ssh ${host}`,
      });
    }
  }
  return results;
};

const readDesktopSshInstances = () => {
  const root = readSettingsRoot();
  return { instances: Array.isArray(root.desktopSshInstances) ? root.desktopSshInstances : [] };
};

const writeDesktopSshInstances = async (config) => {
  const nextInstances = Array.isArray(config?.instances) ? config.instances : [];
  await mutateSettingsRoot((root) => {
    root.desktopSshInstances = nextInstances;
  });
  return { instances: nextInstances };
};

const updateHostUrlForSshInstance = async (id, label, localUrl) => {
  const config = readDesktopHostsConfig();
  const nextHosts = config.hosts.filter((entry) => entry.id !== id);
  nextHosts.push({ id, label, url: localUrl });
  await writeDesktopHostsConfig({ hosts: nextHosts, defaultHostId: config.defaultHostId });
};

const JETBRAINS_APP_IDS = new Set([
  'pycharm',
  'intellij',
  'webstorm',
  'phpstorm',
  'rider',
  'rustrover',
  'android-studio',
]);

const CLI_BY_APP_ID = {
  vscode: 'code',
  cursor: 'cursor',
  vscodium: 'codium',
  windsurf: 'windsurf',
  zed: 'zed',
  wu: 'wu',
};

const WINDOWS_CLI_BY_APP_ID = {
  vscode: 'code.cmd',
  cursor: 'cursor.cmd',
  vscodium: 'codium.cmd',
  windsurf: 'windsurf.cmd',
  zed: 'zed.cmd',
  wu: 'wu.exe',
};

const WINDOWS_APP_EXECUTABLES = {
  terminal: ['wt.exe', 'WindowsTerminal.exe'],
  vscode: ['code.exe', 'code.cmd'],
  cursor: ['cursor.exe', 'cursor.cmd'],
  vscodium: ['codium.exe', 'codium.cmd'],
  windsurf: ['windsurf.exe', 'windsurf.cmd'],
  zed: ['zed.exe', 'zed.cmd'],
  wu: ['wu.exe'],
  'visual-studio': ['devenv.exe'],
  'sublime-text': ['subl.exe', 'sublime_text.exe'],
};

const WINDOWS_APP_ID_BY_NAME = new Map([
  ['finder', 'finder'],
  ['file explorer', 'finder'],
  ['terminal', 'terminal'],
  ['windows terminal', 'terminal'],
  ['visual studio code', 'vscode'],
  ['cursor', 'cursor'],
  ['vscodium', 'vscodium'],
  ['windsurf', 'windsurf'],
  ['zed', 'zed'],
  ['wu', 'wu'],
  ['visual studio', 'visual-studio'],
  ['sublime text', 'sublime-text'],
]);

const getWindowsAppIdForName = (appName) => WINDOWS_APP_ID_BY_NAME.get(String(appName || '').trim().toLowerCase()) || '';

const runWhere = (program) => {
  const result = spawnSync('where.exe', [program], { encoding: 'utf8', windowsHide: true });
  if (result.error || result.status !== 0) return null;
  const first = String(result.stdout || '').split(/\r?\n/).map((line) => line.trim()).find(Boolean);
  return first || null;
};

const findWindowsExecutable = (appId) => {
  for (const program of WINDOWS_APP_EXECUTABLES[appId] || []) {
    const resolved = runWhere(program);
    if (resolved) return resolved;
  }
  return null;
};

const resolveWindowsScriptIconExecutable = (scriptPath) => {
  if (!scriptPath || !/\.(?:cmd|bat)$/i.test(scriptPath)) return null;
  let source = '';
  try {
    source = fs.readFileSync(scriptPath, 'utf8');
  } catch {
    return null;
  }
  const scriptDir = path.dirname(scriptPath);
  const matches = [...source.matchAll(/(?:(?:%~dp0|%~dp0\\|%~dp0\/|\.\.\\|\.\.\/|[A-Za-z]:\\|[A-Za-z]:\/)[^"'\r\n]*?\.exe)/gi)];
  for (const match of matches) {
    const raw = String(match[0] || '').replace(/^%~dp0[\\/]?/i, '').trim();
    const candidate = path.isAbsolute(raw) ? raw : path.resolve(scriptDir, raw);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
};

let windowsTerminalPackagePathCache;

const resolveWindowsTerminalPackagePath = () => {
  if (windowsTerminalPackagePathCache !== undefined) return windowsTerminalPackagePathCache;

  const powershell = runWhere('powershell.exe') || runWhere('pwsh.exe');
  if (powershell) {
    const command = '$packages = @(' +
      'Get-AppxPackage -Name Microsoft.WindowsTerminal -ErrorAction SilentlyContinue;' +
      'Get-AppxPackage -Name Microsoft.WindowsTerminalPreview -ErrorAction SilentlyContinue' +
      ') | Where-Object { $_.InstallLocation } | Sort-Object Version -Descending; ' +
      'if ($packages) { $packages[0].InstallLocation }';
    const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (!result.error && result.status === 0) {
      const packagePath = String(result.stdout || '').split(/\r?\n/).map((line) => line.trim()).find(Boolean);
      if (packagePath && fs.existsSync(packagePath)) {
        windowsTerminalPackagePathCache = packagePath;
        return windowsTerminalPackagePathCache;
      }
    }
  }

  const programFilesRoots = [process.env.ProgramW6432, process.env.ProgramFiles, 'C:\\Program Files']
    .filter((value, index, values) => typeof value === 'string' && value && values.indexOf(value) === index);
  for (const root of programFilesRoots) {
    const windowsAppsPath = path.join(root, 'WindowsApps');
    let entries = [];
    try {
      entries = fs.readdirSync(windowsAppsPath, { withFileTypes: true });
    } catch {
      continue;
    }

    const packageNames = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((name) => /^Microsoft\.WindowsTerminal(?:Preview)?_.*__8wekyb3d8bbwe$/i.test(name))
      .sort()
      .reverse();
    const stable = packageNames.find((name) => /^Microsoft\.WindowsTerminal_/i.test(name));
    const selected = stable || packageNames[0];
    if (selected) {
      windowsTerminalPackagePathCache = path.join(windowsAppsPath, selected);
      return windowsTerminalPackagePathCache;
    }
  }

  windowsTerminalPackagePathCache = null;
  return windowsTerminalPackagePathCache;
};

const resolveWindowsTerminalIconPath = () => {
  const packagePath = resolveWindowsTerminalPackagePath();
  if (!packagePath) return null;
  const candidates = [
    path.join(packagePath, 'Images', 'Square44x44Logo.targetsize-96_altform-unplated.png'),
    path.join(packagePath, 'Images', 'Square44x44Logo.targetsize-96.png'),
    path.join(packagePath, 'Images', 'StoreLogo.scale-200.png'),
    path.join(packagePath, 'Images', 'StoreLogo.scale-100.png'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
};

const resolveWindowsTerminalExecutable = () => {
  const packagePath = resolveWindowsTerminalPackagePath();
  if (packagePath) {
    const executable = path.join(packagePath, 'WindowsTerminal.exe');
    if (fs.existsSync(executable)) return executable;
  }
  return findWindowsExecutable('terminal');
};

const imageFileToDataUrl = (filePath) => {
  if (!filePath) return null;
  try {
    return `data:image/png;base64,${fs.readFileSync(filePath).toString('base64')}`;
  } catch {
    return null;
  }
};

const resolveWindowsAppIconExecutable = ({ appId, appName }) => {
  if (appId === 'finder') {
    const explorerPath = path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe');
    return fs.existsSync(explorerPath) ? explorerPath : 'explorer.exe';
  }
  if (appId === 'terminal') {
    return resolveWindowsTerminalExecutable();
  }

  const executable = findWindowsExecutable(appId) || findWindowsAppNameExecutable(appName);
  if (!executable) return null;
  if (/\.exe$/i.test(executable)) return executable;
  return resolveWindowsScriptIconExecutable(executable) || executable;
};

const windowsIconToDataUrl = async (executablePath) => {
  if (!executablePath) return null;
  try {
    const image = await app.getFileIcon(executablePath, { size: 'normal' });
    if (image.isEmpty()) return null;
    return image.toDataURL();
  } catch {
    return null;
  }
};

const findWindowsAppNameExecutable = (appName) => {
  const program = `${String(appName || '').trim()}.exe`.replace(/\s+/g, '');
  return program === '.exe' ? null : runWhere(program);
};

const isWindowsAppInstalled = ({ appId, appName }) => {
  if (appId === 'finder') return true;
  if (appId === 'terminal') return Boolean(findWindowsExecutable('terminal'));
  if (findWindowsExecutable(appId)) return true;
  return Boolean(findWindowsAppNameExecutable(appName));
};

const buildWindowsInstalledApps = async (apps) => {
  const seen = new Set();
  const names = (Array.isArray(apps) ? apps : [])
    .map((appName) => String(appName || '').trim())
    .filter((appName) => appName && !seen.has(appName) && seen.add(appName))
    .filter((appName) => isWindowsAppInstalled({ appId: getWindowsAppIdForName(appName), appName }));
  const results = [];
  for (const name of names) {
    const appId = getWindowsAppIdForName(name);
    const executablePath = resolveWindowsAppIconExecutable({ appId, appName: name });
    const iconDataUrl = appId === 'terminal'
      ? imageFileToDataUrl(resolveWindowsTerminalIconPath()) || await windowsIconToDataUrl(executablePath)
      : await windowsIconToDataUrl(executablePath);
    results.push({ name, iconDataUrl });
  }
  return results;
};

const buildWindowsOpenProjectSpecs = ({ projectPath, appId, appName }) => {
  if (appId === 'finder') {
    return [{ program: 'explorer.exe', args: [projectPath] }];
  }
  if (appId === 'terminal') {
    const specs = [];
    const terminal = findWindowsExecutable('terminal');
    if (terminal) {
      specs.push({ program: terminal, args: ['-d', projectPath] });
    }
    const shell = runWhere('pwsh.exe') || runWhere('powershell.exe');
    if (shell) {
      specs.push({ program: shell, args: ['-NoExit', '-Command', `Set-Location -LiteralPath ${JSON.stringify(projectPath)}`], shellStart: true });
    }
    const commandPrompt = process.env.ComSpec || runWhere('cmd.exe');
    if (commandPrompt) {
      specs.push({ program: commandPrompt, args: ['/k', 'cd', '/d', projectPath], shellStart: true });
    }
    return specs;
  }
  const specs = [];
  const cli = WINDOWS_CLI_BY_APP_ID[appId];
  if (cli) {
    const resolvedCli = runWhere(cli);
    if (resolvedCli) {
      specs.push({ program: resolvedCli, args: [projectPath] });
    }
  }
  const exe = findWindowsExecutable(appId);
  if (exe) {
    specs.push({ program: exe, args: [projectPath] });
  }
  const namedExe = findWindowsAppNameExecutable(appName);
  if (namedExe && !specs.some((spec) => spec.program === namedExe)) {
    specs.push({ program: namedExe, args: [projectPath] });
  }
  return specs;
};

const buildWindowsOpenFileSpecs = ({ filePath, appId, appName }) => {
  if (appId === 'finder') {
    return [{ program: 'explorer.exe', args: ['/select,', filePath] }];
  }
  if (appId === 'terminal') {
    return buildWindowsOpenProjectSpecs({ projectPath: path.dirname(filePath), appId, appName });
  }
  const specs = [];
  const cli = WINDOWS_CLI_BY_APP_ID[appId];
  if (cli) {
    const resolvedCli = runWhere(cli);
    if (resolvedCli) {
      specs.push({ program: resolvedCli, args: [filePath] });
    }
  }
  const exe = findWindowsExecutable(appId);
  if (exe) {
    specs.push({ program: exe, args: [filePath] });
  }
  const namedExe = findWindowsAppNameExecutable(appName);
  if (namedExe && !specs.some((spec) => spec.program === namedExe)) {
    specs.push({ program: namedExe, args: [filePath] });
  }
  return specs;
};

const APP_CLI_EXECUTABLES = {
  wu: 'cli',
};

const resolveAppCliExecutable = async (appName, executablesByAppName) => {
  const executable = executablesByAppName[appName];
  if (!executable) return null;
  const appPath = await resolveAppBundlePath(appName);
  if (!appPath) return null;
  const candidate = path.join(appPath, 'Contents', 'MacOS', executable);
  return (await pathExists(candidate)) ? candidate : null;
};

const buildOpenProjectSpecs = async ({ projectPath, appId, appName }) => {
  if (appId === 'finder') {
    return [{ program: 'open', args: [projectPath] }];
  }

  if (appId === 'terminal') {
    const terminal = await resolveDefaultTerminal();
    return [{ program: 'open', args: ['-a', terminal.appName, projectPath] }];
  }

  if (appId === 'iterm2' || appId === 'ghostty') {
    return [{ program: 'open', args: ['-a', appName, projectPath] }];
  }

  const specs = [];

  // Editors installed outside PATH (Wu, for example, only links its CLI into
  // ~/.local/bin) still need an explicit launch: opening the folder directly
  // makes LaunchServices load it with the editor app bundle as data.
  const bundleExecutable = await resolveAppCliExecutable(appName, APP_CLI_EXECUTABLES);
  if (bundleExecutable) {
    specs.push({ program: bundleExecutable, args: ['-n', projectPath] });
  }

  const cli = CLI_BY_APP_ID[appId];
  if (cli) {
    specs.push({ program: cli, args: ['-n', projectPath] });
  }

  if (JETBRAINS_APP_IDS.has(appId)) {
    specs.push({ program: 'open', args: ['-na', appName, '--args', projectPath] });
  }

  specs.push({ program: 'open', args: ['-a', appName, projectPath] });
  return specs;
};

const buildOpenFileSpecs = async ({ filePath, appId, appName }) => {
  if (appId === 'finder') {
    return [{ program: 'open', args: ['-R', filePath] }];
  }

  const parentDir = path.dirname(filePath);
  if (appId === 'terminal') {
    return buildOpenProjectSpecs({ projectPath: parentDir, appId, appName });
  }
  if (appId === 'iterm2' || appId === 'ghostty') {
    return [{ program: 'open', args: ['-a', appName, parentDir] }];
  }

  const specs = [];

  const bundleExecutable = await resolveAppCliExecutable(appName, APP_CLI_EXECUTABLES);
  if (bundleExecutable) {
    specs.push({ program: bundleExecutable, args: [filePath] });
  }

  const cli = CLI_BY_APP_ID[appId];
  if (cli) {
    specs.push({ program: cli, args: [filePath] });
  }

  specs.push({ program: 'open', args: ['-a', appName, filePath] });
  return specs;
};

const quoteWindowsCommandArg = (value) => `"${String(value).replace(/"/g, '""')}"`;

const resolveWindowsLaunchProgram = (program) => {
  if (path.isAbsolute(program)) {
    return fs.existsSync(program) ? program : null;
  }
  return runWhere(program);
};

const launchWindowsCommandScript = (spec, program) => {
  const commandLine = ['call', quoteWindowsCommandArg(program), ...spec.args.map(quoteWindowsCommandArg)].join(' ');
  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', commandLine], {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
    windowsVerbatimArguments: true,
  });
  child.unref();
};

const launchWindowsSpec = (spec) => {
  const program = resolveWindowsLaunchProgram(spec.program);
  if (!program) {
    throw new Error('program not found');
  }

  if (spec.shellStart) {
    const commandLine = ['start', '""', quoteWindowsCommandArg(program), ...spec.args.map(quoteWindowsCommandArg)].join(' ');
    const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', commandLine], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      windowsVerbatimArguments: true,
    });
    child.unref();
    return;
  }

  if (/\.(cmd|bat)$/i.test(program)) {
    launchWindowsCommandScript(spec, program);
    return;
  }

  const child = spawn(program, spec.args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();
};

const runSpecChain = (specs, appName) => {
  if (!Array.isArray(specs) || specs.length === 0) {
    throw new Error(`Failed to open in ${appName}: no launch candidates`);
  }

  if (process.platform === 'win32') {
    const failures = [];
    for (const spec of specs) {
      try {
        launchWindowsSpec(spec);
        return;
      } catch (error) {
        failures.push(`${spec.program}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    throw new Error(`Failed to open in ${appName}: ${failures.join('; ')}`);
  }

  const failures = [];
  for (const spec of specs) {
    const result = spawnSync(spec.program, spec.args, { stdio: 'ignore', windowsHide: true });
    if (result.error) {
      failures.push(`${spec.program}: ${result.error.message}`);
      continue;
    }
    if (result.status === 0) {
      return;
    }
    failures.push(`${spec.program} exited ${result.status}`);
  }
  throw new Error(`Failed to open in ${appName}: ${failures.join('; ')}`);
};

const prepareDesktopHost = async (hostId, browserWindow) => {
  let host = readDesktopHostsConfig().hosts.find((entry) => entry.id === hostId);
  if (!host) throw new Error('Host not found');
  if (sshManager.readInstances().instances.some((entry) => entry.id === hostId)) {
    if (!isLocalUiSender(browserWindow?.webContents)) {
      if (host.relay) return host;
      throw new Error('SSH preparation requires a local desktop page');
    }
    // Reuse a ready session: a forced reconnect re-mints the host token and
    // revokes the one every already-open window of this host is holding.
    await sshManager.ensureConnected(hostId);
    host = readDesktopHostsConfig().hosts.find((entry) => entry.id === hostId);
    if (!host) throw new Error('Host not found after SSH preparation');
  }
  return host;
};

const handleInvoke = async (browserWindow, command, args = {}) => {
  switch (command) {
    case 'desktop_start_window_drag':
      return null;

    case 'desktop_is_window_fullscreen':
      return Boolean(browserWindow?.isFullScreen());

    case 'desktop_set_window_title':
      if (browserWindow && typeof args.title === 'string') {
        browserWindow.setTitle(args.title);
      }
      return null;

    case 'desktop_get_app_version':
      return APP_VERSION;

    case 'desktop_remote_desktop_status':
      return remoteDesktopAdapter.getStatus();

    case 'desktop_remote_desktop_enable':
      return remoteDesktopAdapter.setEnabled(args.enabled);

    case 'desktop_remote_desktop_permission':
      return remoteDesktopAdapter.requestPermission(args.permission);

    case 'desktop_get_launch_at_login': {
      if (process.platform !== 'darwin' && process.platform !== 'win32') return { supported: false, enabled: false };
      const settings = app.getLoginItemSettings(getLoginItemOptions());
      return { supported: true, enabled: settings.openAtLogin === true };
    }

    case 'desktop_set_launch_at_login': {
      if (process.platform !== 'darwin' && process.platform !== 'win32') return { supported: false, enabled: false };
      const enabled = args.enabled === true;
      const settingsArgs = {
        openAtLogin: enabled,
        ...(process.platform === 'darwin' ? { openAsHidden: enabled } : {}),
        ...(process.platform === 'win32' ? getLoginItemOptions() : { args: enabled ? [BACKGROUND_START_ARG] : [] }),
        ...(process.platform === 'win32' ? { enabled } : {}),
      };
      app.setLoginItemSettings(settingsArgs);
      const settings = app.getLoginItemSettings(getLoginItemOptions());
      return { supported: true, enabled: settings.openAtLogin === true };
    }

    case 'desktop_get_minimize_to_tray': {
      return readDesktopMinimizeToTrayStatus();
    }

    case 'desktop_set_minimize_to_tray': {
      if (process.platform !== 'win32') return { supported: false, enabled: false };
      const enabled = args.enabled === true;
      await mutateSettingsRoot((root) => {
        root.desktopMinimizeToTrayEnabled = enabled;
      });
      setupTray();
      return readDesktopMinimizeToTrayStatus();
    }

    case 'desktop_get_keep_awake': {
      return readDesktopKeepAwakeStatus();
    }

    case 'desktop_set_keep_awake': {
      const enabled = args.enabled === true;
      await mutateSettingsRoot((root) => {
        root.desktopKeepAwakeEnabled = enabled;
      });
      const active = setDesktopKeepAwakeActive(enabled);
      return { supported: true, enabled, active };
    }

    case 'desktop_browser_capture_page': {
      const wcId = Number.isFinite(args.webContentsId) ? Math.trunc(args.webContentsId) : null;
      if (wcId === null || wcId < 0) throw new Error('webContentsId is required');
      const wc = webContents.fromId(wcId);
      if (!wc || wc.isDestroyed()) throw new Error('WebContents not found');
      const image = await wc.capturePage();
      const buffer = image.toJPEG(82);
      return {
        mime: 'image/jpeg',
        base64: buffer.toString('base64'),
        width: image.getSize().width,
        height: image.getSize().height,
      };
    }

    case 'desktop_capture_page_rect': {
      if (!browserWindow || browserWindow.isDestroyed()) {
        throw new Error('Window is not available');
      }

      const bounds = browserWindow.getContentBounds();
      const x = Number.isFinite(args.x) ? Math.max(0, Math.floor(args.x)) : 0;
      const y = Number.isFinite(args.y) ? Math.max(0, Math.floor(args.y)) : 0;
      const width = Number.isFinite(args.width) ? Math.max(1, Math.floor(args.width)) : 1;
      const height = Number.isFinite(args.height) ? Math.max(1, Math.floor(args.height)) : 1;
      const clampedX = Math.min(x, Math.max(0, bounds.width - 1));
      const clampedY = Math.min(y, Math.max(0, bounds.height - 1));
      const rect = {
        x: clampedX,
        y: clampedY,
        width: Math.min(width, Math.max(1, bounds.width - clampedX)),
        height: Math.min(height, Math.max(1, bounds.height - clampedY)),
      };
      if (rect.width * rect.height > MAX_CAPTURE_PAGE_RECT_AREA) {
        throw new Error('Capture area is too large');
      }

      const image = await browserWindow.webContents.capturePage(rect);
      const buffer = image.toJPEG(82);
      return {
        mime: 'image/jpeg',
        base64: buffer.toString('base64'),
        width: image.getSize().width,
        height: image.getSize().height,
      };
    }

    case 'desktop_save_markdown_file': {
      const defaultPath = typeof args.defaultFileName === 'string' ? args.defaultFileName.trim() : '';
      if (!defaultPath) {
        throw new Error('Default file name is required');
      }

      const content = typeof args.content === 'string' ? args.content : '';
      const result = await dialog.showSaveDialog(browserWindow || undefined, {
        defaultPath,
        filters: [{ name: 'Markdown', extensions: ['md'] }],
      });
      if (result.canceled || !result.filePath) {
        return null;
      }

      await fsp.writeFile(result.filePath, content, 'utf8');
      return result.filePath;
    }

    case 'desktop_read_file': {
      const rawPath = typeof args.path === 'string' ? args.path : '';
      if (!rawPath) throw new Error('Path is required');
      // Defense in depth behind the IPC origin gate: even our own UI (or a
      // prompt-injected agent) can't read credential stores. Resolve the
      // path, require it under $HOME or tmpdir, and refuse known secret dirs
      // / dotfiles commonly holding keys.
      const filePath = path.resolve(rawPath);
      const home = os.homedir() || '';
      const tmp = os.tmpdir() || '';
      const underHome = home && (filePath === home || filePath.startsWith(home + path.sep));
      const underTmp = tmp && (filePath === tmp || filePath.startsWith(tmp + path.sep));
      if (!underHome && !underTmp) {
        throw new Error('File is outside the allowed workspace');
      }
      const DENIED_SEGMENTS = ['.ssh', '.aws', '.gnupg', '.gpg', '.config/gh', '.config/yuri/credentials'];
      const relFromHome = underHome ? filePath.slice(home.length + 1) : '';
      const relNormalized = relFromHome.split(path.sep).join('/');
      if (DENIED_SEGMENTS.some((segment) => relNormalized === segment || relNormalized.startsWith(`${segment}/`))) {
        throw new Error('Access to this path is not allowed');
      }
      const basename = path.basename(filePath).toLowerCase();
      if (basename === '.env' || basename.startsWith('.env.') || basename.endsWith('.pem') || basename.endsWith('.key')) {
        throw new Error('Access to this path is not allowed');
      }
      const stats = await fsp.stat(filePath);
      if (stats.size > 50 * 1024 * 1024) {
        throw new Error('File is too large. Maximum size is 50MB.');
      }
      const bytes = await fsp.readFile(filePath);
      const ext = path.extname(filePath).toLowerCase();
      const mime = ({
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
        '.svg': 'image/svg+xml',
        '.bmp': 'image/bmp',
        '.ico': 'image/x-icon',
        '.pdf': 'application/pdf',
        '.txt': 'text/plain',
        '.md': 'text/markdown',
        '.json': 'application/json',
        '.js': 'text/javascript',
        '.ts': 'text/typescript',
        '.tsx': 'text/typescript-jsx',
        '.jsx': 'text/javascript-jsx',
        '.html': 'text/html',
        '.css': 'text/css',
        '.py': 'text/x-python',
      })[ext] || 'application/octet-stream';
      return { mime, base64: bytes.toString('base64'), size: bytes.length };
    }

    case 'desktop_notify':
      maybeShowNativeNotification(args, browserWindow);
      return null;

    case 'desktop_tray_update':
      if (state.trayController) {
        try {
          state.trayController.update(args || {});
        } catch (error) {
          log.warn('[electron] tray update failed', error);
        }
      }
      // Dock badge: count of chats with unseen activity (0 = cleared, also when
      // the user disabled the badge). setBadgeCount drives the macOS dock badge.
      try {
        const rawCount = args && typeof args.dockBadgeCount === 'number' ? args.dockBadgeCount : 0;
        const badgeCount = Number.isFinite(rawCount) ? Math.max(0, Math.floor(rawCount)) : 0;
        if (typeof app.setBadgeCount === 'function') {
          app.setBadgeCount(badgeCount);
        }
      } catch (error) {
        log.warn('[electron] dock badge update failed', error);
      }
      return null;

    case 'desktop_clear_cache':
      log.warn('[refresh-debug] desktop-clear-cache');
      await session.defaultSession.clearStorageData();
      for (const browserWindow of BrowserWindow.getAllWindows()) {
        browserWindow.webContents.reload();
      }
      return null;

    case 'desktop_open_path': {
      const targetPath = typeof args.path === 'string' ? args.path.trim() : '';
      const appName = typeof args.app === 'string' ? args.app.trim() : '';
      if (!targetPath) throw new Error('Path is required');
      if (process.platform === 'darwin') {
        const openArgs = appName ? ['-a', appName, targetPath] : [targetPath];
        spawn('open', openArgs, { detached: true, stdio: 'ignore' }).unref();
        return null;
      }
      await shell.openPath(targetPath);
      return null;
    }

    case 'desktop_runtime_is_local_machine': {
      const runtime = browserWindow?.__yuriRuntimeConfig;
      if (runtime?.relayHostId) return false;
      return isLocalRuntimeUrl(runtime?.apiBaseUrl || state.sidecarUrl || state.localOrigin || '');
    }

    case 'desktop_is_binary_path': {
      const targetPath = typeof args.path === 'string' ? args.path.trim() : '';
      if (!targetPath) throw new Error('Path is required');
      const stats = await fsp.stat(targetPath);
      if (!stats.isFile()) return false;
      return isBinaryFile(targetPath, fsp);
    }

    case 'desktop_is_directory_path': {
      if (browserWindow?.__yuriRuntimeConfig?.relayHostId
        || !sameOrigin(browserWindow?.__yuriRuntimeConfig?.apiBaseUrl || state.localOrigin, state.sidecarUrl)) {
        throw new Error('Local runtime required');
      }
      const targetPath = typeof args.path === 'string' ? args.path.trim() : '';
      if (!targetPath) throw new Error('Path is required');
      return (await fsp.stat(targetPath)).isDirectory();
    }

    case 'desktop_open_external_url': {
      const target = typeof args.url === 'string' ? args.url.trim() : '';
      if (!target) throw new Error('URL is required');

      const parsed = new URL(target);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('Only HTTP URLs can be opened externally');
      }

      await shell.openExternal(parsed.toString());
      return null;
    }

    case 'desktop_reveal_path': {
      const targetPath = typeof args.path === 'string' ? args.path.trim() : '';
      if (!targetPath) {
        throw new Error('Path is required');
      }

      const stats = await fsp.stat(targetPath).catch(() => null);
      if (stats?.isDirectory()) {
        await shell.openPath(targetPath);
        return null;
      }

      shell.showItemInFolder(targetPath);
      return null;
    }

    case 'desktop_ssh_editor_apps': {
      const instance = sshManager.readInstances().instances.find((entry) => entry.id === args.hostId);
      return instance ? { appIds: sshEditorAppIds() } : null;
    }

    case 'desktop_open_ssh_in_app': {
      const instance = sshManager.readInstances().instances.find((entry) => entry.id === args.hostId);
      if (!instance) throw new Error('SSH instance not found');
      const url = buildSshEditorUrl({
        appId: args.appId,
        projectPath: args.projectPath,
        ssh: parseSshCommand(instance.sshCommand),
      });
      await shell.openExternal(url);
      return null;
    }

    case 'desktop_open_in_app': {
      const projectPath = typeof args.projectPath === 'string' ? args.projectPath.trim() : '';
      const appId = typeof args.appId === 'string' ? args.appId.trim().toLowerCase() : '';
      const appName = typeof args.appName === 'string' ? args.appName.trim() : '';
      if (!projectPath || !appId || !appName) {
        throw new Error('Project path, app id, and app name are required');
      }
      if (process.platform === 'win32') {
        if (appId === 'finder') {
          const error = await shell.openPath(projectPath);
          if (error) throw new Error(error);
          return null;
        }
        runSpecChain(buildWindowsOpenProjectSpecs({ projectPath, appId, appName }), appName);
        return null;
      }
      if (process.platform !== 'darwin') {
        throw new Error('desktop_open_in_app is only supported on macOS and Windows');
      }
      runSpecChain(await buildOpenProjectSpecs({ projectPath, appId, appName }), appName);
      return null;
    }

    case 'desktop_open_file_in_app': {
      const filePath = typeof args.filePath === 'string' ? args.filePath.trim() : '';
      const appId = typeof args.appId === 'string' ? args.appId.trim().toLowerCase() : '';
      const appName = typeof args.appName === 'string' ? args.appName.trim() : '';
      if (!filePath || !appId || !appName) {
        throw new Error('File path, app id, and app name are required');
      }
      if (process.platform === 'win32') {
        runSpecChain(buildWindowsOpenFileSpecs({ filePath, appId, appName }), appName);
        return null;
      }
      if (process.platform !== 'darwin') {
        throw new Error('desktop_open_file_in_app is only supported on macOS and Windows');
      }
      runSpecChain(await buildOpenFileSpecs({ filePath, appId, appName }), appName);
      return null;
    }

    case 'desktop_filter_installed_apps': {
      if (process.platform === 'win32') {
        return (await buildWindowsInstalledApps(args.apps)).map((app) => app.name);
      }
      if (process.platform !== 'darwin') {
        throw new Error('desktop_filter_installed_apps is only supported on macOS');
      }
      if (!Array.isArray(args.apps)) return [];
      const results = await Promise.all(
        args.apps.map(async (appName) => (await isAppBundleInstalled(String(appName))) ? String(appName) : null)
      );
      return results.filter(Boolean);
    }

    case 'desktop_fetch_app_icons': {
      if (process.platform === 'win32') {
        const names = Array.isArray(args.apps) ? args.apps : [];
        const results = [];
        for (const name of names) {
          const appName = String(name || '').trim();
          if (!appName) continue;
          const appId = getWindowsAppIdForName(appName);
          const dataUrl = appId === 'terminal'
            ? imageFileToDataUrl(resolveWindowsTerminalIconPath()) || await windowsIconToDataUrl(resolveWindowsAppIconExecutable({ appId, appName }))
            : await windowsIconToDataUrl(resolveWindowsAppIconExecutable({ appId, appName }));
          if (dataUrl) results.push({ app: appName, data_url: dataUrl });
        }
        return results;
      }
      if (process.platform !== 'darwin') {
        throw new Error('desktop_fetch_app_icons is only supported on macOS');
      }
      const names = Array.isArray(args.apps) ? args.apps : [];
      const results = [];
      for (const name of names) {
        const appPath = await resolveAppBundlePath(String(name));
        if (!appPath) continue;
        const dataUrl = await iconToDataUrl(await resolveAppIconPath(appPath), String(name));
        if (dataUrl) results.push({ app: String(name), dataUrl });
      }
      return results;
    }

    case 'desktop_get_installed_apps': {
      const cachePath = buildInstalledAppsCachePath();
      const now = Math.floor(Date.now() / 1000);
      let cache = null;
      try {
        cache = JSON.parse(await fsp.readFile(cachePath, 'utf8'));
      } catch {
      }
      const cachedApps = Array.isArray(cache?.apps) ? cache.apps : [];
      const hasCache = Boolean(cache);
      const isCacheStale = !cache || (now - Number(cache.updatedAt || 0)) > INSTALLED_APPS_CACHE_TTL_SECS;
      const refresh = async () => {
        const apps = process.platform === 'win32'
          ? await buildWindowsInstalledApps(args.apps)
          : await withDefaultTerminal(await buildInstalledApps(Array.isArray(args.apps) ? args.apps : []));
        await fsp.mkdir(path.dirname(cachePath), { recursive: true });
        await fsp.writeFile(cachePath, JSON.stringify({ updatedAt: now, apps }, null, 2));
        emitToAllWindows('yuri:installed-apps-updated', apps);
      };
      if (process.platform !== 'darwin' && process.platform !== 'win32') {
        return { apps: [], hasCache: false, isCacheStale: false, supported: false };
      }
      if (!hasCache || isCacheStale || args.force === true) {
        void refresh();
      }
      return { apps: await withDefaultTerminal(cachedApps), hasCache, isCacheStale };
    }

    case 'desktop_window_runtime_set': {
      if (browserWindow.__yuriLocalNavigation) return null;
      const runtimeKey = typeof args.runtimeKey === 'string' ? args.runtimeKey : '';
      const hostId = runtimeKey === 'local' ? LOCAL_HOST_ID : runtimeKey.startsWith('host:') ? runtimeKey.slice(5) : '';
      const config = readDesktopHostsConfig();
      const host = config.hosts.find((entry) => entry.id === hostId);
      if (!hostId || (hostId !== LOCAL_HOST_ID && !host)) throw new Error('Unknown window host');
      const apiBaseUrl = normalizeHostUrl(args.apiBaseUrl || '');
      const local = hostId === LOCAL_HOST_ID;
      const relay = !local && host.relay && (isLocalRuntimeUrl(apiBaseUrl) || sameOrigin(apiBaseUrl, state.localUiOrigin));
      if (local ? apiBaseUrl && !isLocalRuntimeUrl(apiBaseUrl) : !relay && apiBaseUrl !== normalizeHostUrl(host.apiUrl || host.url)) {
        throw new Error('Window endpoint does not match saved host');
      }
      if (browserWindow.__yuriHostId !== hostId || browserWindow.__yuriRuntimeConfig?.apiBaseUrl !== apiBaseUrl) {
        setupTourWindowHost.close(browserWindow);
      }
      guiPluginHost.invalidateWindow(browserWindow.webContents);
      browserWindow.__yuriHostId = hostId;
      browserWindow.__yuriRuntimeConfig = {
        apiBaseUrl: local ? (state.sidecarUrl || state.localOrigin) : apiBaseUrl,
        clientToken: local ? readDesktopLocalClientToken() : (host.clientToken || ''),
        requestHeaders: sanitizeRuntimeRequestHeaders(local ? {} : host.requestHeaders || {}),
        relayHostId: relay ? hostId : '',
      };
      browserWindow.__yuriBootOutcome = computeBootOutcome({ envTargetUrl: null, probe: null, config: { ...config, defaultHostId: hostId }, localAvailable: true });
      const runtime = browserWindow.__yuriRuntimeConfig;
      browserWindow.__yuriInitScript = buildInitScript(state.localOrigin, browserWindow.__yuriBootOutcome, runtime.apiBaseUrl, runtime.clientToken, runtime.requestHeaders);
      await writeWindowState(browserWindow);
      return null;
    }

    case 'desktop_hosts_get':
      return {
        ...readDesktopHostsConfig(),
        localOrigin: state.localOrigin || state.sidecarUrl || null,
      };

    case 'desktop_hosts_set': {
      const nextConfigInput = args.input || args.config || {};
      await writeDesktopHostsConfig(nextConfigInput);
      const updatedConfig = readDesktopHostsConfig();
      const envTarget = normalizeHostUrl(process.env.YURI_SERVER_URL || '');
      if (Object.prototype.hasOwnProperty.call(nextConfigInput, 'localClientToken') && isLocalRuntimeUrl(state.apiBaseUrl || state.sidecarUrl || state.localOrigin || '')) {
        state.clientToken = readDesktopLocalClientToken();
      }
      state.bootOutcome = computeBootOutcome({
        envTargetUrl: envTarget || null,
        probe: null,
        config: updatedConfig,
        localAvailable: Boolean(state.sidecarUrl || state.localOrigin),
      });
      state.initScript = buildInitScript(state.localOrigin, state.bootOutcome, state.apiBaseUrl, state.clientToken, state.requestHeaders || {});
      // First-launch chooser reloads after this write. Stale per-window scripts
      // would re-inject not-configured and trap the UI on onboarding forever.
      syncWindowInitScriptsFromState();
      // Push the updated outcome through preload (synchronous getter) and the
      // main-world initScript so announceAvailable → soft main transition sees it.
      pushBootOutcomeToAllWindows(state.bootOutcome);
      await Promise.all(
        BrowserWindow.getAllWindows().map(async (browserWindow) => {
          if (!browserWindow || browserWindow.isDestroyed()) return;
          const script = resolveWindowInitScript(browserWindow);
          if (!script) return;
          try {
            await browserWindow.webContents.executeJavaScript(script);
          } catch {
            // Window may be mid-navigation; next dom-ready still uses state.initScript.
          }
        }),
      );
      log.info('[electron] hosts config updated, recomputed bootOutcome', state.bootOutcome);
      return null;
    }

    case 'desktop_local_client_token_get':
      return readDesktopLocalClientToken();

    case 'desktop_install_id_get':
      return getOrCreateDesktopInstallId();

    case 'desktop_host_probe': {
      const probeUrl = String(args.url || '');
      // Remote-runtime documents cannot read the local token, so their Local row
      // would always probe as 'auth'. Main attaches it without exposing it.
      const probeToken = String(args.clientToken || '')
        || (isLocalRuntimeUrl(normalizeHostUrl(probeUrl)) ? readDesktopLocalClientToken() : '');
      return probeHostWithTimeout(probeUrl, 2_000, probeToken, args.requestHeaders || {}, String(args.expectedServerId || ''));
    }

    case 'desktop_remote_password_login':
      return loginRemoteAndIssueClientToken({
        url: args.url,
        password: args.password,
        trustDevice: args.trustDevice === true,
        requestHeaders: args.requestHeaders || {},
      });

    case 'desktop_set_window_theme': {
      const mode = typeof args.themeMode === 'string' ? args.themeMode : '';
      const variant = typeof args.themeVariant === 'string' ? args.themeVariant : '';
      // Priority order: themeMode expresses the user's intent (including
      // "follow OS"). Variant is just the resolved variant at send time;
      // when mode === 'system' with variant === 'dark' (because OS is
      // currently dark), we must still pin themeSource to 'system' so
      // Chromium keeps reacting to OS theme changes.
      if (mode === 'system') {
        nativeTheme.themeSource = 'system';
      } else if (mode === 'light') {
        nativeTheme.themeSource = 'light';
      } else if (mode === 'dark') {
        nativeTheme.themeSource = 'dark';
      } else if (variant === 'light') {
        nativeTheme.themeSource = 'light';
      } else if (variant === 'dark') {
        nativeTheme.themeSource = 'dark';
      } else {
        nativeTheme.themeSource = 'system';
      }
      browserWindow.__yuriThemeSource = nativeTheme.themeSource;
      if (canUseTitleBarOverlay(browserWindow)) {
        const useDark = nativeTheme.shouldUseDarkColors;
        browserWindow.setTitleBarOverlay({
          color: useDark ? '#1a1a1a' : '#f5f5f4',
          symbolColor: useDark ? '#fafaf9' : '#1c1917',
          height: 48,
        });
      }
      return null;
    }

    case 'desktop_set_vibrancy': {
      // Vibrancy + transparent backing are window-creation options, so the
      // change only takes effect on a fresh launch. Persist the preference,
      // then relaunch the app.
      const enabled = args.enabled === true;
      await mutateSettingsRoot((root) => {
        root.desktopVibrancy = enabled;
      });
      setImmediate(() => {
        void (async () => {
          try {
            prepareForQuit();
            await shutdownBackgroundServices();
            app.relaunch();
            app.exit(0);
          } catch (err) {
            log.error('[electron] desktop_set_vibrancy relaunch failed', err);
          }
        })();
      });
      return { enabled, requiresRestart: true };
    }

    case 'desktop_check_for_updates': {
      // A check never rejects because another window is checking or downloading;
      // it reports the live download state instead so auto-update keeps running.
      const tracked = !desktopUpdateActionBusy && !desktopDownloadTask;
      if (tracked) { desktopUpdateActionBusy = true; beginLocalUpdateOperation('checking'); }
      try {
        if (isPreviewDesktop) throw new Error('Preview uses a separate application identity; install Preview updates manually');
        if (!desktopOta) throw new Error('Desktop OTA requires a packaged app');
        if (state.installingUpdate) throw new Error('An update is already being installed');
        if (desktopDownloadTask && desktopLastUpdateInfo) {
          // A download owns the selection: report it without a competing request.
          return { ...desktopLastUpdateInfo, version: busyTargetVersion() ?? desktopLastUpdateInfo.version, downloaded: false, ...desktopDownloadSnapshot() };
        }
        const busy = Boolean(desktopDownloadTask);
        const info = await desktopOta.check(args?.channelOverride, { select: !busy });
        if (busy) {
          // Keep the in-flight target: never re-point the UI at another release.
          return { ...info, version: busyTargetVersion() ?? info.version, downloaded: false, ...desktopDownloadSnapshot() };
        }
        if (info.manualUpdate) {
          desktopUpdateKind = 'installer';
          const version = info.version;
          const result = await desktopInstaller.check(version, {
            channel: desktopOta.state.channel, rollback: info.isChannelRollback,
          });
          const response = { ...info, ...result, version, manualUpdate: false, inAppApply: false, ...desktopDownloadSnapshot() };
          if (!desktopDownloadTask) desktopLastUpdateInfo = response;
          return response;
        }
        desktopInstaller.clear();
        desktopUpdateKind = 'ota';
        const response = { ...info, ...desktopDownloadSnapshot() };
        if (!desktopDownloadTask) desktopLastUpdateInfo = response;
        return response;
      } finally { if (tracked) { desktopUpdateActionBusy = false; desktopLocalUpdateOperation = null; } }
    }

    case 'desktop_ota_ready':
      if (desktopOta) await desktopOta.ready(args?.version);
      clearTimeout(desktopOtaReadyTimer);
      desktopOtaReadyTimer = null;
      return null;

    case 'desktop_download_and_install_update':
      await downloadPendingUpdate();
      return null;

    case 'desktop_restart': {
      if (state.serverHandle?.hostUpdates?.isBusy()) throw new Error('A remote update operation is in progress');
      const updateRestartRequested = args?.applyUpdate === true;
      if (updateRestartRequested) {
        if (!desktopOta) throw new Error('Desktop OTA requires a packaged app');
        if (desktopUpdateKind === 'installer') desktopInstaller.assertPending();
        else await desktopOta.assertPending();
      }
      const applyUpdate = updateRestartRequested;
      log.info(`[electron] desktop_restart applyUpdate=${applyUpdate} packaged=${app.isPackaged}`);
      if (applyUpdate) {
        beginLocalUpdateOperation('restarting');
        prepareDesktopUpdateRestart();
      }
      // Defer so the IPC reply flushes before the app starts shutting down.
      // Without this, relaunch can race with the renderer's pending
      // invoke and the restart appears to do nothing from the UI side.
      setImmediate(() => {
        void (async () => {
          try {
            await completeDesktopRestart(applyUpdate);
          } catch (err) {
            log.error('[electron] desktop_restart failed', err);
          }
        })();
      });
      return null;
    }

    case 'desktop_get_lan_address':
      return await detectLanIPv4Address();

    case 'desktop_new_window': {
      // Match openMainWindow resolution so additional windows inherit the same
      // UI origin + runtime config (including relay-host local-UI boot).
      const config = readDesktopHostsConfig();
      const localUiUrl = shouldUsePackagedUi()
        ? buildPackagedUiUrl('/index.html')
        : (state.localUiOrigin || state.sidecarUrl || state.localOrigin);
      // A plain new window always opens on the local Host; remote Hosts open
      // only through an explicit host choice (desktop_new_window_for_host / _at_url).
      const apiBaseUrl = state.sidecarUrl || state.localOrigin || '';
      const clientToken = resolveStoredClientTokenForUrl(apiBaseUrl, config) || readDesktopLocalClientToken();
      await createAdditionalWindow(localUiUrl, {
        apiBaseUrl: normalizeHostUrl(apiBaseUrl) || apiBaseUrl,
        clientToken: sanitizeClientTokenForStorage(clientToken),
        requestHeaders: {},
      });
      return null;
    }

    case 'desktop_open_local_host_settings': {
      const localUiUrl = state.localUiOrigin || state.sidecarUrl || state.localOrigin;
      const route = '/settings/remote-instances';
      const url = shouldUsePackagedUi() ? buildPackagedUiUrl(route) : new URL(route, localUiUrl).toString();
      await createAdditionalWindow(url, {
        hostId: LOCAL_HOST_ID, apiBaseUrl: state.sidecarUrl || state.localOrigin,
        clientToken: readDesktopLocalClientToken(), requestHeaders: {}, relayHostId: '',
        bootOutcome: { target: 'local', status: 'ok' },
      });
      return null;
    }

    case 'desktop_switch_to_local': {
      if (!browserWindow || browserWindow.isDestroyed()) throw new Error('Window unavailable');
      if (browserWindow.__yuriLocalNavigation) return null;
      const localUiUrl = state.localUiOrigin || state.sidecarUrl || state.localOrigin;
      const url = shouldUsePackagedUi() ? buildPackagedUiUrl('/index.html') : new URL('/index.html', localUiUrl).toString();
      const runtime = buildRendererRuntimeConfig(url, {
        apiBaseUrl: state.sidecarUrl || state.localOrigin, clientToken: readDesktopLocalClientToken(), requestHeaders: {},
      });
      const previous = {
        __yuriHostId: browserWindow.__yuriHostId,
        __yuriRuntimeConfig: browserWindow.__yuriRuntimeConfig,
        __yuriBootOutcome: browserWindow.__yuriBootOutcome,
        __yuriInitScript: browserWindow.__yuriInitScript,
      };
      browserWindow.__yuriLocalNavigation = runtime;
      browserWindow.__yuriHostId = LOCAL_HOST_ID;
      browserWindow.__yuriRuntimeConfig = runtime;
      browserWindow.__yuriBootOutcome = { target: 'local', status: 'ok' };
      browserWindow.__yuriInitScript = buildInitScript(state.localOrigin, browserWindow.__yuriBootOutcome, runtime.apiBaseUrl, runtime.clientToken, runtime.requestHeaders);
      setImmediate(() => {
        void navigateWindow(browserWindow, url).catch((error) => {
          if (!browserWindow.isDestroyed() && browserWindow.__yuriLocalNavigation === runtime) Object.assign(browserWindow, previous);
          log.warn('[electron] local window recovery failed', error);
        }).finally(() => {
          if (browserWindow.__yuriLocalNavigation === runtime) browserWindow.__yuriLocalNavigation = null;
        });
      });
      return null;
    }

    case 'desktop_host_prepare':
      return await prepareDesktopHost(typeof args.hostId === 'string' ? args.hostId.trim() : '', browserWindow);

    case 'desktop_new_window_for_host': {
      // Open a saved host in a new window. Hosts with a relay leg boot the
      // LOCAL UI and let the renderer pick the transport (direct first, E2EE
      // tunnel fallback) via the injected relay host id — a fixed apiBaseUrl
      // would strand the window when the direct leg is unreachable.
      const hostId = typeof args.hostId === 'string' ? args.hostId.trim() : '';
      const host = await prepareDesktopHost(hostId, browserWindow);
      if (host.relay) {
        const windowUrl = shouldUsePackagedUi() ? buildPackagedUiUrl('/index.html') : (state.localUiOrigin || state.sidecarUrl || state.localOrigin);
        await createAdditionalWindow(windowUrl, {
          apiBaseUrl: '',
          clientToken: host.clientToken || '',
          requestHeaders: sanitizeRuntimeRequestHeaders(host.requestHeaders || {}),
          relayHostId: host.id,
        });
        return null;
      }
      const targetUrl = normalizeHostUrl(host.apiUrl || host.url);
      if (!targetUrl) throw new Error('Invalid URL');
      const windowUrl = shouldUsePackagedUi() ? buildPackagedUiUrl('/index.html') : (state.localUiOrigin || state.sidecarUrl || state.localOrigin);
      await createAdditionalWindow(windowUrl, {
        hostId: host.id,
        apiBaseUrl: targetUrl,
        clientToken: host.clientToken || '',
        requestHeaders: sanitizeRuntimeRequestHeaders(host.requestHeaders || {}),
      });
      return null;
    }

    case 'desktop_new_window_at_url': {
      let targetUrl = normalizeHostUrl(String(args.url || ''));
      if (!targetUrl) {
        throw new Error('Invalid URL');
      }
      const config = readDesktopHostsConfig();
      const savedHost = config.hosts.find((host) => normalizeHostUrl(host.apiUrl || host.url) === targetUrl);
      const isSshHost = savedHost && sshManager.readInstances().instances.some((entry) => entry.id === savedHost.id);
      const preparedHost = isSshHost ? await prepareDesktopHost(savedHost.id, browserWindow) : null;
      if (preparedHost) targetUrl = normalizeHostUrl(preparedHost.apiUrl || preparedHost.url);
      if (!targetUrl) throw new Error('Invalid URL');
      const providedToken = typeof args.clientToken === 'string' ? args.clientToken : '';
      const clientToken = preparedHost?.clientToken || sanitizeClientTokenForStorage(providedToken) || resolveStoredClientTokenForUrl(targetUrl, config);
      const requestHeaders = sanitizeRuntimeRequestHeaders(preparedHost?.requestHeaders || args.requestHeaders || savedHost?.requestHeaders || {});
      let windowUrl = state.localUiOrigin || state.sidecarUrl || state.localOrigin;
      const runtimeConfig = { apiBaseUrl: targetUrl, clientToken, requestHeaders };
      if (shouldUsePackagedUi()) {
        windowUrl = buildPackagedUiUrl('/index.html');
      }
      await createAdditionalWindow(windowUrl, runtimeConfig);
      return null;
    }

    case 'desktop_open_session_mini_chat_window': {
      const sessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
      if (!sessionId) throw new Error('Session id is required');
      const directory = typeof args.directory === 'string' ? args.directory.trim() : '';
      await createMiniChatWindow({ mode: 'session', sessionId, directory, runtimeConfig: resolveMiniChatRuntimeConfig(browserWindow, args) });
      return null;
    }

    case 'desktop_open_assistant_mini_chat_window': {
      const assistantID = typeof args.assistantID === 'string' ? args.assistantID.trim() : '';
      if (!assistantID || assistantID.length > 256) throw new Error('Assistant id is required');
      if (browserWindow?.__yuriRuntimeConfig?.relayHostId) throw new Error('Mini Chat requires a direct runtime connection');
      await createMiniChatWindow({ mode: 'assistant', assistantID, runtimeConfig: resolveMiniChatRuntimeConfig(browserWindow, args) });
      return null;
    }

    case 'desktop_open_draft_mini_chat_window': {
      const directory = typeof args.directory === 'string' ? args.directory.trim() : '';
      const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
      await createMiniChatWindow({ mode: 'draft', directory, projectId, runtimeConfig: resolveMiniChatRuntimeConfig(browserWindow, args) });
      return null;
    }

    case 'desktop_set_window_pinned':
      return setMiniChatPinned(browserWindow, args.pinned === true);

    case 'desktop_get_window_pinned':
      return { pinned: Boolean(browserWindow?.__yuriPinned) };

    case 'desktop_focus_main_window': {
      if (browserWindow?.__yuriMiniChatAssistantID) return focusAssistantMiniChatTarget(browserWindow, args);
      const sessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
      const directory = typeof args.directory === 'string' ? args.directory.trim() : '';
      const mode = typeof args.mode === 'string' ? args.mode.trim() : '';
      const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
      const hasMainWindow = state.mainWindow && !state.mainWindow.isDestroyed();

      // No live main window (e.g. "Open in main window" from a mini-chat after
      // the main window was closed): create one and open the session in it. A
      // fresh window can't take an immediate emit, so queue the session as a
      // pending deep-link and let did-finish-load flush it once ready.
      if (!hasMainWindow) {
        if (sessionId) pendingDeepLinks.push({ type: 'session', value: sessionId });
        await openMainWindow();
        return { focused: true };
      }

      if (state.mainWindow.isMinimized()) state.mainWindow.restore();
      state.mainWindow.show();
      state.mainWindow.focus();
      if (sessionId) {
        emitToWindow(state.mainWindow, 'yuri:open-session', { sessionId, directory });
      } else if (mode === 'draft') {
        emitToWindow(state.mainWindow, 'yuri:open-draft-session', { directory, projectId });
      }
      return { focused: true };
    }

    case 'desktop_close_current_window':
      if (browserWindow && !browserWindow.isDestroyed()) {
        browserWindow.close();
      }
      return null;

    case 'desktop_minimize_current_window':
      if (browserWindow && !browserWindow.isDestroyed()) {
        browserWindow.minimize();
      }
      return null;

    case 'desktop_toggle_current_window_maximized':
      if (browserWindow && !browserWindow.isDestroyed()) {
        if (browserWindow.isMaximized()) {
          browserWindow.unmaximize();
        } else {
          browserWindow.maximize();
        }
        return { maximized: browserWindow.isMaximized() };
      }
      return { maximized: false };

    case 'desktop_get_current_window_state':
      return { maximized: Boolean(browserWindow && !browserWindow.isDestroyed() && browserWindow.isMaximized()) };

    case 'desktop_zoom_in':
      return adjustWebviewZoomFactor(browserWindow?.webContents, WEBVIEW_ZOOM_STEP);

    case 'desktop_zoom_out':
      return adjustWebviewZoomFactor(browserWindow?.webContents, -WEBVIEW_ZOOM_STEP);

    case 'desktop_zoom_reset':
      return applyWebviewZoomFactor(browserWindow?.webContents, WEBVIEW_ZOOM_DEFAULT);

    case 'desktop_show_app_menu': {
      if (!browserWindow || browserWindow.isDestroyed()) {
        return null;
      }

      const menu = Menu.getApplicationMenu() || buildAutoHiddenMenu();
      const x = Number.isFinite(Number(args.x)) ? Math.max(0, Math.round(Number(args.x))) : undefined;
      const y = Number.isFinite(Number(args.y)) ? Math.max(0, Math.round(Number(args.y))) : undefined;
      menu.popup({ window: browserWindow, x, y });
      return null;
    }

    case 'desktop_ssh_instances_get':
      return sshManager.readInstances();

    case 'desktop_ssh_instances_set':
      await sshManager.setInstances(args.config || {});
      return null;

    case 'desktop_ssh_import_hosts':
      return await sshManager.importHosts();

    case 'desktop_ssh_connect': {
      const id = String(args.id || '').trim();
      await sshManager.connect(id);
      return null;
    }

    case 'desktop_ssh_host_token_refresh': {
      const id = String(args.hostId || '').trim();
      if (!sshManager.readInstances().instances.some((entry) => entry.id === id)) throw new Error('SSH host not found');
      await sshManager.ensureHostToken(id, async (host) => {
        const probe = await probeHostWithTimeout(host.apiUrl || host.url, 3_000, host.clientToken || '', sanitizeRuntimeRequestHeaders(host.requestHeaders || {}));
        return probe.status === 'auth';
      });
      return null;
    }

    case 'desktop_ssh_disconnect': {
      const id = String(args.id || '').trim();
      await sshManager.disconnect(id);
      return null;
    }

    case 'desktop_ssh_status': {
      const id = String(args.id || '').trim();
      return await sshManager.statusesWithDefaults(id || undefined);
    }

    case 'desktop_ssh_background_update_retry': {
      const id = String(args.id || '').trim();
      // Progress and failure are published through SSH status events.
      void sshManager.retryBackgroundUpdate(id).catch((error) => {
        log.warn('[ssh] background update retry failed', error instanceof Error ? error.message : String(error));
      });
      return null;
    }

    case 'desktop_ssh_logs':
      return sshManager.logsForInstance(String(args.id || '').trim(), Number(args.limit) || 200);

    case 'desktop_ssh_logs_clear':
      sshManager.clearLogsForInstance(String(args.id || '').trim());
      return null;

    // Local renderer only: open/rebuild 0.0.0.0 LAN forward on a ready SSH session.
    // Not in the remote IPC allowlist (privileged local ControlMaster mutation).
    case 'desktop_ssh_ensure_lan_forward': {
      const id = String(args.id || '').trim();
      return await sshManager.ensureLanForward(id);
    }

    // Local renderer only: sync local OpenCode config to a managed SSH remote
    // or a direct desktop host. stage=local scans without network; preview/apply
    // require targetKind ssh|direct. direction/selections must be re-sent on
    // every preview (direction switch recomputes). Not in the remote IPC allowlist.
    case 'desktop_ssh_sync_opencode_config': {
      const syncOptions = {
        ...(args.direction === 'pull' || args.direction === 'push' ? { direction: args.direction } : {}),
        ...(args.selections && typeof args.selections === 'object' ? { selections: args.selections } : {}),
      };
      if (args.stage === 'local') {
        // Only fetch credential metadata when the user selects provider keys.
        return {
          plan: planOpenCodeConfigSync(os.homedir(), {
            magpie: await getLocalSyncExecutor().magpieInventory(),
            providerCredentials: syncOptions.selections?.providerCredentials === true ? await getLocalSyncExecutor().credentialInventory() : null,
            includeProviderCredentials: true,
            ...(syncOptions.selections ? { selections: syncOptions.selections } : {}),
          }),
          selectionShape: {
            fileGroups: OPENCODE_CONFIG_SYNC_ALLOWLIST.fileGroups.length,
            singleFiles: OPENCODE_CONFIG_SYNC_ALLOWLIST.singleFiles.length,
            directories: OPENCODE_CONFIG_SYNC_ALLOWLIST.directories.length,
          },
        };
      }
      const id = String(args.id || '').trim();
      const targetKind = args.targetKind === 'direct'
        ? 'direct'
        : (args.targetKind === 'relay' ? 'relay' : 'ssh');
      // Relay preview/apply run in the renderer (tunnel client). Main only packs /
      // extracts local archives and stores grants/runs for relay:<serverId>.
      if (targetKind === 'relay') {
        throw new Error('Relay sync preview/apply must run in the desktop UI process');
      }
      if (targetKind === 'direct') {
        const host = resolveStoredDesktopHost(id);
        if (!host) throw new Error('Desktop host not found');
        if (args.apply === true) {
          return await directConfigSync.apply(host, syncOptions);
        }
        return await directConfigSync.preview(host, syncOptions);
      }
      if (args.apply === true) {
        return await sshManager.applyOpencodeConfigSync(id, syncOptions);
      }
      return await sshManager.previewOpencodeConfigSync(id, syncOptions);
    }

    // Local renderer only: recent sync run records for SSH / direct / relay targets.
    case 'desktop_ssh_sync_runs_list': {
      const id = String(args.id || '').trim();
      if (args.targetKind === 'direct') {
        return await directConfigSync.listRuns(id);
      }
      if (args.targetKind === 'relay') {
        return await sshManager.syncRunStore.readAll(syncTargetIdForRelayServer(id));
      }
      return await sshManager.listSyncRuns(id);
    }

    // Local renderer only: append a sync-run record (relay UI executor).
    case 'desktop_sync_runs_append': {
      const record = args.record && typeof args.record === 'object' ? args.record : null;
      const targetId = typeof record?.targetId === 'string' ? record.targetId.trim() : '';
      if (!targetId || !targetId.startsWith('relay:')) {
        throw new Error('desktop_sync_runs_append only accepts relay:<serverId> records');
      }
      await sshManager.syncRunStore.append(targetId, record);
      return { ok: true };
    }

    // Local renderer only: pack local allowlist tars for relay push (UI streams them).
    case 'desktop_relay_sync_pack_local': {
      const plan = args.plan && typeof args.plan === 'object' ? args.plan : null;
      if (!plan) throw new Error('plan is required');
      const home = os.homedir();
      const configDir = path.join(home, '.config', 'opencode');
      const tarEntries = [
        ...(Array.isArray(plan.files) ? plan.files.map((entry) => entry.path) : []),
        ...(Array.isArray(plan.directories) ? plan.directories.map((entry) => entry.path) : []),
      ];
      const windowsHide = process.platform === 'win32';
      const configTar = tarEntries.length > 0
        ? await collectLocalTarBuffer(['-h', '-czf', '-', '-C', configDir, ...tarEntries], { windowsHide })
        : null;
      const agentsTar = plan.agentsRoot
        ? await collectLocalTarBuffer(['-h', '-czf', '-', '-C', home, '.agents'], { windowsHide })
        : null;
      const credentialPayload = plan.providerCredentials
        ? await getLocalSyncExecutor().download('credentials')
        : null;
      const magpiePayload = plan.magpie ? await getLocalSyncExecutor().download('magpie') : null;
      return {
        configTar,
        agentsTar,
        credentialPayload,
        magpiePayload,
      };
    }

    // Local renderer only: extract relay-downloaded tars into the local home.
    case 'desktop_relay_sync_apply_local': {
      const plan = args.plan && typeof args.plan === 'object' ? args.plan : null;
      const syncRunId = typeof args.syncRunId === 'string' ? args.syncRunId.trim() : '';
      if (!plan || !syncRunId) throw new Error('plan and syncRunId are required');
      const home = os.homedir();
      const toBuffer = (value) => {
        if (!(value instanceof Uint8Array) || value.byteLength === 0) return null;
        return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      };
      const configTar = toBuffer(args.configTar);
      const agentsTar = toBuffer(args.agentsTar);
      const credentialPayload = toBuffer(args.credentialPayload);
      const magpiePayload = toBuffer(args.magpiePayload);
      if (plan.magpie && !magpiePayload) throw new Error('Magpie transfer incomplete');
      if (plan.providerCredentials && !credentialPayload) throw new Error('Provider credentials transfer incomplete');
      await prepareLocalSyncDestination(home, plan, { syncRunId });
      let magpieResult;
      if (magpiePayload) {
        if (!plan.magpie) throw new Error('Magpie was not selected');
        try {
          magpieResult = await getLocalSyncExecutor().importMagpie(magpiePayload);
        } catch (error) {
          throw error?.cause instanceof Error ? new Error(`${error.message}: ${error.cause.message}`) : error;
        }
      }
      if (configTar) await extractTarGzBuffer(configTar, path.join(home, '.config', 'opencode'));
      if (agentsTar) await extractTarGzBuffer(agentsTar, home);
      if (credentialPayload) {
        if (!plan.providerCredentials) throw new Error('Provider credentials were not selected');
        await getLocalSyncExecutor().importCredentials(credentialPayload);
      }
      await finalizeLocalSyncDestination(home, { syncRunId });
      return {
        ok: true,
        files: Array.isArray(plan.files) ? plan.files.length : 0,
        directories: Array.isArray(plan.directories) ? plan.directories.length : 0,
        deletes: Array.isArray(plan.deletes) ? plan.deletes.length : 0,
        totalBytes: Number(plan.totalBytes) || 0,
        agentsRoot: plan.agentsRoot ? { fileCount: Number(plan.agentsRoot.fileCount) || 0 } : null,
        providerCredentials: plan.providerCredentials ? { bytes: Number(plan.providerCredentials.bytes) || 0 } : null,
        ...(magpieResult?.magpieWarnings?.length ? { magpieWarnings: magpieResult.magpieWarnings } : {}),
      };
    }

    // Local renderer only: remote host pages must not control local shell menu language.
    case 'desktop_set_menu_locale': {
      const locale = normalizeMenuLocale(args.locale);
      if (locale === menuLocale) return locale;
      menuLocale = locale;
      rebuildApplicationMenus();
      setupDockMenu();
      if (state.trayController?.setLabels) {
        state.trayController.setLabels(getMenuLabels(menuLocale));
      }
      return locale;
    }

    default:
      throw new Error(`Unknown desktop command: ${command}`);
  }
};

/** Current native menu locale; tracks the renderer UI locale via desktop_set_menu_locale. */
let menuLocale = 'en';

const rebuildApplicationMenus = () => {
  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(buildMacMenu());
  } else {
    Menu.setApplicationMenu(buildAutoHiddenMenu());
  }
};

const buildMacMenu = () => {
  const dispatchAction = (action) => dispatchMenuAction(action);
  const labels = getMenuLabels(menuLocale);

  return Menu.buildFromTemplate([
    {
      label: app.name,
      submenu: [
        { label: labels.aboutYuri, click: () => dispatchAction('about') },
        {
          label: labels.checkForUpdates,
          click: () => dispatchCheckForUpdates(),
        },
        { type: 'separator' },
        { label: labels.settings, accelerator: 'Cmd+,', click: () => dispatchAction('settings') },
        { label: labels.switchInstance, click: () => dispatchAction('switch-instance') },
        { label: labels.reloadWebview, click: () => reloadMenuTargetWindow() },
        { label: labels.restart, click: () => relaunchFromMenu() },
        { label: labels.commandPalette, accelerator: 'Cmd+P', click: () => dispatchAction('command-palette') },
        { type: 'separator' },
        { role: 'services', label: labels.services },
        { type: 'separator' },
        { role: 'hide', label: labels.hide },
        { role: 'hideOthers', label: labels.hideOthers },
        { type: 'separator' },
        {
          label: labels.quit,
          accelerator: 'Cmd+Q',
          click: (_item, window, event) => {
            if (event.triggeredByAccelerator) {
              quitShortcut.request(window?.webContents ?? null);
            } else {
              app.quit();
            }
          },
        },
      ],
    },
    {
      label: labels.file,
      submenu: [
        { label: labels.newWindow, accelerator: 'Cmd+Shift+N', click: () => void handleInvoke(getMenuTargetWindow(), 'desktop_new_window') },
        { type: 'separator' },
        { label: labels.newSession, accelerator: 'Cmd+N', click: () => dispatchAction('new-session') },
        // registerAccelerator:false → show the shortcut hint but let the
        // renderer own the (customizable) key binding, avoiding a double open.
        { label: labels.newMiniChat, accelerator: 'Cmd+Alt+N', registerAccelerator: false, click: () => dispatchOpenMiniChat() },
        { type: 'separator' },
        { label: labels.addProject, click: () => dispatchAction('change-workspace') },
        { type: 'separator' },
        // registerAccelerator:false → renderer owns Cmd/Ctrl+W so an open
        // context-panel tab closes first (VS Code-style) instead of the window.
        { label: labels.close, accelerator: 'Cmd+W', registerAccelerator: false, click: () => dispatchAction('close-tab-or-window') },
      ],
    },
    {
      label: labels.edit,
      submenu: [
        { role: 'undo', label: labels.undo },
        { role: 'redo', label: labels.redo },
        { type: 'separator' },
        { role: 'cut', label: labels.cut },
        { label: labels.copy, accelerator: 'Cmd+C', click: () => copyFromMenuTarget() },
        { role: 'paste', label: labels.paste },
        { role: 'selectAll', label: labels.selectAll },
      ],
    },
    {
      label: labels.view,
      submenu: [
        // registerAccelerator:false → menu shows the hint; renderer owns the
        // (customizable) binding so toggle actions are not fired twice.
        { label: labels.toggleReviewPanel, accelerator: 'Cmd+Alt+B', registerAccelerator: false, click: () => dispatchAction('toggle-right-sidebar') },
        { label: labels.openGitSidebar, accelerator: 'Cmd+Shift+G', registerAccelerator: false, click: () => dispatchAction('open-right-sidebar-git') },
        { label: labels.openFilesSidebar, accelerator: 'Cmd+Shift+F', registerAccelerator: false, click: () => dispatchAction('open-right-sidebar-files') },
        { type: 'separator' },
        { label: labels.toggleBottomPanel, accelerator: 'Cmd+J', registerAccelerator: false, click: () => dispatchAction('toggle-terminal') },
        { label: labels.toggleTerminal, accelerator: 'Ctrl+`', registerAccelerator: false, click: () => dispatchAction('toggle-terminal') },
        { label: labels.toggleTerminalExpanded, accelerator: 'Cmd+Shift+J', registerAccelerator: false, click: () => dispatchAction('toggle-terminal-expanded') },
        { type: 'separator' },
        { label: labels.lightTheme, click: () => dispatchAction('theme-light') },
        { label: labels.darkTheme, click: () => dispatchAction('theme-dark') },
        { label: labels.systemTheme, click: () => dispatchAction('theme-system') },
        { type: 'separator' },
        { label: labels.toggleSessionSidebar, accelerator: 'Cmd+B', registerAccelerator: false, click: () => dispatchAction('toggle-sidebar') },
        { label: labels.toggleMemoryDebug, accelerator: 'Cmd+Shift+D', click: () => dispatchAction('toggle-memory-debug') },
        { type: 'separator' },
        // Chromium/webview zoom — renderer owns the (customizable) binding.
        { label: labels.zoomIn, accelerator: 'Cmd+=', registerAccelerator: false, click: () => dispatchAction('zoom-in') },
        { label: labels.zoomOut, accelerator: 'Cmd+-', registerAccelerator: false, click: () => dispatchAction('zoom-out') },
        { label: labels.actualSize, accelerator: 'Cmd+0', registerAccelerator: false, click: () => dispatchAction('zoom-reset') },
        { type: 'separator' },
        { role: 'togglefullscreen', label: labels.toggleFullscreen },
      ],
    },
    {
      label: labels.go,
      submenu: [
        { label: labels.previousSession, accelerator: 'Cmd+Shift+[', registerAccelerator: false, click: () => dispatchAction('previous-session') },
        { label: labels.nextSession, accelerator: 'Cmd+Shift+]', registerAccelerator: false, click: () => dispatchAction('next-session') },
      ],
    },
    {
      label: labels.window,
      submenu: [
        { role: 'minimize', label: labels.minimize },
        { role: 'zoom', label: labels.zoom },
        { type: 'separator' },
        // Same Close path as File menu — avoid a second native Cmd+W accelerator.
        { label: labels.closeWindow, accelerator: 'Cmd+W', registerAccelerator: false, click: () => dispatchAction('close-tab-or-window') },
      ],
    },
    {
      label: labels.help,
      submenu: [
        { label: labels.keyboardShortcuts, accelerator: 'Cmd+.', click: () => dispatchAction('help-dialog') },
        { label: labels.showDiagnostics, accelerator: 'Cmd+Shift+L', click: () => dispatchAction('download-logs') },
        { label: labels.toggleDeveloperTools, accelerator: 'Cmd+Alt+I', click: () => openDevToolsForMenuTarget() },
        { type: 'separator' },
        { label: labels.clearCache, click: () => void handleInvoke(null, 'desktop_clear_cache') },
        { type: 'separator' },
        { label: labels.reportABug, click: () => shell.openExternal(GITHUB_BUG_REPORT_URL) },
        { label: labels.requestAFeature, click: () => shell.openExternal(GITHUB_FEATURE_REQUEST_URL) },
        { type: 'separator' },
        { label: labels.help, click: () => shell.openExternal(COMMUNITY_URL) },
      ],
    },
  ]);
};

const buildAutoHiddenMenu = () => {
  const dispatchAction = (action) => dispatchMenuAction(action);
  const labels = getMenuLabels(menuLocale);

  return Menu.buildFromTemplate([
    {
      label: 'Yuri',
      submenu: [
        { label: labels.aboutYuri, click: () => dispatchAction('about') },
        {
          label: labels.checkForUpdates,
          click: () => dispatchCheckForUpdates(),
        },
        { type: 'separator' },
        { label: labels.settings, accelerator: 'Ctrl+,', click: () => dispatchAction('settings') },
        { label: labels.switchInstance, click: () => dispatchAction('switch-instance') },
        { label: labels.reloadWebview, click: () => reloadMenuTargetWindow() },
        { label: labels.restart, click: () => relaunchFromMenu() },
        { label: labels.commandPalette, accelerator: 'Ctrl+P', click: () => dispatchAction('command-palette') },
        { type: 'separator' },
        { role: 'quit', label: labels.quit },
      ],
    },
    {
      label: labels.file,
      submenu: [
        { label: labels.newWindow, accelerator: 'Ctrl+Shift+N', click: () => void handleInvoke(getMenuTargetWindow(), 'desktop_new_window') },
        { type: 'separator' },
        { label: labels.newSession, accelerator: 'Ctrl+N', click: () => dispatchAction('new-session') },
        { type: 'separator' },
        { label: labels.addProject, click: () => dispatchAction('change-workspace') },
        { type: 'separator' },
        { role: 'quit', label: labels.quit },
      ],
    },
    {
      label: labels.edit,
      submenu: [
        { role: 'undo', label: labels.undo },
        { role: 'redo', label: labels.redo },
        { type: 'separator' },
        { role: 'cut', label: labels.cut },
        { label: labels.copy, accelerator: 'Ctrl+C', click: () => copyFromMenuTarget() },
        { role: 'paste', label: labels.paste },
        { role: 'selectAll', label: labels.selectAll },
      ],
    },
    {
      label: labels.view,
      submenu: [
        { role: 'reload', label: labels.reload },
        { role: 'forceReload', label: labels.forceReload },
        { label: labels.toggleDeveloperTools, accelerator: 'Ctrl+Alt+I', click: () => openDevToolsForMenuTarget() },
        { type: 'separator' },
        // registerAccelerator:false → menu shows the hint; renderer owns the
        // (customizable) binding so toggle actions are not fired twice.
        { label: labels.toggleReviewPanel, accelerator: 'Ctrl+Alt+B', registerAccelerator: false, click: () => dispatchAction('toggle-right-sidebar') },
        { label: labels.openGitSidebar, accelerator: 'Ctrl+Shift+G', registerAccelerator: false, click: () => dispatchAction('open-right-sidebar-git') },
        { label: labels.openFilesSidebar, accelerator: 'Ctrl+Shift+F', registerAccelerator: false, click: () => dispatchAction('open-right-sidebar-files') },
        { type: 'separator' },
        { label: labels.toggleBottomPanel, accelerator: 'Ctrl+J', registerAccelerator: false, click: () => dispatchAction('toggle-terminal') },
        { label: labels.toggleTerminal, accelerator: 'Ctrl+`', registerAccelerator: false, click: () => dispatchAction('toggle-terminal') },
        { label: labels.toggleTerminalExpanded, accelerator: 'Ctrl+Shift+J', registerAccelerator: false, click: () => dispatchAction('toggle-terminal-expanded') },
        { type: 'separator' },
        { label: labels.lightTheme, click: () => dispatchAction('theme-light') },
        { label: labels.darkTheme, click: () => dispatchAction('theme-dark') },
        { label: labels.systemTheme, click: () => dispatchAction('theme-system') },
        { type: 'separator' },
        { label: labels.toggleSessionSidebar, accelerator: 'Ctrl+B', registerAccelerator: false, click: () => dispatchAction('toggle-sidebar') },
        { label: labels.toggleMemoryDebug, accelerator: 'Ctrl+Shift+D', click: () => dispatchAction('toggle-memory-debug') },
        { type: 'separator' },
        // Chromium/webview zoom — renderer owns the (customizable) binding.
        { label: labels.zoomIn, accelerator: 'Ctrl+=', registerAccelerator: false, click: () => dispatchAction('zoom-in') },
        { label: labels.zoomOut, accelerator: 'Ctrl+-', registerAccelerator: false, click: () => dispatchAction('zoom-out') },
        { label: labels.actualSize, accelerator: 'Ctrl+0', registerAccelerator: false, click: () => dispatchAction('zoom-reset') },
        { type: 'separator' },
        { role: 'togglefullscreen', label: labels.toggleFullscreen },
      ],
    },
    {
      label: labels.go,
      submenu: [
        { label: labels.back, accelerator: 'Ctrl+[', click: () => dispatchAction('go-back') },
        { label: labels.forward, accelerator: 'Ctrl+]', click: () => dispatchAction('go-forward') },
        { type: 'separator' },
        { label: labels.previousSession, accelerator: 'Ctrl+Shift+[', registerAccelerator: false, click: () => dispatchAction('previous-session') },
        { label: labels.nextSession, accelerator: 'Ctrl+Shift+]', registerAccelerator: false, click: () => dispatchAction('next-session') },
        { type: 'separator' },
        { label: labels.previousProject, accelerator: 'Ctrl+Alt+Up', click: () => dispatchAction('previous-project') },
        { label: labels.nextProject, accelerator: 'Ctrl+Alt+Down', click: () => dispatchAction('next-project') },
      ],
    },
    {
      label: labels.window,
      submenu: [
        { role: 'minimize', label: labels.minimize },
        { role: 'togglefullscreen', label: labels.toggleFullscreen },
        { type: 'separator' },
        // registerAccelerator:false → renderer owns Ctrl+W (close tab, then window).
        { label: labels.close, accelerator: 'Ctrl+W', registerAccelerator: false, click: () => dispatchAction('close-tab-or-window') },
      ],
    },
    {
      label: labels.help,
      submenu: [
        { label: labels.keyboardShortcuts, accelerator: 'Ctrl+.', click: () => dispatchAction('help-dialog') },
        { label: labels.showDiagnostics, accelerator: 'Ctrl+Shift+L', click: () => dispatchAction('download-logs') },
        { type: 'separator' },
        { label: labels.clearCache, click: () => void handleInvoke(null, 'desktop_clear_cache') },
        { type: 'separator' },
        { label: labels.reportABug, click: () => shell.openExternal(GITHUB_BUG_REPORT_URL) },
        { label: labels.requestAFeature, click: () => shell.openExternal(GITHUB_FEATURE_REQUEST_URL) },
        { type: 'separator' },
        { label: labels.help, click: () => shell.openExternal(COMMUNITY_URL) },
      ],
    },
  ]);
};

// macOS Dock right-click: quick actions above the system window list / Options.
// Keep this short — Dock menus are glanceable, not a second application menu.
// Always reveal a main surface first: Dock clicks often arrive with no focused window.
const setupDockMenu = () => {
  if (process.platform !== 'darwin' || !app.dock) return;

  const labels = getMenuLabels(menuLocale);
  const withMainWindow = async (run) => {
    const target = await revealMainWindow();
    if (!target || target.isDestroyed()) return;
    await run(target);
  };

  app.dock.setMenu(Menu.buildFromTemplate([
    { label: labels.newWindow, click: () => void handleInvoke(getMenuTargetWindow(), 'desktop_new_window') },
    { type: 'separator' },
    {
      label: labels.newSession,
      click: () => {
        void withMainWindow((target) => {
          emitToWindow(target, 'yuri:open-draft-session', { directory: '', projectId: '' });
        });
      },
    },
    {
      label: labels.newMiniChat,
      click: () => {
        void withMainWindow((target) => {
          dispatchOpenMiniChat(target);
        });
      },
    },
  ]));
};

contextMenu({
  showInspectElement: isDev,
  showSaveImageAs: true,
  showCopyImage: true,
  showCopyLink: true,
});

const loadUrlInsideWebContents = (contents, rawUrl) => {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    if (contents.isDestroyed()) return false;
    void contents.loadURL(url.toString()).catch((error) => {
      log.warn('[webview] failed to load popup URL in place:', error);
    });
    return true;
  } catch {
    return false;
  }
};

app.on('web-contents-created', (_event, contents) => {
  if (process.platform === 'darwin') {
    let shortcutOwner = contents;
    contents.on('before-input-event', (event, input) => {
      const owner = contents.getOwnerBrowserWindow();
      if (!owner || owner.isDestroyed()) return;
      shortcutOwner = owner.webContents;
      quitShortcut.handleInput(event, input, shortcutOwner);
    });
    contents.on('blur', () => quitShortcut.cancel(shortcutOwner));
    contents.on('destroyed', () => quitShortcut.cancel(shortcutOwner));
    contents.on('did-start-navigation', (_event, _url, _inPlace, isMainFrame) => {
      if (isMainFrame) quitShortcut.cancel(shortcutOwner);
    });
  }
  if (contents.getType() !== 'webview') return;

  contents.setWindowOpenHandler(({ url }) => {
    loadUrlInsideWebContents(contents, url);
    return { action: 'deny' };
  });
});

// All desktop_* IPC and dialog:open run with full Electron main privileges
// (fs access, shell.openPath, spawn, app.relaunch, …). The preload shim is
// injected into every webContents in the window, including remote hosts the
// user switches to via DesktopHostSwitcher. Without a gate, a malicious
// remote page could read arbitrary local files, open arbitrary apps, etc.
//
// Strategy: commands fall into two buckets by capability, not by origin.
// Window/host-switcher operations (probe a URL, open a new window, set
// title, read the hosts list) are safe for any renderer. Filesystem,
// shell.openPath, installed-app scans, app relaunch, and file dialogs
// are gated to local senders — even the user's own remote UI shouldn't
// need them, and a compromised remote can't use them either.
const isLocalUiSender = (webContents) => {
  try {
    const raw = typeof webContents?.getURL === 'function' ? webContents.getURL() : '';
    if (!raw) return false;
    const url = new URL(raw);
    if (url.protocol === `${UI_PROTOCOL}:` && url.hostname === 'app') return true;
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    if (state.localOrigin) {
      try {
        const allowed = new URL(state.localOrigin);
        if (allowed.origin === url.origin) return true;
      } catch {
      }
    }
    if (state.localUiOrigin) {
      try {
        const allowed = new URL(state.localUiOrigin);
        if (allowed.origin === url.origin) return true;
      } catch {
      }
    }
    if (state.sidecarUrl) {
      try {
        const allowed = new URL(state.sidecarUrl);
        if (allowed.origin === url.origin) return true;
      } catch {
      }
    }
    return false;
  } catch {
    return false;
  }
};

const isLocalSender = (contents) => isLocalUiSender(contents) && !guiPluginHost.isWindowOnly(contents);
const isGuiPluginWindow = (event) => Boolean(event.senderFrame && event.senderFrame === event.sender.mainFrame
  && BrowserWindow.fromWebContents(event.sender)
  && isGuiPluginUiUrl(event.sender.getURL(), [state.localOrigin, state.localUiOrigin, state.sidecarUrl]));

const setupTourWindowHost = createSetupTourWindowHost({
  BrowserWindow,
  shell,
  authorize: (event) => process.platform === 'darwin' && isGuiPluginWindow(event) && isLocalSender(event.sender),
  fromOwner: (owner) => {
    const base = state.localUiOrigin || state.localOrigin || state.sidecarUrl;
    const url = shouldUsePackagedUi() ? buildPackagedUiUrl('/index.html') : new URL('/index.html', base).href;
    return {
      url,
      title: app.getName(),
      backgroundColor: '#050508',
      preload: isDev ? path.join(__dirname, 'preload.mjs') : path.join(app.getAppPath(), 'preload.mjs'),
      runtime: owner
        ? { ...getWindowRuntimeConfig(owner), relayHostId: owner.__yuriRuntimeConfig?.relayHostId }
        : { apiBaseUrl: state.sidecarUrl, clientToken: readDesktopLocalClientToken(), requestHeaders: {} },
      bootOutcome: owner?.__yuriBootOutcome ?? state.bootOutcome,
      additionalArguments: [
        '--yuri-setup-tour=1',
        '--yuri-mac-vibrancy=0',
        `--yuri-packaged=${app.isPackaged ? '1' : '0'}`,
        `--yuri-application-id=${APP_USER_MODEL_ID}`,
      ],
    };
  },
});
ipcMain.handle('yuri:setup-tour', (event, action, input) => {
  if (action === 'take-startup-handoff') {
    if (!state.mainWindow || state.mainWindow.__yuriHostId !== LOCAL_HOST_ID || event.sender !== state.mainWindow.webContents
      || !isGuiPluginWindow(event) || !isLocalSender(event.sender)) return null;
    const handoff = startupSetupHandoff;
    startupSetupHandoff = null;
    return handoff;
  }
  return setupTourWindowHost.dispatch(event, action, input);
});

const completeStartupSetup = async (handoff) => {
  if (handoff.kind === 'remote') {
    const url = normalizeHostUrl(handoff.url);
    if (!url) throw new Error('Select a remote Host first');
    const redeemUrl = handoff.redeemUrl ? new URL(handoff.redeemUrl) : null;
    if (redeemUrl && (!sameOrigin(redeemUrl.href, url)
      || redeemUrl.pathname.replace(/\/+$/, '') !== '/connect' || !redeemUrl.searchParams.has('t'))) {
      throw new Error('Invalid Host connection link');
    }
    const probe = await probeHostWithTimeout(url, 8_000);
    if (!['ok', 'update-recommended', 'auth'].includes(probe.status)) throw new Error('The remote Host is not available');
    const hostId = `host-${globalThis.crypto.randomUUID()}`;
    await mutateSettingsRoot((root) => {
      const hosts = Array.isArray(root.desktopHosts) ? root.desktopHosts : [];
      root.desktopHosts = [...hosts, { id: hostId, label: handoff.label || url, url, apiUrl: url }];
      root.desktopDefaultHostId = hostId;
      root.desktopInitialHostChoiceCompleted = true;
    });
    return { kind: 'remote', hostId, redeemUrl: redeemUrl?.href };
  }

  const health = await requestJsonWithTimeout(new URL('/health', state.sidecarUrl).href);
  if (!health.ok || health.data?.openCodeRunning !== true) throw new Error('OpenCode is not ready');
  await mutateSettingsRoot((root) => {
    root.desktopDefaultHostId = LOCAL_HOST_ID;
    root.desktopInitialHostChoiceCompleted = true;
  });
  return handoff;
};

const guiPluginHost = createGuiPluginMainHost({
  getClient: () => {
    if (!state.serverHandle?.getGuiPluginClient) throw Object.assign(new Error('Local GUI plugin service unavailable'), { code: 'GUI_PLUGIN_UNAVAILABLE' });
    return state.serverHandle.getGuiPluginClient();
  },
  windows: BrowserWindow,
  app,
  dockIcons: process.platform === 'darwin' && !isPreviewDesktop ? createPluginDockIcons({
    decode: (source) => nativeImage.createFromDataURL(source),
    apply: (image) => {
      if (image) app.dock.setIcon(image);
      pluginDockIcon = image;
      if (!image) { currentDockIconPath = undefined; syncMacDockIcon(); }
    },
  }) : undefined,
  authorizeWindow: isGuiPluginWindow,
  authorize: (event) => {
    if (!isGuiPluginWindow(event) || !isLocalSender(event.sender)) return false;
    const win = BrowserWindow.fromWebContents(event.sender);
    return Boolean(win && !win.__yuriRuntimeConfig?.relayHostId
      && sameOrigin(win.__yuriRuntimeConfig?.apiBaseUrl || state.localOrigin, state.sidecarUrl));
  },
  send: (contents, payload) => contents.send('yuri:gui-plugin:event', payload),
  report: (message, level = 'warn') => log[level](`[gui-plugin] ${message}`),
});
ipcMain.handle('yuri:gui-plugin', (event, action, input) => guiPluginHost.dispatch(event, action, input));

const sessionLinkProbe = createSessionLinkProbe({ ipcMain });

const menuShortcuts = createMenuShortcuts({
  BrowserWindow, Menu,
  authorize: (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const savedHost = win?.__yuriHostId && readDesktopHostsConfig().hosts.some(host => host.id === win.__yuriHostId);
    return isMenuShortcutSender(event, BrowserWindow, [
      state.localOrigin, state.localUiOrigin, state.sidecarUrl,
      ...(savedHost ? [win.__yuriRuntimeConfig?.apiBaseUrl] : []),
    ]);
  },
});
app.on('web-contents-created', (_event, contents) => {
  if (contents.getType() === 'window') menuShortcuts.track(contents);
});
ipcMain.handle('yuri:menu-shortcuts:claim', (event, combos) => menuShortcuts.claim(event, combos));
ipcMain.handle('yuri:menu-shortcuts:fallback', (event, combo) => menuShortcuts.fallback(event, combo));

const viewExportHost = createViewExportHost({
  BrowserWindow, session, dialog,
  authorize: (event) => isViewExportSender(event, BrowserWindow, [state.localOrigin, state.localUiOrigin, state.sidecarUrl]),
  send: (contents, payload) => contents.send('yuri:view-export:event', payload),
});
ipcMain.handle('yuri:view-export', (event, method, input) => viewExportHost.dispatch(event, method, input));

ipcMain.on('yuri:window-runtime', (event) => {
  let snapshot = null;
  try {
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || guiPluginHost.isWindowOnly(event.sender)) return;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    const runtime = getWindowRuntimeConfig(win);
    if (!isGuiPluginWindow(event)) {
      if (win.__yuriRuntimeConfig && isGuiPluginUiUrl(event.sender.getURL(), [runtime.apiBaseUrl])) {
        snapshot = { apiBaseUrl: runtime.apiBaseUrl, bootOutcome: win.__yuriBootOutcome ?? null };
      }
      return;
    }
    snapshot = {
      ...runtime,
      relayHostId: win.__yuriRuntimeConfig?.relayHostId || '',
      localOrigin: state.localOrigin || state.sidecarUrl || '',
      localUiOrigin: state.localUiOrigin || '',
      bootOutcome: win.__yuriBootOutcome ?? state.bootOutcome ?? null,
    };
  } finally {
    event.returnValue = snapshot;
  }
});

ipcMain.handle('yuri:github-star', (event, action) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win?.__yuriLabel?.startsWith('main') || win.__yuriMiniChat === true
    || !isGuiPluginWindow(event) || !isLocalSender(event.sender)
    || !state.sidecarUrl || desktopWindowHostId(win) !== LOCAL_HOST_ID
    || win.__yuriRuntimeConfig?.relayHostId
    || (win.__yuriRuntimeConfig?.apiBaseUrl && !isLocalRuntimeUrl(win.__yuriRuntimeConfig.apiBaseUrl))) {
    throw new Error('GitHub Star requires the local desktop application frame');
  }
  if (action === 'check') return checkGitHubStar();
  if ((action === 'star' || action === 'open') && win.isFocused()) {
    return starGitHubRepository(action === 'star', (url) => shell.openExternal(url));
  }
  throw new Error('GitHub Star requires an action in the focused desktop window');
});

ipcMain.handle('yuri:invoke', async (event, command, args) => {
  if (['desktop_host_prepare', 'desktop_new_window', 'desktop_new_window_for_host', 'desktop_new_window_at_url'].includes(command)
    && (!event.senderFrame || event.senderFrame !== event.sender.mainFrame
      || (isLocalUiSender(event.sender) && !isGuiPluginWindow(event)))) {
    throw new Error('Host switching requires the main desktop application frame');
  }
  if ((command === 'desktop_open_local_host_settings' || command === 'desktop_switch_to_local')
    && (!event.senderFrame || event.senderFrame !== event.sender.mainFrame)) {
    throw new Error('Local window navigation requires the main desktop frame');
  }
  if (command === 'desktop_window_runtime_set' && (!event.senderFrame || event.senderFrame !== event.sender.mainFrame)) {
    throw new Error('Window runtime updates require the main desktop frame');
  }
  if (typeof command === 'string' && command.startsWith('desktop_remote_desktop_')
    && (!event.senderFrame || event.senderFrame !== event.sender.mainFrame)) {
    throw new Error('Remote desktop setup requires the main desktop frame');
  }
  const windowRuntimeUpdate = command === 'desktop_window_runtime_set' && isGuiPluginWindow(event);
  if (!windowRuntimeUpdate && !isLocalSender(event.sender) && !isRemoteIpcCommandAllowed(command, args)) {
    log.warn(`[ipc] rejected ${command} from non-local origin: ${event.sender?.getURL?.() || '(unknown)'}`);
    throw new Error('IPC not available for this origin');
  }
  const browserWindow = BrowserWindow.fromWebContents(event.sender);
  return handleInvoke(browserWindow, command, args);
});

ipcMain.handle('yuri:dialog:open', async (event, options) => {
  // Native file dialogs expose absolute local paths; never grant to remote.
  if (!isLocalSender(event.sender)) {
    log.warn(`[ipc] rejected dialog:open from non-local origin: ${event.sender?.getURL?.() || '(unknown)'}`);
    throw new Error('IPC not available for this origin');
  }
  const browserWindow = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(browserWindow || undefined, {
    title: typeof options?.title === 'string' ? options.title : undefined,
    defaultPath: typeof options?.defaultPath === 'string' && options.defaultPath.trim().length > 0
      ? options.defaultPath.trim()
      : undefined,
    filters: Array.isArray(options?.filters)
      ? options.filters
          .filter((filter) => filter && typeof filter === 'object')
          .map((filter) => ({
            name: typeof filter.name === 'string' && filter.name.trim().length > 0 ? filter.name : 'Files',
            extensions: Array.isArray(filter.extensions)
              ? filter.extensions.filter((extension) => typeof extension === 'string' && extension.trim().length > 0)
              : [],
          }))
      : undefined,
    properties: [
      options?.directory ? 'openDirectory' : 'openFile',
      options?.multiple ? 'multiSelections' : null,
      'createDirectory',
    ].filter(Boolean),
  });
  if (result.canceled) return null;
  const grantFilePath = async (filePath) => {
    if (options?.directory) return { path: filePath };
    try {
      const grant = await mintOutsideFileGrant(filePath, { scopes: ['stat', 'read', 'raw'], fsPromises: fsp, path });
      return { path: grant.path, outsideFileGrant: grant.outsideFileGrant, expiresAt: grant.expiresAt };
    } catch (error) {
      log.warn(`[ipc] failed to mint outside file grant: ${error?.message || error}`);
      return { path: filePath };
    }
  };
  if (options?.returnGrant) {
    if (options?.multiple) {
      return Promise.all(result.filePaths.map((filePath) => grantFilePath(filePath)));
    }
    return result.filePaths[0] ? grantFilePath(result.filePaths[0]) : null;
  }
  if (options?.multiple) return result.filePaths;
  return result.filePaths[0] || null;
});

ipcMain.handle('yuri:file:grant-existing', async (event, filePath) => {
  if (!isLocalSender(event.sender)) {
    log.warn(`[ipc] rejected file:grant-existing from non-local origin: ${event.sender?.getURL?.() || '(unknown)'}`);
    throw new Error('IPC not available for this origin');
  }

  const targetPath = typeof filePath === 'string' ? filePath.trim() : '';
  if (!targetPath) {
    throw new Error('Path is required');
  }

  const grant = await mintOutsideFileGrant(targetPath, { scopes: ['stat', 'read', 'raw'], fsPromises: fsp, path });
  return {
    path: grant.path,
    outsideFileGrant: grant.outsideFileGrant,
    expiresAt: grant.expiresAt,
  };
});

// Virtual asset stream bridge — local UI only. Remote renderers must never
// mint or feed asset streams (no host path / credential surface either way).
const requireLocalAssetSender = (event, label) => {
  if (!isGuiPluginWindow(event) || event.senderFrame.url !== event.sender.getURL()) {
    log.warn(`[ipc] rejected ${label} from non-local origin: ${event.sender?.getURL?.() || '(unknown)'}`);
    throw new Error('IPC not available for this origin');
  }
};

ipcMain.handle('yuri:asset:create', async (event, payload) => {
  requireLocalAssetSender(event, 'asset:create');
  return virtualAssetRegistry.create({
    mimeType: payload?.mimeType,
  });
});

const imageCacheOwners = new WeakSet();
const registerFileCacheOwner = (owner) => {
  if (imageCacheOwners.has(owner)) return;
  imageCacheOwners.add(owner);
  const release = () => { void imageDiskCache.releaseOwner(owner.id).catch(() => {}); };
  owner.once('destroyed', release);
  owner.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) release();
  });
};
ipcMain.handle('yuri:image-cache:lookup', (event, payload) => {
  requireLocalAssetSender(event, 'image-cache:lookup');
  registerFileCacheOwner(event.sender);
  return imageDiskCache.lookup(event.sender.id, payload || {});
});
ipcMain.handle('yuri:image-cache:clear', (event) => {
  requireLocalAssetSender(event, 'image-cache:clear');
  return imageDiskCache.clear();
});
ipcMain.handle('yuri:image-cache:acquire', async (event, payload) => {
  requireLocalAssetSender(event, 'image-cache:acquire');
  const owner = event.sender;
  registerFileCacheOwner(owner);
  return imageDiskCache.acquire(owner.id, payload || {});
});
ipcMain.handle('yuri:image-cache:append', (event, payload) => {
  requireLocalAssetSender(event, 'image-cache:append');
  return imageDiskCache.append(event.sender.id, payload?.leaseId, payload?.chunk);
});
ipcMain.handle('yuri:image-cache:commit', (event, payload) => {
  requireLocalAssetSender(event, 'image-cache:commit');
  return imageDiskCache.commit(event.sender.id, payload?.leaseId, payload?.mime);
});
ipcMain.handle('yuri:image-cache:release', (event, payload) => {
  requireLocalAssetSender(event, 'image-cache:release');
  return imageDiskCache.release(event.sender.id, payload?.leaseId);
});

ipcMain.handle('yuri:asset:push', async (event, payload) => {
  requireLocalAssetSender(event, 'asset:push');
  const assetId = typeof payload?.assetId === 'string' ? payload.assetId : '';
  return virtualAssetRegistry.push(assetId, payload?.chunk);
});

ipcMain.handle('yuri:asset:finish', async (event, payload) => {
  requireLocalAssetSender(event, 'asset:finish');
  const assetId = typeof payload?.assetId === 'string' ? payload.assetId : '';
  return virtualAssetRegistry.finish(assetId);
});

ipcMain.handle('yuri:asset:cancel', async (event, payload) => {
  requireLocalAssetSender(event, 'asset:cancel');
  const assetId = typeof payload?.assetId === 'string' ? payload.assetId : '';
  return virtualAssetRegistry.cancel(assetId);
});

// Preview loopback gateway — local UI only. Separate channels (not on
// COMMANDS_SAFE_FOR_REMOTE / yuri:invoke). Main is a dumb HTTP/WS pipe.
const requireLocalPreviewGatewaySender = (event, label) => {
  requireLocalAssetSender(event, label);
};

const requirePreviewGatewayOwner = (event, label) => {
  requireLocalPreviewGatewaySender(event, label);
  if (!previewGatewayOwner || previewGatewayOwner !== event.sender) {
    throw new Error('preview gateway owner mismatch');
  }
};

ipcMain.handle('yuri:preview-gateway:ensure', async (event) => {
  requireLocalPreviewGatewaySender(event, 'preview-gateway:ensure');
  const gateway = getOrCreatePreviewLoopbackGateway();
  bindPreviewGatewayOwner(event.sender);
  const started = await gateway.start();
  gateway.markOwnerPresent();
  return { origin: started.origin };
});

registerBrowserRelayNetwork({ app, ipcMain, session, authorize: requireLocalAssetSender });

ipcMain.handle('yuri:preview-gateway:release', async (event) => {
  requireLocalPreviewGatewaySender(event, 'preview-gateway:release');
  if (previewGatewayOwner && previewGatewayOwner === event.sender) {
    clearPreviewGatewayOwner(event.sender);
  }
  return { ok: true };
});

ipcMain.handle('yuri:preview-gateway:begin', async (event, payload) => {
  requirePreviewGatewayOwner(event, 'preview-gateway:begin');
  const requestId = typeof payload?.requestId === 'string' ? payload.requestId : '';
  return getOrCreatePreviewLoopbackGateway().begin(requestId, {
    status: payload?.status,
    headers: payload?.headers,
  });
});

ipcMain.handle('yuri:preview-gateway:push', async (event, payload) => {
  requirePreviewGatewayOwner(event, 'preview-gateway:push');
  const requestId = typeof payload?.requestId === 'string' ? payload.requestId : '';
  return getOrCreatePreviewLoopbackGateway().push(requestId, payload?.chunk);
});

ipcMain.handle('yuri:preview-gateway:end', async (event, payload) => {
  requirePreviewGatewayOwner(event, 'preview-gateway:end');
  const requestId = typeof payload?.requestId === 'string' ? payload.requestId : '';
  return getOrCreatePreviewLoopbackGateway().end(requestId);
});

ipcMain.handle('yuri:preview-gateway:abort', async (event, payload) => {
  requirePreviewGatewayOwner(event, 'preview-gateway:abort');
  const requestId = typeof payload?.requestId === 'string' ? payload.requestId : '';
  return getOrCreatePreviewLoopbackGateway().abort(requestId);
});

ipcMain.handle('yuri:preview-gateway:ws-opened', async (event, payload) => {
  requirePreviewGatewayOwner(event, 'preview-gateway:ws-opened');
  const requestId = typeof payload?.requestId === 'string' ? payload.requestId : '';
  return getOrCreatePreviewLoopbackGateway().wsOpened(requestId, {
    protocol: typeof payload?.protocol === 'string' ? payload.protocol : undefined,
  });
});

ipcMain.handle('yuri:preview-gateway:ws-send', async (event, payload) => {
  requirePreviewGatewayOwner(event, 'preview-gateway:ws-send');
  const requestId = typeof payload?.requestId === 'string' ? payload.requestId : '';
  return getOrCreatePreviewLoopbackGateway().wsSend(
    requestId,
    payload?.data,
    payload?.binary === true,
  );
});

ipcMain.handle('yuri:preview-gateway:ws-close', async (event, payload) => {
  requirePreviewGatewayOwner(event, 'preview-gateway:ws-close');
  const requestId = typeof payload?.requestId === 'string' ? payload.requestId : '';
  return getOrCreatePreviewLoopbackGateway().wsClose(requestId, {
    code: payload?.code,
    reason: payload?.reason,
  });
});

// --- Native tray / menu bar ---------------------------------------------------
// Tray lives on macOS and Windows; the renderer streams a compact state snapshot via
// the `desktop_tray_update` IPC command (see the command switch). Tray clicks
// flow back through dispatchTrayAction → renderer (focus/respond) or native
// handlers (show window / quit).

// Icon assets: a calm outline (idle), a statically filled cube (a finished
// session left unread), and an eased sequence the busy state breathes through.
const TRAY_BREATH_FRAME_COUNT = 16;
// Track the most recently focused window (main or mini-chat) so tray actions
// can target the surface the user was last using, even when the tray menu is
// open and nothing is focused right now.
app.on('browser-window-focus', (_event, browserWindow) => {
  if (browserWindow && !browserWindow.isDestroyed()) {
    state.lastFocusedWindowId = browserWindow.id;
  }
});

// The window the user is "on" for tray routing: the focused one, else the last
// focused that is still alive.
const resolveTraySurface = () => {
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && !focused.isDestroyed()) return focused;
  if (state.lastFocusedWindowId != null) {
    const remembered = BrowserWindow.fromId(state.lastFocusedWindowId);
    if (remembered && !remembered.isDestroyed()) return remembered;
  }
  return null;
};

const trayIconAssets = () => {
  const dir = path.join(resourceRoot(), 'icons', 'tray');
  const statusDir = path.join(dir, 'status');
  if (process.platform === 'win32') {
    const iconPath = getWindowIconPath() || path.join(resourceRoot(), 'icons', 'icon.ico');
    return {
      idleIconPath: iconPath,
      unseenIconPath: iconPath,
      breathIconPaths: [iconPath],
      statusIconPaths: {
        busy: path.join(statusDir, 'busy.png'),
        retry: path.join(statusDir, 'retry.png'),
        error: path.join(statusDir, 'error.png'),
        unseen: path.join(statusDir, 'unseen.png'),
        blank: path.join(statusDir, 'blank.png'),
      },
    };
  }
  return {
    idleIconPath: path.join(dir, 'trayTemplate-idle.png'),
    unseenIconPath: path.join(dir, 'trayTemplate-unseen.png'),
    breathIconPaths: Array.from({ length: TRAY_BREATH_FRAME_COUNT }, (_, i) =>
      path.join(dir, `trayTemplate-breath-${String(i).padStart(2, '0')}.png`)),
    // Per-session status icons shown in the menu rows (left, vertically centred
    // across the title + sublabel). 'blank' reserves the gutter for idle rows.
    statusIconPaths: {
      busy: path.join(statusDir, 'busy.png'),
      retry: path.join(statusDir, 'retry.png'),
      error: path.join(statusDir, 'error.png'),
      unseen: path.join(statusDir, 'unseen.png'),
      blank: path.join(statusDir, 'blank.png'),
    },
  };
};

const setupTray = () => {
  if (!['darwin', 'win32'].includes(process.platform) || state.trayController) return;
  const assets = trayIconAssets();
  if (!fs.existsSync(assets.idleIconPath)) {
    log.warn('[electron] tray icon missing, skipping tray setup', { iconPath: assets.idleIconPath });
    return;
  }
  try {
    state.trayController = createTrayController({
      ...assets,
      labels: getMenuLabels(menuLocale),
      onAction: (action) => { void dispatchTrayAction(action); },
    });
    // Seed an empty snapshot so the icon appears immediately; the renderer
    // pushes the real state once the sync stores are mounted.
    state.trayController.update({ sessions: [], approvals: [] });
  } catch (error) {
    log.warn('[electron] failed to set up tray', error);
    state.trayController = null;
  }
};

// Bring the existing main window forward WITHOUT re-navigating it. Only when
// no live window exists (truly closed) do we recreate one — recreation reloads,
// but showing an existing window must not. This mirrors desktop_focus_main_window
// and the notification "open session" path; calling openMainWindow on a live
// window navigates it (full reload), which is the bug we're avoiding here.
const revealMainWindow = async () => {
  let target = state.mainWindow;
  if (!target || target.isDestroyed()) {
    target = await openMainWindow().catch(() => null) || state.mainWindow;
  }
  if (target && !target.isDestroyed()) {
    if (target.isMinimized()) target.restore();
    target.show();
    target.focus();
  }
  return target;
};

// Open a session in the main window, creating one first if none is alive. A
// freshly created window can't receive an immediate emit (its renderer hasn't
// mounted its listeners yet), so we queue the session as a pending deep-link —
// the did-finish-load handler flushes it once the window is ready.
const focusMainWindowWithSession = async (sessionId, directory) => {
  if (state.mainWindow && !state.mainWindow.isDestroyed()) {
    if (state.mainWindow.isMinimized()) state.mainWindow.restore();
    state.mainWindow.show();
    state.mainWindow.focus();
    if (sessionId) {
      emitToWindow(state.mainWindow, 'yuri:open-session', { sessionId, directory: directory || '' });
    }
    return;
  }
  if (sessionId) pendingDeepLinks.push({ type: 'session', value: sessionId });
  await openMainWindow();
};

const dispatchTrayAction = async (action) => {
  if (!action || typeof action !== 'object') return;

  if (action.type === 'quit') {
    app.quit();
    return;
  }

  // Responding to a permission doesn't need to steal focus — just deliver it.
  if (action.type === 'respond-permission') {
    const target = (state.mainWindow && !state.mainWindow.isDestroyed())
      ? state.mainWindow
      : await revealMainWindow();
    emitToWindow(target, 'yuri:tray-action', action);
    return;
  }

  // Mini chat opens its own small window; we only need a renderer with context,
  // not to surface the main window.
  if (action.type === 'new-mini-chat') {
    let target = getMenuTargetWindow();
    if (!target) target = await revealMainWindow();
    dispatchOpenMiniChat(target);
    return;
  }

  // Open a session on the surface the user was last on: if that's a mini-chat,
  // switch THAT window to the session in place (no new window); otherwise use
  // the main window.
  if (action.type === 'focus-session') {
    const surface = resolveTraySurface();
    if (surface && surface.__yuriMiniChat === true && action.sessionId) {
      if (surface.isMinimized()) surface.restore();
      surface.show();
      surface.focus();
      emitToWindow(surface, 'yuri:open-session', {
        sessionId: action.sessionId,
        directory: action.directory || '',
      });
      return;
    }
    await focusMainWindowWithSession(action.sessionId, action.directory || '');
    return;
  }

  const target = await revealMainWindow();
  if (!target || target.isDestroyed()) return;

  if (action.type === 'new-session') {
    emitToWindow(target, 'yuri:open-draft-session', { directory: '', projectId: '' });
  }
  // show-main-window: revealing the window above is the whole action.
};

app.on('window-all-closed', () => {
  if (desktopMigrationInProgress) return;
  if (process.platform === 'darwin' && !state.quitRequested) {
    return;
  }

  if (process.platform !== 'darwin') {
    if (state.installingUpdate) {
      app.quit();
    } else {
      void performConfirmedQuit();
    }
  }
});

app.on('before-quit', (event) => {
  state.quitRequested = true;

  if (state.installingUpdate) {
    if (!state.backgroundShutdownComplete) {
      event.preventDefault();
      void shutdownBackgroundServices();
    }
    return;
  }

  const quitInterception = resolveQuitInterception({
    platform: process.platform,
    quitConfirmed: state.quitConfirmed,
    quitConfirmationPending: state.quitConfirmationPending,
  });
  if (quitInterception !== 'continue') {
    event.preventDefault();
    if (quitInterception === 'confirm') {
      void performConfirmedQuit();
    } else {
      void requestQuitWithConfirmation();
    }
    return;
  }

  if (!state.backgroundShutdownComplete) {
    event.preventDefault();
    void performConfirmedQuit();
  }
});

app.on('second-instance', (_event, argv) => {
  const urls = Array.isArray(argv)
    ? argv.filter(isAppDeepLink)
    : [];
  if (urls.length > 0) handleDeepLinks(urls);
  if (urls.some((url) => isLocalWorkspaceDeepLink(parseDeepLink(url)))) return;
  if (!initialStartupComplete) return;
  if (BrowserWindow.getAllWindows().length > 0) {
    focusForegroundWindow();
  } else {
    void openMainWindow();
  }
});

app.on('open-url', (event, url) => {
  event.preventDefault();
  handleDeepLinks([url]);
  if (isLocalWorkspaceDeepLink(parseDeepLink(url))) return;
  if (!initialStartupComplete) return;
  if (BrowserWindow.getAllWindows().length === 0) {
    void openMainWindow();
  } else {
    // Bring the app forward when an external opener (e.g. Raycast
    // `open "yuri://new-session?directory=…"`) hands us a deep link.
    focusForegroundWindow();
  }
});

app.on('activate', async () => {
  const windows = BrowserWindow.getAllWindows().filter((window) => !window.isDestroyed());
  // Only spawn a main window when there is genuinely nothing to come back to.
  if (windows.length === 0) {
    await openMainWindow();
    return;
  }

  // Otherwise bring back the surface the user was last on — restoring it if
  // minimized — instead of surfacing a hidden window or creating a new one.
  // This covers e.g. "only a minimized mini-chat remains": it should un-minimize
  // rather than open the main window.
  const remembered = resolveTraySurface();
  const targetWindow = (remembered && !remembered.isDestroyed())
    ? remembered
    : (windows.find((window) => window.isVisible() && !window.isMinimized()) || windows[0]);
  if (targetWindow.isMinimized()) targetWindow.restore();
  targetWindow.show();
  targetWindow.focus();
});

app.whenReady().then(async () => {
  try {
    desktopMigrationInProgress = true;
    await migrateDesktopOrigin(desktopMigration, { BrowserWindow, session });
  } catch (error) {
    dialog.showErrorBox('Yuri — data import failed', `${error.message}\nPrevious data is preserved. Close the previous application and restart Yuri to retry.`);
    throw error;
  } finally {
    desktopMigrationInProgress = false;
  }
  const loginItemSettings = readLoginItemSettings();
  const isBackgroundStart = shouldStartInBackground(loginItemSettings);
  log.info('[electron] app starting', {
    version: APP_VERSION,
    packaged: app.isPackaged,
    platform: process.platform,
    arch: process.arch,
    argv: process.argv,
    isBackgroundStart,
    loginItemSettings,
  });
  nativeTheme.themeSource = readThemeSource();
  syncMacDockIcon();
  nativeTheme.on('updated', syncMacDockIcon);
  if (app.isPackaged && !isPreviewDesktop) {
    electronUpdater.autoUpdater.logger = log;
    desktopInstaller = new DesktopInstaller(electronUpdater.autoUpdater, {
      onProgress: (progress) => {
        desktopUpdateProgress = { downloaded: progress.transferred, total: progress.total };
        if (desktopLocalUpdateOperation) desktopLocalUpdateOperation.progress = progress.percent;
        state.serverHandle?.hostUpdates?.progress(progress.percent);
        setTaskbarProgress(progress.percent / 100);
        emitToAllWindows('yuri:update-progress', mapUpdaterProgressEvent({ event: 'Progress', data: { downloaded: progress.transferred, total: progress.total } }));
      },
      onError: (error) => log.error('[electron] installer update failed', error),
    });
    desktopOta = new DesktopOta({
      directory: path.join(app.getPath('userData'), 'ota'),
      builtinDirectory: path.join(resourceRoot(), 'web-dist'),
      nativeVersion: APP_VERSION,
      requireBackend: true,
      onProgress: (progress) => {
        desktopUpdateProgress = { downloaded: progress.downloaded, total: progress.total };
        if (desktopLocalUpdateOperation) desktopLocalUpdateOperation.progress = progress.downloaded / progress.total * 100;
        state.serverHandle?.hostUpdates?.progress(progress.downloaded / progress.total * 100);
        setTaskbarProgress(progress.downloaded / progress.total);
        emitToAllWindows('yuri:update-progress', mapUpdaterProgressEvent({ event: 'Progress', data: progress }));
      },
    });
    await desktopOta.initialize({ activateQueued: !isBackgroundStart });
  }
  registerPackagedUiProtocol();
  registerVirtualAssetProtocol();

  rebuildApplicationMenus();
  setupDockMenu();
  setupTray();

  if ((process.platform === 'darwin' || process.platform === 'win32') && app.isPackaged) {
    const openAtLogin = loginItemSettings?.openAtLogin === true;
    app.setLoginItemSettings({
      openAtLogin,
      ...(process.platform === 'darwin' ? { openAsHidden: openAtLogin, args: openAtLogin ? [BACKGROUND_START_ARG] : [] } : {}),
      ...(process.platform === 'win32' ? { ...getLoginItemOptions(), enabled: openAtLogin } : {}),
    });
  }

  if (isBackgroundStart) {
    const { localOrigin, bootOutcome, requestHeaders } = await resolveInitialUrl();
    state.localOrigin = localOrigin;
    state.bootOutcome = bootOutcome ?? null;
    state.requestHeaders = sanitizeRuntimeRequestHeaders(requestHeaders || {});
    state.initScript = buildInitScript(localOrigin, state.bootOutcome, '', '', state.requestHeaders);
    log.info('[electron] started in background without window');
    initialStartupComplete = true;
    return;
  }

  const savedWindows = process.env.YURI_SERVER_URL ? [] : readWindowStates();
  if (process.platform === 'darwin' && !process.env.YURI_SERVER_URL && savedWindows.length === 0) {
    try {
      startupSetupPending = requiresStartupSetupTour(settingsStore.readRoot({ strict: true }));
    } catch {
      log.warn('[electron] unable to read settings for the first-run guide');
    }
  }
  restoringWindowSession = true;
  const startupEntries = startupSetupPending ? [] : savedWindows.length > 0 ? savedWindows : [null];
  const startupWindows = startupEntries.map((entry, index) => createBrowserWindow({
    label: nextWindowLabel(),
    restoreGeometry: index === 0,
    savedState: entry,
    url: null,
    runtimeConfig: { hostId: entry?.hostId },
  }));
  state.mainWindow = startupWindows[0] ?? null;

  const initial = extractInitialDeepLinks();
  if (initial.length > 0) handleDeepLinks(initial);

  const initialTarget = await resolveInitialUrl({ deferWindowRestore: true });
  const { localOrigin, localUiUrl } = initialTarget;
  state.localOrigin = localOrigin;
  const local = { localUrl: state.sidecarUrl, localUiUrl, localOrigin };
  let firstRunTarget = null;
  if (startupSetupPending) {
    const handoff = await setupTourWindowHost.openStartup(completeStartupSetup);
    if (!handoff || state.quitRequested) {
      app.quit();
      return;
    }
    firstRunTarget = await resolveDesktopStartupTarget(handoff.kind === 'remote' ? handoff.hostId : LOCAL_HOST_ID, local);
    if (handoff.kind === 'remote' && handoff.redeemUrl) firstRunTarget.initialUrl = handoff.redeemUrl;
    if (handoff.kind === 'chat') startupSetupHandoff = handoff;
  }
  if (desktopOta?.state.trial) {
    desktopOtaReadyTimer = setTimeout(() => {
      if (!desktopOta.state.trial || state.quitRequested) return;
      void (async () => {
        prepareForQuit();
        await shutdownBackgroundServices();
        app.relaunch({ args: process.argv.slice(1).filter((arg) => arg !== BACKGROUND_START_ARG) });
        app.exit(0);
      })().catch((error) => log.error('[electron] OTA recovery restart failed', error));
    }, 60_000);
    desktopOtaReadyTimer.unref();
  }
  const activateFirstWindow = async () => {
    const first = startupWindows[0];
    if (first.isDestroyed() || state.quitRequested) return;
    const target = savedWindows[0]
      ? await resolveDesktopStartupTarget(savedWindows[0].hostId, { ...local, restoreSession: true })
      : initialTarget;
    if (first.isDestroyed() || state.quitRequested || state.mainWindow !== first) return;
    const mainRoute = savedWindows[0]?.route;
    const mainUrl = mainRoute ? new URL(shouldUsePackagedUi() ? buildPackagedUiUrl(mainRoute) : mainRoute, target.initialUrl).toString() : target.initialUrl;
    await activateMainWindow(mainUrl, localOrigin, target.bootOutcome, target);
  };
  if (firstRunTarget) {
    startupSetupPending = false;
    await activateMainWindow(firstRunTarget.initialUrl, localOrigin, firstRunTarget.bootOutcome, firstRunTarget);
  } else {
    await Promise.all([
      activateFirstWindow(),
      restoreAdditionalDesktopWindows(savedWindows.slice(1), local, startupWindows.slice(1)),
    ]);
  }
  restoringWindowSession = false;
  await writeWindowState(state.mainWindow);
  initialStartupComplete = true;
  schedulePendingDeepLinkFlush();

  // Notify renderer on OS wake-from-sleep so the SSE event pipeline can
  // reconnect immediately instead of waiting for the heartbeat watchdog.
  powerMonitor.on('resume', () => {
    emitToAllWindows('yuri:system-resume', { timestamp: Date.now() });
    void sshManager.recoverAfterResume().catch((error) => log.warn('[electron] SSH resume recovery failed:', error));
  });
}).catch((error) => {
  log.error('[electron] startup failed:', error);
  app.exit(1);
});
