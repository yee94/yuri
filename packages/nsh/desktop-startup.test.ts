import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, test, vi } from 'vitest';
import { dict as en } from '../ui/src/lib/i18n/messages/en';
import { dict as zhCN } from '../ui/src/lib/i18n/messages/zh-CN';
import { resolveNshBinSync } from './scripts/nsh-toolchain.mjs';

const nshRoot = path.dirname(fileURLToPath(import.meta.url));
const cli = resolveNshBinSync();

type TreeNode = {
  type: unknown;
  props: Record<string, unknown>;
  children: TreeNode[];
};

const LIGHT_PALETTE = {
  dark: false,
  background: '#FFFFFF',
  foreground: '#212121',
  mutedForeground: '#868585',
  border: 'rgba(0, 0, 0, 0.08)',
  hover: 'rgba(33, 33, 33, 0.04)',
  buttonSolid: '#F4F4F4',
  buttonSolidHover: '#E8E8E8',
};

const DARK_PALETTE = {
  dark: true,
  background: '#1A1A1A',
  foreground: '#DEDEDE',
  mutedForeground: '#8A8A8A',
  border: 'rgba(255, 255, 255, 0.075)',
  hover: 'rgba(255, 255, 255, 0.06)',
  buttonSolid: '#2E2E2E',
  buttonSolidHover: '#383838',
};

function makeSignal<T>(initial: T) {
  let value = initial;
  return Object.assign(() => value, {
    set(next: T) {
      value = next;
    },
  });
}

function loadModule<T>(file: string, imports: Record<string, unknown>): T {
  const exports = {};
  const source = readFileSync(new URL(file, import.meta.url), 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'h',
      jsxFragmentFactory: 'Fragment',
    },
  }).outputText;

  vm.runInNewContext(output, {
    exports,
    Fragment: (props: { children?: unknown }) => props.children,
    require(name: string) {
      if (!(name in imports)) throw new Error(`Unmocked dependency ${name} in ${file}`);
      return imports[name];
    },
    h: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
      type,
      props: { ...props, ...(children.length ? { children: children.length === 1 ? children[0] : children } : {}) },
    }),
    If: (props: { when: boolean; children?: unknown; else?: unknown }) =>
      props.when ? props.children : typeof props.else === 'function' ? props.else() : props.else,
    Each: (props: { of: unknown[]; children: (item: () => unknown) => unknown }) =>
      props.of.map(item => props.children(() => item)),
  });

  return exports as T;
}

function loadDesktopOnboarding(options: {
  locale?: 'en' | 'zh-CN'; dark?: boolean; os?: 'macos' | 'windows';
  native?: (name: string) => Promise<unknown>;
  onProgress?: (name: string, listener: (event: unknown) => void) => () => void;
} = {}) {
  const locale = options.locale ?? 'zh-CN';
  const palette = options.dark ? DARK_PALETTE : LIGHT_PALETTE;
  const dict = locale === 'zh-CN' ? zhCN : en;
  const component = (name: string) => (props: Record<string, unknown>) => ({ __kind: name, ...props });
  return loadModule<typeof import('./desktop-onboarding')>('./desktop-onboarding.tsx', {
    nsh: {
      cleanup: () => {},
      Clipboard: { writeText: async () => {} },
      createAnimatedValue: (initial: number) => ({ set: () => {}, keyframes: async () => {}, stop: async () => {}, value: initial }),
      effect: () => {},
      Image: component('Image'),
      lifecycle: () => 'active',
      openUrl: async () => {},
      host: { params: { openCodeInstaller: true }, on: options.onProgress ?? (() => () => {}) },
      platform: { os: options.os ?? 'macos', desktop: true },
      reduceMotion: () => !!options.native,
      signal: makeSignal,
      Text: component('Text'),
      View: component('View'),
    },
    'nsh/base': { Button: component('Button'), Input: component('Input'), Tab: component('Tab'), Tabs: component('Tabs') },
    './branding': { YuriMark: component('YuriMark') },
    './desktop-illustrations': {
      buildDesktopStartupConnectingRingUri: () => 'data:image/svg+xml,%3Csvg%3E%3C/svg%3E',
    },
    './Icon': { Icon: component('Icon') },
    './i18n': {
      effectiveLocale: () => locale,
      t: (key: keyof typeof en, params: Record<string, string | number> = {}) =>
        (dict[key] ?? en[key]).replace(/\{(\w+)\}/g, (whole, name: string) => String(params[name] ?? whole)),
    },
    './runtime': { native: options.native ?? (async () => null) },
    './state': { loadConnections: async () => {}, refresh: async () => {} },
    './desktop-ssh-core': {
      isSshPhaseBusy: (phase: string | null | undefined) =>
        phase === 'connecting' || phase === 'bootstrapping' || phase === 'tunneling' || phase === 'probing',
      sshPhaseLabel: (phase: string | null | undefined) => {
        const keyMap: Record<string, keyof typeof en> = {
          connecting: 'desktopHostSwitcher.sshPhase.connectingSsh',
          bootstrapping: 'desktopHostSwitcher.sshPhase.startingServer',
          tunneling: 'desktopHostSwitcher.sshPhase.forwardingPorts',
          probing: 'desktopHostSwitcher.sshPhase.probingRemote',
          connected: 'desktopHostSwitcher.status.connected',
          error: 'desktopHostSwitcher.sshPhase.error',
        };
        const key = (phase && keyMap[phase]) || 'assistants.channels.status.disconnected';
        return dict[key] ?? en[key];
      },
    },
    './desktop-command-palette': { DesktopConnectionSurface: component('DesktopConnectionSurface') },
    './desktop-motion': {
      DESKTOP_BTN_TRANSITION: {},
      DESKTOP_GLASS_PILL_ACTIVE_STYLE: {},
      DESKTOP_SOLID_ACTIVE_STYLE: {},
      DesktopConfirmPop: component('DesktopConfirmPop'),
      desktopConfigureDisclosureLayout: () => {},
      desktopGlassPillHoverStyle: () => ({}),
      DesktopSpinner: component('DesktopSpinner'),
      desktopSpringTransition: () => ({}),
    },
    './desktop-theme': {
      DESKTOP_GEOMETRY: { headerHeight: 48 },
      desktopButtonStyle: () => ({}),
      desktopButtonHoverStyle: () => ({}),
      desktopGlassActiveFill: () => 'rgba(255,255,255,0.1)',
      desktopGlassDividerColor: () => 'rgba(255,255,255,0.06)',
      desktopGlassInsetFill: () => 'rgba(255,255,255,0.06)',
      desktopGlassModalStyle: () => ({}),
      desktopPalette: () => palette,
    },
    './desktop-setup-tour': {
      DesktopOpenCodeReadyCelebration: component('DesktopOpenCodeReadyCelebration'),
    },
    './desktop-tour-stage': {
      DesktopTourEmblem: component('DesktopTourEmblem'),
      DesktopTourRise: component('DesktopTourRise'),
      DesktopTourStageCanvas: component('DesktopTourStageCanvas'),
      desktopTourGlassCardStyle: () => ({}),
      desktopTourWindowSurfaceStyle: () => ({}),
      desktopTourPalette: () => ({
        dark: Boolean(options.dark),
        fg: palette.foreground,
        fgMuted: palette.mutedForeground,
        cyan: '#38bdf8',
        emerald: '#34d399',
        rose: '#fb7185',
        ctaBg: palette.buttonSolid,
        ctaFg: palette.foreground,
        ctaHoverBg: palette.buttonSolidHover,
      }),
    },
  });
}

