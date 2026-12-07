import { cleanup, Clipboard, computed, platform, Scroll, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { nav, type Route } from './app-navigation';
import type { ConnectionEditorMutation, ConnectionEditorSnapshot } from './connection-editor-core';
import { t } from './i18n';
import { Icon } from './Icon';
import { createStore } from './kit';
import { connectErrorKey, homeSurfacePhase, isCameraScanCancelled, parseDirectOrPairingScan, scanConnectingLabel } from './mobile-init-model';
import { createWelcomeUiController, MobileConnectionWelcome, type MobileConnectionWelcomeProps, type PendingWelcomeConnection } from './mobile-welcome';
import { record, text } from './model';
import { navigationIconActionClass } from './navigation-actions';
import { NavPage } from './navigation-page';
import { connectionSnapshotFrom, native } from './runtime';
import { SettingsConfirmButton, SettingsErrorToast, SettingsGroup, SettingsRow, SettingsTextInput, SettingsToggleRow, settingsActionCompact, settingsCanvasStyle, settingsPageContent, settingsPalette } from './settings-controls';
import { app, disconnectConnection, loadConnections, refresh, report, switchConnection } from './state';

export const RECOVERY_DELAY_MS = 8000;
export const welcomeController = createWelcomeUiController();
const welcomeBusy = signal(false);
let welcomeScanInFlight = false;
export const canScanQr = signal(false);
export const welcomeError = signal<string | null>(null);
export const pendingPasswordTarget = signal<{ id: string; url: string; label: string } | null>(null);
export const scanConnecting = signal<{ label: string | null } | null>(null);
export const recoveryElapsed = signal(false);

const appFlag = (key: 'connectionsReady' | 'authExpired' | 'relayAuthFailed' | 'everConnectedForHost', fallback: boolean) =>
  (app as unknown as Record<string, (() => boolean) | undefined>)[key]?.() ?? fallback;

export const homeSurface = computed(() => homeSurfacePhase({
  connectionsReady: appFlag('connectionsReady', true), connection: app.connection(), connections: app.connections(),
  online: app.online(), authExpired: appFlag('authExpired', false), relayAuthFailed: appFlag('relayAuthFailed', false),
  everConnectedForHost: appFlag('everConnectedForHost', false), recoveryElapsed: recoveryElapsed(),
}));
export const activePendingWelcome = computed<PendingWelcomeConnection>(() => {
  const pw = pendingPasswordTarget();
  if (pw) return { id: pw.id, label: pw.label, reason: 'password' };
  const s = homeSurface(), conn = app.connection();
  return s.phase === 'welcome' && s.pendingReason === 'pairing' && conn ? { id: conn.id, label: conn.label, reason: 'pairing' } : null;
});
export const pendingWelcomeConnection = activePendingWelcome;
export function resetWelcomeTransient() { welcomeController.resetAll(); pendingPasswordTarget.set(null); }

export async function redeemFromWelcome(link: string) {
  if (welcomeBusy()) return;
  welcomeBusy.set(true); welcomeError.set(null); scanConnecting.set({ label: scanConnectingLabel({ kind: 'pairing', link }) });
  try {
    const snapshot = await native<ConnectionEditorSnapshot>('connection.connect', { pairingLink: link, url: '', password: '', token: '', label: '' });
    snapshot.connections = connectionSnapshotFrom(snapshot).connections;
    welcomeController.pairingLink.set(''); welcomeController.panel.set(null); pendingPasswordTarget.set(null);
    await loadConnections({ forceReconnect: true }); nav.popToRoot(); void Promise.resolve(refresh()).catch(() => {});
  } catch (failure) { welcomeError.set(t(connectErrorKey(failure))); }
  finally { scanConnecting.set(null); welcomeBusy.set(false); }
}

export async function connectDirectFromWelcome(target: { id?: string; url: string; label: string; password?: string }) {
  if (welcomeBusy()) return;
  welcomeBusy.set(true); welcomeError.set(null);
  scanConnecting.set({ label: scanConnectingLabel({ kind: 'url', url: target.url }) ?? (target.label || null) });
  try {
    await native<ConnectionEditorSnapshot>('connection.connect', { pairingLink: '', url: target.url, password: target.password ?? '', token: '', label: target.label });
    pendingPasswordTarget.set(null); welcomeController.panel.set(null);
    await loadConnections({ forceReconnect: true }); nav.popToRoot(); void Promise.resolve(refresh()).catch(() => {});
  } catch (failure) {
    const msg = failure instanceof Error ? failure.message : String(failure ?? '');
    if (msg === 'auth_required' && !target.password) { pendingPasswordTarget.set({ id: target.id ?? '', url: target.url, label: target.label }); welcomeError.set(null); }
    else welcomeError.set(t(connectErrorKey(failure)));
  } finally { scanConnecting.set(null); welcomeBusy.set(false); }
}

export async function scanWelcomeConnection(options?: { fromConnectedHome: boolean }) {
  if (welcomeBusy() || welcomeScanInFlight || !canScanQr()) return;
  const route = nav.routes().at(-1);
  // Not the runtime epoch: the first scan's camera permission prompt suspends the runtime.
  const connectionID = app.connection()?.id;
  const current = () => app.connection()?.id === connectionID && nav.routes().at(-1) === route;
  welcomeScanInFlight = true; welcomeError.set(null);
  try {
    const scanned = await native<string>('camera.scan', platform.os === 'android' ? { backLabel: t('header.actions.backAria') } : undefined);
    if (!current() || !scanned) return;
    const parsed = parseDirectOrPairingScan(scanned);
    if (parsed.kind === 'pairing') await redeemFromWelcome(parsed.link);
    else if (parsed.kind === 'url') await connectDirectFromWelcome({ url: parsed.url, label: parsed.url });
    else welcomeError.set(t('mobile.connect.scan.invalid'));
    if (options?.fromConnectedHome && current() && pendingPasswordTarget()) nav.push({ kind: 'connect' });
  } catch (failure) {
    if (current() && !isCameraScanCancelled(failure)) welcomeError.set(t(connectErrorKey(failure)));
  } finally {
    welcomeScanInFlight = false;
    if (options?.fromConnectedHome && current() && welcomeError()) report(new Error(welcomeError()!));
  }
}

async function runWelcomeAction<T>(work: () => Promise<T>, fallback: T): Promise<T> {
  if (welcomeBusy()) return fallback;
  welcomeBusy.set(true); welcomeError.set(null);
  try { return await work(); }
  catch (failure) { welcomeError.set(t(connectErrorKey(failure))); return fallback; }
  finally { welcomeBusy.set(false); }
}

export const welcomeSharedProps: MobileConnectionWelcomeProps = {
  controller: welcomeController, canScanQr, connections: () => app.connections(), isBusy: () => welcomeBusy(),
  error: () => welcomeError(), setError: message => welcomeError.set(message), pendingConnection: () => activePendingWelcome(),
  onScanQr: scanWelcomeConnection, onRedeemPairing: redeemFromWelcome,
  onCancelPending: () => { const hadPw = !!pendingPasswordTarget(); pendingPasswordTarget.set(null); welcomeError.set(null); if (!hadPw && homeSurface().phase === 'welcome') void disconnectConnection().catch(() => {}); },
  onConnectSaved: async saved => {
    if (welcomeBusy()) return;
    welcomeBusy.set(true); welcomeError.set(null);
    try { await switchConnection(saved.id); if (app.online()) nav.popToRoot(); }
    catch (failure) {
      const msg = failure instanceof Error ? failure.message : String(failure ?? '');
      if (msg === 'auth_required' && saved.transport !== 'relay') { await disconnectConnection().catch(() => {}); pendingPasswordTarget.set({ id: saved.id, url: saved.url, label: saved.label }); }
      else if (!appFlag('authExpired', false) && !appFlag('relayAuthFailed', false)) { await disconnectConnection().catch(() => {}); return t(connectErrorKey(failure)); }
    } finally { welcomeBusy.set(false); }
  },
  onSubmitPassword: async password => { const target = pendingPasswordTarget(); if (target) await connectDirectFromWelcome({ id: target.id, url: target.url, label: target.label, password }); },
  onRenameConnection: (id, label) => runWelcomeAction(async () => {
    const editor = record(await native('connection.editor', { id }));
    const snapshot = connectionSnapshotFrom(await native('connection.rename', { id, version: text(editor.version), label: label.trim() }));
    app.connections.set(snapshot.connections);
    if (app.connection()?.id === id) { const updated = snapshot.connections.find(c => c.id === id); if (updated) app.connection.set({ ...updated }); }
    return true;
  }, false),
  onRemoveConnection: id => runWelcomeAction(async () => {
    const wasSelected = app.connection()?.id === id;
    app.connections.set(connectionSnapshotFrom(await native('connection.remove', { id })).connections);
    if (wasSelected) await loadConnections({ forceReconnect: true });
    return true;
  }, false),
};

export function ReauthorizeConnection(props: { edit: ConnectionEditorMutation }) {
  const [form, setForm] = createStore({ link: '', url: props.edit.url ?? '', password: '', credential: '', label: props.edit.label, pending: false, scanning: false, error: '', pasteError: '', advanced: !!props.edit.url });
  const busy = () => form.pending() || form.scanning();
  async function pasteLink() {
    if (busy()) return;
    setForm({ error: '', pasteError: '' });
    try {
      const value = (await Clipboard.readText()).trim();
      if (!value) { setForm('pasteError', t('mobile.connect.link.pasteFallback')); return; }
      setForm({ link: value, ...(parseDirectOrPairingScan(value).kind !== 'pairing' ? { error: t('mobile.connect.link.invalid') } : {}) });
    } catch { setForm('pasteError', t('mobile.connect.link.pasteFallback')); }
  }
  async function scanQr() {
    if (busy()) return;
    const source = nav.routes().at(-1), connectionID = app.connection()?.id;
    setForm({ scanning: true, error: '', pasteError: '' });
    try {
      const raw = await native<string>('camera.scan', platform.os === 'android' ? { backLabel: t('header.actions.backAria') } : undefined);
      if (nav.routes().at(-1) !== source || app.connection()?.id !== connectionID || !raw) return;
      const parsed = parseDirectOrPairingScan(raw);
      if (parsed.kind === 'pairing') await connect({ pairingLink: parsed.link, url: '' });
      else if (parsed.kind === 'url') { setForm({ advanced: true, url: parsed.url }); await connect({ pairingLink: '', url: parsed.url }); }
      else setForm('error', t('mobile.connect.scan.invalid'));
    } catch (failure) { if (!isCameraScanCancelled(failure)) setForm('error', t(connectErrorKey(failure))); }
    finally { setForm('scanning', false); }
  }
  async function connect(scanned?: { pairingLink: string; url: string }) {
    if (form.pending() || (form.scanning() && !scanned)) return;
    setForm({ error: '', pasteError: '', pending: true });
    const activePairingLink = scanned?.pairingLink ?? form.link(), activeUrl = scanned?.url ?? form.url();
    const target = activePairingLink ? scanConnectingLabel({ kind: 'pairing', link: activePairingLink }) : activeUrl ? scanConnectingLabel({ kind: 'url', url: activeUrl }) : null;
    if (scanned) scanConnecting.set({ label: target ?? (form.label().trim() || null) });
    try {
      const snapshot = await native<ConnectionEditorSnapshot>('connection.connect', { id: props.edit.id, version: props.edit.version, pairingLink: activePairingLink, url: activeUrl, password: scanned ? '' : form.password(), token: scanned ? '' : form.credential(), label: form.label() });
      snapshot.connections = connectionSnapshotFrom(snapshot).connections;
      setForm({ link: '', password: '', credential: '' });
      if (snapshot.runtimeInvalidated === true) { await loadConnections({ forceReconnect: true }); nav.popToRoot(); void Promise.resolve(refresh()).catch(() => {}); }
      else { app.connections.set(snapshot.connections); nav.pop(2); }
    } catch (failure) { setForm('error', t(connectErrorKey(failure))); }
    finally { if (scanned) scanConnecting.set(null); setForm('pending', false); }
  }

  return <NavPage title={t('mobile.instances.nativeEditor.reauthorize')} headerBackTitle="" overlayContent class="flex-1" style={settingsCanvasStyle()} fadeColor={settingsPalette().canvas}
    headerRight={<SettingsConfirmButton inNavigationBar testID="connect-submit" status={form.pending() ? 'saving' : undefined} label={t('mobile.connect.connectButton')} disabled={busy() || (!form.link().trim() && !form.url().trim())} onPress={() => { void connect(); }} />}>
    <Scroll class="flex-1" contentStyle={settingsPageContent()} keyboardShouldPersistTaps="handled">
      <SettingsGroup label={t('mobile.connect.link.useLink')} description={t('mobile.connect.link.help')}>
        <SettingsRow layout="stacked"><View class="flex-row items-center gap-2">
          <View class="flex-1 min-w-0"><SettingsTextInput testID="pairing-link" fullWidth inputStyle={{ textAlign: 'left' }} value={form.link()} onChange={value => setForm({ link: value, error: '', pasteError: '' })} autoCapitalize="none" autoCorrect={false} placeholder={t('mobile.connect.link.placeholder')} accessibilityLabel={t('mobile.connect.link.label')} /></View>
          <Button testID="pairing-link-paste" class={navigationIconActionClass('group')} disabled={busy()} accessibilityLabel={t('mobile.connect.link.paste')} onPress={() => { void pasteLink(); }}><Icon name="clipboard" size={18} /></Button>
        </View></SettingsRow>
        <If when={canScanQr()}><SettingsRow separated><Button testID="connect-scan-qr" class={`${settingsActionCompact} flex-row gap-2`} disabled={busy()} onPress={() => { void scanQr(); }}><Icon name="scan-2" size={18} /><Text class="text-sm font-medium text-foreground">{t('mobile.connect.scanQr')}</Text></Button></SettingsRow></If>
      </SettingsGroup>
      <SettingsGroup>
        <SettingsToggleRow label={t('mobile.connect.manual.toggle')} checked={form.advanced()} disabled={busy()} onChange={value => setForm('advanced', value)} />
        <If when={form.advanced()}>
          <SettingsRow label={t('mobile.connect.url.label')} layout="stacked" separated><SettingsTextInput testID="server-url" fullWidth inputStyle={{ textAlign: 'left' }} value={form.url()} onChange={value => setForm({ url: value, error: '' })} keyboardType="url" autoCapitalize="none" autoCorrect={false} accessibilityLabel={t('mobile.connect.url.label')} /></SettingsRow>
          <SettingsRow label={t('mobile.instances.label.label')} separated><SettingsTextInput value={form.label()} onChange={value => setForm('label', value)} placeholder={t('mobile.instances.label.placeholder')} accessibilityLabel={t('mobile.instances.label.label')} /></SettingsRow>
          <SettingsRow label={t('mobile.connect.password.label')} separated><SettingsTextInput masked value={form.password()} onChange={value => setForm({ password: value, error: '' })} accessibilityLabel={t('mobile.connect.password.label')} /></SettingsRow>
          <SettingsRow label={t('mobile.connect.token.label')} separated><SettingsTextInput masked value={form.credential()} onChange={value => setForm({ credential: value, error: '' })} autoCapitalize="none" autoCorrect={false} accessibilityLabel={t('mobile.connect.token.label')} /></SettingsRow>
        </If>
      </SettingsGroup>
      <If when={app.connections().length > 0}><SettingsGroup label={t('mobile.connect.saved.title')}>
        <Each of={app.connections()}>{(connection, index) => (
          <SettingsRow label={connection().label} description={connection().url} separated={index() > 0} labelDisabled={busy()} onLabelPress={() => {
            setForm({ error: '', pending: true });
            void (async () => { try { await switchConnection(connection().id); nav.popToRoot(); } catch (failure) { setForm('error', t(connectErrorKey(failure))); } finally { setForm('pending', false); } })();
          }}><If when={connection().transport === 'relay'}><Text class="text-xs text-muted-foreground">{t('mobile.connect.relay.badge')}</Text></If></SettingsRow>
        )}</Each>
      </SettingsGroup></If>
    </Scroll>
    <SettingsErrorToast testID="connect-error" title={form.error() || form.pasteError()} />
  </NavPage>;
}

export function AddConnectionPage(props: { route: Extract<Route, { kind: 'connect' }> }) {
  const controller = createWelcomeUiController();
  if (props.route.link) { controller.pairingLink.set(props.route.link); controller.panel.set('more'); }
  cleanup(() => { pendingPasswordTarget.set(null); });
  return <NavPage title={t('mobile.connect.welcome.title')} headerBackTitle="" class="flex-1 bg-background"><MobileConnectionWelcome {...welcomeSharedProps} controller={controller} visible={() => nav.routes().at(-1) === props.route} /></NavPage>;
}
