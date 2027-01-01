import { Canvas, cleanup, Clipboard, computed, effect, lifecycle, platform, Scroll, Text, untracked, View, windowSize, type ScrollRef, type ViewRef } from 'nsh';
import { Button, Input } from 'nsh/base';
import { native } from './runtime';
import { parseTandemEnrollment, tandemDirectoryInput } from '../ui/src/lib/tandemLogin';
import { isCameraScanCancelled } from './mobile-init-model';
import { formatRelativeShort } from '../ui/src/lib/time-format-core';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { assistantQRMatrix } from './assistants-qr';
import { NetworkRates } from './settings-swarm-traffic';
import { MobileDownloadHint, SyncCopyField, SyncDialog, SyncIntro, SyncLoginHelp, SyncSecurity } from './settings-swarm-intro';
import { nativeAccountLane } from './settings-swarm-native';
import { AddDeviceMenu, createSwarmUpdates } from './settings-swarm-nodes';
import { createLazyComponent } from './lazy-component';
import { listSwarmDesktopTargets, type SwarmDesktopTarget } from './swarm-desktop';
import { AGENT_HOST_ACCESS_LEVELS, DESCRIPTION_MAX_LENGTH, type AgentHostAccess } from './desktop-host-profile-core';
import { Icon } from './Icon';
import { t } from './i18n';
import { createInterval } from './kit';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { nav } from './app-navigation';
import { nativeEditorTextStyle } from './native-editor-style';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import {
  confirmSettingsAction,
  createStore,
  SettingsActionButton,
  SettingsActionRow,
  SettingsCheckMark,
  SettingsCodeEditor,
  SettingsConfirmButton,
  SettingsFeedback,
  SettingsGroup,
  SettingsHeaderIconButton,
  SettingsInputRow,
  SettingsTextInput,
  SettingsPageActions,
  SettingsRow,
  SettingsSelectRow,
  SettingsSheetLoading,
  SettingsToggleRow,
  SettingsValue,
  settingsCanvasStyle,
  settingsPageContent,
  settingsPalette,
  settingsPullToRefresh,
  settingsRowColumnsGeometry,
  settingsRowGeometry,
  settingsType,
  settingsWideSurface,
  useSettingsLaneController,
} from './settings-controls';
import { createSettingsTargetNavigation } from './settings-search-core';
import {
  buildSwarmProviderSecretEntries,
  classifySwarmLoginError,
  classifySwarmSyncTriggerFeedback,
  createSwarmSettingsController,
  deriveSwarmSyncDisplay,
  formatSwarmBytes,
  transferSpeed,
  formatSwarmLoginLink,
  formatSwarmLoginRemaining,
  isSwarmLoginTicketExpired,
  isSwarmMirrorJoining,
  parseSwarmLoginLink,
  sanitizeSwarmLoginErrorMessage,
  shortSwarmIssuerFingerprint,
  SWARM_AUTHORIZABLE_SERVICES,
  swarmDeviceIcon,
  swarmTabForTarget,
  toggleAllowedServicePreservingExisting,
  validateSwarmConfigJsonc,
  type SwarmAuthorizedService,
  type SwarmConfigSyncState,
  type SwarmControllerDeps,
  type SwarmDevice,
  type SwarmProviderSecretEntry,
  type SwarmServiceHealth,
  type SwarmSettingsState,
  type SwarmSyncScopeStatus,
  type SwarmTab,
  type SwarmTrafficEntry,
  type SwarmTransportKind,
} from './settings-swarm-core';
import { SettingsTarget } from './settings-target';
import { asRecord } from './settings-protocol';

const isDesktop = () => platform?.desktop === true;
const LocalDeviceSettings = createLazyComponent<{ active: () => boolean; operation: import('./settings-controls').SettingsOperation }>(
  () => import('./desktop-remote-desktop-section').then(m => m.LocalDeviceSettings),
);

function DeviceDesktopActions(props: { deviceId: string; active: boolean; operation: import('./settings-controls').SettingsOperation | null; onOpen?: (target: SwarmDesktopTarget) => void }) {
  const [state, set] = createStore({ targets: [] as readonly SwarmDesktopTarget[] });
  effect(() => {
    const id = props.deviceId;
    const op = props.operation;
    set('targets', []);
    if (!props.active || (isDesktop() && !op?.current())) return;
    let current = true;
    cleanup(() => { current = false; });
    void listSwarmDesktopTargets({
      mode: isDesktop() ? 'gateway' : 'native',
      fetchJson: op ? async path => ({ status: 200, body: await op.request(path, 'GET') }) : undefined,
    }).then(result => {
      if (current) set('targets', result.targets.filter(target => target.deviceId === id && target.supported && target.enabled));
    });
  });
  return <Each of={state.targets()} key={target => target.hostId}>{target => (
    <SettingsActionRow separated testID={`swarm-desktop-${target().deviceId}-${target().instanceId}`}
      label={state.targets().length > 1 ? `${t('remoteDesktop.title')} · ${target().name}` : t('remoteDesktop.title')}
      onPress={() => {
        const selected = target();
        if (!props.active) return;
        if (isDesktop()) {
          void import('./desktop-remote-desktop-window').then(m => {
            if (props.active && state.targets().includes(selected)) m.openSwarmRemoteDesktopWindow(selected);
          });
        } else props.onOpen?.(selected);
      }} />
  )}</Each>;
}

const ACCESS_LABEL_KEY: Readonly<Record<AgentHostAccess, I18nKey>> = {
  off: 'settings.swarm.permissions.access.off',
  'read-only': 'settings.swarm.permissions.access.readOnly',
  delegate: 'settings.swarm.permissions.access.delegate',
  full: 'settings.swarm.permissions.access.full',
};

const SERVICE_LABEL_KEY: Readonly<Record<SwarmAuthorizedService, I18nKey>> = {
  catalog: 'settings.swarm.permissions.service.catalog',
  folio: 'settings.swarm.permissions.service.folio',
  session: 'settings.swarm.permissions.service.session',
  workspace: 'settings.swarm.permissions.service.workspace',
  plugin: 'settings.swarm.permissions.service.plugin',
  provider: 'settings.swarm.permissions.service.provider',
  worker: 'settings.swarm.permissions.service.worker',
  desktop: 'settings.swarm.permissions.service.desktop',
  clipboard: 'settings.swarm.permissions.service.clipboard',
  usage: 'settings.swarm.permissions.service.usage',
  config: 'settings.swarm.permissions.service.config',
  knowledge: 'settings.swarm.permissions.service.knowledge',
  'node-update': 'settings.swarm.nodes.title',
};

function serviceLabel(service: string, fallback?: string) {
  if (service === 'fleet') return t('settings.swarm.permissions.fleetAccess');
  if (service === 'config-secret-grant') return t('settings.swarm.config.secretsSection');
  if (Object.prototype.hasOwnProperty.call(SERVICE_LABEL_KEY, service)) {
    return t(SERVICE_LABEL_KEY[service as SwarmAuthorizedService]);
  }
  return fallback || service;
}

const trafficFilters = ['all', 'direct', 'relay', 'failed'] as const;
type TrafficFilter = typeof trafficFilters[number];
const trafficFilterKeys: Record<TrafficFilter, I18nKey> = {
  all: 'commandPalette.filter.all', direct: 'settings.swarm.transport.direct',
  relay: 'settings.swarm.transport.relay', failed: 'settings.swarm.traffic.status.failed',
};
function transferTime(at?: number): string {
  if (!at) return '';
  const date = new Date(at);
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map(n => String(n).padStart(2, '0')).join(':');
}

const HEALTH_LABEL_KEY: Readonly<Record<SwarmServiceHealth, I18nKey>> = {
  healthy: 'settings.swarm.services.health.healthy',
  degraded: 'settings.swarm.services.health.degraded',
  unavailable: 'settings.swarm.services.health.unavailable',
  unknown: 'settings.swarm.services.health.unknown',
};

const TRANSPORT_LABEL_KEY: Readonly<Record<SwarmTransportKind, I18nKey>> = {
  local: 'settings.swarm.transport.local',
  direct: 'settings.swarm.transport.direct',
  relay: 'settings.swarm.transport.relay',
  udp: 'settings.swarm.transport.udp',
  unknown: 'settings.swarm.transport.unknown',
};

const TRAFFIC_STATUS_LABEL_KEY: Readonly<Record<SwarmTrafficEntry['status'], I18nKey>> = {
  active: 'settings.swarm.traffic.status.active',
  completed: 'settings.swarm.traffic.status.completed',
  failed: 'settings.swarm.traffic.status.failed',
  unknown: 'settings.swarm.traffic.status.unknown',
};

const SCOPE_STATE_LABEL_KEY: Readonly<Record<SwarmSyncScopeStatus['state'], I18nKey>> = {
  synced: 'settings.swarm.sync.scope.synced',
  syncing: 'settings.swarm.sync.scope.syncing',
  pending: 'settings.swarm.sync.scope.pending',
  stale: 'settings.swarm.sync.scope.stale',
  error: 'settings.swarm.sync.scope.error',
};

const CONFIG_STATE_LABEL_KEY: Readonly<Record<SwarmConfigSyncState, I18nKey>> = {
  synced: 'settings.swarm.config.state.synced',
  applying: 'settings.swarm.config.state.applying',
  degraded: 'settings.swarm.config.state.degraded',
  conflict: 'settings.swarm.config.state.conflict',
  unconfigured: 'settings.swarm.config.state.unconfigured',
  unavailable: 'settings.swarm.status.unavailable',
};

function secretTestKey(secretRef: string): string {
  return secretRef.replace(/[^a-zA-Z0-9_-]/g, '-');
}

function userErrorMessage(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  if (code === 'revoked') return t('settings.swarm.status.revoked');
  if (code === 'rejected') return t('settings.swarm.joinPending.rejected');
  if (code === 'expired') return t('settings.swarm.joinPending.expired');
  return t('settings.swarm.toast.actionFailed');
}