function resolveTree(node: unknown): TreeNode[] {
  if (node == null || typeof node === 'boolean') return [];
  if (Array.isArray(node)) return node.flatMap(resolveTree);
  if (typeof node === 'string' || typeof node === 'number') {
    return [{ type: 'text', props: { value: String(node) }, children: [] }];
  }
  if (typeof node !== 'object' || !('type' in node)) return [];
  const el = node as { type: unknown; props?: Record<string, unknown> };
  const props = el.props ?? {};
  if (typeof el.type === 'function') {
    const out = (el.type as (p: Record<string, unknown>) => unknown)(props);
    if (out && typeof out === 'object' && '__kind' in out) {
      const rendered = out as Record<string, unknown>;
      return [{ type: rendered.__kind, props, children: resolveTree(props.children) }];
    }
    return resolveTree(out);
  }
  return [{ type: el.type, props, children: resolveTree(props.children) }];
}

function findByTestId(nodes: TreeNode[], testID: string): TreeNode | undefined {
  for (const node of nodes) {
    if (node.props.testID === testID) return node;
    const nested = findByTestId(node.children, testID);
    if (nested) return nested;
  }
  return undefined;
}

function findNode(nodes: TreeNode[], predicate: (node: TreeNode) => boolean): TreeNode | undefined {
  for (const node of nodes) {
    if (predicate(node)) return node;
    const nested = findNode(node.children, predicate);
    if (nested) return nested;
  }
  return undefined;
}

function collectText(node: TreeNode | undefined): string {
  if (!node) return '';
  if (node.type === 'text') return String(node.props.value ?? '');
  return node.children.map(collectText).join('');
}

test.each(['macos', 'windows'] as const)('one-click installation on %s waits for readiness and allows retry', async os => {
  const native = vi.fn().mockResolvedValueOnce({ installFailure: 'extract' }).mockResolvedValueOnce({ isOpenCodeReady: true });
  const onLocalReady = vi.fn();
  const unsubscribe = vi.fn();
  let emit!: (event: unknown) => void;
  const { DesktopOnboardingChooser } = loadDesktopOnboarding({ os, native, onProgress(name, listener) {
    expect(name).toBe('desktop.localServer.installProgress');
    emit = listener;
    return unsubscribe;
  } });
  const chooser = DesktopOnboardingChooser({ mode: 'needs-opencode', onLocalReady, onRetryLocalServer: vi.fn() });
  const tree = resolveTree(chooser);
  const button = findByTestId(tree, 'desktop-onboarding-install-opencode');
  expect(collectText(button)).toBe('一键安装 OpenCode');
  expect(findByTestId(tree, 'desktop-onboarding-copy-cmd')).toBeUndefined();
  expect(native).not.toHaveBeenCalled();
  const press = button!.props.onPress as () => void;
  press();
  press();
  expect(native).toHaveBeenCalledExactlyOnceWith('desktop.localServer.installOpenCode', { requestId: 1 }, { timeout: 0 });
  const label = (id: string) => collectText(findByTestId(resolveTree(chooser), `desktop-onboarding-install-${id}`));
  expect(label('stage')).toBe('正在准备安装');
  emit({ requestId: 1, stage: 'download', received: 60_000_000, total: 120_000_000 });
  expect(label('stage')).toBe('正在下载 OpenCode');
  expect(label('detail')).toBe('60.0 / 120.0 MB · 50%');
  emit({ requestId: 1, stage: 'download', received: 70_000_000 });
  expect(label('detail')).toBe('70.0 MB');
  emit({ requestId: 1, stage: 'retry', attempt: 2 });
  emit({ requestId: 999, stage: 'health' });
  expect(label('stage')).toBe('正在重试版本检查（第 2 次）');
  await new Promise(resolve => setImmediate(resolve));
  expect(unsubscribe).toHaveBeenCalledTimes(1);
  expect(onLocalReady).not.toHaveBeenCalled();
  press();
  await vi.waitFor(() => expect(onLocalReady).toHaveBeenCalledTimes(1));
});

