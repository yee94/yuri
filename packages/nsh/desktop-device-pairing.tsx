import {
  Canvas,
  cleanup,
  Clipboard,
  computed,
  effect,
  lifecycle,
  openUrl,
  Scroll,
  type ScrollRef,
  Storage,
  Text,
  untracked,
  View,
} from 'nsh';
import { Button, Input } from 'nsh/base';
import {
  buildPairingConnectionPayload,
  encodePairingConnectionPayload,
  type PairingEndpointCandidate,
} from '../ui/src/lib/connectionPayload';
import { formatRelativeShort } from '../ui/src/lib/time-format-core';
import { assistantQRMatrix } from './assistants-qr';
import { Icon } from './Icon';
import { t } from './i18n';
import { createInterval, createScopeLane, createStore } from './kit';
import { record, text } from './model';
import { NativeActionMenuButton, type NativeActionMenuItem } from './native-action-menu';
import { SettingsSwitch } from './settings-controls';
import { settingsObject } from './settings-protocol';
import { app } from './state';
import { useHostRuntime } from './desktop-host-pool';
import {
  DesktopPairingTransportArtwork,
  DesktopRemoteRoleDiagram,
} from './desktop-remote-topology';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_CLOSE_ACTIVE_STYLE,
  DesktopModalOverlay,
  DesktopSpinner,
  desktopCloseButtonHoverStyle,
  desktopSpringTransition,
} from './desktop-motion';
import { useDesktopWindowActions } from './desktop-state';
import {
  DESKTOP_BUTTON_ACTIVE_STYLE,
  desktopButtonHoverStyle,
  desktopButtonStyle,
  desktopColorWithAlpha,
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassModalStyle,
  desktopIconButtonHoverStyle,
  desktopIconButtonStyle,
  desktopPalette,
} from './desktop-theme';
import {
  DEFAULT_PAIRING_RELAY_URL,
  RELEASES_URL,
  SELF_HOSTED_RELAY_DOCS_URL,
  buildCreatePairingRequest,
  buildPairingRelayCandidates,
  defaultPairingTransport,
  devicePlatformBadge,
  formatRelayEndpointHost,
  initialPairingRelayUrl,
  isPairedClientOnline,
  isRelayEndpointUnhealthy,
  normalizePairingRelayUrl,
  pairingRelayUrlStorageKey,
  parsePairedClients,
  parsePairingTransports,
  parsePendingPairings,
  type DesktopPairedClient,
  type DesktopPairingRelayCandidate,
  type DesktopPairingTransportOptions,
  type DesktopPendingPairing,
  type DesktopRelayEndpointState,
  type PairingTransportMode,
} from './desktop-device-pairing-core';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';

export type DesktopRenameDeviceTarget = Readonly<{
  id: string;
  label: string;
}>;

function relayEndpointStateKey(state: DesktopRelayEndpointState): I18nKey | null {
  switch (state) {
    case 'connected':
      return 'settings.remoteInstances.clientAuth.addDevice.relayStatus.connected';
    case 'connecting':
    case 'reconnecting':
      return 'settings.remoteInstances.clientAuth.addDevice.relayStatus.reconnecting';
    case 'standby':
      return 'settings.remoteInstances.clientAuth.addDevice.relayStatus.standby';
    case 'disabled':
      return 'settings.remoteInstances.clientAuth.addDevice.relayStatus.disabled';
    case 'error':
      return 'settings.remoteInstances.clientAuth.addDevice.relayStatus.error';
    default:
      return null;
  }
}

function relayEndpointDotColor(
  state: DesktopRelayEndpointState,
  palette: ReturnType<typeof desktopPalette>,
): string {
  switch (state) {
    case 'connected':
      return palette.success;
    case 'connecting':
    case 'reconnecting':
    case 'standby':
      return palette.warning;
    case 'error':
      return palette.error;
    default:
      return desktopColorWithAlpha(palette.mutedForeground, 0.55);
  }
}

function DesktopPairingQrCanvas(props: { value: string; size?: number }) {
  const size = props.size ?? 236;
  const matrix = computed(() => {
    try {
      return assistantQRMatrix(props.value);
    } catch {
      return null;
    }
  });

  return (
    <Canvas
      testID="desktop-add-device-qr-canvas"
      accessible
      accessibilityLabel={t('settings.remoteInstances.clientAuth.qrAlt')}
      style={{ width: size, height: size, borderRadius: 12 }}
      draw={(cx, { width: w, height: h }) => {
        const grid = matrix();
        cx.clearRect(0, 0, w, h);
        cx.fillStyle = '#FFFFFF';
        cx.beginPath();
        cx.roundRect(0, 0, w, h, 12);
        cx.fill();
        if (!grid) return;
        const pad = 16;
        const cell = (Math.min(w, h) - pad * 2) / grid.length;
        cx.fillStyle = '#090D16';
        for (let r = 0; r < grid.length; r++) {
          const row = grid[r]!;
          for (let c = 0; c < row.length; c++) {
            if (!row[c]) continue;
            cx.fillRect(
              pad + c * cell,
              pad + r * cell,
              Math.ceil(cell * 1.03),
              Math.ceil(cell * 1.03),
            );
          }
        }
      }}
    />
  );
}

/**
 * Connected devices management section for NSH Desktop Settings -> Remote Instances.
 * Mirrors Web/Electron RemoteInstancesPage clientAuth list (pending pairings, live status,
 * platform badges, rename, revoke, clear revoked, import link, and Add Device trigger).
 */
