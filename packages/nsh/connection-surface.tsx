import { cleanup, computed, effect, lifecycle, platform, signal, Storage } from 'nsh';
import { formatTandemLogin, parseTandemEnrollment, type TandemEnrollment, type TandemLogin } from '../ui/src/lib/tandemLogin';
import { nav, type Route } from './app-navigation';
import type { ToastMessage } from './error-notice';
import { t } from './i18n';
import { connectMobileCatalogDevice } from './mobile-swarm-client';
import { createInterval, createStore } from './kit';
import { sha256Hex } from './swarm-catalog-client';
import { isCameraScanCancelled, isSwarmAccountSignedIn, loginTicketErrorKey, parseLoginLink } from './mobile-init-model';
import { isMobileSwarmSelected, resolveMobileHomeSurfacePhase, resolveMobileSwarmIdentity } from './mobile-swarm-home';
import { createWelcomeUiController, MobileConnectionWelcome, WelcomeDevicePage, type MobileConnectionWelcomeProps, type MobileWelcomeSwarmProps } from './mobile-welcome';
import { record, text } from './model';
import { NavPage } from './navigation-page';
import { native } from './runtime';
import { app, getNativeSwarmTransport, refreshSwarmStatus, swarmStatus } from './state';
import { configureSwarm, swarmAccountAction } from './swarm-bridge';

export const welcomeController = createWelcomeUiController();
const welcomeBusy = signal(false);
let welcomeScanInFlight = false;
let loginRedeemInFlight = false;
export const canScanQr = signal(false);
export const welcomeError = signal<string | null>(null);
export const loginNotice = signal<ToastMessage | null>(null);

// Mobile first-login & Tandem Swarm account entry state (Y1 / Y3, zero VPN)
const [swarmForm, setSwarmForm] = createStore({
  pendingJoinRequestId: null as string | null,
  dismissedPendingId: null as string | null,
});

function enterSwarmProjects(preserveNavigation = false) {
  welcomeController.pairingLink.set('');
  welcomeController.panel.set(null);

  const routes = nav.routes();
  if (preserveNavigation && routes.length > 1 && routes.at(-1)?.kind !== 'connect') return;
  app.tab.set(0);
  if (routes.length > 1) nav.popToRoot();
}

function notifyLoginError(message: string, options?: { toast?: boolean; }) {
  welcomeError.set(message);
  if (options?.toast) loginNotice.set({ kind: 'error', title: message });
}

async function refreshWelcomeSwarm(preserveNavigation = false) {
  try {
    const st = await refreshSwarmStatus();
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
      enterSwarmProjects(preserveNavigation);
    }
  } catch {
    // Truthful status fallback handled by readSwarmStatus().
  }
}

let claimingJoin = false;
const dismissedJoinKey = 'yuri.swarm.dismissedJoin';
const dismissedJoin = signal<string | null | undefined>(undefined);
const joinFingerprint = (id: string) => sha256Hex(new TextEncoder().encode(`${swarmStatus().issuerId ?? ''}:${id}`));

export function observeMobileApproval() {
  let active = true;
  let readingDismissal = false;
  cleanup(() => { active = false; });
  effect(() => {
    if (lifecycle() !== 'active' || !swarmStatus().pendingJoinRequestId || dismissedJoin() !== undefined || readingDismissal) return;
    readingDismissal = true;
    void Storage.getItem(dismissedJoinKey).then(value => {
      if (active && dismissedJoin() === undefined) dismissedJoin.set(value ?? null);
    }).catch(() => { /* Retry on the next foreground status refresh before resuming a stored request. */ })
      .finally(() => { readingDismissal = false; });
  });
  createInterval(() => {
    const id = welcomeSwarmProps.pendingJoinRequestId();
    if (id && !welcomeController.isScanning() && !welcomeScanInFlight) {
      void welcomeSwarmProps.onClaimDecision(() => active && welcomeSwarmProps.pendingJoinRequestId() === id && lifecycle() === 'active');
    }
  }, () => welcomeSwarmProps.pendingJoinRequestId() ? 1500 : false);
}