function SwarmLoginQrCanvas(props: { value: () => string; size: number; testID: string }) {
  const matrix = computed(() => {
    const raw = props.value();
    if (!raw) return null;
    try {
      return assistantQRMatrix(raw);
    } catch {
      return null;
    }
  });

  return (
    <Canvas
      testID={props.testID}
      accessible
      accessibilityLabel={t('settings.swarm.login.scan')}
      style={{ width: props.size, height: props.size, borderRadius: 12 }}
      draw={(cx, { width: w, height: h }) => {
        const grid = matrix();
        cx.clearRect(0, 0, w, h);
        cx.fillStyle = '#FFFFFF';
        cx.beginPath();
        cx.roundRect(0, 0, w, h, 12);
        cx.fill();
        if (!grid) return;
        const pad = 12;
        const cell = (Math.min(w, h) - pad * 2) / grid.length;
        cx.fillStyle = '#0B0F19';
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

function StatusPill(props: { label: string; tone: 'online' | 'warn' | 'neutral'; testID?: string }) {
  const p = () => settingsPalette();
  const bg = () =>
    props.tone === 'online' ? p().onlineBg : props.tone === 'warn' ? p().offlineBg : p().inset;
  const fg = () =>
    props.tone === 'online' ? p().onlineText : props.tone === 'warn' ? p().offlineText : p().secondaryLabel;
  return (
    <View
      testID={props.testID}
      class="shrink-0 items-center justify-center"
      style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999, backgroundColor: bg() }}
    >
      <Text style={{ fontSize: 11, fontWeight: '600', lineHeight: 15, color: fg(), numberOfLines: 1 }}>
        {props.label}
      </Text>
    </View>
  );
}

function DeviceProfileEditor(props: {
  device: SwarmDevice; local: boolean; busy: boolean;
  close: () => void;
  save: (name: string, description: string, revision: number) => Promise<void>;
  refresh: () => Promise<void>;
}) {
  const profile = props.device.fleetProfile;
  const [draft, set] = createStore({ name: profile?.name ?? '', description: profile?.description ?? '', error: '' });
  const close = () => { if (!props.busy) props.close(); };
  async function save() {
    if (props.busy) return;
    try {
      await props.save(draft.name().trim(), draft.description().trim(), profile?.revision ?? 0);
      props.close();
    } catch (error) {
      if ((error as { status?: number })?.status === 409) {
        await props.refresh();
        set('error', t('settings.swarm.profile.conflict'));
      } else set('error', t('settings.swarm.toast.actionFailed'));
    }
  }
  return <SyncDialog testID="swarm-profile-dialog" title={t('settings.swarm.profile.title')} close={close} closeTestID="swarm-profile-close">
    <View class="gap-1.5">
      <Text style={{ ...settingsType('label'), color: settingsPalette().label }}>{t('settings.swarm.account.deviceName')}</Text>
      <SettingsTextInput testID="swarm-profile-name" accessibilityLabel={t('settings.swarm.account.deviceName')} fullWidth bordered
        inputStyle={{ textAlign: 'left' }} placeholder={props.device.name || t('settings.swarm.account.deviceNamePlaceholder')}
        value={draft.name()} disabled={props.busy} onChange={value => set('name', value.slice(0, 128))} />
    </View>
    <View class="gap-1.5">
      <Text style={{ ...settingsType('label'), color: settingsPalette().label }}>{t('settings.swarm.profile.description')}</Text>
      <SettingsTextInput testID="swarm-profile-description" accessibilityLabel={t('settings.swarm.profile.description')} multiline bordered
        inputStyle={{ minHeight: 80 }} placeholder={t('settings.remoteInstances.agentProfile.description.placeholder')}
        value={draft.description()} disabled={props.busy} onChange={value => set('description', value.slice(0, DESCRIPTION_MAX_LENGTH))} />
      <Text style={{ ...settingsType('helper'), color: settingsPalette().secondaryLabel }}>{t(props.local ? 'settings.swarm.profile.local' : 'settings.swarm.profile.peer')}</Text>
    </View>
    <If when={!!draft.error()}><Text class="text-destructive" style={settingsType('helper')}>{draft.error()}</Text></If>
    <View class="flex-row items-center justify-end gap-2">
      <SettingsActionButton testID="swarm-profile-cancel" label={t('settings.common.actions.cancel')} disabled={props.busy} onPress={close} />
      <SettingsActionButton testID="swarm-profile-save" label={t('settings.common.actions.saveChanges')} desktopPrimary disabled={props.busy}
        onPress={() => { void save(); }} />
    </View>
  </SyncDialog>;
}

function NavEntryRow(props: { expanded?: boolean; testID: string; label: string; value?: string; separated?: boolean; onPress: () => void }) {
  const p = () => settingsPalette();
  return (
    <SettingsRow layout="flush" separated={props.separated}>
      <Button
        testID={props.testID}
        accessibilityLabel={props.label}
        accessibilityState={{ expanded: props.expanded }}
        onPress={props.onPress}
        class="flex-row items-center min-w-0 active:bg-accent"
        style={{ ...settingsRowGeometry(), ...settingsRowColumnsGeometry() }}
        hoverStyle={{ backgroundColor: p().rowHover }}
      >
        <Text
          class="flex-1 min-w-0"
          style={{ ...settingsType('label'), color: p().label, numberOfLines: 1, textOverflow: 'ellipsis' }}
        >
          {props.label}
        </Text>
        <If when={!!props.value}><SettingsValue>{props.value}</SettingsValue></If>
        <Icon name={props.expanded ? 'arrow-down-s' : 'arrow-right-s'} size={16} color={p().chevron} />
      </Button>
    </SettingsRow>
  );
}

function ToggleChip(props: {
  testID: string;
  label: string;
  checked: boolean;
  disabled?: boolean;
  compact?: boolean;
  accessibilityHint?: string;
  onPress: () => void;
}) {
  const p = () => settingsPalette();
  return (
    <Button
      testID={props.testID}
      role="switch"
      accessibilityLabel={props.label}
      accessibilityHint={props.accessibilityHint}
      accessibilityState={{ checked: props.checked, disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      class="flex-row items-center active:opacity-70 disabled:opacity-40"
      style={{
        minHeight: props.compact ? 28 : 34,
        paddingHorizontal: 10,
        borderRadius: 999,
        gap: 5,
        borderWidth: 0.5,
        borderColor: props.checked ? p().insetLine : p().cardBorder,
        backgroundColor: props.checked ? p().inset : 'transparent',
      }}
    >
      <If when={props.checked}>
        <Icon name="check" size={12} color={p().label} strokeWidth={2.4} />
      </If>
      <Text
        style={{
          fontSize: 12,
          fontWeight: props.checked ? '600' : '400',
          color: props.checked ? p().label : p().secondaryLabel,
          numberOfLines: 1,
        }}
      >
        {props.label}
      </Text>
    </Button>
  );
}

/**
 * Unified NSH Account & Devices settings surface (Desktop, iPad wide pane, Mobile):
 * Network monitoring belongs to the connection. Sync and sharing belong to this device.
 */
export function SettingsSwarm(props: Pick<SettingsCallbacks, 'onOpenDesktop' | 'registerHeader'> & SettingsRoute & { active?: boolean; onTourLogin?: () => void; onSavingCredential?: (value: boolean) => void }) {
  const pageActive = () => props.active !== false && lifecycle() === 'active';
  const mobile = !isDesktop() ? nativeAccountLane(pageActive) : undefined;
  const [ui, setUi] = createStore({
    tab: (swarmTabForTarget(props.target) ?? 'account') as SwarmTab,
    scanning: false,
    scanner: null as boolean | null,
    showLink: false,
    loginLinkDraft: '',
    creatingAccount: false,
    copyingCredential: false,
    credentialFeedback: '',
    inviteCopied: false,
    loginLinkError: '',
    loginNow: Date.now(),
    expandedDeviceId: null as string | null,
    editingDeviceId: null as string | null,
    expandedCallId: null as string | null,
    showServices: false,
    showFileActions: false,
    filter: 'all' as TrafficFilter,
    configEditorOpen: false,
    configDraft: '',
    configSavedContent: '',
    selectedImportIds: [] as string[],
    editingSecretRef: null as string | null,
    secretDrafts: {} as Record<string, string>,
    error: '',
    notice: '',
  });

  const lane = useSettingsLaneController<
    SwarmSettingsState,
    SwarmControllerDeps,
    ReturnType<typeof createSwarmSettingsController>
  >({
    active: () => props.active !== false,
    retainVisibleDesktop: true,
    injected: mobile,
    buildDeps: (current, op, changed): SwarmControllerDeps => ({
      request: op?.request ?? (async () => { throw new Error('settings_operation_stale'); }),
      current,
      changed,
    }),
    create: createSwarmSettingsController,
    onSync(visible, renewed, ctrl) {
      if (visible && (renewed || ctrl.state().statusPhase === 'idle')) {
        void ctrl.refreshAll().then(() => {
          const currentTab = untracked(ui.tab);
          if (currentTab !== 'account' && ctrl.state().status?.connected) {
            void ctrl.refreshSection(currentTab);
          } else if (currentTab !== 'account' && !ctrl.state().status?.self) {
            setUi('tab', 'account');
          }
        });
      }
    },
  });

  const st = (): SwarmSettingsState => lane.state();
  let scroll: ScrollRef | null = null;
  const navigation = createSettingsTargetNavigation(
    () => scroll ?? undefined,
    lane.lifetime.current,
    () => lane.lifetime.operation()?.current ?? (() => false),
    androidNavigationHeaderTopInset,
  );
  const reveal = (node: ViewRef) => { void navigation.reveal(node); };

  function openSection(next: SwarmTab) {
    scroll?.scrollTo({ y: 0, animated: false });
    setUi({ tab: next, filter: 'all', expandedCallId: null, showServices: false, error: '', notice: '' });
    if (next !== 'account') {
      void lane.controller.refreshSection(next);
    }
  }

  effect(() => {
    const nextTab = swarmTabForTarget(props.target);
    if (nextTab) {
      untracked(() => {
        setUi('tab', nextTab);
        if (nextTab !== 'account' && st().status?.connected) {
          void lane.controller.refreshSection(nextTab);
        }
      });
    }
  });

  // Sync loaded yuri.jsonc content into editor when untouched.
  effect(() => {
    const cfg = st().config;
    if (!cfg) return;
    untracked(() => {
      if (ui.configDraft() === ui.configSavedContent()) {
        setUi({ configDraft: cfg.content, configSavedContent: cfg.content });
      } else {
        setUi('configSavedContent', cfg.content);
      }
    });
  });

  const anyLoading = computed(() => {
    const s = st();
    const tab = ui.tab();
    if (tab === 'account') return s.statusPhase === 'loading' && s.status === null;
    if (tab === 'services') return s.servicesPhase === 'loading' && s.services.length === 0 && s.traffic === null;
    if (tab === 'sync') return s.syncPhase === 'loading' && s.sync === null;
    return s.configPhase === 'loading' && s.config === null;
  });

  const busy = () => st().busyAction !== null;
  const transfers = computed(() => {
    const rows = st().traffic?.entries ?? [];
    const filter = ui.filter();
    if (filter === 'all') return rows;
    return rows.filter(row => filter === 'failed' ? row.status === 'failed'
      : row.transport === filter || (filter === 'direct' && row.transport === 'udp'));
  });
  const configDirty = () => ui.configDraft() !== ui.configSavedContent();
  const configValid = () => !ui.configDraft().trim() || validateSwarmConfigJsonc(ui.configDraft());

  const showError = (msg: string) => setUi({ error: msg, notice: '' });
  const showNotice = (msg: string) => setUi({ notice: msg, error: '' });

  const loginTicketExpired = () => isSwarmLoginTicketExpired(st().loginTicket, ui.loginNow());
  const loginInviteUrl = computed(() => {
    const ticket = st().loginTicket;
    if (!ticket) return '';
    try {
      return formatSwarmLoginLink(ticket);
    } catch {
      return '';
    }
  });

  // Keep expiry countdown fresh while a one-time invite ticket is displayed.
  createInterval(
    () => {
      setUi('loginNow', Date.now());
    },
    () => (pageActive() && st().loginTicket !== null && !loginTicketExpired() ? 1000 : false),
  );

  // Poll pending approvals and joining mirrors silently while on the account page so incoming requests
  // (from QR invite or pasted credentials) and mirror completion appear promptly without flickering.
  createInterval(
    () => {
      if (pageActive() && ui.tab() === 'account' && (signedIn() || reconnecting()) && !st().recoveryCredentials && !busy()) {
        void lane.controller.refreshStatus({ background: true });
      }
    },
    () => {
      if (!pageActive() || ui.tab() !== 'account' || (!signedIn() && !reconnecting()) || st().recoveryCredentials) return false;
      if (st().loginTicket !== null && !loginTicketExpired()) return 2000;
      if (selfMirrorJoining() || anyPeerMirrorJoining()) return 2500;
      return 3000;
    },
  );

  // Poll sync progress silently while viewing the sync page during initial merge or active sync.
  createInterval(
    () => {
      if (pageActive() && ui.tab() === 'sync' && signedIn() && !busy()) {
        void lane.controller.refreshSync(true);
      }
    },
    () => {
      if (!pageActive() || ui.tab() !== 'sync' || !signedIn()) return false;
      const sync = st().sync;
      if (sync?.paused || sync?.state === 'paused') return false;
      const joining = isSwarmMirrorJoining(sync, st().lastSyncTrigger, st().status?.mirrorReady);
      return joining || sync?.state === 'syncing' ? 2500 : false;
    },
  );

  let wasPageActive = false;
  effect(() => {
    const activeNow = pageActive();
    const prev = wasPageActive;
    wasPageActive = activeNow;
    if (!prev && activeNow) {
      untracked(() => {
        if (st().statusPhase === 'idle' || busy()) return;
        void lane.controller.refreshStatus({ background: true }).then(() => {
          if (pageActive() && ui.tab() === 'sync' && st().status?.connected) {
            void lane.controller.refreshSync(true);
          }
        });
      });
    }
  });

  let autoInviteRequested = false;
  effect(() => {
    if (props.target !== 'swarm.invite') {
      autoInviteRequested = false;
      return;
    }
    const status = st().status;
    if (!pageActive() || !status?.connected || st().loginTicket !== null || autoInviteRequested || busy()) return;
    autoInviteRequested = true;
    untracked(() => {
      void handleCreateLoginTicket();
    });
  });

  effect(() => {
    if (st().status?.connected || st().status?.self) {
      untracked(() => {
        if (pageActive() && st().status?.connected && !st().recoveryCredentials) props.onTourLogin?.();
        if (ui.loginLinkDraft() || ui.loginLinkError()) {
          setUi({ loginLinkDraft: '', loginLinkError: '' });
        }
      });
    }
  });

  cleanup(() => {
    lane.controller.clearLoginTicket();
  });

  async function refreshCurrent() {
    setUi({ error: '', notice: '' });
    const tab = ui.tab();
    if (tab === 'account') {
      await lane.controller.refreshAll();
      if (st().statusPhase === 'error') {
        showError(t('settings.swarm.toast.loadFailed'));
      } else void updates.refresh();
      return;
    }
    await lane.controller.refreshSection(tab);
  }

  async function handleCreateLoginTicket() {
    if (busy()) return;
    setUi({ error: '', notice: '' });
    try {
      await lane.controller.createLoginTicket();
      setUi({ loginNow: Date.now(), inviteCopied: false });
    } catch (error) {
      const kind = classifySwarmLoginError(error);
      if (kind === 'unavailable') showError(t('settings.swarm.status.unavailable'));
      else showError(sanitizeSwarmLoginErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
    }
  }

  async function handleCopyLoginInvite() {
    if (loginTicketExpired()) return;
    const url = loginInviteUrl();
    if (!url) return;
    try {
      await Clipboard.writeText(url);
      if (url === loginInviteUrl()) setUi('inviteCopied', true);
    } catch { showError(t('settings.swarm.toast.actionFailed')); }
  }

  async function scanLogin() {
    const op = lane.lifetime.operation();
    if (!op?.current() || ui.scanning() || busy()) return;
    setUi({ scanning: true, loginLinkError: '' });
    try {
      const raw = await native<string>('camera.scan', platform.os === 'android' ? { backLabel: t('header.actions.backAria') } : undefined);
      if (raw && op.current() && !signedIn()) await submitLoginLink(raw);
    } catch (error) {
      if (op.current() && !isCameraScanCancelled(error)) showError(t('settings.swarm.toast.actionFailed'));
    } finally {
      setUi('scanning', false);
    }
  }

  const needsDirectory = () => st().status?.reason === 'profile_unconfigured';
  const hasPendingJoin = () => st().pendingJoinRequest !== null || (!signedIn() && st().status?.accountState === 'pending');
  const canStart = () => !mobile && !signedIn() && !hasPendingJoin() &&
    (needsDirectory() || (st().statusPhase === 'ready' && st().status?.accountState === 'signed_out'));
  const directoryDraft = () => canStart() ? tandemDirectoryInput(ui.loginLinkDraft()) : null;
  async function startTrial(directoryUrl?: string) {
    if (!canStart() || busy()) return;
    setUi({ error: '', notice: '', loginLinkError: '', creatingAccount: true, credentialFeedback: '' });
    props.onSavingCredential?.(true);
    try {
      await lane.controller.register({ trial: true, directoryUrl });
    } catch {
      showError(t('settings.swarm.login.trialFailed'));
    } finally {
      setUi('creatingAccount', false);
      if (!st().recoveryCredentials) props.onSavingCredential?.(false);
    }
  }

  async function submitLoginLink(raw: string) {
    if (busy()) return;
    setUi({ loginLinkError: '', error: '', notice: '' });
    if (signedIn() || reconnecting()) {
      setUi({ loginLinkDraft: '' });
      return;
    }
    const enrollment = parseTandemEnrollment(raw);
    const parsed = parseSwarmLoginLink(raw);
    if (!parsed && !enrollment) {
      setUi({ loginLinkDraft: '', loginLinkError: t('settings.swarm.login.invalid') });
      return;
    }
    try {
      const res = enrollment ? await lane.controller.signIn(enrollment) : await lane.controller.redeemLoginTicket(parsed!);
      setUi({ loginLinkDraft: '', loginLinkError: '' });
      if (res.state === 'rejected') {
        showError(t('settings.swarm.joinPending.rejected'));
      } else if (res.state === 'expired') {
        showError(t('settings.swarm.joinPending.expired'));
      }
    } catch (error) {
      const kind = classifySwarmLoginError(error);
      if (kind === 'already_signed_in') {
        setUi({ loginLinkDraft: '' });
        await lane.controller.refreshStatus();
        if (!signedIn() && !reconnecting() && !hasPendingJoin()) showError(t('settings.swarm.toast.actionFailed'));
      } else if (kind === 'invalid') {
        setUi({ loginLinkDraft: '', loginLinkError: t('settings.swarm.login.invalid') });
      } else {
        showError(sanitizeSwarmLoginErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
      }
    }
  }

  createInterval(() => {
    if (busy() || ui.scanning()) return;
    const pending = st().pendingJoinRequest;
    if (pending?.requestId) {
      void lane.controller.claimDecision(pending.requestId, { background: true }).catch(() => {
        // Keep the request visible while the directory is temporarily unreachable,
        // and check authoritative status in case background claim already settled it.
        void lane.controller.refreshStatus({ background: true });
      });
      return;
    }
    if (!signedIn() && st().status?.accountState === 'pending') {
      void lane.controller.refreshStatus({ background: true });
    }
  }, () => (pageActive() && !signedIn() && hasPendingJoin() ? 1500 : false));

  async function handleCancelJoin() {
    const requestId = st().pendingJoinRequest?.requestId ?? st().status?.pendingJoinRequestId;
    if (!requestId || busy()) return;
    setUi({ error: '', notice: '' });
    try {
      await lane.controller.cancelJoin(requestId);
    } catch (error) {
      showError(userErrorMessage(error));
    }
  }

  async function handleSignOut() {
    const ok = await confirmSettingsAction({
      title: t('settings.swarm.account.signOutConfirmTitle'),
      description: t('settings.swarm.account.signOutConfirmDescription'),
      confirmLabel: t('settings.swarm.account.signOut'),
      confirmId: 'sign-out',
      destructive: true,
      current: pageActive,
    });
    if (!ok) return;
    try {
      await lane.controller.signOut(true);
      setUi({
        tab: 'account',
        showLink: false,
        expandedDeviceId: null,
        editingDeviceId: null,
        configEditorOpen: false,
        configDraft: '',
        configSavedContent: '',
        secretDrafts: {},
        editingSecretRef: null,
        selectedImportIds: [],
      });
      showNotice(t('settings.swarm.account.signedOutToast'));
    } catch (error) {
      showError(userErrorMessage(error));
    }
  }

  async function handleApprove(requestId: string) {
    try {
      await lane.controller.approveJoinRequest(requestId);
      showNotice(t('settings.swarm.pending.approvedToast'));
    } catch (error) {
      showError(userErrorMessage(error));
    }
  }

  async function handleReject(requestId: string) {
    try {
      await lane.controller.rejectJoinRequest(requestId);
      showNotice(t('settings.swarm.pending.rejectedToast'));
    } catch (error) {
      showError(userErrorMessage(error));
    }
  }

  async function handleRevoke(device: SwarmDevice) {
    const ok = await confirmSettingsAction({
      title: t('settings.swarm.devices.revokeConfirmTitle', { name: device.name || t('settings.swarm.devices.unknown') }),
      description: t('settings.swarm.devices.revokeConfirmDescription'),
      confirmLabel: t('settings.swarm.devices.revoke'),
      confirmId: 'revoke',
      destructive: true,
      current: pageActive,
    });
    if (!ok) return;
    try {
      await lane.controller.revokeDevice(device.deviceId);
      if (ui.expandedDeviceId() === device.deviceId) setUi('expandedDeviceId', null);
      showNotice(t('settings.swarm.devices.revokedToast'));
    } catch (error) {
      showError(userErrorMessage(error));
    }
  }

  async function handleUpdateAccess(device: SwarmDevice, nextAccess: AgentHostAccess) {
    if (nextAccess === device.access) return;
    try {
      await lane.controller.updateDevicePermission(device.deviceId, {
        access: nextAccess,
        allowedServices: [...device.allowedServices],
      });
      showNotice(t('settings.swarm.permissions.updatedToast'));
    } catch (error) {
      if (asRecord(error).status === 409) {
        showError(t('settings.swarm.permissions.conflictToast'));
      } else {
        showError(userErrorMessage(error));
      }
    }
  }

  async function handleToggleService(device: SwarmDevice, service: SwarmAuthorizedService) {
    if (service === 'clipboard' && !device.allowedServices.includes('clipboard') && !device.allowedServices.includes('desktop')) {
      showError(t('settings.swarm.permissions.clipboardRequiresDesktop'));
      return;
    }
    const nextAllowed = toggleAllowedServicePreservingExisting(device.allowedServices, service);
    try {
      await lane.controller.updateDevicePermission(device.deviceId, {
        access: device.access,
        allowedServices: nextAllowed,
      });
      showNotice(t('settings.swarm.permissions.updatedToast'));
    } catch (error) {
      if (asRecord(error).status === 409) {
        showError(t('settings.swarm.permissions.conflictToast'));
      } else {
        showError(userErrorMessage(error));
      }
    }
  }

  async function handleHostedToggle(nextEnabled: boolean) {
    const sync = st().sync;
    if (!sync || busy()) return;
    if (nextEnabled && !sync.hosted.confirmed) {
      const scopesText = sync.hosted.hostedScopes.length
        ? sync.hosted.hostedScopes.join(', ')
        : 'catalog, config';
      const sizeText = formatSwarmBytes(sync.hosted.estimatedBytes);
      const confirmed = await confirmSettingsAction({
        title: t('settings.swarm.sync.hostedConfirmTitle'),
        description: t('settings.swarm.sync.hostedConfirmDescription', { scopes: scopesText, size: sizeText }),
        confirmLabel: t('settings.swarm.sync.hostedConfirmEnable'),
        confirmId: 'enable-hosted',
        destructive: false,
        current: pageActive,
      });
      if (!confirmed) return;
      try {
        await lane.controller.updateSyncPolicy({ hostedEnabled: true, hostedConfirmed: true });
        showNotice(t('filesView.editor.saved'));
      } catch (error) {
        showError(userErrorMessage(error));
      }
      return;
    }
    try {
      await lane.controller.updateSyncPolicy({ hostedEnabled: nextEnabled });
      showNotice(t('filesView.editor.saved'));
    } catch (error) {
      showError(userErrorMessage(error));
    }
  }

  async function handleRelayTransitToggle(nextAllowed: boolean) {
    if (busy()) return;
    try {
      await lane.controller.updateSyncPolicy({ allowRelayTransit: nextAllowed });
      showNotice(t('filesView.editor.saved'));
    } catch (error) {
      showError(userErrorMessage(error));
    }
  }

  async function handlePauseToggle() {
    const sync = st().sync;
    if (!sync || busy()) return;
    try {
      await lane.controller.updateSyncPolicy({ paused: !sync.paused });
      showNotice(t('filesView.editor.saved'));
    } catch (error) {
      showError(userErrorMessage(error));
    }
  }

  async function handleSyncNow() {
    if (busy()) return;
    try {
      const res = await lane.controller.triggerSync();
      const feedback = classifySwarmSyncTriggerFeedback(res, st().sync, st().status?.mirrorReady);
      if (feedback.kind === 'error') {
        showError(t(feedback.key));
      } else {
        showNotice(t(feedback.key));
      }
    } catch (error) {
      const row = asRecord(error);
      const nested = asRecord(row.error);
      if (row.status === 409 && (row.state === 'paused' || nested.state === 'paused' || st().sync?.paused)) {
        void lane.controller.refreshSync(true);
        showError(t('settings.swarm.sync.state.paused'));
        return;
      }
      showError(userErrorMessage(error));
    }
  }

  async function handleSaveConfig() {
    if (!configValid()) {
      showError(t('settings.swarm.config.invalidJson'));
      return;
    }
    try {
      const saved = await lane.controller.saveConfig(ui.configDraft());
      setUi({ configDraft: saved.content, configSavedContent: saved.content });
      showNotice(t('settings.swarm.config.savedToast'));
    } catch (error) {
      if (asRecord(error).status === 409) {
        showError(t('settings.swarm.config.conflictToast'));
      } else if (error instanceof Error && error.message === 'NO_CONFIG_CHANGES') {
        showNotice(t('settings.swarm.config.noChanges'));
      } else {
        showError(userErrorMessage(error));
      }
    }
  }

  async function handleReconcileConfig() {
    if (busy()) return;
    try {
      await lane.controller.reconcileConfigFile();
      const cfg = st().config;
      if (cfg) setUi({ configDraft: cfg.content, configSavedContent: cfg.content });
      showNotice(t('settings.swarm.config.reconciledToast'));
    } catch (error) {
      showError(userErrorMessage(error));
    }
  }

  async function handleResolveConflict(key: string, resolution: 'keep_first' | 'keep_second' | 'disable') {
    if (busy()) return;
    try {
      await lane.controller.resolveConfigConflict(key, resolution);
      showNotice(t('settings.swarm.config.conflictResolvedToast'));
    } catch (error) {
      showError(userErrorMessage(error));
    }
  }

  async function handleSaveSecret(entry: SwarmProviderSecretEntry) {
    if (busy()) return;
    const rawValue = (ui.secretDrafts()[entry.secretRef] ?? '').trim();
    if (!rawValue) return;
    try {
      await lane.controller.putConfigSecret({
        secretRef: entry.secretRef,
        value: rawValue,
        providerId: entry.providerIds[0],
      });
      const nextDrafts = { ...ui.secretDrafts() };
      delete nextDrafts[entry.secretRef];
      setUi({
        secretDrafts: nextDrafts,
        editingSecretRef: ui.editingSecretRef() === entry.secretRef ? null : ui.editingSecretRef(),
      });
      showNotice(t('settings.swarm.config.secretSavedToast'));
    } catch (error) {
      showError(userErrorMessage(error));
    }
  }

  async function handleToggleSecretDeviceGrant(entry: SwarmProviderSecretEntry, device: SwarmDevice) {
    if (busy() || !entry.hasLocalValue) return;
    const currentlyGranted = entry.authorizedDevices.includes(device.deviceId);
    try {
      await lane.controller.setSecretDeviceGrant({
        secretRef: entry.secretRef,
        deviceId: device.deviceId,
        granted: !currentlyGranted,
        bindingHash: entry.bindingHash,
      });
      showNotice(
        t(currentlyGranted ? 'settings.swarm.config.secretRevokedToast' : 'settings.swarm.config.secretGrantedToast'),
      );
    } catch (error) {
      showError(userErrorMessage(error));
    }
  }

  async function handleLoadImportPreview() {
    await lane.controller.loadImportPreview();
    const preview = st().importPreview;
    if (preview) {
      setUi('selectedImportIds', preview.items.filter(item => !item.conflict).map(item => item.id));
    }
  }

  function toggleImportSelection(id: string) {
    const current = ui.selectedImportIds();
    setUi(
      'selectedImportIds',
      current.includes(id) ? current.filter(item => item !== id) : [...current, id],
    );
  }

  async function handleApplyImport() {
    const ids = ui.selectedImportIds();
    if (!ids.length || busy()) return;
    try {
      await lane.controller.applyImport(ids);
      setUi('selectedImportIds', []);
      showNotice(t('settings.swarm.config.importAppliedToast'));
    } catch (error) {
      showError(userErrorMessage(error));
    }
  }

  const accessItems = () =>
    AGENT_HOST_ACCESS_LEVELS.map(level => ({
      value: level,
      title: t(ACCESS_LABEL_KEY[level]),
    }));

  const selfDeviceId = () => st().status?.self?.deviceId;
  const signedIn = () => Boolean(st().status?.connected || st().status?.self);
  const reconnecting = () => !signedIn() && (st().status?.accountState === 'offline' || st().status?.accountState === 'active');
  const selfMirrorJoining = () =>
    Boolean(st().status?.connected) &&
    (st().status?.mirrorReady === false ||
      (st().status?.devices.some(d => d.deviceId === selfDeviceId() && d.mirrorReady === false) ?? false));
  const anyPeerMirrorJoining = () =>
    Boolean(st().status?.connected) &&
    (st().status?.devices.some(
      d => d.deviceId !== selfDeviceId() && d.approvalState === 'approved' && d.online && d.mirrorReady === false,
    ) ?? false);
  effect(() => {
    if (!pageActive() || signedIn() || reconnecting() || st().statusPhase !== 'ready' || ui.scanner() !== null) return;
    let current = true;
    cleanup(() => { current = false; });
    void native<boolean>('camera.canScan').catch(() => false).then(available => {
      if (current) setUi('scanner', available === true);
    });
  });
  const workspaceReady = () => Boolean(st().status?.workspaceReady);

  const providerSecrets = computed(() =>
    buildSwarmProviderSecretEntries(st().configProviders, st().configSecrets),
  );
  const grantableDevices = computed(() =>
    (st().status?.devices ?? []).filter(
      device => device.deviceId !== selfDeviceId() && device.approvalState !== 'revoked',
    ),
  );
  const updates = createSwarmUpdates({
    operation: lane.lifetime.operation,
    owner: selfDeviceId,
    devices: grantableDevices,
    active: () => !props.onTourLogin && isDesktop() && pageActive() && ui.tab() === 'account' && workspaceReady() && !st().recoveryCredentials,
  });
  const syncDisplay = computed(() => deriveSwarmSyncDisplay(st().sync, st().lastSyncTrigger, st().status?.mirrorReady));

  const p = () => settingsPalette();
  const narrow = () => {
    const w = windowSize().width;
    return w > 0 ? w < 560 : !isDesktop() && !settingsWideSurface();
  };
  const compact = () => !narrow() && (isDesktop() || settingsWideSurface());
  const desktopLogin = () => isDesktop() && (!narrow() || ui.scanner() !== true);
  const authInputLayout = () => (narrow() ? ('stacked' as const) : ('inline' as const));

  const authFeedback = () => {
    if (ui.loginLinkError()) return ui.loginLinkError();
    if (st().lastSignInOutcome === 'rejected') return t('settings.swarm.joinPending.rejected');
    if (st().lastSignInOutcome === 'expired') return t('settings.swarm.joinPending.expired');
    return undefined;
  };

  const loginForm = () => <If when={!signedIn() && (!!st().status || st().statusPhase === 'unavailable' || st().statusPhase === 'error')}>
    <View style={{ alignSelf: 'center', width: '100%', maxWidth: 540, gap: props.onTourLogin ? 14 : 24 }}>
      <If when={!reconnecting()}><SyncIntro compact={!!props.onTourLogin} /></If>
      <If when={reconnecting()}>
        <SettingsGroup label={t('settings.swarm.connection.title')}>
          <SettingsRow centered label={t('settings.swarm.status.offline')}>
            <SettingsValue>{t('settings.remoteInstances.relay.state.reconnecting')}</SettingsValue>
          </SettingsRow>
        </SettingsGroup>
      </If>
      <View>
        {/* Unavailable state */}
        <If when={(st().statusPhase === 'unavailable' && !needsDirectory()) || (st().statusPhase === 'error' && !st().status)}>
          <SettingsGroup label={t('settings.swarm.account.section')}>
            <SettingsRow
              label={t('settings.swarm.status.unavailable')}
            />
          </SettingsGroup>
        </If>

        <If when={(st().statusPhase === 'ready' || needsDirectory()) && !signedIn() && !reconnecting()}>
          <If when={hasPendingJoin()}>
            <SettingsGroup label={t('settings.swarm.devices.section')}>
              <SettingsRow centered testID="settings-swarm-join-pending-card" label={st().pendingJoinRequest?.displayName || t('settings.swarm.devices.thisDevice')}>
                <View class="flex-row items-center gap-2">
                  <SettingsValue>{t('settings.swarm.joinPending.section')}</SettingsValue>
                  <If when={isDesktop() && Boolean(st().pendingJoinRequest?.requestId || st().status?.pendingJoinRequestId)}>
                    <SettingsActionButton
                      testID="settings-swarm-join-pending-cancel"
                      compact
                      disabled={busy()}
                      spinning={st().busyAction === 'account:cancelJoin'}
                      active={pageActive()}
                      label={t('settings.swarm.joinPending.cancel')}
                      onPress={() => { void handleCancelJoin(); }}
                    />
                  </If>
                </View>
              </SettingsRow>
            </SettingsGroup>
          </If>
          <If when={!hasPendingJoin()}>
            <SettingsGroup description={authFeedback()}>
              <If when={ui.scanner() === true}>
                <SettingsActionRow testID="settings-swarm-scan" label={t('settings.swarm.login.scan')} disabled={busy() || ui.scanning()} onPress={() => { void scanLogin(); }} />
                <If when={!desktopLogin()}>
                  <SettingsActionRow separated testID="settings-swarm-show-link" label={t('settings.swarm.login.paste')} disabled={busy() || ui.scanning()} onPress={() => setUi('showLink', !ui.showLink())} />
                </If>
              </If>
              <If when={desktopLogin() || needsDirectory() || ui.scanner() === false || ui.showLink()}>
                <SettingsRow separated={ui.scanner() === true} layout="flush">
                  <View class="flex-row items-center gap-2" style={{ paddingLeft: 16, paddingRight: 8, paddingVertical: 5 }}>
                    <Input testID="settings-swarm-auth-invite" class="flex-1 min-w-0 bg-transparent text-foreground" masked autoCapitalize="none" autoCorrect={false}
                      style={{ ...settingsType('label'), color: p().label, height: 40, padding: 0, borderWidth: 0, textAlign: 'left' }}
                      accessibilityLabel={t('settings.swarm.login.input')} placeholder={t(desktopLogin() && narrow() ? 'settings.swarm.login.shortInput' : 'settings.swarm.login.input')}
                      value={ui.loginLinkDraft()} disabled={busy()} onChange={event => setUi({ loginLinkDraft: event.value, loginLinkError: '' })} />
                    <If when={desktopLogin() && canStart()}>
                      <Button testID="swarm-sync-trial" class="shrink-0 px-2 py-2 active:opacity-70 disabled:opacity-40"
                        disabled={busy() || ui.scanning() || !!ui.loginLinkDraft().trim()} onPress={() => { void startTrial(); }}>
                        <Text style={{ ...settingsType('helper'), color: p().secondaryLabel }}>{t('settings.swarm.login.trial')}</Text>
                      </Button>
                    </If>
                    <View class="justify-center">
                      <SettingsActionButton testID="settings-swarm-auth-submit" desktopPrimary={desktopLogin() ? 'contrast' : true} label={t(directoryDraft() ? 'settings.swarm.account.register' : 'settings.swarm.account.signIn')}
                        disabled={busy() || !ui.loginLinkDraft().trim()} onPress={() => { const url = directoryDraft(); if (url) void startTrial(url); else void submitLoginLink(ui.loginLinkDraft().trim()); }} />
                    </View>
                  </View>
                </SettingsRow>
              </If>
            </SettingsGroup>
          </If>
        </If>
        <If when={!hasPendingJoin() && !reconnecting()}>
          <SyncLoginHelp desktop={desktopLogin()} active={pageActive()} unavailable={st().statusPhase === 'unavailable' && !needsDirectory()} onError={showError}
            trial={canStart() && !ui.loginLinkDraft().trim() ? () => { void startTrial(); } : undefined} busy={busy()} />
        </If>
      </View>
      <SyncSecurity />
    </View>
  </If>;

  async function copyCredential() {
    const receipt = st().recoveryCredentials;
    if (!receipt?.enrollment || ui.copyingCredential()) return;
    setUi({ copyingCredential: true, credentialFeedback: '' });
    try {
      await Clipboard.writeText(receipt.enrollment);
      if (st().recoveryCredentials !== receipt) return;
      lane.controller.acknowledgeRecoveryCredentials();
      props.onSavingCredential?.(false);
    } catch {
      setUi('credentialFeedback', t('settings.swarm.toast.actionFailed'));
    } finally {
      setUi('copyingCredential', false);
    }
  }

  const credentialDialog = () => <If when={ui.creatingAccount() || !!st().recoveryCredentials?.enrollment}>
    <SyncDialog testID="swarm-enrollment-receipt" title={t(ui.creatingAccount() ? 'settings.swarm.login.trial' : 'settings.swarm.login.created')}>
      <If when={!ui.creatingAccount()} else={<Text style={{ color: p().secondaryLabel }}>{t('common.loading')}</Text>}>
        <Text style={{ ...settingsType('label'), color: p().label }}>{t('settings.swarm.login.saveOnce')}</Text>
        <Text style={{ ...settingsType('helper'), color: p().secondaryLabel }}>{t('settings.swarm.login.approval')}</Text>
        <If when={!!ui.credentialFeedback()}><Text style={{ ...settingsType('helper'), color: p().label }}>{ui.credentialFeedback()}</Text></If>
        <SyncCopyField testID="swarm-copy-enrollment" value={st().recoveryCredentials?.enrollment ?? ''}
          label={t('settings.swarm.login.credential')} disabled={ui.copyingCredential()} copy={() => { void copyCredential(); }} />
      </If>
    </SyncDialog>
  </If>;

  const inviteDialog = () => <If when={!!st().loginTicket && pageActive() && signedIn()}>
    <SyncDialog testID="settings-swarm-invite-qr-card" title={t('settings.swarm.login.invite')}
      close={() => { if (!busy()) lane.controller.clearLoginTicket(); }}>
      <Text style={{ ...settingsType('label'), color: p().secondaryLabel }}>{t('settings.swarm.login.inviteHint')}</Text>
      <View class="items-center gap-3">
        <View class="items-center justify-center" style={{ width: 196, height: 196, borderRadius: 16, backgroundColor: p().inset }}>
          <If when={!loginTicketExpired() && Boolean(loginInviteUrl())} else={() => (
            <StatusPill testID="settings-swarm-invite-expired" label={t('settings.swarm.login.expired')} tone="warn" />
          )}>
            <SwarmLoginQrCanvas testID="settings-swarm-invite-qr" value={loginInviteUrl} size={184} />
          </If>
        </View>
        <If when={!loginTicketExpired()}>
          <StatusPill testID="settings-swarm-invite-countdown" label={formatSwarmLoginRemaining(st().loginTicket?.expiresAt ?? 0, ui.loginNow())} tone="online" />
        </If>
      </View>
      <If when={loginTicketExpired()} else={() => <SyncCopyField testID="settings-swarm-invite-copy" value={loginInviteUrl()}
        label={t('settings.swarm.login.link')} disabled={busy()} copied={ui.inviteCopied()} copy={() => { void handleCopyLoginInvite(); }} />}>
          <SettingsActionButton testID="settings-swarm-invite-refresh" compact desktopPrimary
            disabled={busy()} spinning={st().busyAction === 'account:createLoginTicket'} active={pageActive()}
            label={t('settings.swarm.login.refresh')} onPress={() => { void handleCreateLoginTicket(); }} />
      </If>
      <If when={!!ui.error()}><Text style={{ ...settingsType('helper'), color: p().badgeDot }}>{ui.error()}</Text></If>
      <MobileDownloadHint />
    </SyncDialog>
  </If>;

  if (props.onTourLogin) return <View style={{ gap: 12 }}>
    {loginForm()}
    {credentialDialog()}
    <SettingsFeedback state={{ error: ui.error, notice: ui.notice }} testID="settings-swarm-feedback" />
  </View>;

  return (
    <View class="flex-1" style={settingsCanvasStyle()}>
      <Scroll
        testID="settings-swarm-scroll"
        ref={n => { scroll = n; }}
        onScroll={navigation.onScroll}
        class="flex-1"
        contentClass={!desktopLogin() && ui.tab() === 'account' && !signedIn() ? 'grow justify-center' : ''}
        contentStyle={settingsPageContent()}
        onScrollDragEnd={settingsPullToRefresh(() => { void refreshCurrent(); })}
      >
        <SettingsPageActions register={props.registerHeader}>
          <View class="flex-row items-center gap-2">
            <SettingsHeaderIconButton
              testID="settings-swarm-refresh"
              placement={props.registerHeader ? 'navigation' : 'sheet'}
              accessibilityLabel={t('settings.globalConfig.actions.reload')}
              disabled={busy()}
              onPress={() => { void refreshCurrent(); }}
            >
              <Icon name="refresh" size={isDesktop() ? 14 : 18} />
            </SettingsHeaderIconButton>
            <If when={ui.tab() === 'config' && ui.showFileActions() && ui.configEditorOpen() && st().configPhase === 'ready'}>
              <SettingsConfirmButton
                inNavigationBar={!!props.registerHeader}
                testID="settings-swarm-config-save"
                label={t('settings.common.actions.saveChanges')}
                disabled={busy() || !configDirty() || !configValid()}
                onPress={() => { void handleSaveConfig(); }}
              />
            </If>
          </View>
        </SettingsPageActions>

        {/* Secondary view back control */}
        <If when={ui.tab() !== 'account'}>
          <View class="flex-row items-center">
            <Button
              testID="settings-swarm-tab-account"
              accessibilityLabel={t('header.actions.backAria')}
              onPress={() => openSection('account')}
              class="self-start flex-row items-center rounded-lg active:opacity-70"
              style={{ gap: 4, paddingHorizontal: 6, paddingVertical: 6 }}
              hoverStyle={{ backgroundColor: p().rowHover }}
            >
              <Icon name="arrow-left-s" size={16} color={p().label} />
              <Text style={{ ...settingsType('label'), fontWeight: '500', color: p().label }}>
                {t('settings.swarm.page.title')}
              </Text>
            </Button>
          </View>
        </If>

        {/* PRIMARY PAGE: ACCOUNT & DEVICES */}
        <If when={ui.tab() === 'account'}>
          <SettingsTarget id="swarm.account" target={props.target} onReveal={reveal}>
            {loginForm()}

            {/* Signed-in account summary */}
            <If when={st().statusPhase !== 'unavailable' && signedIn()}>
              <SettingsGroup alignWithRows label={t('settings.swarm.connection.title')} actions={
                <View class="justify-center" style={{ minHeight: 28 }}>
                  <StatusPill label={t(st().status?.connected ? 'settings.swarm.status.connected' : 'settings.swarm.status.offline')}
                    tone={st().status?.connected ? 'online' : 'warn'} />
                </View>
              }>
                <SettingsRow centered testID="settings-swarm-account-summary" label={t('settings.swarm.connection.id')}>
                  <SettingsValue numberOfLines={0}>{st().status?.self?.accountId || st().status?.account?.displayName}</SettingsValue>
                </SettingsRow>
                <If when={!!st().status?.directoryUrl}>
                  <SettingsRow centered separated label={t('settings.swarm.connection.service')}>
                    <SettingsValue numberOfLines={0}>{st().status?.directoryUrl}</SettingsValue>
                  </SettingsRow>
                </If>
                <NavEntryRow testID="settings-swarm-tab-services" separated label={t('settings.swarm.tabs.services')}
                  onPress={() => openSection('services')} />
              </SettingsGroup>
            </If>
          </SettingsTarget>

          <SettingsTarget id="swarm.devices" target={props.target} onReveal={reveal}>
            {/* Pending approvals by device name */}
            <If when={st().pendingRequests.length > 0}>
              <SettingsGroup alignWithRows label={t('settings.swarm.pending.section')}>
                <Each of={st().pendingRequests} key={req => req.requestId}>
                  {(req, idx) => (
                    <SettingsRow
                      testID={`settings-swarm-pending-${req().requestId}`}
                      centered
                      separated={idx() > 0}
                      layout={compact() ? 'inline' : 'stacked'}
                      label={req().displayName?.trim() || t('settings.swarm.devices.unknown')}
                      labelIcon={swarmDeviceIcon(req().displayName)}
                    >
                      <View class="flex-row flex-wrap items-center gap-2">
                        <SettingsActionButton
                          testID={`settings-swarm-approve-${req().requestId}`}
                          compact
                          desktopPrimary
                          disabled={busy()}
                          spinning={st().busyAction === `approve:${req().requestId}`}
                          active={pageActive()}
                          label={t('settings.swarm.pending.approve')}
                          onPress={() => { void handleApprove(req().requestId); }}
                        />
                        <SettingsActionButton
                          testID={`settings-swarm-reject-${req().requestId}`}
                          compact
                          destructive
                          disabled={busy()}
                          spinning={st().busyAction === `reject:${req().requestId}`}
                          active={pageActive()}
                          label={t('settings.swarm.pending.reject')}
                          onPress={() => { void handleReject(req().requestId); }}
                        />
                      </View>
                    </SettingsRow>
                  )}
                </Each>
              </SettingsGroup>
            </If>

            {/* Concise device list with on-demand per-device permissions */}
            <If when={st().statusPhase !== 'unavailable' && signedIn()}>
              <SettingsGroup alignWithRows label={t('settings.swarm.devices.section')} actions={
                <View class="flex-row items-center gap-2">
                  <If when={!isDesktop()}>
                    <SettingsHeaderIconButton testID="settings-swarm-mobile-devices" placement="group" accessibilityLabel={t('mobile.connect.viewDevices')}
                      onPress={() => nav.push({ kind: 'connect', initialPanel: 'devices' })}>
                      <Icon name="computer" size={18} color={p().label} />
                    </SettingsHeaderIconButton>
                  </If>
                  <If when={updates.visible()}>
                    <SettingsActionButton compact desktopPrimary testID="swarm-update" label={t('settings.swarm.nodes.update')}
                      spinning={updates.updating()} disabled={updates.updating() || updates.checking()} onPress={() => { void updates.update(); }} />
                  </If>
                  <If when={isDesktop() && lane.lifetime.operation()?.scope?.hostID === 'local'} else={() => <SettingsHeaderIconButton testID="settings-swarm-invite-create" placement="group"
                    accessibilityLabel={t('settings.swarm.login.invite')} active={!!st().loginTicket}
                    disabled={busy() || !st().status?.connected}
                    onPress={() => { if (st().loginTicket) lane.controller.clearLoginTicket(); else void handleCreateLoginTicket(); }}>
                    <Icon name={st().loginTicket ? 'close' : 'add'} size={18} color={p().label} />
                  </SettingsHeaderIconButton>}>
                    <AddDeviceMenu operation={lane.lifetime.operation()} owner={selfDeviceId() ?? ''}
                      disabled={busy() || !st().status?.connected || !selfDeviceId()}
                      invite={() => { void handleCreateLoginTicket(); }} joined={() => { void lane.controller.refreshStatus(); }} />
                  </If>
                </View>
              }>
                <If when={(st().status?.devices.length ?? 0) === 0}>
                  <SettingsRow layout="stacked">
                    <Text style={{ ...settingsType('helper'), color: p().secondaryLabel }}>
                      {t('settings.swarm.devices.empty')}
                    </Text>
                  </SettingsRow>
                </If>
                <Each of={st().status?.devices ?? []} key={d => d.deviceId}>
                  {(device, idx) => {
                    const isSelf = () => device().deviceId === selfDeviceId();
                    const expanded = () => ui.expandedDeviceId() === device().deviceId;
                    const displayName = () => device().fleetProfile?.name || device().name?.trim() || t('settings.swarm.devices.unknown');
                    const updateStatus = () => updates.status(device().deviceId);
                    const selfJoining = () => isSelf() && Boolean(st().status?.connected) && (device().mirrorReady === false || st().status?.mirrorReady === false);
                    const peerJoining = () => !isSelf() && device().approvalState === 'approved' && device().online && device().mirrorReady === false;
                    const deviceJoining = () => selfJoining() || peerJoining();
                    return (
                      <View testID={`settings-swarm-device-${device().deviceId}`}>
                        <SettingsRow
                          separated={idx() > 0}
                          centered
                          onLabelPress={mobile && isSelf() ? undefined : () => setUi('expandedDeviceId', expanded() ? null : device().deviceId)}
                          label={displayName()}
                          description={deviceJoining() ? t('settings.swarm.sync.joinDescription') : undefined}
                          labelIcon={swarmDeviceIcon(device().name, device().platform)}
                          labelAccessory={<If when={!!updateStatus()}>
                            <StatusPill testID={`swarm-update-tag-${device().deviceId}`} label={t(updateStatus()!)} tone="warn" />
                          </If>}
                          accessibilityLabel={
                            updateStatus()
                              ? `${displayName()} · ${t(updateStatus()!)}`
                              : deviceJoining()
                                ? `${displayName()} · ${t('settings.swarm.sync.joining')}`
                                : displayName()
                          }
                        >
                          <View class="flex-row items-center gap-2">
                            <If when={isSelf()}>
                              <If when={selfJoining()}>
                                <StatusPill testID={`settings-swarm-device-syncing-${device().deviceId}`} label={t('settings.swarm.sync.joining')} tone="warn" />
                              </If>
                              <StatusPill label={t('settings.swarm.devices.thisDevice')} tone="neutral" />
                            </If>
                            <If when={!isSelf()}>
                              <StatusPill
                                testID={peerJoining() ? `settings-swarm-device-syncing-${device().deviceId}` : undefined}
                                label={t(
                                  device().approvalState === 'revoked'
                                    ? 'settings.swarm.status.revoked'
                                    : peerJoining()
                                      ? 'settings.swarm.sync.joining'
                                      : device().online
                                        ? 'settings.swarm.status.online'
                                        : 'settings.swarm.status.offline',
                                )}
                                tone={
                                  device().approvalState === 'revoked'
                                    ? 'neutral'
                                    : peerJoining()
                                      ? 'warn'
                                      : device().online
                                        ? 'online'
                                        : 'neutral'
                                }
                              />
                            </If>
                            <If when={!mobile && workspaceReady() && device().approvalState === 'approved'}>
                              <Button testID={`swarm-profile-${device().deviceId}`} disabled={busy()}
                                accessibilityLabel={`${t('settings.swarm.profile.title')} · ${displayName()}`}
                                class="items-center justify-center rounded-md active:opacity-70" hoverStyle={{ backgroundColor: p().rowHover }}
                                style={{ width: isDesktop() ? 24 : 32, height: isDesktop() ? 24 : 32 }} onPress={() => setUi('editingDeviceId', device().deviceId)}>
                                <Icon name="pencil" size={14} color={p().secondaryLabel} />
                              </Button>
                            </If>
                            <If when={!mobile || !isSelf()}><Button
                              testID={`settings-swarm-device-expand-${device().deviceId}`}
                              accessibilityLabel={displayName()}
                              accessibilityState={{ expanded: expanded() }}
                              onPress={() => setUi('expandedDeviceId', expanded() ? null : device().deviceId)}
                              class="items-center justify-center"
                              style={{ width: 24, height: 24, borderRadius: 6 }}
                            >
                              <Icon name={expanded() ? 'arrow-down-s' : 'arrow-right-s'} size={15} color={p().chevron} />
                            </Button></If>
                          </View>
                        </SettingsRow>

                        <If when={expanded() && isSelf()}>
                          <NavEntryRow testID="settings-swarm-tab-sync" separated label={t('settings.swarm.traffic.sync')}
                            value={selfMirrorJoining() ? t('settings.swarm.sync.joining') : undefined}
                            onPress={() => openSection('sync')} />
                          <NavEntryRow testID="settings-swarm-tab-config" separated label={t('settings.swarm.traffic.models')} onPress={() => openSection('config')} />
                          <If when={isDesktop() && lane.lifetime.operation()?.scope?.hostID === 'local'}>
                            <LocalDeviceSettings active={pageActive} operation={lane.lifetime.operation()!} />
                          </If>
                        </If>
                        <If when={expanded() && !isSelf()}>
                          <If when={device().online && device().approvalState === 'approved' && device().services.includes('desktop')}>
                            <DeviceDesktopActions deviceId={device().deviceId} active={pageActive()} operation={lane.lifetime.operation()} onOpen={props.onOpenDesktop} />
                          </If>
                          <If when={!mobile}>
                          <SettingsSelectRow
                            testID={`settings-swarm-access-${device().deviceId}`}
                            separated
                            label={t('settings.swarm.permissions.fleetAccess')}
                            value={device().access}
                            items={accessItems()}
                            disabled={busy()}
                            onChange={next => { void handleUpdateAccess(device(), next as AgentHostAccess); }}
                          />

                          <SettingsRow
                            separated
                            layout="stacked"
                            label={t('settings.swarm.devices.permissions')}
                          >
                            <View class="flex-row flex-wrap items-center" style={{ gap: 6 }}>
                              <Each of={SWARM_AUTHORIZABLE_SERVICES} key={svc => svc}>
                                {svc => {
                                  const checked = () => device().allowedServices.includes(svc());
                                  const hasDesktop = () => device().allowedServices.includes('desktop');
                                  const lockedClipboard = () => svc() === 'clipboard' && !checked() && !hasDesktop();
                                  const disabled = () => busy() || lockedClipboard();
                                  return (
                                    <ToggleChip
                                      testID={`settings-swarm-service-${device().deviceId}-${svc()}`}
                                      label={t(SERVICE_LABEL_KEY[svc()])}
                                      checked={checked()}
                                      disabled={disabled()}
                                      compact={compact()}
                                      accessibilityHint={lockedClipboard() ? t('settings.swarm.permissions.clipboardRequiresDesktop') : undefined}
                                      onPress={() => { void handleToggleService(device(), svc()); }}
                                    />
                                  );
                                }}
                              </Each>
                            </View>
                          </SettingsRow>

                          </If>
                          <SettingsActionRow
                            testID={`settings-swarm-revoke-${device().deviceId}`}
                            separated
                            tone="destructive"
                            disabled={busy()}
                            label={t('settings.swarm.devices.revoke')}
                            onPress={() => { void handleRevoke(device()); }}
                          />
                        </If>
                      </View>
                    );
                  }}
                </Each>
              </SettingsGroup>
              {/* Subtle sign out at bottom */}
              <SettingsGroup>
                <SettingsActionRow
                  testID="settings-swarm-sign-out"
                  tone="destructive"
                  disabled={busy()}
                  label={t('settings.swarm.account.signOut')}
                  onPress={() => { void handleSignOut(); }}
                />
              </SettingsGroup>
            </If>
          </SettingsTarget>
        </If>

        {/* SECONDARY VIEW: SERVICES & TRAFFIC */}
        <If when={ui.tab() === 'services'}>
          <SettingsTarget id="swarm.services" target={props.target} onReveal={reveal}>
            <NetworkRates operation={mobile ?? lane.lifetime.operation()} active={pageActive() && !!st().status?.connected}
              refreshLog={() => lane.controller.refreshTraffic(true)} />
            <SettingsGroup label={t('settings.swarm.traffic.recent')}>
              <If when={!!st().traffic?.entries.length}>
                <SettingsRow layout="stacked">
                  <View class="flex-row flex-wrap items-center" style={{ gap: 5 }}>
                    <Each of={trafficFilters} key={key => key}>{key => (
                      <Button testID={`swarm-network-filter-${key()}`} accessibilityLabel={t(trafficFilterKeys[key()])}
                        accessibilityState={{ selected: ui.filter() === key() }}
                        style={{ paddingHorizontal: 9, paddingVertical: 6, borderRadius: 8, backgroundColor: ui.filter() === key() ? p().inset : 'transparent' }}
                        hoverStyle={{ backgroundColor: p().rowHover }} onPress={() => setUi({ filter: key(), expandedCallId: null })}>
                        <Text style={{ ...settingsType('helper'), color: ui.filter() === key() ? p().label : p().secondaryLabel }}>{t(trafficFilterKeys[key()])}</Text>
                      </Button>
                    )}</Each>
                  </View>
                </SettingsRow>
              </If>
              <If when={st().trafficPhase === 'unavailable' || st().trafficPhase === 'error'}>
                <SettingsRow label={t(st().traffic ? 'settings.swarm.traffic.stale' : 'settings.swarm.status.unavailable')} />
              </If>
              <If when={st().trafficPhase === 'ready' && !transfers().length}>
                <SettingsRow separated={Boolean(st().traffic?.summary)} layout="stacked">
                  <Text style={{ ...settingsType('helper'), color: p().secondaryLabel }}>
                    {t('settings.swarm.traffic.empty')}
                  </Text>
                </SettingsRow>
              </If>

              <Each of={transfers()} key={e => e.callId}>
                {entry => {
                  const expanded = () => ui.expandedCallId() === entry().callId;
                  const title = () => serviceLabel(entry().operation.split('.')[0]!, entry().operation);
                  const routeLine = () => {
                    const hop = [entry().sourceDevice, entry().targetDevice].filter(Boolean).join(' → ');
                    const via = t(TRANSPORT_LABEL_KEY[entry().transport]);
                    return [transferTime(entry().startedAt), hop, via].filter(Boolean).join(' · ');
                  };
                  return (
                    <View>
                      <SettingsRow
                        layout="flush"
                        separated
                      >
                        <Button
                          testID={`settings-swarm-traffic-row-${entry().callId}`}
                          accessibilityLabel={title()}
                          accessibilityHint={routeLine()}
                          accessibilityState={{ expanded: expanded() }}
                          onPress={() => setUi('expandedCallId', expanded() ? null : entry().callId)}
                          class="flex-row items-center min-w-0 active:bg-accent"
                          style={{ ...settingsRowGeometry(), gap: 10 }}
                          hoverStyle={{ backgroundColor: p().rowHover }}
                        >
                          <View class="flex-1 min-w-0" style={{ gap: 2 }}>
                            <Text style={{ ...settingsType('label'), color: p().label, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                              {title()}
                            </Text>
                            <Text style={{ ...settingsType('helper'), color: p().secondaryLabel, numberOfLines: 2 }}>
                              {routeLine()}
                            </Text>
                          </View>
                          <View style={{ alignItems: 'flex-end', gap: 3 }}>
                            <Text style={{ ...settingsType('helper'), color: p().label, fontVariant: ['tabular-nums'] }}>
                              {`↑ ${entry().bytesSent === undefined ? '—' : formatSwarmBytes(entry().bytesSent)}   ↓ ${entry().bytesReceived === undefined ? '—' : formatSwarmBytes(entry().bytesReceived)}`}
                            </Text>
                            <Text accessibilityLabel={t('settings.swarm.traffic.average')} style={{ ...settingsType('helper'), color: p().secondaryLabel, fontVariant: ['tabular-nums'] }}>
                              {transferSpeed(entry())}
                            </Text>
                          </View>
                          <If when={!narrow() || entry().status === 'failed'}>
                          <StatusPill
                            label={t(TRAFFIC_STATUS_LABEL_KEY[entry().status])}
                            tone={
                              entry().status === 'completed' || entry().status === 'active'
                                ? 'online'
                                : entry().status === 'failed'
                                  ? 'warn'
                                  : 'neutral'
                            }
                          />
                          </If>
                          <Icon name={expanded() ? 'arrow-down-s' : 'arrow-right-s'} size={15} color={p().chevron} />
                        </Button>
                      </SettingsRow>
                      <If when={expanded()}>
                        <SettingsRow separated layout="stacked" testID={`settings-swarm-traffic-detail-${entry().callId}`}>
                          <View class="flex-row flex-wrap items-center" style={{ gap: 12 }}>
                            <Text style={{ ...settingsType('helper'), color: p().label }}>
                              {`${t(TRAFFIC_STATUS_LABEL_KEY[entry().status])} · ${t('settings.swarm.traffic.average')} ${transferSpeed(entry())}`}
                            </Text>
                            <If when={entry().bytesSent !== undefined}>
                              <Text style={{ ...settingsType('helper'), color: p().secondaryLabel, fontVariant: ['tabular-nums'] }}>
                                {`${t('settings.swarm.traffic.sent')}: ${formatSwarmBytes(entry().bytesSent)}`}
                              </Text>
                            </If>
                            <If when={entry().bytesReceived !== undefined}>
                              <Text style={{ ...settingsType('helper'), color: p().secondaryLabel, fontVariant: ['tabular-nums'] }}>
                                {`${t('settings.swarm.traffic.received')}: ${formatSwarmBytes(entry().bytesReceived)}`}
                              </Text>
                            </If>
                            <If when={entry().retransmits !== undefined}>
                              <Text style={{ ...settingsType('helper'), color: p().secondaryLabel, fontVariant: ['tabular-nums'] }}>
                                {`${t('settings.swarm.traffic.retransmits')}: ${entry().retransmits}`}
                              </Text>
                            </If>
                            <If when={entry().firstByteMs !== undefined}>
                              <Text style={{ ...settingsType('helper'), color: p().secondaryLabel, fontVariant: ['tabular-nums'] }}>
                                {`${t('settings.swarm.traffic.firstByte')}: ${Math.round(entry().firstByteMs!)} ms`}
                              </Text>
                            </If>
                            <If when={entry().durationMs !== undefined}>
                              <Text style={{ ...settingsType('helper'), color: p().secondaryLabel, fontVariant: ['tabular-nums'] }}>
                                {`${t('settings.swarm.traffic.duration')}: ${Math.round(entry().durationMs!)} ms`}
                              </Text>
                            </If>
                            <If when={typeof entry().detail?.httpStatus === 'number'}>
                              <Text style={{ ...settingsType('helper'), color: p().secondaryLabel }}>
                                {`HTTP ${entry().detail?.httpStatus}`}
                              </Text>
                            </If>
                          </View>
                        </SettingsRow>
                      </If>
                    </View>
                  );
                }}
              </Each>
            </SettingsGroup>
            <SettingsGroup>
              <NavEntryRow testID="swarm-network-services" label={t('settings.swarm.traffic.health')}
                expanded={ui.showServices()} onPress={() => setUi('showServices', !ui.showServices())} />
              <If when={ui.showServices()}>
              <If when={st().servicesPhase === 'unavailable'}>
                <SettingsRow label={t('settings.swarm.status.unavailable')} />
              </If>
              <If when={st().servicesPhase === 'ready' && st().services.length === 0}>
                <SettingsRow layout="stacked">
                  <Text style={{ ...settingsType('helper'), color: p().secondaryLabel }}>
                    {t('settings.swarm.services.empty')}
                  </Text>
                </SettingsRow>
              </If>
              <Each of={st().services} key={s => `${s.service}:${s.instanceId}`}>
                {offer => (
                  <SettingsRow
                    testID={`settings-swarm-offer-${offer().service}-${offer().deviceId}`}
                    separated
                    label={serviceLabel(offer().service)}
                    description={[
                      offer().deviceName || t('settings.swarm.devices.unknown'),
                      offer().transport === 'unknown' ? undefined : t(TRANSPORT_LABEL_KEY[offer().transport]),
                      offer().latencyMs !== undefined ? `${Math.round(offer().latencyMs!)} ms` : undefined,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  >
                    <StatusPill
                      label={t(HEALTH_LABEL_KEY[offer().health])}
                      tone={
                        offer().health === 'healthy'
                          ? 'online'
                          : offer().health === 'degraded'
                            ? 'warn'
                            : 'neutral'
                      }
                    />
                  </SettingsRow>
                )}
              </Each>
              </If>
            </SettingsGroup>
          </SettingsTarget>
        </If>

        {/* SECONDARY VIEW: SYNC */}
        <If when={ui.tab() === 'sync'}>
          <SettingsTarget id="swarm.sync" target={props.target} onReveal={reveal}>
            <If when={st().syncPhase === 'unavailable' && !workspaceReady()}>
              <SettingsGroup label={t('settings.swarm.sync.section')}>
                <SettingsRow label={t('settings.swarm.status.unavailable')} />
              </SettingsGroup>
            </If>

            {/* Fallback manual trigger when /sync/status is unavailable */}
            <If when={st().syncPhase === 'unavailable' && workspaceReady()}>
              <SettingsGroup label={t('settings.swarm.sync.section')}>
                <If when={st().lastSyncTrigger !== null || st().status?.mirrorReady === false}>
                  <SettingsRow
                    testID="settings-swarm-sync-trigger-summary"
                    label={t('settings.swarm.sync.section')}
                    description={
                      st().lastSyncTrigger !== null
                        ? t('settings.swarm.sync.triggerSummary', {
                            succeeded: st().lastSyncTrigger!.peersSucceeded,
                            attempted: st().lastSyncTrigger!.peersAttempted,
                            pushed: st().lastSyncTrigger!.pushedOps,
                            pulled: st().lastSyncTrigger!.pulledOps,
                          })
                        : syncDisplay().descriptionKey
                          ? t(syncDisplay().descriptionKey!)
                          : undefined
                    }
                  >
                    <StatusPill testID="settings-swarm-sync-status-pill" label={t(syncDisplay().labelKey)} tone={syncDisplay().tone} />
                  </SettingsRow>
                </If>
                <SettingsRow separated={st().lastSyncTrigger !== null || st().status?.mirrorReady === false} layout="stacked">
                  <View class="flex-row flex-wrap items-center gap-2">
                    <SettingsActionButton
                      testID="settings-swarm-sync-now"
                      desktopPrimary
                      disabled={busy()}
                      spinning={st().busyAction === 'sync:trigger'}
                      active={pageActive()}
                      label={t('settings.swarm.sync.now')}
                      onPress={() => { void handleSyncNow(); }}
                    />
                  </View>
                </SettingsRow>
              </SettingsGroup>
            </If>

            {/* Full sync status & policy */}
            <If when={st().syncPhase !== 'unavailable' && st().sync !== null}>
              <SettingsGroup>
                <SettingsRow
                  testID="settings-swarm-sync-status"
                  label={t('settings.swarm.sync.section')}
                  description={
                    syncDisplay().descriptionKey
                      ? t(syncDisplay().descriptionKey!)
                      : st().sync!.lastSyncedAt
                        ? formatRelativeShort(st().sync!.lastSyncedAt!)
                        : undefined
                  }
                >
                  <StatusPill testID="settings-swarm-sync-status-pill" label={t(syncDisplay().labelKey)} tone={syncDisplay().tone} />
                </SettingsRow>

                <If when={st().sync!.missingSources.length > 0}>
                  <SettingsRow
                    separated
                    label={t('settings.swarm.sync.missingSources')}
                    description={st().sync!.missingSources.join(', ')}
                  />
                </If>

                <SettingsRow separated layout="stacked">
                  <View class="flex-row flex-wrap items-center gap-2">
                    <SettingsActionButton
                      testID="settings-swarm-sync-now"
                      desktopPrimary
                      disabled={busy()}
                      spinning={st().busyAction === 'sync:trigger'}
                      active={pageActive()}
                      label={t('settings.swarm.sync.now')}
                      onPress={() => { void handleSyncNow(); }}
                    />
                    <SettingsActionButton
                      testID="settings-swarm-sync-pause"
                      disabled={busy()}
                      label={t(st().sync!.paused ? 'settings.swarm.sync.resume' : 'settings.swarm.sync.pause')}
                      onPress={() => { void handlePauseToggle(); }}
                    />
                  </View>
                </SettingsRow>
              </SettingsGroup>

              <SettingsGroup label={t('settings.swarm.sync.policySection')}>
                <SettingsToggleRow
                  testID="settings-swarm-sync-hosted"
                  label={t('settings.swarm.sync.hosted')}
                  checked={st().sync!.hosted.enabled}
                  disabled={busy()}
                  onChange={next => { void handleHostedToggle(next); }}
                />
                <SettingsToggleRow
                  testID="settings-swarm-sync-relay-transit"
                  separated
                  label={t('settings.swarm.sync.relayTransit')}
                  checked={st().sync!.allowRelayTransit}
                  disabled={busy()}
                  onChange={next => { void handleRelayTransitToggle(next); }}
                />
              </SettingsGroup>

              <If when={st().sync!.scopes.length > 0}>
                <SettingsGroup label={t('settings.swarm.sync.scopesSection')}>
                  <Each of={st().sync!.scopes} key={sc => sc.scope}>
                    {(scope, idx) => {
                      const displayedState = () => scope().state === 'synced' && scope().scope.split(':')[0] === 'catalog' &&
                        isSwarmMirrorJoining(st().sync, st().lastSyncTrigger, st().status?.mirrorReady) ? 'syncing' : scope().state;
                      const meta = () => {
                        const parts: string[] = [];
                        if (scope().appliedEntries !== undefined && scope().totalEntries !== undefined) {
                          if (scope().appliedEntries! < scope().totalEntries!) parts.push(`${scope().appliedEntries}/${scope().totalEntries}`);
                        }
                        if (scope().remainingBytes !== undefined && scope().remainingBytes! > 0) {
                          parts.push(t('settings.swarm.sync.remainingBytes', { size: formatSwarmBytes(scope().remainingBytes) }));
                        }
                        return parts.join(' · ') || undefined;
                      };
                      return (
                        <SettingsRow
                          testID={`settings-swarm-scope-${scope().scope}`}
                          separated={idx() > 0}
                          label={serviceLabel(scope().scope.split(':')[0]!, scope().label)}
                          description={meta()}
                        >
                          <StatusPill
                            label={t(SCOPE_STATE_LABEL_KEY[displayedState()])}
                            tone={
                              displayedState() === 'synced'
                                ? 'online'
                                : displayedState() === 'syncing' || displayedState() === 'stale' || displayedState() === 'error'
                                  ? 'warn'
                                  : 'neutral'
                            }
                          />
                        </SettingsRow>
                      );
                    }}
                  </Each>
                </SettingsGroup>
              </If>
            </If>
          </SettingsTarget>
        </If>

        {/* SECONDARY VIEW: SHARED CONFIG */}
        <If when={ui.tab() === 'config'}>
          <SettingsTarget id="swarm.config" target={props.target} onReveal={reveal}>
            <If when={st().configPhase === 'unavailable'}>
              <SettingsGroup label={t('settings.swarm.config.section')}>
                <SettingsRow label={t('settings.swarm.status.unavailable')} />
              </SettingsGroup>
            </If>

            <If when={st().configPhase !== 'unavailable' && st().config !== null}>
              {/* Provider secrets & per-device grants */}
              <If when={providerSecrets().length > 0}>
                <SettingsGroup label={t('settings.swarm.config.providers')}>
                  <Each of={providerSecrets()} key={entry => entry.secretRef}>
                    {(entry, idx) => {
                      const key = () => secretTestKey(entry().secretRef);
                      const draft = () => ui.secretDrafts()[entry().secretRef] ?? '';
                      const showWriteForm = () => !entry().hasLocalValue || ui.editingSecretRef() === entry().secretRef;
                      return (
                        <View testID={`settings-swarm-secret-${key()}`}>
                          <SettingsRow
                            separated={idx() > 0}
                            label={entry().providerIds.length ? entry().providerIds.join(', ') : entry().secretRef}
                            description={entry().baseURL || undefined}
                          >
                            <View class="flex-row items-center gap-2">
                              <StatusPill
                                label={
                                  entry().hasLocalValue
                                    ? t('settings.swarm.config.secretStored', { version: entry().credentialVersion })
                                    : t('settings.swarm.config.secretMissing')
                                }
                                tone={entry().hasLocalValue ? 'online' : 'warn'}
                              />
                              <If when={entry().hasLocalValue}>
                                <SettingsActionButton
                                  testID={`settings-swarm-secret-edit-${key()}`}
                                  compact
                                  disabled={busy()}
                                  label={t('settings.swarm.config.secretWriteLabel')}
                                  onPress={() =>
                                    setUi(
                                      'editingSecretRef',
                                      ui.editingSecretRef() === entry().secretRef ? null : entry().secretRef,
                                    )
                                  }
                                />
                              </If>
                            </View>
                          </SettingsRow>

                          <If when={showWriteForm()}>
                            <SettingsInputRow
                              testID={`settings-swarm-secret-input-${key()}`}
                              separated
                              layout={authInputLayout()}
                              fullWidth={narrow()}
                              bordered={narrow()}
                              inputStyle={narrow() ? { textAlign: 'left' } : undefined}
                              masked
                              label={t('settings.swarm.config.secretWriteLabel')}
                              value={draft()}
                              placeholder={t('settings.swarm.config.secretWritePlaceholder')}
                              disabled={busy()}
                              onChange={value =>
                                setUi('secretDrafts', { ...ui.secretDrafts(), [entry().secretRef]: value })
                              }
                            />
                            <SettingsRow separated layout="stacked">
                              <View class="flex-row items-center justify-end">
                                <SettingsActionButton
                                  testID={`settings-swarm-secret-save-${key()}`}
                                  compact
                                  desktopPrimary
                                  disabled={busy() || !draft().trim()}
                                  spinning={st().busyAction === `config:secret:put:${entry().secretRef}`}
                                  active={pageActive()}
                                  label={t('settings.swarm.config.secretWriteAction')}
                                  onPress={() => { void handleSaveSecret(entry()); }}
                                />
                              </View>
                            </SettingsRow>
                          </If>

                          <If when={grantableDevices().length > 0}>
                            <SettingsRow
                              separated
                              layout="stacked"
                              label={t('settings.swarm.config.secretGrantDevices')}
                            >
                              <View class="flex-row flex-wrap items-center" style={{ gap: 6 }}>
                                <Each of={grantableDevices()} key={d => d.deviceId}>
                                  {device => {
                                    const granted = () => entry().authorizedDevices.includes(device().deviceId);
                                    const disabled = () => busy() || !entry().hasLocalValue;
                                    const deviceLabel = () => device().name?.trim() || t('settings.swarm.devices.unknown');
                                    return (
                                      <ToggleChip
                                        testID={`settings-swarm-secret-grant-${key()}-${device().deviceId}`}
                                        label={deviceLabel()}
                                        checked={granted()}
                                        disabled={disabled()}
                                        compact={compact()}
                                        accessibilityHint={!entry().hasLocalValue ? t('settings.swarm.config.secretGrantNeedsLocal') : undefined}
                                        onPress={() => { void handleToggleSecretDeviceGrant(entry(), device()); }}
                                      />
                                    );
                                  }}
                                </Each>
                              </View>
                            </SettingsRow>
                          </If>
                        </View>
                      );
                    }}
                  </Each>
                </SettingsGroup>
              </If>

              {/* One-way import from native OpenCode */}
              <SettingsGroup label={t('settings.swarm.config.importSection')}>
                <SettingsRow layout="stacked">
                  <View class="flex-row flex-wrap items-center gap-2">
                    <SettingsActionButton
                      testID="settings-swarm-config-import-preview"
                      disabled={busy() || st().importPhase === 'loading'}
                      spinning={st().importPhase === 'loading'}
                      active={pageActive()}
                      label={t('settings.swarm.config.importPreview')}
                      onPress={() => { void handleLoadImportPreview(); }}
                    />
                    <If when={(st().importPreview?.items.length ?? 0) > 0}>
                      <SettingsActionButton
                        testID="settings-swarm-config-import-apply"
                        desktopPrimary
                        disabled={busy() || ui.selectedImportIds().length === 0}
                        spinning={st().busyAction === 'config:import'}
                        active={pageActive()}
                        label={t('settings.swarm.config.importApply')}
                        onPress={() => { void handleApplyImport(); }}
                      />
                    </If>
                  </View>
                </SettingsRow>

                <If when={st().importPhase === 'ready' && (st().importPreview?.items.length ?? 0) === 0}>
                  <SettingsRow separated layout="stacked">
                    <Text style={{ ...settingsType('helper'), color: p().secondaryLabel }}>
                      {t('settings.swarm.config.importEmpty')}
                    </Text>
                  </SettingsRow>
                </If>

                <Each of={st().importPreview?.items ?? []} key={item => item.id}>
                  {item => {
                    const selected = () => ui.selectedImportIds().includes(item().id);
                    const desc = () =>
                      [
                        item().summary,
                        item().stripsCredentials ? t('settings.swarm.config.importStripsCredentials') : undefined,
                      ]
                        .filter(Boolean)
                        .join(' · ');
                    return (
                      <SettingsRow layout="flush" separated>
                        <Button
                          testID={`settings-swarm-import-item-${item().id}`}
                          role="checkbox"
                          accessibilityLabel={item().name}
                          accessibilityHint={desc()}
                          accessibilityState={{ checked: selected() }}
                          onPress={() => toggleImportSelection(item().id)}
                          class="flex-row items-center min-w-0 active:bg-accent"
                          style={{ ...settingsRowGeometry(), gap: 10 }}
                          hoverStyle={{ backgroundColor: p().rowHover }}
                        >
                          <View class="flex-1 min-w-0" style={{ gap: 2 }}>
                            <Text style={{ ...settingsType('label'), color: p().label, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                              {item().name}
                            </Text>
                            <If when={Boolean(desc())}>
                              <Text style={{ ...settingsType('helper'), color: p().secondaryLabel, numberOfLines: 2 }}>
                                {desc()}
                              </Text>
                            </If>
                          </View>
                          <SettingsCheckMark selected={selected()} />
                        </Button>
                      </SettingsRow>
                    );
                  }}
                </Each>
              </SettingsGroup>

              {/* Shared yuri.jsonc file status, conflicts, reconcile & on-demand editor */}
              <SettingsGroup
                label={t('settings.swarm.config.section')}
                description={ui.configEditorOpen() && !configValid() ? t('settings.swarm.config.invalidJson') : undefined}
              >
                <NavEntryRow testID="swarm-config-file" expanded={ui.showFileActions()}
                  label={st().config!.fileName} onPress={() => setUi('showFileActions', !ui.showFileActions())}
                  value={t(CONFIG_STATE_LABEL_KEY[st().config!.state])} />
                <If when={st().config!.pendingRebuild}>
                  <SettingsRow separated label={t('settings.swarm.config.pendingRebuild')}>
                    <StatusPill label={t('settings.swarm.config.pendingRebuild')} tone="warn" />
                  </SettingsRow>
                </If>
                <Each of={st().config!.conflicts} key={c => c.key}>
                  {conflict => (
                    <SettingsRow
                      testID={`settings-swarm-conflict-${conflict().key}`}
                      separated
                      layout="stacked"
                      label={`${t('settings.swarm.config.conflicts')}: ${conflict().key}`}
                    >
                      <View class="flex-row flex-wrap items-center gap-2">
                        <SettingsActionButton
                          compact
                          disabled={busy()}
                          label={t('settings.swarm.config.conflictKeepFirst')}
                          onPress={() => { void handleResolveConflict(conflict().key, 'keep_first'); }}
                        />
                        <SettingsActionButton
                          compact
                          disabled={busy()}
                          label={t('settings.swarm.config.conflictKeepSecond')}
                          onPress={() => { void handleResolveConflict(conflict().key, 'keep_second'); }}
                        />
                        <SettingsActionButton
                          compact
                          destructive
                          disabled={busy()}
                          label={t('settings.swarm.config.conflictDisable')}
                          onPress={() => { void handleResolveConflict(conflict().key, 'disable'); }}
                        />
                      </View>
                    </SettingsRow>
                  )}
                </Each>
                <If when={ui.showFileActions()}>
                <SettingsRow separated layout="stacked">
                  <View class="flex-row flex-wrap items-center gap-2">
                    <SettingsActionButton
                      testID="settings-swarm-config-edit"
                      compact
                      disabled={busy()}
                      label={t('settings.swarm.config.edit')}
                      onPress={() => setUi('configEditorOpen', !ui.configEditorOpen())}
                    />
                    <SettingsActionButton
                      testID="settings-swarm-config-reconcile"
                      compact
                      disabled={busy()}
                      spinning={st().busyAction === 'config:reconcile'}
                      active={pageActive()}
                      label={t('settings.swarm.config.reconcile')}
                      onPress={() => { void handleReconcileConfig(); }}
                    />
                  </View>
                </SettingsRow>
                <If when={ui.configEditorOpen()}>
                  <SettingsRow separated layout="flush">
                    <SettingsCodeEditor
                      testID="settings-swarm-config-editor"
                      accessibilityLabel={st().config!.fileName}
                      value={ui.configDraft()}
                      language="json"
                      variant="flush"
                      minRows={10}
                      maxRows={20}
                      maxHeight={400}
                      disabled={busy()}
                      fontFamily={nativeEditorTextStyle().fontFamily}
                      fontSize={nativeEditorTextStyle().fontSize}
                      lineHeight={nativeEditorTextStyle().lineHeight}
                      onChange={next => setUi('configDraft', next)}
                    />
                  </SettingsRow>
                </If>
                </If>
              </SettingsGroup>
            </If>
          </SettingsTarget>
        </If>
      </Scroll>

      {credentialDialog()}
      {inviteDialog()}
      <If when={ui.editingDeviceId() && workspaceReady() ? st().status?.devices.find(d => d.deviceId === ui.editingDeviceId() && d.approvalState === 'approved') : undefined}>
        {device => <DeviceProfileEditor device={device()} local={device().deviceId === selfDeviceId()} busy={busy()}
          close={() => setUi('editingDeviceId', null)} refresh={lane.controller.refreshStatus}
          save={(name, description, revision) => lane.controller.updateDeviceProfile(device().deviceId, name, description, revision)} />}
      </If>
      <If when={anyLoading() && !ui.creatingAccount()}>
        <SettingsSheetLoading active={pageActive()} />
      </If>
      <SettingsFeedback state={{ error: ui.error, notice: ui.notice }} testID="settings-swarm-feedback" />
    </View>
  );
}
