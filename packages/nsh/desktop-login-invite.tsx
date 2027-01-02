import {
  cleanup,
  effect,
  Text,
  untracked,
  View,
} from 'nsh';
import { Button } from 'nsh/base';
import type { TandemLogin } from '../ui/src/lib/tandemLogin';
import { Icon } from './Icon';
import { t } from './i18n';
import { createScopeLane, createStore } from './kit';
import {
  classifySwarmLoginError,
  createSwarmSettingsController,
  sanitizeSwarmLoginErrorMessage,
  type SwarmSettingsState,
} from './settings-swarm-core';
import {
  DESKTOP_CLOSE_ACTIVE_STYLE,
  DesktopModalOverlay,
  DesktopSpinner,
  desktopCloseButtonHoverStyle,
} from './desktop-motion';
import { useDesktopWindowActions } from './desktop-state';
import {
  DESKTOP_BUTTON_ACTIVE_STYLE,
  desktopButtonHoverStyle,
  desktopButtonStyle,
  desktopColorWithAlpha,
  desktopGlassDividerColor,
  desktopGlassInsetFill,
  desktopGlassModalStyle,
  desktopIconButtonStyle,
  desktopPalette,
} from './desktop-theme';

/**
 * External yuri://login deep-link confirmation dialog.
 * Never auto-redeems: requires explicit user confirmation, refuses implicit switch when already signed in,
 * and never persists or prints the raw login ticket.
 */
