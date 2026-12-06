import { cleanup, Clipboard, computed, platform, Scroll, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { nav, type Route } from './app-navigation';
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
import { navigationIconActionClass } from './navigation-actions';
import { NavPage } from './navigation-page';
import { connectionSnapshotFrom, native } from './runtime';
import { app, disconnectConnection, loadConnections, refresh, report, switchConnection } from './state';
import { SettingsConfirmButton, SettingsErrorToast, SettingsGroup, SettingsRow, SettingsTextInput, SettingsToggleRow, settingsActionCompact, settingsCanvasStyle, settingsPageContent, settingsPalette } from './settings-controls';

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
  // Not the runtime epoch: the first scan's camera permission prompt suspends the runtime.
  const connectionID = app.connection()?.id;
  const current = () => app.connection()?.id === connectionID && nav.routes().at(-1) === route;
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
    const connectionID = app.connection()?.id;
    scanning.set(true);
    error.set('');
    pasteError.set('');
    try {
      const raw = await native<string>('camera.scan', platform.os === 'android' ? { backLabel: t('header.actions.backAria') } : undefined);
      if (nav.routes().at(-1) !== source || app.connection()?.id !== connectionID || !raw) return;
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
      headerBackTitle=""
      overlayContent
      class="flex-1" style={settingsCanvasStyle()} fadeColor={settingsPalette().canvas}
      headerRight={<SettingsConfirmButton inNavigationBar testID="connect-submit" label={t('mobile.connect.connectButton')}
        status={pending() ? 'saving' : undefined} disabled={pending() || scanning()} onPress={() => { void connect(); }} />}
    >
      <Scroll class="flex-1" contentStyle={settingsPageContent()} keyboardShouldPersistTaps="handled">
        <SettingsGroup description={t('mobile.connect.link.help')}>
          <SettingsRow label={t('mobile.connect.link.label')} description={t('mobile.connect.welcome.pairingHint')} layout="stacked">
            <View class="flex-row items-center gap-2">
              <View class="flex-1 min-w-0"><SettingsTextInput testID="pairing-link" fullWidth inputStyle={{ textAlign: 'left' }} value={link()}
                onChange={value => { link.set(value); error.set(''); pasteError.set(''); }} autoCapitalize="none" autoCorrect={false}
                placeholder={t('mobile.connect.link.placeholder')} accessibilityLabel={t('mobile.connect.link.label')} /></View>
              <Button testID="pairing-link-paste" class={navigationIconActionClass('group')} disabled={pending() || scanning()}
                accessibilityLabel={t('mobile.connect.link.paste')} onPress={() => { void pasteLink(); }}><Icon name="clipboard" size={18} /></Button>
            </View>
          </SettingsRow>
          <If when={canScanQr()}><SettingsRow separated>
            <Button testID="connect-scan-qr" class={`${settingsActionCompact} flex-row gap-2`} disabled={pending() || scanning()} onPress={() => { void scanQr(); }}>
              <Icon name="scan-2" size={18} /><Text class="text-sm font-medium text-foreground">{t('mobile.connect.scanQr')}</Text>
            </Button>
          </SettingsRow></If>
        </SettingsGroup>
        <SettingsGroup>
          <SettingsToggleRow label={t('mobile.connect.manual.toggle')} checked={advanced()} disabled={pending() || scanning()} onChange={value => advanced.set(value)} />
          <If when={advanced()}>
            <SettingsRow label={t('mobile.connect.url.label')} layout="stacked" separated>
              <SettingsTextInput testID="server-url" fullWidth inputStyle={{ textAlign: 'left' }} value={url()} onChange={value => { url.set(value); error.set(''); }}
                keyboardType="url" autoCapitalize="none" autoCorrect={false} accessibilityLabel={t('mobile.connect.url.label')} />
            </SettingsRow>
            <SettingsRow label={t('mobile.instances.label.label')} separated>
              <SettingsTextInput value={label()} onChange={value => label.set(value)} placeholder={t('mobile.instances.label.placeholder')} accessibilityLabel={t('mobile.instances.label.label')} />
            </SettingsRow>
            <SettingsRow label={t('mobile.connect.password.label')} separated>
              <SettingsTextInput masked value={password()} onChange={value => { password.set(value); error.set(''); }} accessibilityLabel={t('mobile.connect.password.label')} />
            </SettingsRow>
            <SettingsRow label={t('mobile.connect.token.label')} separated>
              <SettingsTextInput masked value={credential()} onChange={value => { credential.set(value); error.set(''); }}
                autoCapitalize="none" autoCorrect={false} accessibilityLabel={t('mobile.connect.token.label')} />
            </SettingsRow>
          </If>
        </SettingsGroup>
        <If when={app.connections().length > 0}>
          <SettingsGroup label={t('mobile.connect.saved.title')}>
            <Each of={app.connections()}>{(connection, index) => (
              <SettingsRow label={connection().label} description={connection().url} separated={index() > 0}
                onLabelPress={() => {
                  error.set('');
                  pending.set(true);
                  void (async () => {
                    try { await switchConnection(connection().id); nav.popToRoot(); }
                    catch (failure) { error.set(t(connectErrorKey(failure))); }
                    finally { pending.set(false); }
                  })();
                }} labelDisabled={pending() || scanning()}>
                <If when={connection().transport === 'relay'}><Text class="text-xs text-muted-foreground">{t('mobile.connect.relay.badge')}</Text></If>
              </SettingsRow>
            )}</Each>
          </SettingsGroup>
        </If>
      </Scroll>
      <SettingsErrorToast testID="connect-error" title={error() || pasteError()} />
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
