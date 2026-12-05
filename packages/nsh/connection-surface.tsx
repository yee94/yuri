import { cleanup, Clipboard, computed, platform, reduceMotion, Scroll, signal, Text, View } from 'nsh';
import { Button, Input } from 'nsh/base';
import { appClass, nav, type Route } from './app-navigation';
import { YuriMark, YuriWordmark } from './branding';
import type { ConnectionEditorMutation, ConnectionEditorSnapshot } from './connection-editor-core';
import { t } from './i18n';
import { Icon } from './Icon';
import { connectErrorKey, homeSurfacePhase, isCameraScanCancelled, parseDirectOrPairingScan, scanConnectingLabel } from './mobile-init-model';
import {
  createWelcomeUiController,
  MobileConnectionWelcome,
  type MobileConnectionWelcomeProps,
  type PendingWelcomeConnection,
} from './mobile-welcome';
import { record, text } from './model';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { NavPage } from './navigation-page';
import { connectionSnapshotFrom, native } from './runtime';
import { app, disconnectConnection, epoch, loadConnections, refresh, report, switchConnection } from './state';
import { Group, Hint } from './workspace-surfaces';

export const RECOVERY_DELAY_MS = 8000;
export const welcomeController = createWelcomeUiController();
const welcomeBusy = signal(false);
export const canScanQr = signal(false);
let welcomeScanInFlight = false;
export const welcomeError = signal<string | null>(null);
export const pendingPasswordTarget = signal<{ id: string; url: string; label: string } | null>(null);
export const scanConnecting = signal<{ label: string | null } | null>(null);
export const recoveryElapsed = signal(false);

export const homeSurface = computed(() => homeSurfacePhase({
  connectionsReady: (app as { connectionsReady?: () => boolean }).connectionsReady?.() ?? true,
  connection: app.connection(),
  connections: app.connections(),
  online: app.online(),
  authExpired: (app as { authExpired?: () => boolean }).authExpired?.() ?? false,
  relayAuthFailed: (app as { relayAuthFailed?: () => boolean }).relayAuthFailed?.() ?? false,
  everConnectedForHost: (app as { everConnectedForHost?: () => boolean }).everConnectedForHost?.() ?? false,
  recoveryElapsed: recoveryElapsed(),
}));

export const activePendingWelcome = computed<PendingWelcomeConnection>(() => {
  const pw = pendingPasswordTarget();
  if (pw) return { id: pw.id, label: pw.label, reason: 'password' };
  const s = homeSurface();
  const conn = app.connection();
  if (s.phase === 'welcome' && s.pendingReason === 'pairing' && conn) {
    return { id: conn.id, label: conn.label, reason: 'pairing' };
  }
  return null;
});

export const pendingWelcomeConnection = activePendingWelcome;

export function resetWelcomeTransient() {
  welcomeController.resetAll();
  pendingPasswordTarget.set(null);
}

export async function redeemFromWelcome(link: string) {
  if (welcomeBusy()) return;
  welcomeBusy.set(true);
  welcomeError.set(null);
  scanConnecting.set({ label: scanConnectingLabel({ kind: 'pairing', link }) });
  try {
    const snapshot = await native<ConnectionEditorSnapshot>('connection.connect', {
      pairingLink: link,
      url: '',
      password: '',
      token: '',
      label: '',
    });
    snapshot.connections = connectionSnapshotFrom(snapshot).connections;
    welcomeController.pairingLink.set('');
    welcomeController.panel.set(null);
    pendingPasswordTarget.set(null);
    await loadConnections({ forceReconnect: true });
    nav.popToRoot();
    void Promise.resolve(refresh()).catch(() => {});
  } catch (failure) {
    welcomeError.set(t(connectErrorKey(failure)));
  } finally {
    scanConnecting.set(null);
    welcomeBusy.set(false);
  }
}

export async function connectDirectFromWelcome(target: { id?: string; url: string; label: string; password?: string }) {
  if (welcomeBusy()) return;
  welcomeBusy.set(true);
  welcomeError.set(null);
  scanConnecting.set({ label: scanConnectingLabel({ kind: 'url', url: target.url }) ?? (target.label || null) });
  try {
    await native<ConnectionEditorSnapshot>('connection.connect', {
      pairingLink: '',
      url: target.url,
      password: target.password ?? '',
      token: '',
      label: target.label,
    });
    pendingPasswordTarget.set(null);
    welcomeController.panel.set(null);
    await loadConnections({ forceReconnect: true });
    nav.popToRoot();
    void Promise.resolve(refresh()).catch(() => {});
  } catch (failure) {
    const msg = failure instanceof Error ? failure.message : String(failure ?? '');
    if (msg === 'auth_required' && !target.password) {
      pendingPasswordTarget.set({ id: target.id ?? '', url: target.url, label: target.label });
      welcomeError.set(null);
    } else {
      welcomeError.set(t(connectErrorKey(failure)));
    }
  } finally {
    scanConnecting.set(null);
    welcomeBusy.set(false);
  }
}