export function DesktopConnectedDevicesSection(props: {
  active: () => boolean;
  refreshNonce: () => number;
  onAddDevice: () => void;
  onImportLink?: () => void;
  onRenameDevice: (target: DesktopRenameDeviceTarget) => void;
  roleBanner?: boolean;
}) {
  const p = () => desktopPalette();
  const scopeLane = createScopeLane({ active: props.active, requireLifecycleActive: false });
  const [st, setSt] = createStore({
    clients: [] as DesktopPairedClient[],
    pending: [] as DesktopPendingPairing[],
    loading: true,
    loaded: false,
    busyId: null as string | null,
    purging: false,
    error: '',
  });

  let flightId = 0;

  async function loadClients(options?: { silent?: boolean }) {
    const lane = scopeLane.lane();
    if (!lane) return;
    const myFlight = ++flightId;
    if (!options?.silent) setSt({ loading: !st.loaded(), error: '' });
    try {
      const [clientsRaw, pendingRaw] = await Promise.all([
        lane.request('/api/client-auth/clients'),
        lane.request('/api/client-auth/pairing/sessions').catch(() => null),
      ]);
      if (flightId !== myFlight || !lane.current()) return;
      const clients = parsePairedClients(clientsRaw);
      const pending = pendingRaw === null ? st.pending() : parsePendingPairings(pendingRaw);
      setSt({ clients, pending, loading: false, loaded: true, error: '' });
    } catch (err) {
      if (flightId !== myFlight || !lane.current()) return;
      if (!options?.silent) {
        setSt({
          loading: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  effect(() => {
    const active = props.active();
    const lane = scopeLane.lane();
    void props.refreshNonce();
    if (!active || !lane) return;
    untracked(() => {
      void loadClients({ silent: st.loaded() });
    });
  });

  createInterval(
    () => {
      if (props.active() && lifecycle() === 'active') {
        void loadClients({ silent: true });
      }
    },
    () => (props.active() ? 5000 : false),
  );

  async function cancelPending(id: string) {
    const lane = scopeLane.lane();
    if (!lane) return;
    setSt({ busyId: id, error: '' });
    try {
      await lane.request(`/api/client-auth/pairing/sessions/${encodeURIComponent(id)}`, 'DELETE');
      if (!lane.current()) return;
      setSt('pending', st.pending().filter(item => item.id !== id));
      await loadClients({ silent: true });
    } catch (err) {
      if (!lane.current()) return;
      setSt('error', err instanceof Error ? err.message : String(err));
    } finally {
      if (lane.current()) setSt('busyId', null);
    }
  }

  async function revokeClient(client: DesktopPairedClient) {
    const lane = scopeLane.lane();
    if (!lane) return;
    setSt({ busyId: client.id, error: '' });
    try {
      await lane.request(`/api/client-auth/clients/${encodeURIComponent(client.id)}`, 'DELETE');
      if (!lane.current()) return;
      await loadClients({ silent: true });
    } catch (err) {
      if (!lane.current()) return;
      setSt('error', err instanceof Error ? err.message : String(err));
    } finally {
      if (lane.current()) setSt('busyId', null);
    }
  }

  async function purgeRevoked() {
    const lane = scopeLane.lane();
    if (!lane) return;
    setSt({ purging: true, error: '' });
    try {
      await lane.request('/api/client-auth/clients', 'DELETE');
      if (!lane.current()) return;
      await loadClients({ silent: true });
    } catch (err) {
      if (!lane.current()) return;
      setSt('error', err instanceof Error ? err.message : String(err));
    } finally {
      if (lane.current()) setSt('purging', false);
    }
  }

  const revokedCount = computed(() => st.clients().filter(c => Boolean(c.revokedAt)).length);
  const isEmpty = () => !st.loading() && st.clients().length === 0 && st.pending().length === 0;

  return (
    <View testID="desktop-connected-devices-section" style={{ gap: 10 }}>
      <If
        when={props.roleBanner === true}
        else={() => (
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
            }}
          >
            <Text style={{ fontSize: 12.5, fontWeight: '600', color: p().mutedForeground }}>
              {t('settings.remoteInstances.clientAuth.title')}
            </Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              <If when={revokedCount() > 0}>
                <Button
                  testID="desktop-devices-clear-revoked"
                  disabled={st.purging()}
                  style={{
                    ...desktopButtonStyle('ghost', 'sm'),
                    opacity: st.purging() ? 0.45 : 1,
                  }}
                  hoverStyle={st.purging() ? undefined : desktopButtonHoverStyle('ghost')}
                  activeStyle={st.purging() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                  onPress={() => { void purgeRevoked(); }}
                >
                  <Text style={{ fontSize: 11.5, color: p().mutedForeground }}>
                    {t('settings.remoteInstances.clientAuth.actions.clearRevoked')}
                  </Text>
                </Button>
              </If>
              <If when={Boolean(props.onImportLink)}>
                <Button
                  testID="desktop-devices-import-link"
                  style={desktopButtonStyle('secondary', 'sm')}
                  hoverStyle={desktopButtonHoverStyle('secondary')}
                  activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                  onPress={props.onImportLink}
                >
                  <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().foreground }}>
                    {t('settings.remoteInstances.direct.import.action')}
                  </Text>
                </Button>
              </If>
              <Button
                testID="desktop-devices-add-button"
                style={desktopButtonStyle('solid', 'sm')}
                hoverStyle={desktopButtonHoverStyle('solid')}
                activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={props.onAddDevice}
              >
                <Icon name="add" size={13} color={p().foreground} />
                <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().foreground }}>
                  {t('settings.remoteInstances.clientAuth.actions.addDevice')}
                </Text>
              </Button>
            </View>
          </View>
        )}
      >
        <View
          testID="desktop-inbound-role-card"
          style={{
            borderRadius: 14,
            borderWidth: 0.5,
            borderColor: desktopColorWithAlpha(p().success, p().dark ? 0.24 : 0.22),
            backgroundColor: desktopColorWithAlpha(p().success, p().dark ? 0.055 : 0.045),
            paddingHorizontal: 14,
            paddingVertical: 12,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 14,
          }}
        >
          <DesktopRemoteRoleDiagram role="inbound" width={132} height={58} />
          <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 5,
                  paddingHorizontal: 7,
                  paddingVertical: 2,
                  borderRadius: 999,
                  backgroundColor: desktopColorWithAlpha(p().success, p().dark ? 0.18 : 0.13),
                }}
              >
                <View style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: p().success }} />
                <Text style={{ fontSize: 10.5, fontWeight: '600', color: p().success }}>
                  {t('settings.remoteInstances.topology.inbound.badge')}
                </Text>
              </View>
            </View>
            <Text style={{ fontSize: 14, fontWeight: '600', color: p().foreground }}>
              {t('settings.remoteInstances.topology.inbound.title')}
            </Text>
            <Text style={{ fontSize: 11.5, lineHeight: 16.5, color: p().mutedForeground }}>
              {t('settings.remoteInstances.topology.inbound.description')}
            </Text>
          </View>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            <If when={revokedCount() > 0}>
              <Button
                testID="desktop-devices-clear-revoked"
                disabled={st.purging()}
                style={{
                  ...desktopButtonStyle('ghost', 'sm'),
                  opacity: st.purging() ? 0.45 : 1,
                }}
                hoverStyle={st.purging() ? undefined : desktopButtonHoverStyle('ghost')}
                activeStyle={st.purging() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={() => { void purgeRevoked(); }}
              >
                <Text style={{ fontSize: 11.5, color: p().mutedForeground }}>
                  {t('settings.remoteInstances.clientAuth.actions.clearRevoked')}
                </Text>
              </Button>
            </If>
            <Button
              testID="desktop-devices-add-button"
              style={desktopButtonStyle('solid', 'sm')}
              hoverStyle={desktopButtonHoverStyle('solid')}
              activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
              onPress={props.onAddDevice}
            >
              <Icon name="add" size={13} color={p().foreground} />
              <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().foreground }}>
                {t('settings.remoteInstances.clientAuth.actions.addDevice')}
              </Text>
            </Button>
          </View>
        </View>
      </If>

      <View
        style={{
          borderRadius: 12,
          borderWidth: 0.5,
          borderColor: desktopGlassDividerColor(),
          backgroundColor: desktopGlassInsetFill(),
          overflow: 'hidden',
        }}
      >
        <If when={st.loading() && !st.loaded()}>
          <View style={{ paddingHorizontal: 14, paddingVertical: 14 }}>
            <Text style={{ fontSize: 12.5, color: p().mutedForeground }}>
              {t('settings.remoteInstances.clientAuth.state.loading')}
            </Text>
          </View>
        </If>

        <If when={isEmpty()}>
          <View style={{ paddingHorizontal: 14, paddingVertical: 14 }}>
            <Text style={{ fontSize: 12.5, color: p().mutedForeground }}>
              {t('settings.remoteInstances.clientAuth.state.empty')}
            </Text>
          </View>
        </If>

        <Each of={st.pending()} key={item => `pending:${item.id}`}>
          {(pending, idx) => {
            const busy = () => st.busyId() === pending().id;
            return (
              <View
                testID={`desktop-pending-pairing-${pending().id}`}
                style={{
                  paddingHorizontal: 14,
                  paddingVertical: 11,
                  borderTopWidth: idx() > 0 ? 0.5 : 0,
                  borderTopColor: desktopGlassDividerColor(),
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                }}
              >
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                    <View
                      style={{
                        width: 7,
                        height: 7,
                        borderRadius: 4,
                        backgroundColor: p().warning,
                        flexShrink: 0,
                      }}
                    />
                    <Text
                      style={{
                        fontSize: 13,
                        fontWeight: '500',
                        color: p().foreground,
                        numberOfLines: 1,
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {pending().label || t('settings.remoteInstances.clientAuth.field.labelPlaceholder')}
                    </Text>
                    <If when={pending().usesRelay}>
                      <View
                        style={{
                          paddingHorizontal: 6,
                          paddingVertical: 1.5,
                          borderRadius: 5,
                          borderWidth: 0.5,
                          borderColor: desktopGlassDividerColor(),
                          backgroundColor: p().muted,
                        }}
                      >
                        <Text style={{ fontSize: 10.5, color: p().mutedForeground }}>
                          {t('settings.remoteInstances.clientAuth.state.viaRelay')}
                        </Text>
                      </View>
                    </If>
                  </View>
                  <Text style={{ fontSize: 11.5, color: p().mutedForeground, paddingLeft: 15 }}>
                    {t('settings.remoteInstances.clientAuth.state.pending')}
                  </Text>
                </View>

                <Button
                  disabled={busy()}
                  style={{ ...desktopButtonStyle('ghost', 'sm'), opacity: busy() ? 0.45 : 1 }}
                  hoverStyle={busy() ? undefined : desktopButtonHoverStyle('ghost')}
                  activeStyle={busy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                  onPress={() => { void cancelPending(pending().id); }}
                >
                  <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                    {t('settings.common.actions.cancel')}
                  </Text>
                </Button>
              </View>
            );
          }}
        </Each>

        <Each of={st.clients()} key={client => `client:${client.id}`}>
          {(client, idx) => {
            const c = () => client();
            const isLocalDesktop = () => c().clientKind === 'desktop-local';
            const online = () => isPairedClientOnline(c());
            const badge = () => devicePlatformBadge(c().devicePlatform);
            const busy = () => st.busyId() === c().id;
            const statusText = () => {
              const cur = c();
              if (cur.revokedAt) return t('settings.remoteInstances.clientAuth.state.revoked');
              if (online()) {
                return cur.lastTransport === 'relay' && !isLocalDesktop()
                  ? t('settings.remoteInstances.clientAuth.state.connectedRelay')
                  : t('settings.remoteInstances.clientAuth.state.connectedDirect');
              }
              const ms = cur.lastUsedAt ? Date.parse(cur.lastUsedAt) : Number.NaN;
              if (Number.isFinite(ms)) {
                return t('settings.remoteInstances.clientAuth.lastUsed', {
                  date: formatRelativeShort(ms),
                });
              }
              return t('settings.remoteInstances.clientAuth.neverUsed');
            };

            return (
              <View
                testID={`desktop-paired-client-${c().id}`}
                style={{
                  paddingHorizontal: 14,
                  paddingVertical: 11,
                  borderTopWidth: idx() > 0 || st.pending().length > 0 ? 0.5 : 0,
                  borderTopColor: desktopGlassDividerColor(),
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                }}
              >
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                    <View
                      style={{
                        width: 7,
                        height: 7,
                        borderRadius: 4,
                        flexShrink: 0,
                        backgroundColor: c().revokedAt
                          ? desktopColorWithAlpha(p().mutedForeground, 0.25)
                          : online()
                            ? p().success
                            : desktopColorWithAlpha(p().mutedForeground, 0.45),
                      }}
                    />
                    <Text
                      style={{
                        fontSize: 13,
                        fontWeight: '500',
                        color: c().revokedAt ? p().mutedForeground : p().foreground,
                        numberOfLines: 1,
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {c().label}
                    </Text>
                    <If when={badge() !== null}>
                      <View
                        style={{
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: 4,
                          paddingHorizontal: 6,
                          paddingVertical: 2,
                          borderRadius: 999,
                          borderWidth: 0.5,
                          borderColor: desktopGlassDividerColor(),
                        }}
                      >
                        <Icon name={badge()!.icon} size={11} color={p().mutedForeground} />
                        <Text style={{ fontSize: 10.5, color: p().mutedForeground }}>
                          {badge()!.label}
                        </Text>
                      </View>
                    </If>
                    <If when={isLocalDesktop()}>
                      <View
                        style={{
                          paddingHorizontal: 6,
                          paddingVertical: 1.5,
                          borderRadius: 5,
                          borderWidth: 0.5,
                          borderColor: desktopGlassDividerColor(),
                          backgroundColor: p().muted,
                        }}
                      >
                        <Text style={{ fontSize: 10.5, color: p().mutedForeground }}>
                          {t('settings.remoteInstances.clientAuth.state.thisDevice')}
                        </Text>
                      </View>
                    </If>
                  </View>
                  <Text
                    style={{
                      fontSize: 11.5,
                      paddingLeft: 15,
                      color: online() && !c().revokedAt ? p().success : p().mutedForeground,
                    }}
                  >
                    {statusText()}
                  </Text>
                </View>

                <View style={{ flexDirection: 'row', alignItems: 'center', flexShrink: 0 }}>
                  <NativeActionMenuButton
                    testID={`desktop-paired-client-more-${c().id}`}
                    title={c().label}
                    accessibilityLabel={t('desktopHostSwitcher.actions.instanceActionsAria')}
                    disabled={busy()}
                    style={{
                      ...desktopIconButtonStyle('ghost', 'sm'),
                      opacity: busy() ? 0.45 : 1,
                    }}
                    hoverStyle={busy() ? undefined : desktopIconButtonHoverStyle('ghost')}
                    activeStyle={busy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                    items={[
                      {
                        id: 'edit',
                        label: t('settings.remoteInstances.clientAuth.edit.action'),
                        icon: 'pencil',
                      },
                      {
                        id: 'revoke',
                        label: t('settings.remoteInstances.clientAuth.actions.revoke'),
                        icon: 'delete-bin',
                        role: 'destructive',
                        separated: true,
                        disabled: Boolean(c().revokedAt) || busy(),
                      },
                    ] satisfies NativeActionMenuItem[]}
                    onSelect={action => {
                      if (action === 'edit') {
                        props.onRenameDevice({ id: c().id, label: c().label });
                      } else if (action === 'revoke') {
                        void revokeClient(c());
                      }
                    }}
                  >
                    <Icon name="more" size={14} color={p().mutedForeground} />
                  </NativeActionMenuButton>
                </View>
              </View>
            );
          }}
        </Each>
      </View>

      <If when={Boolean(st.error())}>
        <Text style={{ fontSize: 12, color: p().error }}>{st.error()}</Text>
      </If>
    </View>
  );
}

/**
 * Designed Add Device pairing modal for NSH Desktop.
 * Preserves the full Web/Electron pairing configuration UX:
 * 3-step guide, server name card, 3-column transport source radio cards
 * (Internet / Same LAN / Local), direct-connection preference toggle,
 * collapsible Relay Advanced Settings, and QR result with auto-close on redemption.
 */
export function DesktopAddDeviceDialog(props: {
  open: () => boolean;
  onClose: () => void;
  onClientsChanged: () => void;
}) {
  const { desktopShowToast } = useDesktopWindowActions();
  const hostRuntime = useHostRuntime();
  const p = () => desktopPalette();
  const scopeLane = createScopeLane({ active: props.open, requireLifecycleActive: false });
  const currentHostId = () => hostRuntime?.connectionId || app.connection()?.id || 'local';
  const [st, setSt] = createStore({
    phase: 'configure' as 'configure' | 'result',
    loadingTransports: false,
    creating: false,
    opts: null as DesktopPairingTransportOptions | null,
    label: '',
    transport: 'relay' as PairingTransportMode,
    fallback: true,
    advancedOpen: false,
    relayUrl: DEFAULT_PAIRING_RELAY_URL,
    savedRelayUrl: null as string | null,
    relayCandidates: [] as DesktopPairingRelayCandidate[],
    relayUrlError: '',
    error: '',
    pairingUrl: '',
    createdPairingId: null as string | null,
    copied: false,
  });

  let flightId = 0;
  let labelEdited = false;
  let seenPending = false;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let scrollRef: ScrollRef | null = null;
  let advancedFrame: number | undefined;

  function clearAdvancedFrame() {
    if (advancedFrame !== undefined) {
      cancelAnimationFrame(advancedFrame);
      advancedFrame = undefined;
    }
  }

  cleanup(() => {
    flightId++;
    if (copyTimer !== undefined) clearTimeout(copyTimer);
    clearAdvancedFrame();
  });

  effect(() => {
    const open = props.open() && st.phase() === 'configure' && st.advancedOpen();
    clearAdvancedFrame();
    if (!open) return;
    advancedFrame = requestAnimationFrame(() => {
      advancedFrame = undefined;
      scrollRef?.scrollToEnd({ animated: false });
    });
  });

  effect(() => {
    const isOpen = props.open();
    const lane = scopeLane.lane();
    if (!isOpen) {
      flightId++;
      seenPending = false;
      return;
    }
    if (!lane) return;
    const myFlight = ++flightId;
    const hostId = currentHostId();
    const remoteHost = hostId !== 'local';
    const storageKey = pairingRelayUrlStorageKey(hostId);
    labelEdited = false;
    seenPending = false;
    untracked(() => {
      setSt({
        phase: 'configure',
        loadingTransports: true,
        creating: false,
        opts: null,
        label: '',
        transport: 'relay',
        fallback: true,
        advancedOpen: false,
        relayUrl: DEFAULT_PAIRING_RELAY_URL,
        savedRelayUrl: null,
        relayCandidates: [],
        relayUrlError: '',
        error: '',
        pairingUrl: '',
        createdPairingId: null,
        copied: false,
      });
    });

    void (async () => {
      try {
        const [rawTransports, rawRelayStatus, savedRelay] = await Promise.all([
          lane.request('/api/client-auth/pairing/transports'),
          lane.request('/api/yuri/relay/status').catch(() => null),
          Promise.resolve(Storage.getItem(storageKey)).catch(() => null),
        ]);
        if (flightId !== myFlight || !lane.current()) return;
        const saved = typeof savedRelay === 'string' ? normalizePairingRelayUrl(savedRelay) : null;
        const opts = parsePairingTransports(rawTransports, remoteHost, rawRelayStatus);
        const relayUrl = initialPairingRelayUrl(opts, saved);
        const relayCandidates = buildPairingRelayCandidates(opts, saved);
        setSt({
          loadingTransports: false,
          opts,
          ...(labelEdited ? {} : { label: opts.serverName }),
          transport: defaultPairingTransport(opts),
          relayUrl,
          savedRelayUrl: saved,
          relayCandidates,
        });
      } catch (err) {
        if (flightId !== myFlight || !lane.current()) return;
        setSt({
          loadingTransports: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();
  });

  // Poll pending pairings + clients during result phase for reliable auto-close on redemption.
  createInterval(
    () => {
      const pairingId = st.createdPairingId();
      const lane = scopeLane.lane();
      if (!props.open() || st.phase() !== 'result' || !pairingId || !lane) return;
      void Promise.all([
        lane.request('/api/client-auth/clients'),
        lane.request('/api/client-auth/pairing/sessions').catch(() => null),
      ])
        .then(([clientsRaw, pendingRaw]) => {
          if (!lane.current() || st.createdPairingId() !== pairingId) return;
          if (pendingRaw === null) return;
          const pending = parsePendingPairings(pendingRaw);
          if (pending.some(entry => entry.id === pairingId)) {
            seenPending = true;
            return;
          }
          if (!seenPending) return;
          const clients = parsePairedClients(clientsRaw);
          setSt('createdPairingId', null);
          props.onClientsChanged();
          props.onClose();
          if (clients.some(client => client.pairingId === pairingId)) {
            desktopShowToast(t('settings.remoteInstances.clientAuth.addDevice.connectedToast'), 'success');
          }
        })
        .catch(() => {});
    },
    () => (props.open() && st.phase() === 'result' && Boolean(st.createdPairingId()) ? 2500 : false),
  );

  async function handleCreate() {
    const lane = scopeLane.lane();
    const opts = st.opts();
    if (!lane || !opts || st.creating()) return;

    const req = buildCreatePairingRequest({
      transport: st.transport(),
      fallback: st.fallback(),
      label: st.label(),
      relayUrlInput: st.relayUrl(),
      opts,
    });
    if (!req.ok) {
      setSt({
        relayUrlError: t('settings.remoteInstances.clientAuth.addDevice.relayUrlInvalid'),
        advancedOpen: true,
      });
      return;
    }

    setSt({ creating: true, error: '', relayUrlError: '' });
    try {
      const created = settingsObject(
        await lane.request('/api/client-auth/pairing/sessions', 'POST', req.body),
      );
      if (!lane.current()) return;

      const pairing = record(created.pairing);
      const server = record(created.server);
      const pairingId = text(pairing.id);
      const secret = text(pairing.secret);
      if (!pairingId || !secret) throw new Error('Invalid pairing response');

      const candidates = Array.isArray(server.candidates)
        ? (server.candidates as PairingEndpointCandidate[])
        : [];
      const typedLabel = st.label().trim() || undefined;
      const payload = buildPairingConnectionPayload({
        pairingId,
        secret,
        label: typedLabel || text(server.label) || undefined,
        fingerprint: text(pairing.fingerprint) || undefined,
        expiresAt: text(pairing.expiresAt) || undefined,
        candidates,
      });

      const actualRelay = payload.candidates.find(
        (candidate): candidate is Extract<PairingEndpointCandidate, { type: 'relay' }> =>
          candidate.type === 'relay',
      );
      if (actualRelay) {
        const normalized = normalizePairingRelayUrl(actualRelay.relayUrl);
        if (normalized) {
          setSt({ relayUrl: normalized, savedRelayUrl: normalized });
          if (!opts.relayUrlLocked) {
            void Storage.setItem(pairingRelayUrlStorageKey(currentHostId()), normalized).catch(() => {});
          }
        }
      }

      const encoded = encodePairingConnectionPayload(payload);
      seenPending = false;
      setSt({
        creating: false,
        pairingUrl: encoded,
        createdPairingId: pairingId,
        copied: false,
        phase: 'result',
      });
      props.onClientsChanged();
      // Prime seenPending immediately so the auto-close poller observes present -> gone.
      void lane
        .request('/api/client-auth/pairing/sessions')
        .then(pendingRaw => {
          if (!lane.current() || st.createdPairingId() !== pairingId) return;
          if (parsePendingPairings(pendingRaw).some(entry => entry.id === pairingId)) {
            seenPending = true;
          }
        })
        .catch(() => {});
    } catch (err) {
      if (!lane.current()) return;
      setSt({
        creating: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  function handleCopyPairing() {
    const link = st.pairingUrl();
    if (!link) return;
    void Clipboard.writeText(link).catch(() => {});
    setSt('copied', true);
    if (copyTimer !== undefined) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => setSt('copied', false), 2000);
  }

  function selectRelayUrl(url: string) {
    setSt({ relayUrl: url, relayUrlError: '' });
    if (!st.opts()?.relayUrlLocked) {
      const normalized = normalizePairingRelayUrl(url);
      if (normalized) {
        setSt('savedRelayUrl', normalized);
        void Storage.setItem(pairingRelayUrlStorageKey(currentHostId()), normalized).catch(() => {});
      }
    }
  }

  const activeRelayCandidate = computed<DesktopPairingRelayCandidate | null>(() => {
    const normalized = normalizePairingRelayUrl(st.relayUrl());
    if (!normalized) return null;
    return st.relayCandidates().find(entry => entry.url === normalized) ?? null;
  });

  const transportCards = computed(() => {
    const opts = st.opts();
    return [
      {
        key: 'relay' as const,
        label: t('settings.remoteInstances.clientAuth.addDevice.transport.relay'),
        hint: t('settings.remoteInstances.pairing.anywhere'),
        available: Boolean(opts?.relayAvailable),
      },
      {
        key: 'lan' as const,
        label: t('settings.remoteInstances.clientAuth.addDevice.transport.lan'),
        hint: t('settings.remoteInstances.pairing.lan'),
        available: Boolean(opts?.lanUrl),
      },
      {
        key: 'local' as const,
        label: t('settings.remoteInstances.clientAuth.addDevice.transport.local'),
        hint: t('settings.remoteInstances.pairing.local'),
        available: Boolean(opts?.localUrl),
      },
    ];
  });

  return (
    <DesktopModalOverlay
      testID="desktop-add-device-dialog"
      open={props.open}
      onClose={props.onClose}
      zIndex={95}
      padding={28}
    >
      {() => (
        <View
          style={{
            ...desktopGlassModalStyle(20),
            width: 560,
            maxWidth: '94%',
            maxHeight: '92%',
            overflow: 'hidden',
            flexDirection: 'column',
          }}
        >
          {/* Top-right Close Row */}
          <View
            style={{
              flexDirection: 'row',
              justifyContent: 'flex-end',
              paddingTop: 12,
              paddingRight: 12,
              flexShrink: 0,
            }}
          >
            <Button
              testID="desktop-add-device-close"
              accessibilityLabel={t('mobile.surface.closeAria')}
              style={{ ...desktopIconButtonStyle('ghost', 'md'), ...desktopSpringTransition() }}
              hoverStyle={desktopCloseButtonHoverStyle(true)}
              activeStyle={DESKTOP_CLOSE_ACTIVE_STYLE}
              onPress={props.onClose}
            >
              <Icon name="close" size={16} color={p().mutedForeground} />
            </Button>
          </View>

          <Scroll
            ref={node => { scrollRef = node; }}
            style={{ flexShrink: 1, maxHeight: 720 }}
            contentStyle={{
              paddingHorizontal: 28,
              paddingBottom: 18,
              gap: 14,
            }}
          >
            {/* Header */}
            <View style={{ alignItems: 'center', gap: 5 }}>
              <If when={st.phase() === 'configure'}>
                <View style={{ marginBottom: 2 }}>
                  <DesktopRemoteRoleDiagram role="inbound" width={144} height={58} />
                </View>
              </If>
              <Text
                style={{
                  fontSize: 19,
                  fontWeight: '600',
                  color: p().foreground,
                  textAlign: 'center',
                }}
              >
                {st.phase() === 'result'
                  ? t('settings.remoteInstances.clientAuth.qrDialogTitle')
                  : t('settings.remoteInstances.clientAuth.actions.addDevice')}
              </Text>
              <Text
                style={{
                  fontSize: 13,
                  lineHeight: 19,
                  color: p().mutedForeground,
                  textAlign: 'center',
                  maxWidth: 380,
                }}
              >
                {st.phase() === 'result'
                  ? t('settings.remoteInstances.clientAuth.qrScanHint')
                  : t('settings.remoteInstances.quick.emptyHint')}
              </Text>
            </View>

            <If when={st.phase() === 'configure'}>
              <>
                {/* 3-Step Guide */}
                <View style={{ flexDirection: 'row', gap: 12, paddingVertical: 8 }}>
                  <View style={{ flex: 1, minWidth: 0, alignItems: 'center', gap: 8 }}>
                    <View
                      style={{
                        width: 24,
                        height: 24,
                        borderRadius: 12,
                        backgroundColor: desktopGlassInsetFill(),
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
                      <Text style={{ fontSize: 11, fontWeight: '500', color: p().mutedForeground }}>1</Text>
                    </View>
                    <Button
                      testID="desktop-add-device-download-step"
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 4,
                        paddingHorizontal: 4,
                        paddingVertical: 2,
                      }}
                      onPress={() => { void openUrl(RELEASES_URL).catch(() => {}); }}
                    >
                      <Text
                        style={{
                          fontSize: 12.5,
                          color: p().foreground,
                          textDecorationLine: 'underline',
                        }}
                      >
                        {t('settings.remoteInstances.pairing.downloadStep')}
                      </Text>
                      <Icon name="external-link" size={12} color={p().mutedForeground} />
                    </Button>
                  </View>

                  <View style={{ flex: 1, minWidth: 0, alignItems: 'center', gap: 8 }}>
                    <View
                      style={{
                        width: 24,
                        height: 24,
                        borderRadius: 12,
                        backgroundColor: desktopGlassInsetFill(),
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
                      <Text style={{ fontSize: 11, fontWeight: '500', color: p().mutedForeground }}>2</Text>
                    </View>
                    <Text style={{ fontSize: 12.5, color: p().foreground, textAlign: 'center' }}>
                      {t('settings.remoteInstances.clientAuth.addDevice.create')}
                    </Text>
                  </View>

                  <View style={{ flex: 1, minWidth: 0, alignItems: 'center', gap: 8 }}>
                    <View
                      style={{
                        width: 24,
                        height: 24,
                        borderRadius: 12,
                        backgroundColor: desktopGlassInsetFill(),
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
                      <Text style={{ fontSize: 11, fontWeight: '500', color: p().mutedForeground }}>3</Text>
                    </View>
                    <Text style={{ fontSize: 12.5, color: p().foreground, textAlign: 'center' }}>
                      {t('settings.remoteInstances.clientAuth.qrDialogTitle')}
                    </Text>
                  </View>
                </View>

                {/* Server Name Card */}
                <View
                  style={{
                    borderRadius: 14,
                    backgroundColor: desktopGlassInsetFill(),
                    borderWidth: 0.5,
                    borderColor: desktopGlassDividerColor(),
                    padding: 16,
                    gap: 10,
                  }}
                >
                  <View style={{ gap: 3 }}>
                    <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground }}>
                      {t('settings.remoteInstances.pairing.name')}
                    </Text>
                    <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                      {t('settings.remoteInstances.clientAuth.field.labelHint')}
                    </Text>
                  </View>
                  <View
                    style={{
                      height: 36,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: p().border,
                      backgroundColor: p().dark ? 'rgba(0, 0, 0, 0.24)' : p().background,
                      paddingHorizontal: 12,
                      flexDirection: 'row',
                      alignItems: 'center',
                    }}
                  >
                    <Input
                      testID="desktop-add-device-label"
                      value={st.label()}
                      onChange={e => {
                        labelEdited = true;
                        setSt('label', e.value);
                      }}
                      placeholder={t('settings.remoteInstances.clientAuth.field.labelPlaceholder')}
                      accessibilityLabel={t('settings.remoteInstances.pairing.name')}
                      style={{ flex: 1, height: 32, fontSize: 13, color: p().foreground, placeholderColor: p().mutedForeground }}
                    />
                  </View>
                </View>

                {/* Connection Source Selector ("限制连接来源") */}
                <View style={{ gap: 10 }}>
                  <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground }}>
                    {t('settings.remoteInstances.clientAuth.addDevice.transportLabel')}
                  </Text>

                  <View
                    role="radiogroup"
                    accessibilityLabel={t('settings.remoteInstances.clientAuth.addDevice.transportLabel')}
                    style={{ flexDirection: 'row', gap: 10 }}
                  >
                    <Each of={transportCards()} key={opt => opt.key}>
                      {opt => {
                        const selected = () => st.transport() === opt().key;
                        const available = () => opt().available;
                        return (
                          <Button
                            testID={`desktop-add-device-transport-${opt().key}`}
                            role="radio"
                            accessibilityLabel={opt().label}
                            accessibilityState={{
                              checked: selected(),
                              selected: selected(),
                              disabled: !available(),
                            }}
                            disabled={!available()}
                            onPress={() => {
                              if (available()) setSt('transport', opt().key);
                            }}
                            style={{
                              flex: 1,
                              minWidth: 0,
                              borderRadius: 12,
                              borderWidth: 1,
                              borderColor: selected()
                                ? desktopColorWithAlpha(p().foreground, p().dark ? 0.24 : 0.22)
                                : p().border,
                              backgroundColor: selected() ? p().selection : 'transparent',
                              padding: 12,
                              gap: 10,
                              flexDirection: 'column',
                              alignItems: 'flex-start',
                              justifyContent: 'flex-start',
                              opacity: available() ? 1 : 0.45,
                              ...DESKTOP_BTN_TRANSITION,
                            }}
                            hoverStyle={
                              available() && !selected()
                                ? { backgroundColor: desktopGlassHoverFill() }
                                : undefined
                            }
                          >
                            {/* Top row: Radio indicator + mini SVG transport diagram */}
                            <View
                              accessible={false}
                              style={{
                                width: '100%',
                                flexDirection: 'row',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: 8,
                              }}
                            >
                              <View
                                style={{
                                  width: 16,
                                  height: 16,
                                  borderRadius: 8,
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  backgroundColor: selected() ? p().primary : 'transparent',
                                  borderWidth: selected() ? 0 : 1.5,
                                  borderColor: desktopColorWithAlpha(p().mutedForeground, 0.5),
                                }}
                              >
                                <If when={selected()}>
                                  <View
                                    style={{
                                      width: 6,
                                      height: 6,
                                      borderRadius: 3,
                                      backgroundColor: '#FFFFFF',
                                    }}
                                  />
                                </If>
                              </View>
                              <DesktopPairingTransportArtwork mode={opt().key} selected={selected} />
                            </View>

                            <View style={{ minWidth: 0, gap: 3 }}>
                              <Text
                                style={{
                                  fontSize: 13,
                                  fontWeight: '500',
                                  color: selected()
                                    ? p().foreground
                                    : desktopColorWithAlpha(p().foreground, 0.78),
                                }}
                              >
                                {opt().label}
                              </Text>
                              <Text
                                style={{
                                  fontSize: 11.5,
                                  lineHeight: 16,
                                  color: p().mutedForeground,
                                }}
                              >
                                {opt().hint}
                              </Text>
                            </View>
                          </Button>
                        );
                      }}
                    </Each>
                  </View>

                  {/* Conditional Fallback Toggle */}
                  <If when={st.transport() === 'lan' && Boolean(st.opts()?.relayAvailable)}>
                    <View
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 12,
                        paddingTop: 4,
                      }}
                    >
                      <Text style={{ fontSize: 13, color: p().foreground, flex: 1 }}>
                        {t('settings.remoteInstances.clientAuth.addDevice.fallback.relay')}
                      </Text>
                      <SettingsSwitch
                        testID="desktop-add-device-fallback-relay"
                        checked={st.fallback()}
                        onChange={v => setSt('fallback', v)}
                        accessibilityLabel={t('settings.remoteInstances.clientAuth.addDevice.fallback.relay')}
                      />
                    </View>
                  </If>

                  <If when={st.transport() === 'relay' && Boolean(st.opts()?.lanUrl)}>
                    <View
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 12,
                        paddingTop: 4,
                      }}
                    >
                      <Text style={{ fontSize: 13, color: p().foreground, flex: 1 }}>
                        {t('settings.remoteInstances.clientAuth.addDevice.fallback.preferLocal')}
                      </Text>
                      <SettingsSwitch
                        testID="desktop-add-device-prefer-local"
                        checked={st.fallback()}
                        onChange={v => setSt('fallback', v)}
                        accessibilityLabel={t('settings.remoteInstances.clientAuth.addDevice.fallback.preferLocal')}
                      />
                    </View>
                  </If>

                  {/* Collapsible Advanced Settings */}
                  <View style={{ paddingTop: 8, gap: 6 }}>
                    <Button
                      testID="desktop-add-device-advanced-toggle"
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        paddingVertical: 4,
                        paddingHorizontal: 6,
                        marginHorizontal: -6,
                        borderRadius: 8,
                      }}
                      hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                      onPress={() => setSt('advancedOpen', !st.advancedOpen())}
                    >
                      <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground }}>
                        {t('settings.remoteInstances.pairing.advanced')}
                      </Text>
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, minWidth: 0, flexShrink: 1 }}>
                        <If when={Boolean(st.opts()?.relayAvailable && st.relayUrl().trim())}>
                          <View
                            style={{
                              flexDirection: 'row',
                              alignItems: 'center',
                              gap: 5,
                              paddingHorizontal: 7,
                              paddingVertical: 2,
                              borderRadius: 999,
                              backgroundColor: desktopGlassInsetFill(),
                              borderWidth: 0.5,
                              borderColor: desktopGlassDividerColor(),
                              maxWidth: 260,
                            }}
                          >
                            <View
                              style={{
                                width: 6,
                                height: 6,
                                borderRadius: 3,
                                backgroundColor: relayEndpointDotColor(activeRelayCandidate()?.state ?? 'unknown', p()),
                                flexShrink: 0,
                              }}
                            />
                            <Text
                              style={{
                                fontSize: 11,
                                fontFamily: 'monospace',
                                color: p().mutedForeground,
                                numberOfLines: 1,
                                textOverflow: 'ellipsis',
                              }}
                            >
                              {formatRelayEndpointHost(st.relayUrl())}
                            </Text>
                          </View>
                        </If>
                        <Icon
                          name={st.advancedOpen() ? 'arrow-up-s' : 'arrow-down-s'}
                          size={16}
                          color={p().mutedForeground}
                        />
                      </View>
                    </Button>
                    <Text style={{ fontSize: 12, lineHeight: 17, color: p().mutedForeground }}>
                      {t('settings.remoteInstances.pairing.relayHint')}
                    </Text>

                    <If when={st.advancedOpen()}>
                      <View style={{ paddingTop: 6, gap: 10 }}>
                        <View style={{ gap: 6 }}>
                          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                            <Text style={{ fontSize: 12.5, fontWeight: '500', color: p().foreground }}>
                              {t('settings.remoteInstances.clientAuth.addDevice.relayUrlLabel')}
                            </Text>
                            <If when={Boolean(activeRelayCandidate() && relayEndpointStateKey(activeRelayCandidate()!.state))}>
                              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
                                <View
                                  style={{
                                    width: 6,
                                    height: 6,
                                    borderRadius: 3,
                                    backgroundColor: relayEndpointDotColor(activeRelayCandidate()!.state, p()),
                                  }}
                                />
                                <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                                  {t(relayEndpointStateKey(activeRelayCandidate()!.state)!)}
                                </Text>
                              </View>
                            </If>
                          </View>

                          <View
                            style={{
                              height: 36,
                              borderRadius: 9,
                              borderWidth: 1,
                              borderColor: st.relayUrlError()
                                ? p().error
                                : activeRelayCandidate() && isRelayEndpointUnhealthy(activeRelayCandidate()!.state)
                                  ? desktopColorWithAlpha(p().warning, 0.7)
                                  : p().border,
                              backgroundColor: p().dark ? 'rgba(0, 0, 0, 0.24)' : p().background,
                              paddingHorizontal: 10,
                              flexDirection: 'row',
                              alignItems: 'center',
                              gap: 8,
                            }}
                          >
                            <Input
                              testID="desktop-add-device-relay-url"
                              value={st.relayUrl()}
                              readonly={st.opts()?.relayUrlLocked === true}
                              autoCapitalize="none"
                              autoCorrect={false}
                              placeholder={DEFAULT_PAIRING_RELAY_URL}
                              accessibilityLabel={t('settings.remoteInstances.clientAuth.addDevice.relayUrlLabel')}
                              onChange={e => {
                                setSt({ relayUrl: e.value, relayUrlError: '' });
                              }}
                              style={{
                                flex: 1,
                                height: 32,
                                fontSize: 12.5,
                                fontFamily: 'monospace',
                                color: p().foreground,
                                placeholderColor: p().mutedForeground,
                              }}
                            />
                          </View>

                          <If when={Boolean(activeRelayCandidate() && isRelayEndpointUnhealthy(activeRelayCandidate()!.state))}>
                            <View
                              testID="desktop-add-device-relay-unhealthy-warning"
                              style={{
                                borderRadius: 8,
                                borderWidth: 0.5,
                                borderColor: desktopColorWithAlpha(p().warning, 0.4),
                                backgroundColor: desktopColorWithAlpha(p().warning, p().dark ? 0.12 : 0.1),
                                paddingHorizontal: 10,
                                paddingVertical: 8,
                                gap: 2,
                              }}
                            >
                              <Text style={{ fontSize: 11.5, lineHeight: 16, color: p().foreground }}>
                                {t('settings.remoteInstances.clientAuth.addDevice.relayUnhealthyWarning')}
                              </Text>
                              <If when={Boolean(activeRelayCandidate()?.lastError)}>
                                <Text
                                  style={{
                                    fontSize: 10.5,
                                    fontFamily: 'monospace',
                                    color: p().mutedForeground,
                                    numberOfLines: 1,
                                    textOverflow: 'ellipsis',
                                  }}
                                >
                                  {activeRelayCandidate()!.lastError}
                                </Text>
                              </If>
                            </View>
                          </If>
                        </View>

                        <If when={st.relayCandidates().length > 0}>
                          <View style={{ gap: 6 }}>
                            <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().mutedForeground }}>
                              {t('settings.remoteInstances.clientAuth.addDevice.relayCandidatesTitle', {
                                count: st.relayCandidates().length,
                              })}
                            </Text>
                            <View
                              testID="desktop-add-device-relay-candidates"
                              style={{
                                borderRadius: 10,
                                borderWidth: 0.5,
                                borderColor: desktopGlassDividerColor(),
                                backgroundColor: desktopGlassInsetFill(),
                                overflow: 'hidden',
                              }}
                            >
                              <Each of={st.relayCandidates()} key={item => item.url}>
                                {(item, idx) => {
                                  const selected = () => normalizePairingRelayUrl(st.relayUrl()) === item().url;
                                  const locked = () => st.opts()?.relayUrlLocked === true;
                                  const stateLabelKey = () => relayEndpointStateKey(item().state);
                                  return (
                                    <Button
                                      testID={`desktop-add-device-relay-candidate-${item().url.replace(/[^a-zA-Z0-9]/g, '-')}`}
                                      disabled={locked()}
                                      onPress={() => selectRelayUrl(item().url)}
                                      style={{
                                        flexDirection: 'row',
                                        alignItems: 'center',
                                        gap: 8,
                                        paddingHorizontal: 10,
                                        paddingVertical: 8,
                                        borderTopWidth: idx() > 0 ? 0.5 : 0,
                                        borderTopColor: desktopGlassDividerColor(),
                                        backgroundColor: selected() ? desktopGlassActiveFill() : 'transparent',
                                        opacity: locked() ? 0.6 : 1,
                                      }}
                                      hoverStyle={locked() || selected() ? undefined : { backgroundColor: desktopGlassHoverFill() }}
                                    >
                                      <View
                                        style={{
                                          width: 7,
                                          height: 7,
                                          borderRadius: 4,
                                          backgroundColor: relayEndpointDotColor(item().state, p()),
                                          flexShrink: 0,
                                        }}
                                      />
                                      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                                        <Text
                                          style={{
                                            fontSize: 11.5,
                                            fontFamily: 'monospace',
                                            fontWeight: selected() ? '600' : '400',
                                            color: p().foreground,
                                            numberOfLines: 1,
                                            textOverflow: 'ellipsis',
                                          }}
                                        >
                                          {item().url}
                                        </Text>
                                        <If when={Boolean(item().lastError && isRelayEndpointUnhealthy(item().state))}>
                                          <Text
                                            style={{
                                              fontSize: 10.5,
                                              color: p().mutedForeground,
                                              numberOfLines: 1,
                                              textOverflow: 'ellipsis',
                                            }}
                                          >
                                            {item().lastError}
                                          </Text>
                                        </If>
                                      </View>
                                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                                        <If when={item().isRemembered}>
                                          <View
                                            style={{
                                              paddingHorizontal: 5,
                                              paddingVertical: 1,
                                              borderRadius: 4,
                                              backgroundColor: desktopColorWithAlpha(p().primary, p().dark ? 0.18 : 0.12),
                                            }}
                                          >
                                            <Text style={{ fontSize: 10, fontWeight: '500', color: p().primary }}>
                                              {t('settings.remoteInstances.clientAuth.addDevice.relayTag.remembered')}
                                            </Text>
                                          </View>
                                        </If>
                                        <If when={item().isPrimary && !item().isRemembered}>
                                          <View
                                            style={{
                                              paddingHorizontal: 5,
                                              paddingVertical: 1,
                                              borderRadius: 4,
                                              backgroundColor: desktopGlassInsetFill(),
                                              borderWidth: 0.5,
                                              borderColor: desktopGlassDividerColor(),
                                            }}
                                          >
                                            <Text style={{ fontSize: 10, color: p().mutedForeground }}>
                                              {t('settings.remoteInstances.clientAuth.addDevice.relayTag.primary')}
                                            </Text>
                                          </View>
                                        </If>
                                        <If when={Boolean(stateLabelKey())}>
                                          <Text
                                            style={{
                                              fontSize: 10.5,
                                              color:
                                                item().state === 'connected'
                                                  ? p().success
                                                  : isRelayEndpointUnhealthy(item().state)
                                                    ? p().warning
                                                    : p().mutedForeground,
                                            }}
                                          >
                                            {t(stateLabelKey()!)}
                                          </Text>
                                        </If>
                                        <If when={selected()}>
                                          <Icon name="check" size={13} color={p().foreground} />
                                        </If>
                                      </View>
                                    </Button>
                                  );
                                }}
                              </Each>
                            </View>
                          </View>
                        </If>

                        <Text style={{ fontSize: 11.5, lineHeight: 16, color: p().mutedForeground }}>
                          {st.opts()?.relayUrlLocked
                            ? t('settings.remoteInstances.clientAuth.addDevice.relayUrlLockedHint')
                            : t('settings.remoteInstances.clientAuth.addDevice.relayUrlHint')}
                        </Text>

                        <Button
                          testID="desktop-add-device-relay-docs"
                          style={{ alignSelf: 'flex-start', paddingVertical: 1 }}
                          onPress={() => { void openUrl(SELF_HOSTED_RELAY_DOCS_URL).catch(() => {}); }}
                        >
                          <Text
                            style={{
                              fontSize: 11.5,
                              color: p().mutedForeground,
                              textDecorationLine: 'underline',
                            }}
                          >
                            {t('settings.remoteInstances.clientAuth.addDevice.relayUrlDeployLink')}
                          </Text>
                        </Button>

                        <If when={Boolean(st.relayUrlError())}>
                          <Text style={{ fontSize: 12, color: p().error }}>{st.relayUrlError()}</Text>
                        </If>
                      </View>
                    </If>
                  </View>
                </View>

                <If when={Boolean(st.error())}>
                  <Text style={{ fontSize: 12, color: p().error }}>{st.error()}</Text>
                </If>
              </>
            </If>

            {/* Phase 2: QR Code Result */}
            <If when={st.phase() === 'result'}>
              <View style={{ gap: 14, alignItems: 'center' }}>
                <If when={Boolean(st.pairingUrl())}>
                  <View
                    style={{
                      padding: 6,
                      borderRadius: 16,
                      backgroundColor: '#FFFFFF',
                    }}
                  >
                    <DesktopPairingQrCanvas value={st.pairingUrl()} size={236} />
                  </View>
                </If>

                <Button
                  testID="desktop-add-device-result-download"
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 2 }}
                  onPress={() => { void openUrl(RELEASES_URL).catch(() => {}); }}
                >
                  <Icon name="download" size={14} color={p().mutedForeground} />
                  <Text style={{ fontSize: 12.5, color: p().mutedForeground }}>
                    {t('settings.remoteInstances.quick.download')}
                  </Text>
                  <Icon name="external-link" size={12} color={p().mutedForeground} />
                </Button>

                <If when={Boolean(st.pairingUrl())}>
                  <View
                    style={{
                      width: '100%',
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 8,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: p().border,
                      backgroundColor: desktopGlassInsetFill(),
                      paddingHorizontal: 10,
                      paddingVertical: 7,
                    }}
                  >
                    <Text
                      style={{
                        flex: 1,
                        minWidth: 0,
                        fontSize: 11.5,
                        fontFamily: 'monospace',
                        color: p().mutedForeground,
                        numberOfLines: 1,
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {st.pairingUrl()}
                    </Text>
                    <Button
                      testID="desktop-add-device-copy-link"
                      style={desktopButtonStyle('secondary', 'sm')}
                      hoverStyle={desktopButtonHoverStyle('secondary')}
                      activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                      onPress={handleCopyPairing}
                    >
                      <Icon
                        name={st.copied() ? 'check' : 'file-copy'}
                        size={13}
                        color={st.copied() ? p().success : p().foreground}
                      />
                      <Text style={{ fontSize: 12, color: p().foreground }}>
                        {st.copied()
                          ? t('settings.remoteInstances.clientAuth.actions.copied')
                          : t('settings.common.actions.copyAll')}
                      </Text>
                    </Button>
                  </View>
                </If>
              </View>
            </If>
          </Scroll>

          {/* Sticky Footer Actions */}
          <View
            style={{
              flexShrink: 0,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'flex-end',
              gap: 10,
              paddingHorizontal: 28,
              paddingTop: 12,
              paddingBottom: 18,
              borderTopWidth: 0.5,
              borderTopColor: desktopGlassDividerColor(),
            }}
          >
            <If
              when={st.phase() === 'configure'}
              else={() => (
                <Button
                  testID="desktop-add-device-done"
                  style={desktopButtonStyle('solid', 'md')}
                  hoverStyle={desktopButtonHoverStyle('solid')}
                  activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                  onPress={props.onClose}
                >
                  <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground }}>
                    {t('settings.remoteInstances.clientAuth.addDevice.done')}
                  </Text>
                </Button>
              )}
            >
              <>
                <Button
                  testID="desktop-add-device-cancel"
                  disabled={st.creating()}
                  style={{
                    ...desktopButtonStyle('ghost', 'md'),
                    opacity: st.creating() ? 0.45 : 1,
                  }}
                  hoverStyle={st.creating() ? undefined : desktopButtonHoverStyle('ghost')}
                  activeStyle={st.creating() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                  onPress={props.onClose}
                >
                  <Text style={{ fontSize: 13, color: p().foreground }}>
                    {t('settings.common.actions.cancel')}
                  </Text>
                </Button>
                <Button
                  testID="desktop-add-device-create"
                  disabled={st.creating() || st.loadingTransports() || !st.opts()}
                  style={{
                    ...desktopButtonStyle('solid', 'md'),
                    paddingHorizontal: 14,
                    opacity: st.creating() || st.loadingTransports() || !st.opts() ? 0.45 : 1,
                  }}
                  hoverStyle={
                    st.creating() || st.loadingTransports() || !st.opts()
                      ? undefined
                      : desktopButtonHoverStyle('solid')
                  }
                  activeStyle={
                    st.creating() || st.loadingTransports() || !st.opts()
                      ? undefined
                      : DESKTOP_BUTTON_ACTIVE_STYLE
                  }
                  onPress={() => { void handleCreate(); }}
                >
                  <If when={st.creating() || st.loadingTransports()}>
                    <DesktopSpinner size={13} color={p().foreground} />
                  </If>
                  <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground }}>
                    {t('settings.remoteInstances.clientAuth.addDevice.create')}
                  </Text>
                </Button>
              </>
            </If>
          </View>
        </View>
      )}
    </DesktopModalOverlay>
  );
}

