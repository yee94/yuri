import { cleanup, Clipboard, computed, platform, Scroll, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { formatTandemLogin, type TandemLogin } from '../ui/src/lib/tandemLogin';
import { nav, type Route } from './app-navigation';
import type { ConnectionEditorMutation, ConnectionEditorSnapshot } from './connection-editor-core';
import type { ToastMessage } from './error-notice';
import { t } from './i18n';
import { Icon } from './Icon';
import { createStore } from './kit';
import { connectErrorKey, isCameraScanCancelled, isSwarmAccountSignedIn, loginTicketErrorKey, parseLoginLink } from './mobile-init-model';
import { isMobileSwarmSelected, resolveMobileHomeSurfacePhase, resolveMobileSwarmIdentity } from './mobile-swarm-home';
import { createWelcomeUiController, MobileConnectionWelcome, type MobileConnectionWelcomeProps, type SwarmWelcomeMode, type MobileWelcomeSwarmProps, type PendingWelcomeConnection } from './mobile-welcome';
import { record, text } from './model';
import { navigationIconActionClass } from './navigation-actions';
import { NavPage } from './navigation-page';
import { connectionSnapshotFrom, native } from './runtime';
import { SettingsConfirmButton, SettingsErrorToast, SettingsGroup, SettingsRow, SettingsTextInput, SettingsToggleRow, settingsActionCompact, settingsCanvasStyle, settingsPageContent, settingsPalette } from './settings-controls';
import { app, disconnectConnection, getNativeSwarmTransport, hadSwarmSelection, loadConnections, refresh, refreshSwarmStatus, retireSwarmAccount, swarmStatus, switchConnection } from './state';
import { formatSwarmRecovery, parseSwarmRecovery, recoverSwarmAccount } from './swarm-account-input';
import { configureSwarm, swarmAccountAction } from './swarm-bridge';

export const RECOVERY_DELAY_MS = 8000;
export const welcomeController = createWelcomeUiController();
const welcomeBusy = signal(false);
let welcomeScanInFlight = false;
let loginRedeemInFlight = false;
export const canScanQr = signal(false);
export const welcomeError = signal<string | null>(null);
export const loginNotice = signal<ToastMessage | null>(null);
export const pendingPasswordTarget = signal<{ id: string; url: string; label: string } | null>(null);
export const scanConnecting = signal<{ label: string | null } | null>(null);
export const recoveryElapsed = signal(false);

// Mobile first-login & Tandem Swarm account entry state (Y1 / Y3, zero VPN)
const [swarmForm, setSwarmForm] = createStore({
  mode: 'signIn' as SwarmWelcomeMode,
  inviteInput: '',
  accountId: '',
  recoveryInput: '',
  directoryUrl: '',
  issuerId: '',
  relayUrl: '',
  busy: false,
  error: null as string | null,
  pendingJoinRequestId: null as string | null,
  dismissedPendingId: null as string | null,
  recoveryBundle: null as string | null,
});

export const hasPendingSwarmRecoveryKey = () => Boolean(swarmForm.recoveryBundle());

function enterSwarmProjects() {
  welcomeController.pairingLink.set('');
  welcomeController.panel.set(null);
  pendingPasswordTarget.set(null);
  app.tab.set(0);
  if (nav.routes().length > 1) nav.popToRoot();
}

function notifyLoginError(message: string, options?: { toast?: boolean; setSwarm?: boolean }) {
  welcomeError.set(message);
  if (options?.setSwarm) setSwarmForm('error', message);
  if (options?.toast) loginNotice.set({ kind: 'error', title: message });
}

async function refreshWelcomeSwarm() {
  try {
    const st = await refreshSwarmStatus();
    if (!st.usingBuiltInProfile) {
      if (st.directoryUrl && !swarmForm.directoryUrl()) setSwarmForm('directoryUrl', st.directoryUrl);
      if (st.issuerId && !swarmForm.issuerId()) setSwarmForm('issuerId', st.issuerId);
      if (st.relayUrl && !swarmForm.relayUrl()) setSwarmForm('relayUrl', st.relayUrl);
    }
    if (st.pendingJoinRequestId) {
      if (st.pendingJoinRequestId !== swarmForm.dismissedPendingId()) {
        setSwarmForm('pendingJoinRequestId', st.pendingJoinRequestId);
      }
    } else {
      setSwarmForm({ pendingJoinRequestId: null, dismissedPendingId: null });
    }
    if (st.connected) {
      setSwarmForm({ pendingJoinRequestId: null, dismissedPendingId: null });
      const transport = getNativeSwarmTransport();
      if (transport) {
        await Promise.allSettled([
          transport.startWatch('catalog', 1),
          transport.startWatch('session', 1),
        ]);
      }
      // Preserve one-time recovery confirmation right after register; otherwise close welcome sheet and enter ProjectsHome.
      if (!swarmForm.recoveryBundle()) {
        enterSwarmProjects();
      }
    }
  } catch {
    // Truthful status fallback handled by readSwarmStatus().
  }
}

async function runSwarmWelcomeAction(work: () => Promise<void>) {
  if (swarmForm.busy()) return;
  setSwarmForm({ busy: true, error: null });
  try {
    await work();
  } catch (failure) {
    const msg = failure instanceof Error ? failure.message : String(failure ?? 'Swarm action failed');
    setSwarmForm('error', msg);
  } finally {
    setSwarmForm('busy', false);
  }
}

let claimingJoin = false;
const welcomeSwarmProps: MobileWelcomeSwarmProps = {
  status: swarmStatus,
  mode: () => swarmForm.mode(),
  setMode: mode => setSwarmForm({ mode, error: null }),
  busy: () => swarmForm.busy(),
  error: () => swarmForm.error(),
  setError: message => setSwarmForm('error', message),
  pendingJoinRequestId: () => {
    const id = swarmForm.pendingJoinRequestId() || swarmStatus().pendingJoinRequestId;
    return id && id !== swarmForm.dismissedPendingId() && !swarmStatus().connected ? id : null;
  },
  recoveryBundle: () => swarmForm.recoveryBundle(),
  inviteInput: () => swarmForm.inviteInput(),
  setInviteInput: value => setSwarmForm({ inviteInput: value, error: null }),
  accountId: () => swarmForm.accountId(),
  setAccountId: value => setSwarmForm({ accountId: value, error: null }),
  recoveryInput: () => swarmForm.recoveryInput(),
  setRecoveryInput: value => setSwarmForm({ recoveryInput: value, error: null }),
  directoryUrl: () => swarmForm.directoryUrl(),
  setDirectoryUrl: value => setSwarmForm({ directoryUrl: value, error: null }),
  issuerId: () => swarmForm.issuerId(),
  setIssuerId: value => setSwarmForm({ issuerId: value, error: null }),
  relayUrl: () => swarmForm.relayUrl(),
  setRelayUrl: value => setSwarmForm({ relayUrl: value, error: null }),
  onRefresh: refreshWelcomeSwarm,
  onSaveDirectory: () => runSwarmWelcomeAction(async () => {
    const directoryUrl = swarmForm.directoryUrl().trim();
    const issuerId = swarmForm.issuerId().trim().toLowerCase();
    const relayUrl = swarmForm.relayUrl().trim();
    await configureSwarm({
      directoryUrl,
      issuerId,
      ...(relayUrl ? { relayUrl } : {}),
    });
    setSwarmForm({
      mode: 'signIn',
      pendingJoinRequestId: null,
      dismissedPendingId: null,
    });
    await refreshWelcomeSwarm();
  }),
  onUseBuiltIn: () => runSwarmWelcomeAction(async () => {
    await configureSwarm({ useBuiltIn: true });
    setSwarmForm({
      directoryUrl: '',
      issuerId: '',
      relayUrl: '',
      mode: 'signIn',
      pendingJoinRequestId: null,
      dismissedPendingId: null,
    });
    await refreshWelcomeSwarm();
  }),
  onSignIn: async () => {
    const raw = swarmForm.inviteInput().trim();
    if (parseLoginLink(raw).kind !== 'login') {
      setSwarmForm('error', t('settings.swarm.login.invalid'));
      return;
    }
    await redeemFromWelcome(raw, { fromSheet: true, clearDraft: () => setSwarmForm('inviteInput', '') });
  },
  onRegister: () => runSwarmWelcomeAction(async () => {
    const accountId = swarmForm.accountId().trim();
    if (!accountId) {
      setSwarmForm('error', t('settings.swarm.account.accountIdRequired'));
      return;
    }
    const res = record(await swarmAccountAction('register', { accountId }));
    const networkId = text(res.networkId) || text(record(res.self).networkId);
    const accountRecoveryKey = text(res.accountRecoveryKey);
    const rawEpoch = res.membershipEpoch;
    const membershipEpoch =
      typeof rawEpoch === 'number' && Number.isSafeInteger(rawEpoch) && rawEpoch >= 1 ? rawEpoch : 1;
    const bundle = networkId && accountRecoveryKey
      ? formatSwarmRecovery({ accountId, networkId, accountRecoveryKey, membershipEpoch })
      : accountRecoveryKey || null;
    setSwarmForm({
      pendingJoinRequestId: null,
      dismissedPendingId: null,
      recoveryBundle: bundle,
      accountId: '',
    });
    await refreshWelcomeSwarm();
  }),
  onRecover: () => runSwarmWelcomeAction(async () => {
    const parsed = parseSwarmRecovery(swarmForm.recoveryInput());
    if (!parsed) {
      setSwarmForm('error', t('settings.swarm.account.invalidRecovery'));
      return;
    }
    await recoverSwarmAccount(parsed.expectedEpoch, expectedEpoch =>
      swarmAccountAction('recover', { ...parsed, expectedEpoch }),
    );
    setSwarmForm({
      pendingJoinRequestId: null,
      dismissedPendingId: null,
      recoveryInput: '',
      recoveryBundle: null,
    });
    await refreshWelcomeSwarm();
  }),
  onConfirmRecovery: () => {
    setSwarmForm('recoveryBundle', null);
    welcomeController.panel.set(null);
  },
  onCancelPending: () => {
    const current = swarmForm.pendingJoinRequestId() || swarmStatus().pendingJoinRequestId || null;
    setSwarmForm({
      pendingJoinRequestId: null,
      dismissedPendingId: current,
      error: null,
      mode: 'signIn',
    });
  },
  onClaimDecision: async current => {
    const id = welcomeSwarmProps.pendingJoinRequestId();
    if (!id || claimingJoin || swarmForm.busy() || loginRedeemInFlight) return;
    claimingJoin = true;
    try {
      const res = record(await swarmAccountAction('claimDecision', { joinRequestId: id }));
      if (!current() || welcomeSwarmProps.pendingJoinRequestId() !== id || loginRedeemInFlight) return;
      const state = text(res.state);
      if (state === 'active') {
        await refreshWelcomeSwarm();
      } else if (state === 'expired' || state === 'rejected') {
        setSwarmForm({ pendingJoinRequestId: null, dismissedPendingId: id, inviteInput: '' });
        welcomeError.set(t(state === 'expired' ? 'settings.swarm.joinPending.expired' : 'settings.swarm.joinPending.rejected'));
        await refreshWelcomeSwarm();
      }
    } catch {
      // A transient directory failure leaves the request pending for the next foreground check.
    } finally {
      claimingJoin = false;
    }
  },
  onSignOut: () => runSwarmWelcomeAction(async () => {
    const prev = swarmStatus();
    await swarmAccountAction('signOut', { confirmRecoveryOrTransfer: true });
    const prevIdentity = resolveMobileSwarmIdentity(prev);
    if (prevIdentity) {
      await retireSwarmAccount(prevIdentity);
    }
    setSwarmForm({
      pendingJoinRequestId: null,
      dismissedPendingId: null,
      recoveryBundle: null,
      mode: 'signIn',
    });
    await refreshWelcomeSwarm();
  }),
};

const appFlag = (key: 'connectionsReady' | 'authExpired' | 'relayAuthFailed' | 'everConnectedForHost', fallback: boolean) =>
  (app as unknown as Record<string, (() => boolean) | undefined>)[key]?.() ?? fallback;

export const homeSurface = computed(() => {
  if (swarmForm.recoveryBundle()) {
    return { phase: 'welcome' as const, hasSaved: false, latest: null };
  }
  return resolveMobileHomeSurfacePhase({
    connectionsReady: appFlag('connectionsReady', true), connection: app.connection(), connections: app.connections(),
    online: app.online(), authExpired: appFlag('authExpired', false), relayAuthFailed: appFlag('relayAuthFailed', false),
    everConnectedForHost: appFlag('everConnectedForHost', false), recoveryElapsed: recoveryElapsed(),
    swarmStatus: swarmStatus(),
    previousSwarmSelected: hadSwarmSelection(),
  });
});
export const activePendingWelcome = computed((): PendingWelcomeConnection => {
  const pw = pendingPasswordTarget();
  if (pw) return { id: pw.id, label: pw.label, reason: 'password' };
  const s = homeSurface(), conn = app.connection();
  return s.phase === 'welcome' && s.pendingReason === 'pairing' && conn ? { id: conn.id, label: conn.label, reason: 'pairing' } : null;
});
export const pendingWelcomeConnection = activePendingWelcome;
export function resetWelcomeTransient() { welcomeController.resetAll(); pendingPasswordTarget.set(null); }

export async function handleTandemLogin(
  login: TandemLogin,
  options: {
    source: 'deeplink' | 'scan' | 'paste';
    fromConnectedHome?: boolean;
    fromSheet?: boolean;
    openSwarmPanel?: () => void;
    clearDraft?: () => void;
  },
): Promise<boolean> {
  if (loginRedeemInFlight || welcomeBusy() || swarmForm.busy()) return false;
  loginRedeemInFlight = true;
  const shouldToast = Boolean(options?.fromConnectedHome || options?.source === 'deeplink' || homeSurface().phase === 'connected');
  try {
    const status = await refreshSwarmStatus().catch(() => swarmStatus());
    if (isSwarmAccountSignedIn(status)) {
      welcomeController.pairingLink.set('');
      options?.clearDraft?.();
      notifyLoginError(t('settings.swarm.login.alreadySignedIn'), { toast: shouldToast, setSwarm: true });
      return false;
    }
    if (status.issuerId && status.issuerId.toLowerCase() !== login.issuerId.toLowerCase()) {
      welcomeController.pairingLink.set('');
      options?.clearDraft?.();
      notifyLoginError(t('settings.swarm.login.invalid'), { toast: shouldToast, setSwarm: true });
      return false;
    }
    if (options?.source === 'deeplink') {
      // External links may prepare a login, but only an in-app action can spend the ticket.
      if (swarmForm.inviteInput() || swarmForm.recoveryBundle() || swarmForm.pendingJoinRequestId()) return false;
      setSwarmForm({ mode: 'signIn', inviteInput: formatTandemLogin(login), error: null });
      if (homeSurface().phase === 'welcome') welcomeController.panel.set('swarm');
      else nav.push({ kind: 'connect', initialPanel: 'swarm' });
      return true;
    }
    welcomeBusy.set(true);
    welcomeError.set(null);
    setSwarmForm({ busy: true, error: null });
    const res = record(await swarmAccountAction('redeemLoginTicket', {
      ticket: login.ticket,
      issuerId: login.issuerId,
    }));
    welcomeController.pairingLink.set('');
    options?.clearDraft?.();
    const nextState = text(res.state);
    const jr = record(res.joinRequest);
    const requestId = text(jr.requestId) || text(res.pendingJoinRequestId) || null;
    setSwarmForm({
      mode: 'signIn',
      pendingJoinRequestId: nextState === 'pending' ? requestId : null,
      recoveryBundle: null,
      dismissedPendingId: null,
      error: null,
    });
    await refreshWelcomeSwarm();
    if (isMobileSwarmSelected(swarmStatus())) {
      enterSwarmProjects();
      return true;
    }
    if (homeSurface().phase === 'welcome') {
      welcomeController.panel.set(null);
    } else if (!options?.openSwarmPanel && !options?.fromSheet && nav.routes().at(-1)?.kind !== 'connect') {
      nav.push({ kind: 'connect', initialPanel: 'swarm' });
    }
    return true;
  } catch (failure) {
    const message = t(loginTicketErrorKey(failure));
    notifyLoginError(message, { toast: shouldToast, setSwarm: true });
    return false;
  } finally {
    welcomeBusy.set(false);
    setSwarmForm('busy', false);
    loginRedeemInFlight = false;
  }
}

export async function redeemFromWelcome(
  link: string,
  options?: { fromSheet?: boolean; openSwarmPanel?: () => void; clearDraft?: () => void },
) {
  const parsed = parseLoginLink(link);
  if (parsed.kind !== 'login') {
    welcomeError.set(t('settings.swarm.login.invalid'));
    return;
  }
  await handleTandemLogin(parsed.login, { source: 'paste', ...options });
}

export async function connectDirectFromWelcome(target: { id?: string; url: string; label: string; password?: string }) {
  if (welcomeBusy()) return;
  welcomeBusy.set(true); welcomeError.set(null);
  scanConnecting.set({ label: target.url.replace(/^https?:\/\//i, '').replace(/\/+$/, '') || target.label || null });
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

export async function scanWelcomeConnection(options?: {
  fromConnectedHome?: boolean;
  openSwarmPanel?: () => void;
  clearDraft?: () => void;
}) {
  if (welcomeBusy() || welcomeScanInFlight || loginRedeemInFlight || !canScanQr()) return;
  const route = nav.routes().at(-1);
  // Not the runtime epoch: the first scan's camera permission prompt suspends the runtime.
  const connectionID = app.connection()?.id;
  const current = () => app.connection()?.id === connectionID && nav.routes().at(-1) === route;
  welcomeScanInFlight = true; welcomeError.set(null); setSwarmForm('error', null);
  let scannedLogin: TandemLogin | null = null;
  try {
    const scanned = await native<string>('camera.scan', platform.os === 'android' ? { backLabel: t('header.actions.backAria') } : undefined);
    if (!current() || !scanned) return;
    const parsed = parseLoginLink(scanned);
    if (parsed.kind === 'login') scannedLogin = parsed.login;
    else {
      const message = t('settings.swarm.login.invalid');
      welcomeError.set(message);
      if (welcomeController.panel() === 'swarm') setSwarmForm('error', message);
      if (options?.fromConnectedHome) loginNotice.set({ kind: 'error', title: message });
    }
  } catch (failure) {
    if (current() && !isCameraScanCancelled(failure)) {
      const message = t(loginTicketErrorKey(failure));
      welcomeError.set(message);
      if (welcomeController.panel() === 'swarm') setSwarmForm('error', message);
      if (options?.fromConnectedHome) loginNotice.set({ kind: 'error', title: message });
    }
  } finally {
    welcomeScanInFlight = false;
  }
  if (scannedLogin && current()) {
    await handleTandemLogin(scannedLogin, {
      source: 'scan',
      fromConnectedHome: options?.fromConnectedHome,
      openSwarmPanel: options?.openSwarmPanel,
      clearDraft: options?.clearDraft,
    });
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
  swarm: welcomeSwarmProps,
  onScanQr: scanWelcomeConnection, onRedeemPairing: link => redeemFromWelcome(link, { fromSheet: true }),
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
      setForm({ link: value, ...(parseLoginLink(value).kind !== 'login' ? { error: t('settings.swarm.login.invalid') } : {}) });
    } catch { setForm('pasteError', t('mobile.connect.link.pasteFallback')); }
  }
  async function scanQr() {
    if (busy()) return;
    const source = nav.routes().at(-1), connectionID = app.connection()?.id;
    setForm({ scanning: true, error: '', pasteError: '' });
    let scannedLogin: TandemLogin | null = null;
    try {
      const raw = await native<string>('camera.scan', platform.os === 'android' ? { backLabel: t('header.actions.backAria') } : undefined);
      if (nav.routes().at(-1) !== source || app.connection()?.id !== connectionID || !raw) return;
      const parsed = parseLoginLink(raw);
      if (parsed.kind === 'login') scannedLogin = parsed.login;
      else setForm('error', t('settings.swarm.login.invalid'));
    } catch (failure) { if (!isCameraScanCancelled(failure)) setForm('error', t(loginTicketErrorKey(failure))); }
    finally { setForm('scanning', false); }
    if (scannedLogin && nav.routes().at(-1) === source && app.connection()?.id === connectionID) {
      await handleTandemLogin(scannedLogin, { source: 'scan', clearDraft: () => setForm('link', '') });
    }
  }
  async function connect() {
    if (form.pending() || form.scanning()) return;
    const rawLink = form.link().trim();
    if (rawLink) {
      const parsed = parseLoginLink(rawLink);
      if (parsed.kind !== 'login') {
        setForm('error', t('settings.swarm.login.invalid'));
        return;
      }
      await handleTandemLogin(parsed.login, { source: 'paste', clearDraft: () => setForm('link', '') });
      return;
    }
    setForm({ error: '', pasteError: '', pending: true });
    const activeUrl = form.url();
    try {
      const snapshot = await native<ConnectionEditorSnapshot>('connection.connect', { id: props.edit.id, version: props.edit.version, pairingLink: '', url: activeUrl, password: form.password(), token: form.credential(), label: form.label() });
      snapshot.connections = connectionSnapshotFrom(snapshot).connections;
      setForm({ link: '', password: '', credential: '' });
      if (snapshot.runtimeInvalidated === true) { await loadConnections({ forceReconnect: true }); nav.popToRoot(); void Promise.resolve(refresh()).catch(() => {}); }
      else { app.connections.set(snapshot.connections); nav.pop(2); }
    } catch (failure) { setForm('error', t(connectErrorKey(failure))); }
    finally { setForm('pending', false); }
  }

  return <NavPage title={t('mobile.instances.nativeEditor.reauthorize')} headerBackTitle="" overlayContent class="flex-1" style={settingsCanvasStyle()} fadeColor={settingsPalette().canvas}
    headerRight={<SettingsConfirmButton inNavigationBar testID="connect-submit" status={form.pending() ? 'saving' : undefined} label={t('mobile.connect.connectButton')} disabled={busy() || (!form.link().trim() && !form.url().trim())} onPress={() => { void connect(); }} />}>
    <Scroll class="flex-1" contentStyle={settingsPageContent()} keyboardShouldPersistTaps="handled">
      <SettingsGroup label={t('settings.swarm.login.paste')} description={t('settings.swarm.login.confirmHint')}>
        <SettingsRow layout="stacked"><View class="flex-row items-center gap-2">
          <View class="flex-1 min-w-0"><SettingsTextInput testID="pairing-link" fullWidth inputStyle={{ textAlign: 'left' }} value={form.link()} onChange={value => setForm({ link: value, error: '', pasteError: '' })} autoCapitalize="none" autoCorrect={false} placeholder={t('settings.swarm.login.link')} accessibilityLabel={t('settings.swarm.login.link')} /></View>
          <Button testID="pairing-link-paste" class={navigationIconActionClass('group')} disabled={busy()} accessibilityLabel={t('settings.swarm.login.paste')} onPress={() => { void pasteLink(); }}><Icon name="clipboard" size={18} /></Button>
        </View></SettingsRow>
        <If when={canScanQr()}><SettingsRow separated><Button testID="connect-scan-qr" class={`${settingsActionCompact} flex-row gap-2`} disabled={busy()} onPress={() => { void scanQr(); }}><Icon name="scan-2" size={18} /><Text class="text-sm font-medium text-foreground">{t('settings.swarm.login.scan')}</Text></Button></SettingsRow></If>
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
  if (props.route.initialPanel === 'swarm') {
    if (!welcomeSwarmProps.pendingJoinRequestId()) controller.panel.set('swarm');
    void welcomeSwarmProps.onRefresh();
  }
  cleanup(() => { pendingPasswordTarget.set(null); setSwarmForm('inviteInput', ''); });
  return <NavPage title={t('mobile.connect.welcome.title')} headerBackTitle="" class="flex-1 bg-background"><MobileConnectionWelcome {...welcomeSharedProps} controller={controller}
    onScanQr={() => scanWelcomeConnection({ openSwarmPanel: () => controller.panel.set('swarm'), clearDraft: () => controller.pairingLink.set('') })}
    onRedeemPairing={link => redeemFromWelcome(link, { fromSheet: true, openSwarmPanel: () => controller.panel.set('swarm'), clearDraft: () => controller.pairingLink.set('') })}
    visible={() => nav.routes().at(-1) === props.route} /></NavPage>;
}