const welcomeSwarmProps: MobileWelcomeSwarmProps = {
  status: swarmStatus,
  scope: () => {
    const self = resolveMobileSwarmIdentity(swarmStatus());
    return self ? JSON.stringify([self.issuerId, self.accountId, self.networkId, self.deviceId, self.instanceId]) : null;
  },
  async connect(deviceId, current) {
    const bridge = getNativeSwarmTransport();
    if (!bridge) return false;
    const ok = await connectMobileCatalogDevice({ router: null, transport: bridge.transport, startWatch: bridge.startWatch, status: swarmStatus() }, deviceId,
      () => current() && bridge === getNativeSwarmTransport() && swarmStatus().devices.some(device => device.deviceId === deviceId));
    if (ok && current()) enterSwarmProjects();
    return ok;
  },
  pendingJoinRequestId: () => {
    const id = swarmForm.pendingJoinRequestId() || swarmStatus().pendingJoinRequestId;
    if (!id || id === swarmForm.dismissedPendingId() || swarmStatus().connected) return null;
    const dismissed = dismissedJoin();
    if (dismissed === undefined && !swarmForm.pendingJoinRequestId()) return null;
    return dismissed && dismissed === joinFingerprint(id) ? null : id;
  },
  onCancelPending: () => {
    const current = swarmForm.pendingJoinRequestId() || swarmStatus().pendingJoinRequestId || null;
    setSwarmForm({
      pendingJoinRequestId: null,
      dismissedPendingId: current,
    });
    if (current) {
      const fingerprint = joinFingerprint(current);
      dismissedJoin.set(fingerprint);
      void Storage.setItem(dismissedJoinKey, fingerprint).catch(() => {});
    }
  },
  onClaimDecision: async current => {
    const id = welcomeSwarmProps.pendingJoinRequestId();
    if (!id || claimingJoin || welcomeBusy() || loginRedeemInFlight) return;
    claimingJoin = true;
    try {
      const res = record(await swarmAccountAction('claimDecision', { joinRequestId: id }));
      if (!current() || welcomeSwarmProps.pendingJoinRequestId() !== id || loginRedeemInFlight) return;
      const state = text(res.state);
      if (state === 'active') {
        await refreshWelcomeSwarm(true);
      } else if (state === 'expired' || state === 'rejected') {
        setSwarmForm({ pendingJoinRequestId: null, dismissedPendingId: id });
        welcomeError.set(t(state === 'expired' ? 'settings.swarm.joinPending.expired' : 'settings.swarm.joinPending.rejected'));
        await refreshWelcomeSwarm();
      }
    } catch {
      // A transient directory failure leaves the request pending for the next foreground check.
    } finally {
      claimingJoin = false;
    }
  },
};

export const homeSurface = computed(() => {
  return resolveMobileHomeSurfacePhase({
    connectionsReady: app.connectionsReady(),
    swarmStatus: swarmStatus(),
  });
});
export function resetWelcomeTransient() { welcomeController.resetAll(); }