export function DesktopLoginRedeemDialog(props: {
  login: () => TandemLogin | null;
  onClose: () => void;
  pollIntervalMs?: number;
}) {
  const { desktopShowToast, desktopOpenSettings } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const isOpen = () => props.login() !== null;
  const scopeLane = createScopeLane({ active: isOpen, requireLifecycleActive: false });
  const [st, setSt] = createStore({
    swarm: null as SwarmSettingsState | null,
    pendingJoinId: '',
    error: '',
  });

  const controller = createSwarmSettingsController({
    request: async () => { throw new Error('settings_operation_stale'); },
    current: () => false,
    changed: next => setSt('swarm', next),
  });

  cleanup(() => {
    controller.dispose();
  });

  effect(() => {
    const login = props.login();
    const lane = scopeLane.lane();
    if (!login || !lane) {
      untracked(() => {
        setSt({ error: '', pendingJoinId: '' });
      });
      return;
    }
    untracked(() => {
      setSt({ error: '', pendingJoinId: '' });
      controller.replaceLane({
        request: async (path, method, body) => {
          const raw = await lane.request(path, method, body);
          if (path === '/api/yuri/swarm/status' && (!method || method === 'GET') && raw && typeof raw === 'object') {
            const rec = raw as Record<string, unknown>;
            const nextPendingId = typeof rec.pendingJoinRequestId === 'string' ? rec.pendingJoinRequestId.trim() : '';
            if (lane.current()) setSt('pendingJoinId', nextPendingId);
          }
          return raw;
        },
        current: lane.current,
        changed: next => setSt('swarm', next),
      });
      void controller.refreshStatus();
    });
  });

  const swarm = () => st.swarm();
  const status = () => swarm()?.status ?? null;
  const busy = () => swarm()?.busyAction !== null && swarm()?.busyAction !== undefined;
  const redeeming = () => swarm()?.busyAction === 'account:redeemLoginTicket';
  const alreadySignedIn = () =>
    Boolean(status()?.connected || status()?.self || status()?.accountState === 'active');
  const pendingJoin = () => swarm()?.pendingJoinRequest ?? null;
  const activePendingId = () => pendingJoin()?.requestId || st.pendingJoinId() || '';
  const isPending = () =>
    !alreadySignedIn() && (Boolean(activePendingId()) || status()?.accountState === 'pending');

  async function handleConfirm() {
    const login = props.login();
    if (!login || busy() || alreadySignedIn()) return;
    setSt('error', '');
    try {
      const res = await controller.redeemLoginTicket({
        issuerId: login.issuerId,
        ticket: login.ticket,
      });
      if (res.state === 'active') {
        setSt('pendingJoinId', '');
        desktopShowToast(t('settings.swarm.account.signedInToast'), 'success');
        props.onClose();
      } else if (res.state === 'pending') {
        if (res.joinRequest?.requestId) {
          setSt('pendingJoinId', res.joinRequest.requestId);
        }
      } else if (res.state === 'rejected') {
        setSt({ pendingJoinId: '', error: t('settings.swarm.joinPending.rejected') });
      } else if (res.state === 'expired') {
        setSt({ pendingJoinId: '', error: t('settings.swarm.joinPending.expired') });
      }
    } catch (error) {
      const kind = classifySwarmLoginError(error);
      if (kind === 'already_signed_in') setSt('error', t('settings.swarm.login.alreadySignedIn'));
      else if (kind === 'invalid' || kind === 'directory' || kind === 'linkExpired') setSt('error', t(`settings.swarm.login.${kind}`));
      else setSt('error', sanitizeSwarmLoginErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
    }
  }

  effect(() => {
    if (!isOpen() || alreadySignedIn() || !isPending()) return;
    const lane = scopeLane.lane();
    if (!lane?.current()) return;
    let active = true;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const intervalMs = Math.max(20, props.pollIntervalMs ?? 1_500);

    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const schedule = () => {
      if (!active || !lane.current()) return;
      clearTimer();
      timer = setTimeout(() => {
        timer = null;
        void pollOnce();
      }, intervalMs);
    };

    const pollOnce = async () => {
      if (!active || !lane.current() || inFlight) return;
      if (untracked(redeeming)) {
        schedule();
        return;
      }
      inFlight = true;
      try {
        const id = untracked(activePendingId);
        if (id) {
          const raw = await lane.request('/api/yuri/swarm/account/claimDecision', 'POST', { joinRequestId: id });
          if (!active || !lane.current()) return;
          const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
          const nextState = typeof rec.state === 'string' ? rec.state : 'pending';
          if (nextState === 'active') {
            setSt({ pendingJoinId: '', error: '' });
            desktopShowToast(t('settings.swarm.account.signedInToast'), 'success');
            props.onClose();
            return;
          }
          if (nextState === 'rejected' || nextState === 'expired') {
            controller.clearPendingJoinRequest();
            setSt({
              pendingJoinId: '',
              error: t(nextState === 'expired' ? 'settings.swarm.joinPending.expired' : 'settings.swarm.joinPending.rejected'),
            });
            void controller.refreshStatus();
            return;
          }
        } else {
          const raw = await lane.request('/api/yuri/swarm/status', 'GET');
          if (!active || !lane.current()) return;
          const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
          const nextPendingId = typeof rec.pendingJoinRequestId === 'string' ? rec.pendingJoinRequestId.trim() : '';
          const nextState = typeof rec.accountState === 'string' ? rec.accountState : '';
          if (rec.connected === true || nextState === 'active') {
            setSt({ pendingJoinId: '', error: '' });
            desktopShowToast(t('settings.swarm.account.signedInToast'), 'success');
            props.onClose();
            return;
          }
          if (nextState === 'rejected' || nextState === 'expired') {
            controller.clearPendingJoinRequest();
            setSt({
              pendingJoinId: '',
              error: t(nextState === 'expired' ? 'settings.swarm.joinPending.expired' : 'settings.swarm.joinPending.rejected'),
            });
            void controller.refreshStatus();
            return;
          }
          if (nextPendingId) {
            setSt('pendingJoinId', nextPendingId);
          }
        }
      } catch {
        // Another window may have cancelled the request while this dialog was open.
        if (active && lane.current()) await controller.refreshStatus({ background: true });
      } finally {
        inFlight = false;
        if (active && lane.current() && untracked(isOpen) && !untracked(alreadySignedIn) && untracked(isPending)) {
          schedule();
        }
      }
    };

    schedule();
    cleanup(() => {
      active = false;
      clearTimer();
    });
  });

  return (
    <DesktopModalOverlay
      testID="desktop-login-redeem-dialog"
      open={isOpen}
      onClose={() => { if (!redeeming()) props.onClose(); }}
      zIndex={95}
      padding={28}
    >
      {() => (
        <View
          style={{
            ...desktopGlassModalStyle(18),
            width: 440,
            maxWidth: '92%',
            padding: 20,
            gap: 14,
          }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <Text style={{ fontSize: 16, fontWeight: '600', color: p().foreground }}>
              {t('settings.swarm.login.scan')}
            </Text>
            <Button
              testID="desktop-login-redeem-close"
              accessibilityLabel={t('dialog.common.actions.close')}
              disabled={redeeming()}
              style={desktopIconButtonStyle('ghost', 'sm')}
              hoverStyle={redeeming() ? undefined : desktopCloseButtonHoverStyle(true)}
              activeStyle={redeeming() ? undefined : DESKTOP_CLOSE_ACTIVE_STYLE}
              onPress={props.onClose}
            >
              <Icon name="close" size={15} color={p().mutedForeground} />
            </Button>
          </View>

          <If when={!swarm() || (swarm()?.statusPhase === 'loading' && !status())}>
            <View style={{ alignItems: 'center', paddingVertical: 20, gap: 8 }}>
              <DesktopSpinner size={20} color={p().mutedForeground} />
              <Text style={{ fontSize: 12, color: p().mutedForeground }}>{t('common.loading')}</Text>
            </View>
          </If>

          <If when={swarm()?.statusPhase === 'unavailable'}>
            <View style={{ gap: 6 }}>
              <Text style={{ fontSize: 13, fontWeight: '600', color: p().foreground }}>
                {t('settings.swarm.status.unavailable')}
              </Text>
              <Text style={{ fontSize: 12, lineHeight: 17, color: p().mutedForeground }}>
                {swarm()?.statusError || t('settings.swarm.status.unavailableHint')}
              </Text>
            </View>
          </If>

          {/* Already signed in: refuse implicit switch */}
          <If when={swarm()?.statusPhase === 'ready' && alreadySignedIn()}>
            <View
              testID="desktop-login-redeem-already-signed-in"
              style={{
                borderRadius: 12,
                borderWidth: 0.5,
                borderColor: desktopColorWithAlpha(p().warning, p().dark ? 0.35 : 0.28),
                backgroundColor: desktopColorWithAlpha(p().warning, p().dark ? 0.12 : 0.08),
                padding: 14,
                gap: 6,
              }}
            >
              <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground }}>
                {t('settings.swarm.login.alreadySignedIn')}
              </Text>
            </View>
            <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 8 }}>
              <Button
                style={desktopButtonStyle('secondary', 'md')}
                hoverStyle={desktopButtonHoverStyle('secondary')}
                activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={() => {
                  props.onClose();
                  desktopOpenSettings({ page: 'swarm', target: 'swarm.account' });
                }}
              >
                <Text style={{ fontSize: 12.5, fontWeight: '500', color: p().foreground }}>
                  {t('settings.swarm.page.title')}
                </Text>
              </Button>
              <Button
                testID="desktop-login-redeem-dismiss"
                style={desktopButtonStyle('solid', 'md')}
                hoverStyle={desktopButtonHoverStyle('solid')}
                activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={props.onClose}
              >
                <Text style={{ fontSize: 12.5, fontWeight: '500', color: p().foreground }}>
                  {t('dialog.common.actions.close')}
                </Text>
              </Button>
            </View>
          </If>

          {/* Pending approval after user confirmed redemption (closing continues auto-claim in Gateway background) */}
          <If when={swarm()?.statusPhase === 'ready' && isPending()}>
            <View
              testID="desktop-login-redeem-pending"
              style={{
                borderRadius: 12,
                borderWidth: 0.5,
                borderColor: desktopGlassDividerColor(),
                backgroundColor: desktopGlassInsetFill(),
                padding: 14,
                gap: 8,
              }}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <DesktopSpinner size={13} color={p().mutedForeground} />
                <Text style={{ fontSize: 13.5, fontWeight: '600', color: p().foreground }}>
                  {t('settings.swarm.joinPending.section')}
                </Text>
              </View>
              <Text style={{ fontSize: 12, lineHeight: 17, color: p().mutedForeground }}>
                {t('settings.swarm.joinPending.description')}
              </Text>
            </View>
            <If when={Boolean(st.error())}>
              <Text testID="desktop-login-redeem-error" style={{ fontSize: 12, color: p().error }}>
                {st.error()}
              </Text>
            </If>
            <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 8 }}>
              <Button
                testID="desktop-login-redeem-pending-close"
                style={desktopButtonStyle('solid', 'md')}
                hoverStyle={desktopButtonHoverStyle('solid')}
                activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={props.onClose}
              >
                <Text style={{ fontSize: 12.5, fontWeight: '500', color: p().foreground }}>
                  {t('dialog.common.actions.close')}
                </Text>
              </Button>
            </View>
          </If>

          {/* Signed out: explicit confirmation required before redeeming */}
          <If when={swarm()?.statusPhase === 'ready' && !alreadySignedIn() && !isPending()}>
            <View
              style={{
                borderRadius: 12,
                borderWidth: 0.5,
                borderColor: desktopGlassDividerColor(),
                backgroundColor: desktopGlassInsetFill(),
                padding: 14,
                gap: 8,
              }}
            >
              <Text testID="desktop-login-redeem-confirm-hint" style={{ fontSize: 12.5, lineHeight: 18, color: p().foreground }}>
                {t('settings.swarm.login.confirmHint')}
              </Text>
            </View>

            <If when={Boolean(st.error())}>
              <Text testID="desktop-login-redeem-error" style={{ fontSize: 12, color: p().error }}>
                {st.error()}
              </Text>
            </If>

            <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 8 }}>
              <Button
                testID="desktop-login-redeem-cancel"
                disabled={busy()}
                style={desktopButtonStyle('ghost', 'md')}
                hoverStyle={busy() ? undefined : desktopButtonHoverStyle('ghost')}
                activeStyle={busy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={props.onClose}
              >
                <Text style={{ fontSize: 12.5, color: p().mutedForeground }}>
                  {t('settings.common.actions.cancel')}
                </Text>
              </Button>
              <Button
                testID="desktop-login-redeem-confirm"
                disabled={busy()}
                style={{
                  ...desktopButtonStyle('solid', 'md'),
                  paddingHorizontal: 14,
                  gap: 6,
                  opacity: busy() ? 0.55 : 1,
                }}
                hoverStyle={busy() ? undefined : desktopButtonHoverStyle('solid')}
                activeStyle={busy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={() => { void handleConfirm(); }}
              >
                <If when={swarm()?.busyAction === 'account:redeemLoginTicket'}>
                  <DesktopSpinner size={13} color={p().foreground} />
                </If>
                <Text style={{ fontSize: 12.5, fontWeight: '500', color: p().foreground }}>
                  {t('settings.swarm.login.confirm')}
                </Text>
              </Button>
            </View>
          </If>
        </View>
      )}
    </DesktopModalOverlay>
  );
}