describe('DesktopStartupSplash (Electron-aligned startup loading)', () => {
  test('maps local, OpenCode API, remote, syncing, and remote-error startup phases to Electron status copy', () => {
    const zh = loadDesktopOnboarding({ locale: 'zh-CN' });
    expect(zh.isDesktopSplashPhase('booting')).toBe(true);
    expect(zh.isDesktopSplashPhase('starting-local')).toBe(true);
    expect(zh.isDesktopSplashPhase('starting-opencode')).toBe(true);
    expect(zh.isDesktopSplashPhase('connecting-remote')).toBe(true);
    expect(zh.isDesktopSplashPhase('syncing')).toBe(true);
    expect(zh.isDesktopSplashPhase('remote-error')).toBe(true);
    expect(zh.isDesktopSplashPhase('ready')).toBe(false);
    expect(zh.isDesktopSplashPhase('needs-opencode')).toBe(false);
    expect(zh.isDesktopSplashPhase('local-error')).toBe(false);

    expect(zh.resolveDesktopStartupStatus('booting')).toBe('正在连接…');
    expect(zh.resolveDesktopStartupStatus('starting-local')).toBe('启动服务中…');
    expect(zh.resolveDesktopStartupStatus('starting-opencode')).toBe('正在启动 OpenCode API…');
    expect(zh.resolveDesktopStartupStatus('connecting-remote')).toBe('正在连接远程实例…');
    expect(zh.resolveDesktopStartupStatus('connecting-remote', { remoteHostLabel: 'Mac Studio' })).toBe(
      '正在连接到 Mac Studio…',
    );
    expect(zh.resolveDesktopStartupStatus('syncing')).toBe('正在同步会话…');
    expect(zh.resolveDesktopStartupStatus('remote-error')).toBe('远程服务器不可达');
    expect(zh.resolveDesktopStartupStatus('remote-error', { remoteHostLabel: 'Mac Studio' })).toBe(
      '实例“Mac Studio”不可达',
    );
    expect(zh.resolveDesktopStartupStatus('ready')).toBe('');

    const enMod = loadDesktopOnboarding({ locale: 'en' });
    expect(enMod.resolveDesktopStartupStatus('booting')).toBe('Connecting…');
    expect(enMod.resolveDesktopStartupStatus('starting-opencode')).toBe('Starting OpenCode API…');
    expect(enMod.resolveDesktopStartupStatus('connecting-remote')).toBe('Connecting to remote instance…');
    expect(
      enMod.resolveDesktopStartupStatus('connecting-remote', { remoteHostLabel: 'Build Box' }),
    ).toBe('Connecting to Build Box…');
    expect(
      enMod.resolveDesktopStartupStatus('connecting-remote', { remoteHostLabel: 'Build Box', sshPhase: 'bootstrapping' }),
    ).toBe('Connecting to Build Box · Starting server…');
    expect(
      zh.resolveDesktopStartupStatus('connecting-remote', { remoteHostLabel: '开发机', sshPhase: 'connecting' }),
    ).toBe('正在连接到 开发机 · 连接 SSH 中…');
  });

  test('keeps the 120px Yuri portrait mark centered while anchoring single-line status text 24px below it', () => {
    const { DesktopStartupSplash } = loadDesktopOnboarding({ locale: 'zh-CN', dark: true });

    const tree = resolveTree(DesktopStartupSplash({ statusText: '正在连接远程实例…' }));
    const root = findByTestId(tree, 'desktop-startup-splash');
    expect(root?.props.style).toMatchObject({
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: DARK_PALETTE.background,
      position: 'relative',
    });

    const logo = findByTestId(tree, 'desktop-startup-splash-logo');
    expect(logo?.type).toBe('YuriMark');
    expect(logo?.props.pixelSize).toBe(120);

    const status = findByTestId(tree, 'desktop-startup-splash-status');
    expect(collectText(status)).toBe('正在连接远程实例…');
    expect(status?.props.style).toMatchObject({
      fontSize: 13,
      numberOfLines: 1,
      textAlign: 'center',
    });

    const statusContainer = findNode(
      tree,
      node =>
        typeof node.props.style === 'object' &&
        node.props.style !== null &&
        (node.props.style as Record<string, unknown>).marginTop === 84,
    );
    expect(statusContainer?.props.style).toMatchObject({
      position: 'absolute',
      top: '50%',
      marginTop: 84,
    });
    expect(findByTestId(statusContainer?.children ?? [], 'desktop-startup-splash-logo')).toBeUndefined();
  });

  test('keeps portrait logo steady and renders recovery actions when remote startup fails', () => {
    const { DesktopStartupSplash } = loadDesktopOnboarding({ locale: 'zh-CN' });
    const onRetry = vi.fn();
    const onSwitchLocal = vi.fn();

    const tree = resolveTree(
      DesktopStartupSplash({
        statusText: '实例“Mac Studio”不可达',
        actions: [
          { testID: 'desktop-startup-retry-remote', label: '重试', primary: true, onPress: onRetry },
          { testID: 'desktop-startup-switch-local', label: '切换到 Local', onPress: onSwitchLocal },
        ],
      }),
    );

    expect(findByTestId(tree, 'desktop-startup-splash-logo')?.props.pixelSize).toBe(120);
    expect(collectText(findByTestId(tree, 'desktop-startup-splash-status'))).toBe('实例“Mac Studio”不可达');
    expect(findByTestId(tree, 'desktop-startup-splash-actions')).toBeDefined();

    (findByTestId(tree, 'desktop-startup-retry-remote')?.props.onPress as () => void)();
    (findByTestId(tree, 'desktop-startup-switch-local')?.props.onPress as () => void)();
    expect(onRetry).toHaveBeenCalledOnce();
    expect(onSwitchLocal).toHaveBeenCalledOnce();
  });

  test('NativeStartup uses DesktopStartupSplash on desktop and preserves StartupConnectionSplash on mobile', () => {
    const component = (name: string) => (props: Record<string, unknown>) => ({ __kind: name, ...props });
    const onboarding = loadDesktopOnboarding({ locale: 'zh-CN' });
    const { NativeStartup } = loadModule<typeof import('./native-startup')>('./native-startup.tsx', {
      nsh: {
        host: { params: {} },
        platform: { os: 'ios' },
        signal: makeSignal,
        View: component('View'),
      },
      'nsh/base': { Button: component('Button') },
      'nsh/desktop': { isAvailable: false },
      './application': { YuriNativeApp: component('YuriNativeApp') },
      './desktop-application': { YuriDesktopApp: component('YuriDesktopApp') },
      './desktop-onboarding': {
        DesktopStartupSplash: onboarding.DesktopStartupSplash,
        desktopStartupBootstrapMessage: onboarding.desktopStartupBootstrapMessage,
      },
      './newauthorization-cache-cleanup-root': { NativeAuthorizationCacheCleanupRoot: component('CleanupRoot') },
      './state': { retireHistoryAuthorization: async () => {} },
      './i18n': { t: (key: string) => key, ensureLocaleLoaded: () => Promise.resolve() },
      './Icon': { Icon: component('Icon') },
      './mobile-welcome': { StartupConnectionSplash: component('StartupConnectionSplash') },
    });

    const desktopTree = resolveTree(NativeStartup({ forceDesktop: true }));
    expect(findByTestId(desktopTree, 'desktop-startup-splash-logo')?.props.pixelSize).toBe(120);
    expect(collectText(findByTestId(desktopTree, 'desktop-startup-splash-status'))).toBe('正在连接…');

    const mobileTree = resolveTree(NativeStartup());
    expect(findNode(mobileTree, node => node.type === 'StartupConnectionSplash')).toBeDefined();
    expect(findByTestId(mobileTree, 'desktop-startup-splash')).toBeUndefined();
  });

  test.each(['cold-local', 'first-run-chat', 'remote-failure', 'remote-ready', 'local-new-window', 'default-new-window', 'new-after-close', 'remote-with-local-window', 'ssh-restore-failure', 'ssh-inventory-unavailable', 'remote-delayed-activation', 'instances-settings'])('restores desktop workspaces in the real NSH engine (%s)', scenario => {
    const testRoot = path.join(nshRoot, '.nsh', 'test');
    mkdirSync(testRoot, { recursive: true });
    const temp = mkdtempSync(path.join(testRoot, 'desktop-startup-'));
    const hostPath = path.join(temp, 'remote-host.js');
    writeFileSync(
      hostPath,
      `
      export const params = { desktop: true, platform: ${JSON.stringify(scenario === 'first-run-chat' ? 'windows' : 'macos')} };
      export function createHost() {
        const restoreSSH = ${scenario === 'ssh-inventory-unavailable'};
        const remote = restoreSSH ? { id: 'ssh:devbox', label: 'Dev Box', url: 'http://127.0.0.1:41001', transport: 'ssh', sshHostId: 'devbox', lastUsedAt: 1 }
          : { id: 'remote-box', label: 'Studio Box', url: 'https://studio.example.test', transport: 'relay', lastUsedAt: 1 };
        const local = { id: 'local', label: 'Local', url: 'http://127.0.0.1:55432', transport: 'direct', lastUsedAt: 1 };
        const scenario = ${JSON.stringify(scenario)};
        const remoteReady = restoreSSH || ['remote-ready', 'local-new-window', 'default-new-window', 'new-after-close', 'remote-with-local-window', 'remote-delayed-activation', 'instances-settings'].includes(scenario);
        const remoteScope = { hostID: remote.id, lease: 'remote-lease' };
        const localScope = { hostID: local.id, lease: 'local-lease' };
        const verifySettings = scenario === 'local-new-window';
        const hostSettings = {
          [local.id]: { shortcutOverrides: { leader_key: 'mod+alt+l' }, config: '{"model":"host/local"}' },
          [remote.id]: { shortcutOverrides: { toggle_sidebar: 'mod+alt+r' }, config: '{"model":"host/remote"}' },
        };
        const cold = scenario === 'cold-local' || scenario === 'first-run-chat';
        let selected = cold ? null : restoreSSH ? local.id : remote.id;
        let registered = restoreSSH;
        let remoteActivated = scenario !== 'remote-delayed-activation';
        let localStartAttempts = 0;
        const snapshot = () => ({
          selected,
          runtimeScope: selected === local.id ? localScope : selected === remote.id && remoteActivated ? remoteScope : null,
          leases: { ...(remoteActivated ? { [remote.id]: remoteScope } : {}), ...(registered ? { [local.id]: localScope } : {}) },
          connections: registered ? (cold ? [local] : [remote, local]) : selected ? [remote] : [],
        });
        return {
          async call(name, input) {
            if (name === 'authorization.cache.ready') return { owner: 'desktop-root', tickets: [] };
            if (name === 'authorization.cache.list') return [];
            if (name === 'authorization.cache.retry') return true;
            if (name === 'connection.list') return snapshot();
            if (restoreSSH && name === 'desktop.ssh.list') throw new Error('temporarily_unavailable');
            if (restoreSSH && name === 'desktop.ssh.connect') return { connection: remote, runtimeScope: remoteScope, snapshot: snapshot(), status: { id: 'devbox', phase: 'connected', connectionId: remote.id } };
            if (name === 'desktop.ssh.list' && scenario === 'instances-settings') {
              return { hosts: [{ id: 'local-ssh', label: 'Local SSH Box', host: 'local-ssh.example.test' }] };
            }
            if (name === 'desktop.ssh.list' && scenario === 'ssh-restore-failure') {
              return { hosts: [{ id: 'devbox', label: 'Dev Box', host: 'devbox.example.test' }] };
            }
            if (name === 'desktop.ssh.connect' && scenario === 'ssh-restore-failure') {
              throw new Error('ssh_connection_refused');
            }
            if (name === 'connection.activate') {
              const connection = snapshot().connections.find(row => row.id === input.id);
              if (!connection) throw new Error('connection not found');
              if (input.id === remote.id && !remoteActivated) {
                await new Promise(resolve => setTimeout(resolve, 750));
                remoteActivated = true;
              }
              return { connection, runtimeScope: snapshot().leases[input.id], snapshot: snapshot() };
            }
            if (name === 'desktop.localServer.ensure') {
              if (scenario === 'remote-with-local-window' || scenario === 'ssh-restore-failure') {
                throw new Error('local_connection_unavailable');
              }
              if (scenario === 'remote-ready' && ++localStartAttempts === 1) throw new Error('local_server_failed');
              if ((scenario === 'local-new-window' || scenario === 'default-new-window') && input.select) {
                throw new Error('local_start_must_preserve_remote_selection');
              }
              registered = true;
              if (input.select) selected = local.id;
              return { status: { openCodeReady: true } };
            }
            if (name === 'runtime.stream' || name === 'runtime.stop') return true;
            if (name === 'appearance.reset') return { revision: 1 };
            if (name === 'appearance.apply') {
              return { uiFontFamily: 'system-ui', monoFontFamily: 'monospace', assistantFontFamilies: { light: 'system-ui', dark: 'system-ui' }, unsupportedFonts: [] };
            }
            if (name !== 'runtime.request') return null;

            const p = input.path;
            const scope = input.expectedHost;
            const settings = hostSettings[scope?.hostID];
            if (p === '/api/hosts/fleet') {
              if (!settings || scope.lease !== snapshot().leases[scope.hostID]?.lease) throw new Error('Unscoped Fleet request');
              const currentRemote = scope.hostID === remote.id;
              return { status: 200, body: {
                supported: true, hubId: scope.hostID,
                self: { id: 'self', name: currentRemote ? 'Studio Host' : 'Local Host' },
                hosts: currentRemote ? [
                  { id: 'studio-relay', name: 'Studio Relay Box', source: 'relay' },
                  { id: 'studio-ssh', name: 'Studio SSH Box', source: 'ssh' },
                ] : [],
              } };
            }
            if (verifySettings && p === '/api/config/global/opencode') {
              if (!settings || scope.lease !== snapshot().leases[scope.hostID]?.lease) throw new Error('Unscoped config request');
              if (input.method === 'PUT') {
                if (scope.hostID !== remote.id || Object.keys(settings.shortcutOverrides).length !== 0) throw new Error('Expected the remote shortcut reset before saving OpenCode configuration');
                settings.config = input.body.content;
              }
              return { status: 200, body: { fileName: 'opencode.json', content: settings.config } };
            }
            if (verifySettings && p === '/api/config/settings' && input.method === 'PUT' && input.body?.shortcutOverrides) {
              if (scope?.hostID !== remote.id || scope.lease !== remoteScope.lease) throw new Error('Shortcut write sent to the wrong Host');
              settings.shortcutOverrides = input.body.shortcutOverrides;
            }
            if (input.expectedHost?.hostID === remote.id && remoteReady) {
              if (p === '/api/config/settings') return { status: 200, body: { shortcutOverrides: settings.shortcutOverrides, projects: [{ id: 'proj_remote', name: 'Remote Workspace Repo', path: '/workspace/remote' }] } };
              if (p === '/api/yuri/session-index') return { status: 200, body: { available: true, directories: [{ directory: '/workspace/remote', sessions: [] }] } };
            } else if (input.expectedHost?.hostID === local.id && registered) {
              if (scenario === 'first-run-chat' && p === '/api/config/settings') return { status: 200, body: { projects: [] } };
              if (scenario === 'first-run-chat' && p === '/api/yuri/session-index') return { status: 200, body: { available: true, directories: [] } };
              if (p === '/api/config/settings') return { status: 200, body: { shortcutOverrides: settings.shortcutOverrides, projects: [{ id: 'proj_local', name: 'Local Workspace Repo', path: '/workspace/local' }] } };
              if (p === '/api/yuri/session-index') return { status: 200, body: { available: true, directories: [{ directory: '/workspace/local', sessions: [] }] } };
            } else {
              throw new Error('network_unreachable');
            }
            if (p === '/api/session-folders/order') {
              return { status: 200, body: { revision: 0, sessionOrderByScope: {}, sessionOrderActivityByScope: {} } };
            }
            if (p === '/api/yuri/assistants/capability') return { status: 200, body: { supported: true, enabled: false } };
            if (p === '/api/yuri/assistants/snapshot') return { status: 200, body: { enabled: false, revision: 1, assistants: [] } };
            if (p === '/api/yuri/scheduled-tasks') return { status: 200, body: { tasks: [], failedProjectIds: [] } };
            if (p === '/api/session/active') return { status: 200, body: { data: {} } };
            return { status: 200, body: {} };
          },
        };
      }
      `,
    );

    try {
      const testPath = path.join(temp, 'startup.test.ts');
      writeFileSync(testPath, `
          import { expect, open, test } from 'nsh/test';
          test('startup', async () => {
            const app = await open(${JSON.stringify(path.join(nshRoot, 'desktop-test-app.tsx'))}, {
              platform: ${JSON.stringify(scenario === 'first-run-chat' ? 'windows' : 'macos')}, width: 1280, height: 800, network: 'live',
              storage: ${JSON.stringify({
                'yuri.nsh.desktop.windowSession.v1': JSON.stringify(
                  scenario === 'remote-with-local-window'
                    ? [{ windowId: 'main', connectionId: 'remote-box' }, { windowId: 'main-2', connectionId: 'local' }]
                    : scenario === 'new-after-close' ? [{ windowId: 'main', connectionId: 'local' }, { windowId: 'main-2', connectionId: 'remote-box' }]
                    : scenario === 'ssh-inventory-unavailable' ? [{ windowId: 'main', connectionId: 'local' }, { windowId: 'main-2', connectionId: 'ssh:devbox' }]
                    : scenario === 'ssh-restore-failure' ? [{ windowId: 'main', connectionId: 'ssh:devbox' }] : [],
                ),
              })},
            });
            ${scenario === 'first-run-chat' ? `
              await app.waitFor('id:desktop-new-session-editor');
              expect(app.count('id:desktop-setup-tour-shell')).toBe(0);
              expect(app.count('id:desktop-new-session-editor')).toBe(1);
              await app.keyboard.press('ctrl+p');
              await app.waitFor('id:desktop-command-palette-input');
              await app.type('id:desktop-command-palette-input', 'onboarding');
              await app.press('id:desktop-palette-item-cmd:open-setup-tour');
              await app.waitFor('id:desktop-tour-step-tab-4');
              await app.press('id:desktop-tour-step-tab-4');
              await app.waitFor('id:desktop-tour-ready-start-chat');
              await app.press('id:desktop-tour-ready-start-chat');
              await app.waitUntil(() => !app.windowIds().includes('yuri-setup-tour'));
              expect(app.count('id:desktop-new-session-editor')).toBe(1);
              expect(app.windowIds()).toEqual(['main']);
            ` : ''}
            ${scenario === 'remote-with-local-window' ? `
              await app.waitFor("Remote Workspace Repo");
              await app.waitFor("id:desktop-app-root >> nth=1 >> id:desktop-onboarding-retry-server");
              expect(app.count("id:desktop-onboarding-retry-server")).toBe(1);
            ` : ''}
            ${scenario === 'ssh-inventory-unavailable' ? `
              const main = 'id:desktop-app-root >> nth=0 >> text:';
              const ssh = 'id:desktop-app-root >> nth=1 >> text:';
              await app.waitFor(main + 'Local Workspace Repo');
              await app.waitFor(ssh + 'Remote Workspace Repo');
              expect(app.count(ssh + 'Local Workspace Repo')).toBe(0);
              expect(app.count(main + 'Remote Workspace Repo')).toBe(0);
            ` : ''}
            ${scenario === 'ssh-restore-failure' ? `
              await app.waitFor('text:Instance "Dev Box" is unreachable');
              await app.waitFor('id:desktop-startup-switch-local');
            ` : ''}
            ${scenario === 'remote-delayed-activation' ? `
              await app.waitFor('text:Connecting to Studio Box…');
              await app.waitUntil(() => {
                expect(app.count('id:desktop-startup-splash-actions')).toBe(0);
                return app.shows('text:Remote Workspace Repo');
              });
            ` : ''}
            ${scenario === 'remote-failure' ? `
              await app.waitFor("id:desktop-startup-switch-local", { timeout: 15000 });
              await app.press("id:desktop-startup-switch-local");
            ` : ''}
            ${scenario === 'remote-ready' || scenario === 'local-new-window' || scenario === 'instances-settings' ? `
              await app.waitFor("Remote Workspace Repo");
              await app.press("id:desktop-header-host-button");
              await app.waitFor("id:desktop-services-open-window-remote-box");
              await app.waitFor("id:desktop-services-open-window-local");
            ` : ''}
            ${scenario === 'remote-ready' ? `
              await app.press("id:desktop-services-popover >> label:Settings");
              await app.waitFor("id:desktop-settings-instance-self");
              await app.press("id:desktop-settings-close");
              await app.press("id:desktop-header-host-button");
              await app.press("id:desktop-services-switch-local");
              await app.waitFor('text:Instance "Local" is unreachable');
              await app.waitFor("Remote Workspace Repo");
              await app.press("id:desktop-header-host-button");
              await app.press("id:desktop-services-switch-local");
            ` : ''}
            ${scenario === 'local-new-window' || scenario === 'instances-settings' ? `
              await app.press("id:desktop-services-open-window-local");
              await app.waitUntil(() => app.windowIds().includes("main-2"));
              await app.waitFor("id:desktop-app-root >> nth=1 >> text:Local Workspace Repo");
              const remote = 'id:desktop-app-root >> nth=0 >> id:';
              const local = 'id:desktop-app-root >> nth=1 >> id:';
            ` : ''}
            ${scenario === 'instances-settings' ? `
              for (const [window, model] of [[remote, 'remote'], [local, 'local']]) {
                await app.press(window + 'desktop-footer-settings');
                await app.waitFor(window + 'desktop-settings-nav-instances');
                await app.press(window + 'desktop-settings-nav-instances');
                if (model === 'remote') {
                  await app.waitFor(window + 'desktop-settings-instance-self >> text:Studio Host');
                  await app.waitFor(window + 'desktop-settings-instance-studio-relay');
                  await app.waitFor(window + 'desktop-settings-instance-studio-ssh');
                  expect(app.count(window + 'desktop-settings-instance-local')).toBe(0);
                  expect(app.count(window + 'desktop-ssh-host-card-local-ssh')).toBe(0);
                  expect(app.count(window + 'desktop-settings-add-host')).toBe(0);
                  expect(app.count(window + 'desktop-settings-host-more-studio-relay')).toBe(0);
                } else {
                  await app.waitFor(window + 'desktop-settings-instance-local');
                  await app.waitFor(window + 'desktop-settings-instance-remote-box');
                  await app.waitFor(window + 'desktop-ssh-host-card-local-ssh');
                  expect(app.count(window + 'desktop-settings-instance-studio-relay')).toBe(0);
                  expect(app.count(window + 'desktop-settings-instance-studio-ssh')).toBe(0);
                }
                await app.press(window + 'desktop-settings-close');
                await app.waitFor(window + 'desktop-settings-window', { state: 'gone' });
              }
            ` : ''}
            ${scenario === 'local-new-window' ? `
              const editor = 'settings-opencode-global-editor';
              for (const [window, model] of [[remote, 'remote'], [local, 'local']]) {
                await app.press(window + 'desktop-footer-settings');
                await app.press(window + 'desktop-settings-nav-opencode');
                await app.waitUntil(() => app.value(window + editor) === '{"model":"host/' + model + '"}');
                await app.press(window + 'desktop-settings-nav-shortcuts');
                await app.waitFor(window + (model === 'remote' ? 'desktop-shortcut-reset-toggle_sidebar' : 'desktop-shortcut-reset-leader_key'));
                expect(app.count(window + (model === 'remote' ? 'desktop-shortcut-reset-leader_key' : 'desktop-shortcut-reset-toggle_sidebar'))).toBe(0);
                await app.press(window + 'desktop-settings-close');
                await app.waitFor(window + 'desktop-settings-window', { state: 'gone' });
              }
              await app.press(remote + 'desktop-footer-settings');
              await app.press(remote + 'desktop-settings-nav-shortcuts');
              await app.press(remote + 'desktop-shortcuts-reset-all');
              await app.waitFor(remote + 'desktop-shortcut-reset-toggle_sidebar', { state: 'gone' });
              await app.press(remote + 'desktop-settings-nav-opencode');
              await app.waitUntil(() => app.value(remote + editor) === '{"model":"host/remote"}');
              await app.clear(remote + editor);
              await app.type(remote + editor, '{"model":"host/updated"}');
              await app.press(remote + 'settings-opencode-global-save');
              await app.waitFor('text:Configuration saved.');
              await app.press(remote + 'desktop-settings-nav-shortcuts');
              await app.press(remote + 'desktop-settings-nav-opencode');
              await app.waitUntil(() => app.value(remote + editor) === '{"model":"host/updated"}');
              await app.press(remote + 'desktop-settings-close');
              await app.waitFor(remote + 'desktop-settings-window', { state: 'gone' });
              await app.press(local + 'desktop-footer-settings');
              await app.press(local + 'desktop-settings-nav-opencode');
              await app.waitUntil(() => app.value(local + editor) === '{"model":"host/local"}');
              await app.press(local + 'desktop-settings-nav-shortcuts');
              await app.waitFor(local + 'desktop-shortcut-reset-leader_key');
              await app.window("main-2").pressClose();
              await app.waitFor("Remote Workspace Repo");
            ` : ''}
            ${scenario === 'new-after-close' ? `
              const first = 'id:desktop-app-root >> nth=0';
              await app.waitFor(first + ' >> text:Local Workspace Repo');
              await app.waitFor('Remote Workspace Repo');
              await app.press(first + ' >> id:desktop-sidebar-toggle-button');
              await app.press(first + ' >> id:desktop-sidebar-toggle-button');
              await app.keyboard.press('mod+w');
              await app.waitUntil(() => app.window('main').state()?.visible === false);
              expect(app.windowIds()).toContain('main');
              expect(app.window('main-2').state()?.visible).toBe(true);
              await app.keyboard.press('mod+shift+n');
              await app.waitUntil(() => app.window('main').state()?.visible === true);
              await app.waitFor('Local Workspace Repo');
              await app.waitFor('Remote Workspace Repo');
              await app.waitUntil(() => app.count('id:desktop-new-session-input') === 2);
              await app.keyboard.press('mod+shift+n');
              await app.waitUntil(() => app.count('id:desktop-new-session-input') === 3);
              expect(app.window('main-3').state()?.visible).toBe(true);
            ` : ''}
            ${scenario === 'default-new-window' ? `
              const primary = "id:desktop-app-root >> nth=0";
              const secondary = "id:desktop-app-root >> nth=1";
              await app.waitFor(primary + " >> text:Remote Workspace Repo");
              await app.keyboard.press("mod+shift+n");
              await app.waitFor(secondary + " >> text:Local Workspace Repo");
              await app.waitFor(primary + " >> text:Remote Workspace Repo");
              await app.window("main-2").pressClose();
              await app.host.send("test.selectDockNewWindow", {});
              await app.waitFor(secondary + " >> text:Local Workspace Repo");
              await app.waitFor(primary + " >> text:Remote Workspace Repo");
            ` : ''}
            ${scenario === 'cold-local' || scenario === 'remote-failure' || scenario === 'remote-ready' ? `
              await app.waitFor("Local Workspace Repo");
            ` : ''}
            ${scenario === 'remote-ready' ? `
              await app.press("id:desktop-header-host-button");
              await app.waitFor("id:desktop-services-open-window-local");
              expect(app.count("id:desktop-services-open-window-local")).toBe(1);
            ` : ''}
          });
        `);
      const result = spawnSync(
        cli,
        ['test', testPath, '--web-host', hostPath],
        {
          cwd: nshRoot,
          encoding: 'utf8',
          timeout: 60_000,
        },
      );
      expect(result.error, result.stdout + result.stderr).toBeUndefined();
      expect(result.status, result.stdout + result.stderr).toBe(0);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }, 60_000);

  test('rebuilds a persisted stale SSH connection during startup instead of failing unreachable without initializing', () => {
    const temp = mkdtempSync(path.join(tmpdir(), 'yuri-nsh-desktop-ssh-startup-'));
    const hostPath = path.join(temp, 'ssh-startup-host.js');
    writeFileSync(
      hostPath,
      `
      export const params = { desktop: true, platform: 'macos' };
      export function createHost() {
        const staleSsh = { id: 'ssh:devbox', label: '构建机 C++', url: 'http://127.0.0.1:60038', transport: 'ssh', sshHostId: 'devbox', lastUsedAt: 1 };
        const liveSsh = { ...staleSsh, url: 'http://127.0.0.1:61234', lastUsedAt: 2 };
        let tunnelConnected = false;
        let sshConnectCalls = 0;
        const snapshot = () => ({
          selected: 'ssh:devbox',
          runtimeScope: { hostID: 'ssh:devbox', lease: tunnelConnected ? 'ssh-live-lease' : 'ssh-stale-lease' },
          leases: { 'ssh:devbox': { hostID: 'ssh:devbox', lease: tunnelConnected ? 'ssh-live-lease' : 'ssh-stale-lease' } },
          connections: [tunnelConnected ? liveSsh : staleSsh],
        });
        return {
          call(name, input) {
            if (name === 'authorization.cache.ready') return { owner: 'desktop-root', tickets: [] };
            if (name === 'authorization.cache.list') return [];
            if (name === 'authorization.cache.retry') return true;
            if (name === 'connection.list') return snapshot();
            if (name === 'desktop.ssh.list') {
              return { hosts: [{ id: 'devbox', label: '构建机 C++', host: 'devbox.example', createdAt: 1, updatedAt: 1 }], statuses: {} };
            }
            if (name === 'desktop.ssh.status') return { statuses: {} };
            if (name === 'desktop.ssh.connect') {
              sshConnectCalls += 1;
              if (input?.id === 'devbox' && input?.reuseIfConnected === true) {
                tunnelConnected = true;
                return {
                  status: { id: 'devbox', phase: 'connected', localPort: 61234, connectionId: 'ssh:devbox', updatedAt: 10 },
                  connection: liveSsh,
                  runtimeScope: { hostID: 'ssh:devbox', lease: 'ssh-live-lease' },
                  snapshot: snapshot(),
                };
              }
              throw new Error('unexpected_ssh_connect_input');
            }
            if (name === 'connection.activate') {
              return { connection: tunnelConnected ? liveSsh : staleSsh, runtimeScope: snapshot().runtimeScope, snapshot: snapshot() };
            }
            if (name === 'runtime.stream') return { ok: true };
            if (name === 'runtime.stop') return { ok: true };
            if (name === 'desktop.getInstalledApps') return { apps: [], isCacheStale: false };
            if (name === 'runtime.request') {
              if (!tunnelConnected) throw new Error('ECONNREFUSED 127.0.0.1:60038');
              const p = String(input?.path || '');
              if (p === '/api/config/settings') {
                return { status: 200, body: { projects: [{ id: 'proj-ssh', label: 'SSH Remote Repo', path: '/data/buildbox' }] } };
              }
              if (p.startsWith('/api/yuri/session-index')) {
                return { status: 200, body: { directories: [{ directory: '/data/buildbox', sessions: [] }], pinnedSessionIds: [], supportsTaskSettle: true } };
              }
              if (p === '/api/session-folders/order') {
                return { status: 200, body: { revision: 0, sessionOrderByScope: {}, sessionOrderActivityByScope: {} } };
              }
              if (p === '/api/yuri/assistants/capability') return { status: 200, body: { supported: true, enabled: false } };
              if (p === '/api/yuri/assistants/snapshot') return { status: 200, body: { enabled: false, revision: 1, assistants: [] } };
              if (p === '/api/yuri/scheduled-tasks') return { status: 200, body: { tasks: [], failedProjectIds: [] } };
              if (p === '/api/session/active') return { status: 200, body: { data: {} } };
              return { status: 200, body: {} };
            }
            return {};
          },
        };
      }
      `,
    );

    try {
      const result = spawnSync(
        cli,
        ['test', 'desktop-test-app.tsx', '--web-host', hostPath],
        {
          cwd: nshRoot,
          input: `
            await app.setViewport(1280, 800);
            await app.waitFor("SSH Remote Repo");
          `,
          encoding: 'utf8',
          timeout: 60_000,
        },
      );
      expect(result.error, result.stdout + result.stderr).toBeUndefined();
      expect(result.status, result.stdout + result.stderr).toBe(0);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }, 60_000);
});