export async function handleTandemLogin(
  login: TandemLogin | TandemEnrollment,
  options: {
    source: 'deeplink' | 'scan' | 'paste';
    fromConnectedHome?: boolean;
    fromSheet?: boolean;
    openSwarmPanel?: () => void;
    clearDraft?: () => void;
  },
): Promise<boolean> {
  if (loginRedeemInFlight || welcomeBusy()) return false;
  loginRedeemInFlight = true;
  const shouldToast = Boolean(options?.fromConnectedHome || options?.source === 'deeplink' || homeSurface().phase === 'connected');
  try {
    const status = await refreshSwarmStatus();
    if (isSwarmAccountSignedIn(status)) {
      welcomeController.pairingLink.set('');
      options?.clearDraft?.();
      notifyLoginError(t('settings.swarm.login.alreadySignedIn'), { toast: shouldToast });
      return false;
    }
    if (status.issuerId && status.issuerId.toLowerCase() !== login.issuerId.toLowerCase()) {
      welcomeController.pairingLink.set('');
      options?.clearDraft?.();
      notifyLoginError(t('settings.swarm.login.invalid'), { toast: shouldToast });
      return false;
    }
    if (options?.source === 'deeplink') {
      if (!('ticket' in login)) return false;
      // External links may prepare a login, but only an in-app action can spend the ticket.
      if (welcomeController.pairingLink() || welcomeSwarmProps.pendingJoinRequestId()) return false;
      welcomeError.set(null);
      welcomeController.pairingLink.set(formatTandemLogin(login));
      if (homeSurface().phase === 'welcome') welcomeController.panel.set('more');
      else nav.push({ kind: 'connect', initialPanel: 'swarm' });
      return true;
    }
    welcomeBusy.set(true);
    welcomeError.set(null);
    if ('directoryUrl' in login && !status.issuerId) {
      if (status.accountState !== 'unconfigured' || status.hasBuiltInProfile || status.pendingJoinRequestId) throw new Error('invalid_argument');
      const configured = await configureSwarm({ directoryUrl: login.directoryUrl, issuerId: login.issuerId });
      if (configured.issuerId !== login.issuerId || isSwarmAccountSignedIn(configured)) throw new Error('invalid_argument');
    }
    const res = record('ticket' in login ? await swarmAccountAction('redeemLoginTicket', {
      ticket: login.ticket,
      issuerId: login.issuerId,
    }) : await swarmAccountAction('signIn', {
      accountId: login.accountId,
      networkId: login.networkId,
    }));
    welcomeController.pairingLink.set('');
    options?.clearDraft?.();
    const nextState = text(res.state);
    const jr = record(res.joinRequest);
    const requestId = text(jr.requestId) || text(res.pendingJoinRequestId) || null;
    setSwarmForm({
      pendingJoinRequestId: nextState === 'pending' ? requestId : null,
      dismissedPendingId: null,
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
    notifyLoginError(message, { toast: shouldToast });
    return false;
  } finally {
    welcomeBusy.set(false);
    loginRedeemInFlight = false;
  }
}

export async function redeemFromWelcome(
  link: string,
  options?: { fromSheet?: boolean; openSwarmPanel?: () => void; clearDraft?: () => void },
) {
  const parsed = parseLoginLink(link);
  const enrollment = parseTandemEnrollment(link);
  if (enrollment) {
    await handleTandemLogin(enrollment, { source: 'paste', ...options });
    return;
  }
  if (parsed.kind !== 'login') {
    welcomeError.set(t('settings.swarm.login.invalid'));
    return;
  }
  await handleTandemLogin(parsed.login, { source: 'paste', ...options });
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
  welcomeScanInFlight = true; welcomeError.set(null);
  let scannedLogin: TandemLogin | null = null;
  try {
    const scanned = await native<string>('camera.scan', platform.os === 'android' ? { backLabel: t('header.actions.backAria') } : undefined);
    if (!current() || !scanned) return;
    const parsed = parseLoginLink(scanned);
    if (parsed.kind === 'login') scannedLogin = parsed.login;
    else {
      const message = t('settings.swarm.login.invalid');
      welcomeError.set(message);
      if (options?.fromConnectedHome) loginNotice.set({ kind: 'error', title: message });
    }
  } catch (failure) {
    if (current() && !isCameraScanCancelled(failure)) {
      const message = t(loginTicketErrorKey(failure));
      welcomeError.set(message);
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

export const welcomeSharedProps: MobileConnectionWelcomeProps = {
  controller: welcomeController, canScanQr, isBusy: () => welcomeBusy(),
  error: () => welcomeError(), setError: message => welcomeError.set(message),
  swarm: welcomeSwarmProps,
  onScanQr: scanWelcomeConnection, onRedeemPairing: link => redeemFromWelcome(link, { fromSheet: true }),

};

export function AddConnectionPage(props: { route: Extract<Route, { kind: 'connect' }> }) {
  const controller = createWelcomeUiController();
  if (props.route.initialPanel === 'devices') {
    const error = signal<string | null>(null);
    return <WelcomeDevicePage {...welcomeSharedProps} controller={controller} error={error} setError={message => error.set(message)}
      active={() => nav.routes().at(-1) === props.route} onBackRef={() => {}} onCloseHistory={() => nav.pop()} signedIn />;
  }
  if (props.route.initialPanel === 'swarm') {
    if (!welcomeSwarmProps.pendingJoinRequestId()) {
      controller.pairingLink.set(welcomeController.pairingLink());
      welcomeController.pairingLink.set('');
      controller.panel.set('more');
    }
    void refreshWelcomeSwarm();
  }
  cleanup(() => controller.resetAll());
  return <NavPage title={t('mobile.connect.welcome.title')} headerBackTitle="" class="flex-1 bg-background"><MobileConnectionWelcome {...welcomeSharedProps} controller={controller}
    onScanQr={() => scanWelcomeConnection({ openSwarmPanel: () => controller.panel.set('more'), clearDraft: () => controller.pairingLink.set('') })}
    onRedeemPairing={link => redeemFromWelcome(link, { fromSheet: true, openSwarmPanel: () => controller.panel.set('more'), clearDraft: () => controller.pairingLink.set('') })}
    visible={() => nav.routes().at(-1) === props.route} /></NavPage>;
}