/**
 * Rename Device dialog for NSH Desktop Connected Devices list.
 */
export function DesktopRenameDeviceDialog(props: {
  target: () => DesktopRenameDeviceTarget | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const p = () => desktopPalette();
  const scopeLane = createScopeLane({ active: () => props.target() !== null, requireLifecycleActive: false });
  const [st, setSt] = createStore({
    label: '',
    saving: false,
    error: '',
  });

  effect(() => {
    const cur = props.target();
    if (!cur) return;
    untracked(() => {
      setSt({ label: cur.label, saving: false, error: '' });
    });
  });

  async function save() {
    const cur = props.target();
    const lane = scopeLane.lane();
    const trimmed = st.label().trim();
    if (!cur || !lane || !trimmed || st.saving()) return;
    setSt({ saving: true, error: '' });
    try {
      await lane.request(`/api/client-auth/clients/${encodeURIComponent(cur.id)}`, 'PATCH', {
        label: trimmed,
      });
      if (!lane.current()) return;
      setSt('saving', false);
      props.onSaved();
      props.onClose();
    } catch (err) {
      if (!lane.current()) return;
      setSt({
        saving: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return (
    <DesktopModalOverlay
      testID="desktop-rename-device-dialog"
      open={() => props.target() !== null}
      onClose={() => { if (!st.saving()) props.onClose(); }}
      zIndex={96}
      padding={28}
    >
      {() => (
        <View
          style={{
            ...desktopGlassModalStyle(18),
            width: 380,
            maxWidth: '92%',
            padding: 20,
            gap: 14,
          }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <Text style={{ fontSize: 15, fontWeight: '600', color: p().foreground }}>
              {t('settings.remoteInstances.clientAuth.edit.title')}
            </Text>
            <If when={!st.saving()}>
              <Button
                accessibilityLabel={t('mobile.surface.closeAria')}
                style={desktopIconButtonStyle('ghost', 'sm')}
                hoverStyle={desktopIconButtonHoverStyle('ghost')}
                activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={props.onClose}
              >
                <Icon name="close" size={14} color={p().mutedForeground} />
              </Button>
            </If>
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ fontSize: 12.5, color: p().mutedForeground }}>
              {t('settings.remoteInstances.clientAuth.edit.name')}
            </Text>
            <View
              style={{
                height: 36,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: p().border,
                backgroundColor: p().dark ? 'rgba(0, 0, 0, 0.24)' : p().background,
                paddingHorizontal: 10,
                justifyContent: 'center',
              }}
            >
              <Input
                testID="desktop-rename-device-input"
                autoFocus
                value={st.label()}
                disabled={st.saving()}
                onChange={e => setSt({ label: e.value, error: '' })}
                onSubmit={() => { void save(); }}
                accessibilityLabel={t('settings.remoteInstances.clientAuth.edit.name')}
                style={{ fontSize: 13, color: p().foreground }}
              />
            </View>
            <If when={Boolean(st.error())}>
              <Text style={{ fontSize: 12, color: p().error }}>{st.error()}</Text>
            </If>
          </View>

          <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 8 }}>
            <Button
              disabled={st.saving()}
              style={{ ...desktopButtonStyle('ghost', 'sm'), opacity: st.saving() ? 0.45 : 1 }}
              hoverStyle={st.saving() ? undefined : desktopButtonHoverStyle('ghost')}
              activeStyle={st.saving() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
              onPress={props.onClose}
            >
              <Text style={{ fontSize: 12.5, color: p().foreground }}>
                {t('settings.common.actions.cancel')}
              </Text>
            </Button>
            <Button
              testID="desktop-rename-device-save"
              disabled={st.saving() || !st.label().trim()}
              style={{
                ...desktopButtonStyle('solid', 'sm'),
                opacity: st.saving() || !st.label().trim() ? 0.45 : 1,
              }}
              hoverStyle={
                st.saving() || !st.label().trim() ? undefined : desktopButtonHoverStyle('solid')
              }
              activeStyle={
                st.saving() || !st.label().trim() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE
              }
              onPress={() => { void save(); }}
            >
              <Text style={{ fontSize: 12.5, fontWeight: '500', color: p().foreground }}>
                {t('settings.common.actions.saveChanges')}
              </Text>
            </Button>
          </View>
        </View>
      )}
    </DesktopModalOverlay>
  );
}