export async function scanWelcomeConnection(options?: { fromConnectedHome: boolean }) {
  if (welcomeBusy() || welcomeScanInFlight || !canScanQr()) return;
  const route = nav.routes().at(-1);
  const generation = epoch();
  const current = () => generation === epoch() && nav.routes().at(-1) === route;
  welcomeScanInFlight = true;
  welcomeError.set(null);
  try {
    const scanned = await native<string>('camera.scan', platform.os === 'android' ? { backLabel: t('header.actions.backAria') } : undefined);
    if (!current() || !scanned) return;
    const parsed = parseDirectOrPairingScan(scanned);
    if (parsed.kind === 'pairing') await redeemFromWelcome(parsed.link);
    else if (parsed.kind === 'url') await connectDirectFromWelcome({ url: parsed.url, label: parsed.url });
    else welcomeError.set(t('mobile.connect.scan.invalid'));
    if (options?.fromConnectedHome && current() && pendingPasswordTarget()) {
      nav.push({ kind: 'connect' });
    }
  } catch (failure) {
    if (current() && !isCameraScanCancelled(failure)) welcomeError.set(t(connectErrorKey(failure)));
  } finally {
    welcomeScanInFlight = false;
    if (options?.fromConnectedHome && current() && welcomeError()) {
      report(new Error(welcomeError()!));
    }
  }
}

export const welcomeSharedProps: MobileConnectionWelcomeProps = {
  controller: welcomeController,
  canScanQr,
  connections: () => app.connections(),
  isBusy: () => welcomeBusy(),
  error: () => welcomeError(),
  setError: message => welcomeError.set(message),
  pendingConnection: () => activePendingWelcome(),
  onCancelPending: () => {
    const hadPassword = !!pendingPasswordTarget();
    pendingPasswordTarget.set(null);
    welcomeError.set(null);
    if (!hadPassword && homeSurface().phase === 'welcome') {
      void disconnectConnection().catch(() => {});
    }
  },
  onScanQr: scanWelcomeConnection,
  onRedeemPairing: redeemFromWelcome,
  onConnectSaved: async saved => {
    if (welcomeBusy()) return;
    welcomeBusy.set(true);
    welcomeError.set(null);
    try {
      await switchConnection(saved.id);
      if (app.online()) nav.popToRoot();
    } catch (failure) {
      const msg = failure instanceof Error ? failure.message : String(failure ?? '');
      if (msg === 'auth_required' && saved.transport !== 'relay') {
        await disconnectConnection().catch(() => {});
        pendingPasswordTarget.set({ id: saved.id, url: saved.url, label: saved.label });
      } else {
        const authOrRelay = ((app as { authExpired?: () => boolean }).authExpired?.() ?? false)
          || ((app as { relayAuthFailed?: () => boolean }).relayAuthFailed?.() ?? false);
        if (!authOrRelay) {
          await disconnectConnection().catch(() => {});
          return t(connectErrorKey(failure));
        }
      }
    } finally {
      welcomeBusy.set(false);
    }
  },
  onSubmitPassword: async password => {
    const target = pendingPasswordTarget();
    if (!target) return;
    await connectDirectFromWelcome({ id: target.id, url: target.url, label: target.label, password });
  },
  onRenameConnection: async (id, label) => {
    if (welcomeBusy()) return false;
    welcomeBusy.set(true);
    welcomeError.set(null);
    try {
      const editor = record(await native('connection.editor', { id }));
      const snapshot = connectionSnapshotFrom(await native('connection.rename', {
        id,
        version: text(editor.version),
        label: label.trim(),
      }));
      app.connections.set(snapshot.connections);
      if (app.connection()?.id === id) {
        const updated = snapshot.connections.find(c => c.id === id);
        if (updated) app.connection.set({ ...updated });
      }
      return true;
    } catch (failure) {
      welcomeError.set(t(connectErrorKey(failure)));
      return false;
    } finally {
      welcomeBusy.set(false);
    }
  },
  onRemoveConnection: async id => {
    if (welcomeBusy()) return false;
    welcomeBusy.set(true);
    welcomeError.set(null);
    try {
      const wasSelected = app.connection()?.id === id;
      const snapshot = connectionSnapshotFrom(await native('connection.remove', { id }));
      app.connections.set(snapshot.connections);
      if (wasSelected) {
        await loadConnections({ forceReconnect: true });
      }
      return true;
    } catch (failure) {
      welcomeError.set(t(connectErrorKey(failure)));
      return false;
    } finally {
      welcomeBusy.set(false);
    }
  },
};

export function ReauthorizeConnection(props: { edit: ConnectionEditorMutation }) {
  const link = signal(''),
    url = signal(props.edit.url),
    password = signal(''),
    credential = signal(''),
    label = signal(props.edit.label),
    pending = signal(false),
    scanning = signal(false),
    error = signal(''),
    pasteError = signal('');
  const advanced = signal(!!props.edit.url);
  async function pasteLink() {
    if (pending() || scanning()) return;
    error.set('');
    pasteError.set('');
    try {
      const value = (await Clipboard.readText()).trim();
      if (!value) { pasteError.set(t('mobile.connect.link.pasteFallback')); return; }
      link.set(value);
      const parsed = parseDirectOrPairingScan(value);
      if (parsed.kind !== 'pairing') error.set(t('mobile.connect.link.invalid'));
    } catch {
      pasteError.set(t('mobile.connect.link.pasteFallback'));
    }
  }
  async function scanQr() {
    if (pending() || scanning()) return;
    const source = nav.routes().at(-1);
    const generation = epoch();
    scanning.set(true);
    error.set('');
    pasteError.set('');
    try {
      const raw = await native<string>('camera.scan', platform.os === 'android' ? { backLabel: t('header.actions.backAria') } : undefined);
      if (nav.routes().at(-1) !== source || generation !== epoch() || !raw) return;
      const parsed = parseDirectOrPairingScan(raw);
      if (parsed.kind === 'pairing') await connect({ pairingLink: parsed.link, url: '' });
      else if (parsed.kind === 'url') {
        advanced.set(true);
        url.set(parsed.url);
        await connect({ pairingLink: '', url: parsed.url });
      }
      else error.set(t('mobile.connect.scan.invalid'));
    } catch (failure) {
      if (!isCameraScanCancelled(failure)) error.set(t(connectErrorKey(failure)));
    } finally {
      scanning.set(false);
    }
  }
  async function connect(scanned?: { pairingLink: string; url: string }) {
    if (pending() || (scanning() && !scanned)) return;
    error.set('');
    pasteError.set('');
    pending.set(true);
    const activePairingLink = scanned?.pairingLink ?? link();
    const activeUrl = scanned?.url ?? url();
    const connectingTarget = activePairingLink
      ? scanConnectingLabel({ kind: 'pairing', link: activePairingLink })
      : activeUrl
        ? scanConnectingLabel({ kind: 'url', url: activeUrl })
        : null;
    if (scanned) scanConnecting.set({ label: connectingTarget ?? (label().trim() || null) });
    try {
      const snapshot = await native<ConnectionEditorSnapshot>('connection.connect', {
        id: props.edit.id,
        version: props.edit.version,
        pairingLink: activePairingLink,
        url: activeUrl,
        password: scanned ? '' : password(),
        token: scanned ? '' : credential(),
        label: label(),
      });
      snapshot.connections = connectionSnapshotFrom(snapshot).connections;
      link.set('');
      password.set('');
      credential.set('');
      if (snapshot.runtimeInvalidated === true) {
        await loadConnections({ forceReconnect: true });
        nav.popToRoot();
        void Promise.resolve(refresh()).catch(() => {});
      } else {
        app.connections.set(snapshot.connections);
        nav.pop(2);
      }
    } catch (failure) {
      error.set(t(connectErrorKey(failure)));
    } finally {
      if (scanned) scanConnecting.set(null);
      pending.set(false);
    }
  }
  return (
    <NavPage
      title={t('mobile.connect.welcome.title')}
      overlayContent
      class="flex-1 bg-background"
    >
      <Scroll class="flex-1" contentClass="p-5 gap-6 pb-10" contentStyle={androidNavigationHeaderTopInset() > 0 ? { paddingTop: 20 + androidNavigationHeaderTopInset() } : undefined}>
        <View class="py-6 gap-3">
          <YuriMark size="hero" decorative />
          <YuriWordmark size="hero" />
          <Hint value={t('mobile.connect.welcome.pairingHint')} />
        </View>
        <If when={canScanQr()}><Button
          testID="connect-scan-qr"
          class={appClass.action}
          disabled={pending() || scanning()}
          onPress={() => { void scanQr(); }}
        >
          <View class="flex-row items-center gap-2">
            <View class={(pending() || scanning()) && !reduceMotion() ? 'animate-spin' : undefined}>
              <Icon name={pending() || scanning() ? 'loader-4' : 'scan-2'} size={18} />
            </View>
            <Text class="text-foreground">{t(pending() ? 'mobile.connect.connecting' : 'mobile.connect.scanQr')}</Text>
          </View>
        </Button></If>
        <Group title={t('mobile.connect.link.label')}>
          <View class="flex-row items-center gap-2">
            <Input
              testID="pairing-link"
              class={appClass.field + ' flex-1 min-w-0'}
              value={link()}
              onChange={(e) => { link.set(e.value); error.set(''); pasteError.set(''); }}
              placeholder={t('mobile.connect.link.placeholder')}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Button
              testID="pairing-link-paste"
              class={appClass.action}
              disabled={pending() || scanning()}
              accessibilityLabel={t('mobile.connect.link.paste')}
              onPress={() => { void pasteLink(); }}
            >
              <Icon name="clipboard" size={18} />
            </Button>
          </View>
          <Text class="text-xs text-muted-foreground">
            {t('mobile.connect.link.help')}
          </Text>
          <If when={!!pasteError()}>
            <Text class="text-xs text-destructive">{pasteError()}</Text>
          </If>
        </Group>
        <If when={!!error()}>
          <Text testID="connect-error" class="text-sm text-destructive">{error()}</Text>
        </If>
        <Button
          testID="connect-submit"
          class="min-h-12 px-4 py-3 rounded-full bg-primary active:opacity-90 disabled:opacity-40 items-center justify-center"
          disabled={pending() || scanning()}
          onPress={() => {
            void connect();
          }}
        >
          <Text class="text-primary-foreground font-medium">
            {pending()
              ? t('mobile.connect.connecting')
              : t('mobile.connect.connectButton')}
          </Text>
        </Button>
        <Button class={appClass.quiet} onPress={() => advanced.set(!advanced())}>
          <Text class="text-muted-foreground">
            {t('mobile.connect.manual.toggle')}
          </Text>
        </Button>
        <If when={advanced()}>
          <Group title={t('mobile.connect.advanced')}>
            <Input
              testID="server-url"
              class={appClass.field}
              value={url()}
              onChange={(e) => { url.set(e.value); error.set(''); }}
              placeholder={t('mobile.connect.url.label')}
              keyboardType="url"
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Input
              class={appClass.field}
              value={label()}
              onChange={(e) => label.set(e.value)}
              placeholder={t('mobile.instances.label.placeholder')}
            />
            <Input
              class={appClass.field}
              masked
              value={password()}
              onChange={(e) => { password.set(e.value); error.set(''); }}
              placeholder={t('mobile.connect.password.label')}
            />
            <Input
              class={appClass.field}
              masked
              value={credential()}
              onChange={(e) => { credential.set(e.value); error.set(''); }}
              placeholder={t('mobile.connect.token.label')}
              autoCapitalize="none"
              autoCorrect={false}
            />
          </Group>
        </If>
        <If when={app.connections().length > 0}>
          <Group title={t('mobile.connect.saved.title')}>
            <Each of={app.connections()}>
              {(connection) => (
                <Button
                  class={appClass.quiet}
                  disabled={pending() || scanning()}
                  onPress={() => {
                    error.set('');
                    pending.set(true);
                    void (async () => {
                      try { await switchConnection(connection().id); nav.popToRoot(); }
                      catch (failure) { error.set(t(connectErrorKey(failure))); }
                      finally { pending.set(false); }
                    })();
                  }}
                >
                  <View class="flex-row items-center gap-2">
                    <Text class="text-foreground flex-1">{connection().label}</Text>
                    <If when={connection().transport === 'relay'}>
                      <Text class="text-xs text-muted-foreground">{t('mobile.connect.relay.badge')}</Text>
                    </If>
                  </View>
                  <Text class="text-xs text-muted-foreground">
                    {connection().url}
                  </Text>
                </Button>
              )}
            </Each>
          </Group>
        </If>
      </Scroll>
    </NavPage>
  );
}

export function AddConnectionPage(props: { route: Extract<Route, { kind: 'connect' }> }) {
  const controller = createWelcomeUiController();
  if (props.route.link) {
    controller.pairingLink.set(props.route.link);
    controller.panel.set('more');
  }
  const visible = () => nav.routes().at(-1) === props.route;
  cleanup(() => { pendingPasswordTarget.set(null); });
  return <NavPage title={t('mobile.connect.welcome.title')} headerBackTitle="" class="flex-1 bg-background">
    <MobileConnectionWelcome {...welcomeSharedProps} controller={controller} visible={visible} />
  </NavPage>;
}
