import { Clipboard, computed, effect, lifecycle, platform, Scroll, Text, untracked, View, windowSize, type ScrollRef, type ViewRef } from 'nsh';
import { Button } from 'nsh/base';
import { formatRelativeShort } from '../ui/src/lib/time-format-core';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { AGENT_HOST_ACCESS_LEVELS, type AgentHostAccess } from './desktop-host-profile-core';
import { Icon } from './Icon';
import { t } from './i18n';
import { androidNavigationHeaderTopInset } from './navigation-inset';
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
  settingsSegmentedOption,
  settingsSegmentedText,
  settingsSegmentedTrack,
  settingsType,
  settingsWideSurface,
  useSettingsLaneController,
} from './settings-controls';
import { createSettingsTargetNavigation } from './settings-search-core';
import {
  buildSwarmProviderSecretEntries,
  createSwarmSettingsController,
  extractSwarmErrorMessage,
  formatSwarmBytes,
  hasSwarmLegacyMigrationActivity,
  SWARM_AUTHORIZABLE_SERVICES,
  SWARM_CUTOVER_SERVICES,
  swarmTabForTarget,
  toggleAllowedServicePreservingExisting,
  validateSwarmConfigJsonc,
  type SwarmAuthorizedService,
  type SwarmConfigSyncState,
  type SwarmControllerDeps,
  type SwarmCutoverService,
  type SwarmDevice,
  type SwarmMigrationImportCategory,
  type SwarmProviderSecretEntry,
  type SwarmServiceCutoverState,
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

type SwarmAuthMode = 'signIn' | 'register' | 'recover';

const SWARM_TABS: readonly { id: SwarmTab; label: I18nKey }[] = [
  { id: 'account', label: 'settings.swarm.tabs.account' },
  { id: 'services', label: 'settings.swarm.tabs.services' },
  { id: 'sync', label: 'settings.swarm.tabs.sync' },
  { id: 'config', label: 'settings.swarm.tabs.config' },
];

const SWARM_AUTH_MODES: readonly { id: SwarmAuthMode; label: I18nKey }[] = [
  { id: 'signIn', label: 'settings.swarm.account.signIn' },
  { id: 'register', label: 'settings.swarm.account.register' },
  { id: 'recover', label: 'settings.swarm.account.recover' },
];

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
};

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

const MIGRATION_SERVICE_LABEL_KEY: Readonly<Record<SwarmCutoverService, I18nKey>> = {
  catalog: 'settings.swarm.migration.service.catalog',
  session: 'settings.swarm.migration.service.session',
  config: 'settings.swarm.migration.service.config',
  provider: 'settings.swarm.migration.service.provider',
  automation: 'settings.swarm.migration.service.automation',
  usage: 'settings.swarm.migration.service.usage',
  desktop: 'settings.swarm.migration.service.desktop',
};

function secretTestKey(secretRef: string): string {
  return secretRef.replace(/[^a-zA-Z0-9_-]/g, '-');
}

function StatusPill(props: { label: string; tone: 'online' | 'warn' | 'neutral' }) {
  const p = () => settingsPalette();
  const bg = () =>
    props.tone === 'online' ? p().onlineBg : props.tone === 'warn' ? p().offlineBg : p().inset;
  const fg = () =>
    props.tone === 'online' ? p().onlineText : props.tone === 'warn' ? p().offlineText : p().secondaryLabel;
  return (
    <View
      class="shrink-0 items-center justify-center"
      style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999, backgroundColor: bg() }}
    >
      <Text style={{ fontSize: 11, fontWeight: '600', lineHeight: 15, color: fg(), numberOfLines: 1 }}>
        {props.label}
      </Text>
    </View>
  );
}

/**
 * Unified NSH Swarm Settings page (Desktop modal, iPad wide pane, Mobile NavPage):
 * 1) Tandem account (register w/ one-time recovery key, sign-in w/ pending approval & claimDecision, recover),
 *    pending join approvals, and per-device service / Fleet authorization (11 services incl. usage/config/knowledge)
 * 2) Published named services and redacted traffic / routing panel
 * 3) Folio sync trigger, scope progress, encrypted hosting confirmation, and relay transit toggle
 * 4) Shared yuri.jsonc configuration patch editor, disk reconcile, conflict resolution, and one-way OpenCode import
 */
export function SettingsSwarm(props: SettingsCallbacks & SettingsRoute & { active?: boolean }) {
  const pageActive = () => props.active !== false && lifecycle() === 'active';
  const [ui, setUi] = createStore({
    tab: (swarmTabForTarget(props.target) ?? 'account') as SwarmTab,
    authMode: 'signIn' as SwarmAuthMode,
    accountId: '',
    networkId: '',
    displayName: '',
    showOptionalDeviceName: false,
    recoveryKey: '',
    expectedEpoch: '',
    formError: '',
    expandedDeviceId: null as string | null,
    expandedCallId: null as string | null,
    configDraft: '',
    configSavedContent: '',
    selectedImportIds: [] as string[],
    editingSecretRef: null as string | null,
    secretDrafts: {} as Record<string, string>,
    migrationExpanded: null as boolean | null,
    retireAcknowledged: false,
    error: '',
    notice: '',
  });

  const lane = useSettingsLaneController<
    SwarmSettingsState,
    SwarmControllerDeps,
    ReturnType<typeof createSwarmSettingsController>
  >({
    active: () => props.active !== false,
    buildDeps: (current, op, changed): SwarmControllerDeps => ({
      request: op?.request ?? (async () => { throw new Error('settings_operation_stale'); }),
      current,
      changed,
    }),
    create: createSwarmSettingsController,
    onSync(visible, renewed, ctrl) {
      if (visible && (renewed || ctrl.state().statusPhase === 'idle')) {
        void ctrl.refreshAll();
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

  effect(() => {
    const nextTab = swarmTabForTarget(props.target);
    if (nextTab) untracked(() => setUi('tab', nextTab));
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
    return (
      s.statusPhase === 'loading' &&
      s.status === null &&
      s.servicesPhase === 'loading' &&
      s.syncPhase === 'loading'
    );
  });

  const busy = () => st().busyAction !== null;
  const configDirty = () => ui.configDraft() !== ui.configSavedContent();
  const configValid = () => !ui.configDraft().trim() || validateSwarmConfigJsonc(ui.configDraft());

  const showError = (msg: string) => setUi({ error: msg, notice: '' });
  const showNotice = (msg: string) => setUi({ notice: msg, error: '' });

  async function copyToClipboard(value: string) {
    if (!value) return;
    try {
      await Clipboard.writeText(value);
      showNotice(t('settings.swarm.account.copiedToast'));
    } catch {
      showError(t('settings.swarm.toast.actionFailed'));
    }
  }

  async function refreshCurrent() {
    setUi({ error: '', notice: '' });
    await lane.controller.refreshAll();
    if (st().statusPhase === 'error') {
      showError(t('settings.swarm.toast.loadFailed'));
    }
  }

  async function submitAuth() {
    if (busy()) return;
    const mode = ui.authMode();
    const accountId = ui.accountId().trim();
    if (!accountId) {
      setUi('formError', t('settings.swarm.account.accountIdRequired'));
      return;
    }

    if (mode === 'signIn' || mode === 'recover') {
      if (!ui.networkId().trim()) {
        setUi('formError', t('settings.swarm.account.networkIdRequired'));
        return;
      }
    }

    let parsedEpoch = 0;
    if (mode === 'recover') {
      if (!ui.recoveryKey().trim()) {
        setUi('formError', t('settings.swarm.account.recoveryKeyRequired'));
        return;
      }
      const trimmedEpoch = ui.expectedEpoch().trim();
      parsedEpoch = Number(trimmedEpoch);
      if (!trimmedEpoch || !Number.isSafeInteger(parsedEpoch) || parsedEpoch < 0) {
        setUi('formError', t('settings.swarm.account.expectedEpochRequired'));
        return;
      }
    }

    setUi({ formError: '', error: '', notice: '' });
    try {
      if (mode === 'register') {
        await lane.controller.register({
          accountId,
          displayName: ui.displayName().trim() || undefined,
        });
        showNotice(t('settings.swarm.account.registeredToast'));
      } else if (mode === 'signIn') {
        const res = await lane.controller.signIn({
          accountId,
          networkId: ui.networkId().trim(),
          displayName: ui.displayName().trim() || undefined,
        });
        if (res.state === 'active') {
          showNotice(t('settings.swarm.account.signedInToast'));
        } else if (res.state === 'pending') {
          showNotice(t('settings.swarm.joinPending.stillPending'));
        } else if (res.state === 'rejected') {
          showError(t('settings.swarm.joinPending.rejected'));
        } else if (res.state === 'expired') {
          showError(t('settings.swarm.joinPending.expired'));
        }
      } else {
        await lane.controller.recover({
          accountId,
          networkId: ui.networkId().trim(),
          accountRecoveryKey: ui.recoveryKey().trim(),
          expectedEpoch: parsedEpoch,
          displayName: ui.displayName().trim() || undefined,
        });
        setUi('recoveryKey', '');
        showNotice(t('settings.swarm.account.recoveredToast'));
      }
    } catch (error) {
      const msg = extractSwarmErrorMessage(error);
      if (msg === 'ACCOUNT_ID_REQUIRED') setUi('formError', t('settings.swarm.account.accountIdRequired'));
      else if (msg === 'NETWORK_ID_REQUIRED') setUi('formError', t('settings.swarm.account.networkIdRequired'));
      else if (msg === 'RECOVERY_KEY_REQUIRED') setUi('formError', t('settings.swarm.account.recoveryKeyRequired'));
      else if (msg === 'EXPECTED_EPOCH_REQUIRED') setUi('formError', t('settings.swarm.account.expectedEpochRequired'));
      else showError(msg || t('settings.swarm.toast.actionFailed'));
    }
  }

  async function handleClaimDecision() {
    if (busy()) return;
    try {
      const res = await lane.controller.claimDecision();
      if (res.state === 'active') {
        showNotice(t('settings.swarm.account.signedInToast'));
      } else if (res.state === 'pending') {
        showNotice(t('settings.swarm.joinPending.stillPending'));
      } else if (res.state === 'rejected') {
        showError(t('settings.swarm.joinPending.rejected'));
      } else if (res.state === 'expired') {
        showError(t('settings.swarm.joinPending.expired'));
      }
    } catch (error) {
      showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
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
      showNotice(t('settings.swarm.account.signedOutToast'));
    } catch (error) {
      showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
    }
  }

  async function handleApprove(requestId: string) {
    try {
      await lane.controller.approveJoinRequest(requestId);
      showNotice(t('settings.swarm.pending.approvedToast'));
    } catch (error) {
      showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
    }
  }

  async function handleReject(requestId: string) {
    try {
      await lane.controller.rejectJoinRequest(requestId);
      showNotice(t('settings.swarm.pending.rejectedToast'));
    } catch (error) {
      showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
    }
  }

  async function handleRevoke(device: SwarmDevice) {
    const ok = await confirmSettingsAction({
      title: t('settings.swarm.devices.revokeConfirmTitle', { name: device.name }),
      description: t('settings.swarm.devices.revokeConfirmDescription'),
      confirmLabel: t('settings.swarm.devices.revoke'),
      confirmId: 'revoke',
      destructive: true,
      current: pageActive,
    });
    if (!ok) return;
    try {
      await lane.controller.revokeDevice(device.deviceId);
      showNotice(t('settings.swarm.devices.revokedToast'));
    } catch (error) {
      showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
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
        showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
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
        showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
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
        showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
      }
      return;
    }
    try {
      await lane.controller.updateSyncPolicy({ hostedEnabled: nextEnabled });
      showNotice(t('filesView.editor.saved'));
    } catch (error) {
      showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
    }
  }

  async function handleRelayTransitToggle(nextAllowed: boolean) {
    if (busy()) return;
    try {
      await lane.controller.updateSyncPolicy({ allowRelayTransit: nextAllowed });
      showNotice(t('filesView.editor.saved'));
    } catch (error) {
      showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
    }
  }

  async function handlePauseToggle() {
    const sync = st().sync;
    if (!sync || busy()) return;
    try {
      await lane.controller.updateSyncPolicy({ paused: !sync.paused });
      showNotice(t('filesView.editor.saved'));
    } catch (error) {
      showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
    }
  }

  async function handleSyncNow() {
    if (busy()) return;
    try {
      await lane.controller.triggerSync();
      showNotice(t('settings.swarm.sync.triggeredToast'));
    } catch (error) {
      showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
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
        showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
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
      showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
    }
  }

  async function handleResolveConflict(key: string, resolution: 'keep_first' | 'keep_second' | 'disable') {
    if (busy()) return;
    try {
      await lane.controller.resolveConfigConflict(key, resolution);
      showNotice(t('settings.swarm.config.conflictResolvedToast'));
    } catch (error) {
      showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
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
      showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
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
      showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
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
      showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
    }
  }

  async function handleMigrationInventory(retryFailedOnly = false) {
    if (busy()) return;
    const failedScopes = retryFailedOnly
      ? st().migration?.inventory?.failedSources.map(f => f.scope)
      : undefined;
    try {
      const inv = await lane.controller.runMigrationInventory(failedScopes?.length ? failedScopes : undefined);
      if (inv.complete && inv.failedSources.length === 0) {
        showNotice(t('settings.swarm.migration.inventoryCompleteToast'));
      } else {
        showError(
          t('settings.swarm.migration.inventoryPartial', {
            scopes: inv.failedSources.map(f => `${f.scope} (${f.reason})`).join(', ') || 'incomplete',
          }),
        );
      }
    } catch (error) {
      showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
    }
  }

  async function handleMigrationEnroll() {
    if (busy()) return;
    try {
      const report = await lane.controller.runMigrationEnroll(true);
      if (report.frozenCount > 0 || report.rejectedCount > 0) {
        showError(
          t('settings.swarm.migration.enrollSummary', {
            verified: report.verifiedCount,
            frozen: report.frozenCount,
          }),
        );
      } else {
        showNotice(t('settings.swarm.migration.enrollToast'));
      }
    } catch (error) {
      showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
    }
  }

  async function handleMigrationBaseline() {
    if (busy()) return;
    try {
      const report = await lane.controller.runMigrationBaseline(true);
      if (report.complete) {
        showNotice(t('settings.swarm.migration.baselineToast'));
      } else {
        showError(t('settings.swarm.migration.baselineIncomplete', { missing: report.missingPagesCount }));
      }
    } catch (error) {
      showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
    }
  }

  async function handleMigrationImportPreview() {
    if (busy()) return;
    try {
      await lane.controller.loadMigrationImportPreview();
    } catch (error) {
      showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
    }
  }

  async function handleMigrationImport(category: SwarmMigrationImportCategory) {
    if (busy()) return;
    try {
      const itemIds =
        category === 'config'
          ? st().migrationImportPreview?.config?.items.map(i => i.id)
          : undefined;
      const report = await lane.controller.runMigrationImport({
        category,
        ...(itemIds?.length ? { itemIds } : {}),
      });
      if (report.ok) {
        showNotice(t('settings.swarm.migration.importToast'));
      } else {
        showError(report.error || t('settings.swarm.toast.actionFailed'));
      }
    } catch (error) {
      showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
    }
  }

  async function handleMigrationPreflight(service?: SwarmCutoverService) {
    if (busy()) return;
    try {
      const report = await lane.controller.runMigrationPreflight(service);
      if (report.ready) {
        showNotice(t('settings.swarm.migration.preflightReady'));
      } else {
        showError(t('settings.swarm.migration.preflightBlocked', { count: report.blockers.length }));
      }
    } catch (error) {
      showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
    }
  }

  async function handleMigrationCutover(service: SwarmCutoverService, current?: SwarmServiceCutoverState) {
    if (busy()) return;
    const serviceLabel = t(MIGRATION_SERVICE_LABEL_KEY[service]);
    const confirmed = await confirmSettingsAction({
      title: t('settings.swarm.migration.cutoverConfirmTitle', { service: serviceLabel }),
      description: t('settings.swarm.migration.cutoverConfirmDescription'),
      confirmLabel: t(
        current?.writePath === 'frozen'
          ? 'settings.swarm.migration.cutoverResume'
          : 'settings.swarm.migration.cutoverAction',
      ),
      confirmId: `migration-cutover-${service}`,
      destructive: false,
      current: pageActive,
    });
    if (!confirmed) return;
    try {
      await lane.controller.cutoverMigrationService(service, {
        ownerConfirmed: true,
        expectedGeneration: current?.confirmedGeneration ?? 0,
      });
      showNotice(t('settings.swarm.migration.cutoverToast'));
    } catch (error) {
      showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
    }
  }

  async function handleMigrationRollback(service: SwarmCutoverService, current?: SwarmServiceCutoverState) {
    if (busy()) return;
    const serviceLabel = t(MIGRATION_SERVICE_LABEL_KEY[service]);
    const confirmed = await confirmSettingsAction({
      title: t('settings.swarm.migration.rollbackConfirmTitle', { service: serviceLabel }),
      description: t('settings.swarm.migration.rollbackConfirmDescription'),
      confirmLabel: t('settings.swarm.migration.rollbackAction'),
      confirmId: `migration-rollback-${service}`,
      destructive: false,
      current: pageActive,
    });
    if (!confirmed) return;
    try {
      await lane.controller.rollbackMigrationService(service, {
        ownerConfirmed: true,
        expectedGeneration: current?.confirmedGeneration ?? 0,
      });
      showNotice(t('settings.swarm.migration.rollbackToast'));
    } catch (error) {
      showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
    }
  }

  async function handleMigrationRetire() {
    if (busy() || !ui.retireAcknowledged()) return;
    const confirmed = await confirmSettingsAction({
      title: t('settings.swarm.migration.retireConfirmTitle'),
      description: t('settings.swarm.migration.retireConfirmDescription'),
      confirmLabel: t('settings.swarm.migration.retireAction'),
      confirmId: 'migration-retire',
      destructive: true,
      current: pageActive,
    });
    if (!confirmed) return;
    try {
      await lane.controller.retireLegacyNetwork({ ownerConfirmed: true });
      setUi('retireAcknowledged', false);
      showNotice(t('settings.swarm.migration.retireToast'));
    } catch (error) {
      showError(extractSwarmErrorMessage(error) || t('settings.swarm.toast.actionFailed'));
    }
  }

  const accessItems = () =>
    AGENT_HOST_ACCESS_LEVELS.map(level => ({
      value: level,
      title: t(ACCESS_LABEL_KEY[level]),
    }));

  const pendingCount = () => st().pendingRequests.length || st().status?.pendingCount || 0;
  const selfDeviceId = () => st().status?.self?.deviceId;
  const signedIn = () => Boolean(st().status?.connected || st().status?.self);
  const workspaceReady = () => Boolean(st().status?.workspaceReady);
  const providerSecrets = computed(() =>
    buildSwarmProviderSecretEntries(st().configProviders, st().configSecrets),
  );
  const grantableDevices = computed(() =>
    (st().status?.devices ?? []).filter(
      device => device.deviceId !== selfDeviceId() && device.approvalState !== 'revoked',
    ),
  );
  const p = () => settingsPalette();
  const narrow = () => {
    const w = windowSize().width;
    return w > 0 ? w < 560 : !isDesktop() && !settingsWideSurface();
  };
  const compact = () => !narrow() && (isDesktop() || settingsWideSurface());
  const authInputLayout = () => (narrow() ? ('stacked' as const) : ('inline' as const));
  const migrationExpanded = () =>
    ui.migrationExpanded() ??
    (props.target === 'swarm.migration' || hasSwarmLegacyMigrationActivity(st().migration));
  const cutoverStateByService = (service: SwarmCutoverService): SwarmServiceCutoverState | undefined =>
    st().migration?.cutoverStates.find(item => item.service === service);

  const authFeedback = () => {
    if (ui.formError()) return ui.formError();
    if (st().lastSignInOutcome === 'rejected') return t('settings.swarm.joinPending.rejected');
    if (st().lastSignInOutcome === 'expired') return t('settings.swarm.joinPending.expired');
    return undefined;
  };

  return (
    <View class="flex-1" style={settingsCanvasStyle()}>
      <Scroll
        testID="settings-swarm-scroll"
        ref={n => { scroll = n; }}
        onScroll={navigation.onScroll}
        class="flex-1"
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
            <If when={ui.tab() === 'config' && st().configPhase === 'ready'}>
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

        {/* Top 4-segment selector: Account & Devices / Services & Traffic / Sync / Config */}
        <View
          role="tablist"
          accessibilityLabel={t('settings.swarm.page.title')}
          class="flex-row items-center"
          style={settingsSegmentedTrack({ fill: true })}
        >
          <Each of={SWARM_TABS} key={tab => tab.id}>
            {tab => {
              const selected = () => ui.tab() === tab().id;
              return (
                <View
                  testID={`settings-swarm-tab-${tab().id}`}
                  role="tab"
                  accessible
                  accessibilityLabel={t(tab().label)}
                  accessibilityState={{ selected: selected() }}
                  onPress={() => setUi('tab', tab().id)}
                  class="flex-row items-center justify-center"
                  style={{ ...settingsSegmentedOption(selected(), { fill: true }), gap: 5 }}
                >
                  <Text style={{ ...settingsSegmentedText(selected()), fontSize: compact() ? 12.5 : 13, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                    {t(tab().label)}
                  </Text>
                  <If when={tab().id === 'account' && pendingCount() > 0}>
                    <View
                      accessible={false}
                      style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: p().offlineDot, flexShrink: 0 }}
                    />
                  </If>
                </View>
              );
            }}
          </Each>
        </View>

        {/* TAB 1: ACCOUNT, RECOVERY, APPROVALS & PERMISSIONS */}
        <If when={ui.tab() === 'account'}>
          <SettingsTarget id="swarm.account" target={props.target} onReveal={reveal}>
            {/* One-time recovery credentials banner right after registration */}
            <If when={st().recoveryCredentials !== null}>
              <SettingsGroup
                label={t('settings.swarm.recovery.section')}
                description={t('settings.swarm.recovery.warning')}
              >
                <SettingsRow
                  testID="settings-swarm-recovery-card"
                  label={t('settings.swarm.account.accountId')}
                >
                  <SettingsValue numeric>{st().recoveryCredentials!.accountId}</SettingsValue>
                </SettingsRow>
                <SettingsRow separated label={t('settings.swarm.account.network')}>
                  <SettingsValue numeric>{st().recoveryCredentials!.networkId}</SettingsValue>
                </SettingsRow>
                <SettingsRow separated label={t('settings.swarm.account.epoch')}>
                  <SettingsValue numeric>{String(st().recoveryCredentials!.membershipEpoch)}</SettingsValue>
                </SettingsRow>
                <SettingsRow separated layout="stacked" label={t('settings.swarm.account.recoveryKey')}>
                  <View
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 8,
                      borderRadius: 8,
                      borderWidth: 0.5,
                      borderColor: p().cardBorder,
                      backgroundColor: p().inset,
                    }}
                  >
                    <Text
                      testID="settings-swarm-recovery-key-value"
                      style={{
                        fontFamily: nativeEditorTextStyle().fontFamily,
                        fontSize: 12,
                        lineHeight: 17,
                        color: p().label,
                      }}
                    >
                      {st().recoveryCredentials!.accountRecoveryKey}
                    </Text>
                  </View>
                </SettingsRow>
                <SettingsRow separated layout="stacked">
                  <View class="flex-row flex-wrap items-center gap-2">
                    <SettingsActionButton
                      testID="settings-swarm-recovery-copy-key"
                      compact
                      desktopPrimary
                      label={t('settings.swarm.recovery.copyKey')}
                      onPress={() => {
                        void copyToClipboard(st().recoveryCredentials!.accountRecoveryKey);
                      }}
                    />
                    <SettingsActionButton
                      testID="settings-swarm-recovery-copy-all"
                      compact
                      label={t('settings.swarm.recovery.copyAll')}
                      onPress={() => {
                        const c = st().recoveryCredentials!;
                        void copyToClipboard(
                          JSON.stringify(
                            {
                              accountId: c.accountId,
                              networkId: c.networkId,
                              membershipEpoch: c.membershipEpoch,
                              accountRecoveryKey: c.accountRecoveryKey,
                            },
                            null,
                            2,
                          ),
                        );
                      }}
                    />
                    <SettingsActionButton
                      testID="settings-swarm-recovery-confirm"
                      compact
                      label={t('settings.swarm.recovery.confirmSaved')}
                      onPress={() => lane.controller.acknowledgeRecoveryCredentials()}
                    />
                  </View>
                </SettingsRow>
              </SettingsGroup>
            </If>

            <If when={st().statusPhase === 'unavailable'}>
              <SettingsGroup label={t('settings.swarm.account.section')}>
                <SettingsRow
                  label={t('settings.swarm.status.unavailable')}
                  description={st().statusError || t('settings.swarm.status.unavailableHint')}
                >
                  <StatusPill label={t('settings.swarm.status.unavailable')} tone="neutral" />
                </SettingsRow>
              </SettingsGroup>
            </If>

            {/* Pending join request waiting for approval on an existing device */}
            <If when={st().statusPhase !== 'unavailable' && !signedIn() && st().pendingJoinRequest !== null}>
              <SettingsGroup
                label={t('settings.swarm.joinPending.section')}
                description={t('settings.swarm.joinPending.description')}
              >
                <SettingsRow
                  testID="settings-swarm-join-pending-card"
                  label={t('settings.swarm.joinPending.requestId')}
                >
                  <View testID="settings-swarm-join-request-id">
                    <SettingsValue numeric>{st().pendingJoinRequest!.requestId}</SettingsValue>
                  </View>
                </SettingsRow>
                <If when={Boolean(st().pendingJoinRequest!.networkId)}>
                  <SettingsRow separated label={t('settings.swarm.account.network')}>
                    <SettingsValue numeric>{st().pendingJoinRequest!.networkId}</SettingsValue>
                  </SettingsRow>
                </If>
                <SettingsRow separated label={t('settings.swarm.account.deviceId')}>
                  <SettingsValue numeric>{st().pendingJoinRequest!.deviceIdentity}</SettingsValue>
                </SettingsRow>
                <SettingsRow separated layout="stacked">
                  <View class="flex-row flex-wrap items-center gap-2">
                    <SettingsActionButton
                      testID="settings-swarm-claim-decision"
                      desktopPrimary
                      disabled={busy()}
                      spinning={st().busyAction === 'account:claimDecision'}
                      active={pageActive()}
                      label={t('settings.swarm.joinPending.check')}
                      onPress={() => { void handleClaimDecision(); }}
                    />
                    <SettingsActionButton
                      testID="settings-swarm-join-pending-cancel"
                      disabled={busy()}
                      label={t('settings.swarm.joinPending.cancel')}
                      onPress={() => lane.controller.clearPendingJoinRequest()}
                    />
                  </View>
                </SettingsRow>
              </SettingsGroup>
            </If>

            {/* Signed-out auth form: Sign in / Register / Recover */}
            <If when={st().statusPhase === 'ready' && !signedIn() && st().pendingJoinRequest === null}>
              <SettingsGroup
                label={t('settings.swarm.account.section')}
                description={authFeedback()}
              >
                <SettingsRow layout="stacked">
                  <View class="flex-row items-center" style={settingsSegmentedTrack({ fill: true })}>
                    <Each of={SWARM_AUTH_MODES} key={m => m.id}>
                      {mode => {
                        const active = () => ui.authMode() === mode().id;
                        const label = () => t(mode().label);
                        return (
                          <View
                            testID={`settings-swarm-auth-mode-${mode().id}`}
                            role="radio"
                            accessible
                            accessibilityLabel={label()}
                            accessibilityState={{ checked: active(), selected: active() }}
                            onPress={() => setUi({ authMode: mode().id, formError: '' })}
                            class="items-center justify-center"
                            style={{ ...settingsSegmentedOption(active(), { fill: true }), paddingHorizontal: 6 }}
                          >
                            <Text style={{ ...settingsSegmentedText(active()), fontSize: compact() ? 12 : 12, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                              {label()}
                            </Text>
                          </View>
                        );
                      }}
                    </Each>
                  </View>
                </SettingsRow>

                <SettingsInputRow
                  testID="settings-swarm-auth-account-id"
                  separated
                  layout={authInputLayout()}
                  fullWidth={narrow()}
                  bordered={narrow()}
                  inputStyle={narrow() ? { textAlign: 'left' } : undefined}
                  label={t('settings.swarm.account.accountId')}
                  value={ui.accountId()}
                  placeholder={t('settings.swarm.account.accountIdPlaceholder')}
                  disabled={busy()}
                  onChange={value => setUi({ accountId: value, formError: '' })}
                />

                <If when={ui.authMode() === 'signIn' || ui.authMode() === 'recover'}>
                  <SettingsInputRow
                    testID="settings-swarm-auth-network-id"
                    separated
                    layout={authInputLayout()}
                    fullWidth={narrow()}
                    bordered={narrow()}
                    inputStyle={narrow() ? { textAlign: 'left' } : undefined}
                    label={t('settings.swarm.account.networkId')}
                    value={ui.networkId()}
                    placeholder={t('settings.swarm.account.networkIdPlaceholder')}
                    disabled={busy()}
                    onChange={value => setUi({ networkId: value, formError: '' })}
                  />
                </If>

                <If when={ui.authMode() === 'recover'}>
                  <SettingsInputRow
                    testID="settings-swarm-auth-recovery-key"
                    separated
                    layout={authInputLayout()}
                    fullWidth={narrow()}
                    bordered={narrow()}
                    inputStyle={narrow() ? { textAlign: 'left' } : undefined}
                    masked
                    label={t('settings.swarm.account.recoveryKey')}
                    value={ui.recoveryKey()}
                    placeholder={t('settings.swarm.account.recoveryKeyPlaceholder')}
                    disabled={busy()}
                    onChange={value => setUi({ recoveryKey: value, formError: '' })}
                  />
                  <SettingsInputRow
                    testID="settings-swarm-auth-expected-epoch"
                    separated
                    layout={authInputLayout()}
                    fullWidth={narrow()}
                    bordered={narrow()}
                    inputStyle={narrow() ? { textAlign: 'left' } : undefined}
                    label={t('settings.swarm.account.expectedEpoch')}
                    value={ui.expectedEpoch()}
                    placeholder={t('settings.swarm.account.expectedEpochPlaceholder')}
                    disabled={busy()}
                    onChange={value => setUi({ expectedEpoch: value, formError: '' })}
                  />
                </If>

                <SettingsRow
                  separated
                  onLabelPress={() => setUi('showOptionalDeviceName', !ui.showOptionalDeviceName())}
                  label={t('settings.swarm.account.optionalOptions')}
                >
                  <Button
                    testID="settings-swarm-auth-optional-toggle"
                    accessibilityLabel={t('settings.swarm.account.optionalOptions')}
                    accessibilityState={{ expanded: ui.showOptionalDeviceName() }}
                    onPress={() => setUi('showOptionalDeviceName', !ui.showOptionalDeviceName())}
                    class="items-center justify-center"
                    style={{ width: 24, height: 24, borderRadius: 6 }}
                  >
                    <Icon
                      name={ui.showOptionalDeviceName() ? 'arrow-down-s' : 'arrow-right-s'}
                      size={15}
                      color={p().chevron}
                    />
                  </Button>
                </SettingsRow>

                <If when={ui.showOptionalDeviceName()}>
                  <SettingsInputRow
                    testID="settings-swarm-auth-device-name"
                    separated
                    layout={authInputLayout()}
                    fullWidth={narrow()}
                    bordered={narrow()}
                    inputStyle={narrow() ? { textAlign: 'left' } : undefined}
                    label={t('settings.swarm.account.deviceName')}
                    value={ui.displayName()}
                    placeholder={t('settings.swarm.account.deviceNamePlaceholder')}
                    disabled={busy()}
                    onChange={value => setUi('displayName', value)}
                  />
                </If>

                <SettingsRow separated layout="stacked">
                  <View class="flex-row items-center justify-end">
                    <SettingsActionButton
                      testID="settings-swarm-auth-submit"
                      desktopPrimary
                      disabled={busy()}
                      spinning={
                        st().busyAction === 'account:signIn' ||
                        st().busyAction === 'account:register' ||
                        st().busyAction === 'account:recover'
                      }
                      active={pageActive()}
                      label={t(
                        ui.authMode() === 'register'
                          ? 'settings.swarm.account.register'
                          : ui.authMode() === 'recover'
                            ? 'settings.swarm.account.recover'
                            : 'settings.swarm.account.signIn',
                      )}
                      onPress={() => { void submitAuth(); }}
                    />
                  </View>
                </SettingsRow>
              </SettingsGroup>
            </If>

            {/* Signed-in account summary */}
            <If when={st().statusPhase !== 'unavailable' && signedIn()}>
              <SettingsGroup label={t('settings.swarm.account.section')}>
                <SettingsRow
                  testID="settings-swarm-account-summary"
                  label={
                    st().status?.account?.displayName ||
                    st().status?.self?.accountId ||
                    t('settings.swarm.account.section')
                  }
                  description={st().status?.account?.email || st().status?.self?.issuerId || undefined}
                >
                  <StatusPill
                    label={t(st().status?.connected ? 'settings.swarm.status.connected' : 'settings.swarm.status.offline')}
                    tone={st().status?.connected ? 'online' : 'warn'}
                  />
                </SettingsRow>
                <If when={Boolean(st().status?.self?.networkId)}>
                  <SettingsRow testID="settings-swarm-network-id" separated label={t('settings.swarm.account.network')}>
                    <View class="flex-row items-center gap-2">
                      <SettingsValue numeric>{st().status?.self?.networkId}</SettingsValue>
                      <Button
                        testID="settings-swarm-copy-network-id"
                        accessibilityLabel={t('settings.swarm.account.copyNetworkId')}
                        onPress={() => {
                          void copyToClipboard(st().status?.self?.networkId ?? '');
                        }}
                        class="items-center justify-center active:opacity-70"
                        style={{ width: 24, height: 24, borderRadius: 6 }}
                      >
                        <Icon name="file-copy" size={14} color={p().secondaryLabel} />
                      </Button>
                    </View>
                  </SettingsRow>
                </If>
                <SettingsRow testID="settings-swarm-membership-epoch" separated label={t('settings.swarm.account.epoch')}>
                  <SettingsValue numeric>{String(st().status?.membershipEpoch ?? 0)}</SettingsValue>
                </SettingsRow>
                <If when={Boolean(st().status?.self?.deviceId)}>
                  <SettingsRow separated label={t('settings.swarm.account.deviceId')}>
                    <SettingsValue numeric>{st().status?.self?.deviceId}</SettingsValue>
                  </SettingsRow>
                </If>
                <If when={Boolean(st().status?.self?.instanceId)}>
                  <SettingsRow separated label={t('settings.swarm.account.instanceId')}>
                    <SettingsValue numeric>{st().status?.self?.instanceId}</SettingsValue>
                  </SettingsRow>
                </If>
                <SettingsActionRow
                  testID="settings-swarm-sign-out"
                  separated
                  tone="destructive"
                  disabled={busy()}
                  label={t('settings.swarm.account.signOut')}
                  onPress={() => { void handleSignOut(); }}
                />
              </SettingsGroup>
            </If>
          </SettingsTarget>

          <SettingsTarget id="swarm.devices" target={props.target} onReveal={reveal}>
            {/* Pending approvals from GET /api/yuri/swarm/account/pending */}
            <If when={st().pendingRequests.length > 0}>
              <SettingsGroup label={t('settings.swarm.pending.section')}>
                <Each of={st().pendingRequests} key={req => req.requestId}>
                  {(req, idx) => (
                    <SettingsRow
                      testID={`settings-swarm-pending-${req().requestId}`}
                      separated={idx() > 0}
                      layout={compact() ? 'inline' : 'stacked'}
                      label={req().displayName || req().deviceIdentity}
                      description={[req().deviceIdentity, req().requestId].filter(Boolean).join(' · ')}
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

            {/* Joined devices & target-side service authorization */}
            <If when={st().statusPhase !== 'unavailable' && signedIn()}>
              <SettingsGroup
                label={t('settings.swarm.devices.section')}
                description={`${t('settings.swarm.permissions.fleetAccessHint')} ${t('settings.swarm.permissions.syncScopeHint')} ${t('settings.swarm.permissions.clipboardRequiresDesktop')}`}
              >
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
                    const serviceSummary = () => {
                      const parts: string[] = [];
                      if (device().platform) parts.push(device().platform!);
                      if (device().services.length) parts.push(device().services.join(' · '));
                      else if (!isSelf()) parts.push(t(ACCESS_LABEL_KEY[device().access]));
                      return parts.join(' · ') || undefined;
                    };
                    return (
                      <View testID={`settings-swarm-device-${device().deviceId}`}>
                        <SettingsRow
                          separated={idx() > 0}
                          onLabelPress={() => setUi('expandedDeviceId', expanded() ? null : device().deviceId)}
                          label={device().name}
                          description={serviceSummary()}
                          accessibilityLabel={device().name}
                        >
                          <View class="flex-row items-center gap-2">
                            <If when={isSelf()}>
                              <StatusPill label={t('settings.swarm.devices.thisDevice')} tone="neutral" />
                            </If>
                            <StatusPill
                              label={t(
                                device().approvalState === 'revoked'
                                  ? 'settings.swarm.status.revoked'
                                  : device().online
                                    ? 'settings.swarm.status.online'
                                    : 'settings.swarm.status.offline',
                              )}
                              tone={device().approvalState === 'revoked' ? 'neutral' : device().online ? 'online' : 'neutral'}
                            />
                            <Button
                              testID={`settings-swarm-device-expand-${device().deviceId}`}
                              accessibilityLabel={device().name}
                              onPress={() => setUi('expandedDeviceId', expanded() ? null : device().deviceId)}
                              class="items-center justify-center"
                              style={{ width: 24, height: 24, borderRadius: 6 }}
                            >
                              <Icon name={expanded() ? 'arrow-down-s' : 'arrow-right-s'} size={15} color={p().chevron} />
                            </Button>
                          </View>
                        </SettingsRow>

                        <If when={expanded() && isSelf()}>
                          <SettingsRow separated layout="stacked">
                            <Text style={{ ...settingsType('helper'), color: p().secondaryLabel }}>
                              {t('settings.swarm.devices.selfReadonlyHint')}
                            </Text>
                          </SettingsRow>
                        </If>

                        <If when={expanded() && !isSelf()}>
                          <SettingsSelectRow
                            testID={`settings-swarm-access-${device().deviceId}`}
                            separated
                            label={t('settings.swarm.permissions.fleetAccess')}
                            description={t('settings.swarm.permissions.revision', { revision: device().policyRevision })}
                            value={device().access}
                            items={accessItems()}
                            disabled={busy()}
                            onChange={next => { void handleUpdateAccess(device(), next as AgentHostAccess); }}
                          />

                          <SettingsRow
                            separated
                            layout="stacked"
                            label={t('settings.swarm.permissions.allowedServices')}
                          >
                            <View class="flex-row flex-wrap items-center" style={{ gap: 6 }}>
                              <Each of={SWARM_AUTHORIZABLE_SERVICES} key={svc => svc}>
                                {svc => {
                                  const checked = () => device().allowedServices.includes(svc());
                                  const hasDesktop = () => device().allowedServices.includes('desktop');
                                  const lockedClipboard = () => svc() === 'clipboard' && !checked() && !hasDesktop();
                                  const disabled = () => busy() || lockedClipboard();
                                  const label = () => t(SERVICE_LABEL_KEY[svc()]);
                                  return (
                                    <Button
                                      testID={`settings-swarm-service-${device().deviceId}-${svc()}`}
                                      role="switch"
                                      accessibilityLabel={label()}
                                      accessibilityHint={lockedClipboard() ? t('settings.swarm.permissions.clipboardRequiresDesktop') : undefined}
                                      accessibilityState={{ checked: checked(), disabled: disabled() }}
                                      disabled={disabled()}
                                      onPress={() => { void handleToggleService(device(), svc()); }}
                                      class="flex-row items-center active:opacity-70 disabled:opacity-40"
                                      style={{
                                        minHeight: compact() ? 28 : 34,
                                        paddingHorizontal: 10,
                                        borderRadius: 999,
                                        gap: 5,
                                        borderWidth: 0.5,
                                        borderColor: checked() ? p().accentLine : p().cardBorder,
                                        backgroundColor: checked() ? p().onlineBg : p().inset,
                                      }}
                                    >
                                      <If when={checked()}>
                                        <Icon name="check" size={12} color={p().onlineText} strokeWidth={2.4} />
                                      </If>
                                      <Text
                                        style={{
                                          fontSize: 12,
                                          fontWeight: checked() ? '600' : '400',
                                          color: checked() ? p().onlineText : p().secondaryLabel,
                                          numberOfLines: 1,
                                        }}
                                      >
                                        {label()}
                                      </Text>
                                    </Button>
                                  );
                                }}
                              </Each>
                            </View>
                          </SettingsRow>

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
            </If>
          </SettingsTarget>

          {/* Legacy pairing migration (quiet 1-row entry when unused; full inventory/cutover/retire when expanded) */}
          <If when={signedIn() && st().migrationPhase === 'ready'}>
            <SettingsTarget id="swarm.migration" target={props.target} onReveal={reveal}>
              <SettingsGroup
                label={t('settings.swarm.migration.section')}
                description={
                  migrationExpanded()
                    ? t('settings.swarm.migration.retentionNotice')
                    : undefined
                }
              >
                <SettingsRow
                  testID="settings-swarm-migration-collapsed"
                  label={t('settings.swarm.migration.collapsedLabel')}
                  description={!migrationExpanded() ? t('settings.swarm.migration.collapsedHint') : undefined}
                >
                  <SettingsActionButton
                    testID="settings-swarm-migration-toggle"
                    compact
                    disabled={busy()}
                    label={t(migrationExpanded() ? 'settings.swarm.migration.collapse' : 'settings.swarm.migration.expand')}
                    onPress={() => setUi('migrationExpanded', !migrationExpanded())}
                  />
                </SettingsRow>

                <If when={migrationExpanded()}>
                  {/* Step 1: Inventory, Enrollment, Baseline, and Idempotent Import */}
                  <SettingsRow separated layout="stacked">
                    <View class="flex-row flex-wrap items-center gap-2">
                      <SettingsActionButton
                        testID="settings-swarm-migration-inventory"
                        compact
                        desktopPrimary
                        disabled={busy()}
                        spinning={st().busyAction === 'migration:inventory'}
                        active={pageActive()}
                        label={t('settings.swarm.migration.inventoryAction')}
                        onPress={() => { void handleMigrationInventory(false); }}
                      />
                      <If when={(st().migration?.inventory?.failedSources.length ?? 0) > 0}>
                        <SettingsActionButton
                          testID="settings-swarm-migration-inventory-retry"
                          compact
                          disabled={busy()}
                          label={t('settings.swarm.migration.inventoryRetryFailed')}
                          onPress={() => { void handleMigrationInventory(true); }}
                        />
                      </If>
                      <SettingsActionButton
                        testID="settings-swarm-migration-enroll"
                        compact
                        disabled={busy()}
                        spinning={st().busyAction === 'migration:enroll'}
                        active={pageActive()}
                        label={t('settings.swarm.migration.enrollAction')}
                        onPress={() => { void handleMigrationEnroll(); }}
                      />
                      <SettingsActionButton
                        testID="settings-swarm-migration-baseline"
                        compact
                        disabled={busy()}
                        spinning={st().busyAction === 'migration:baseline'}
                        active={pageActive()}
                        label={t('settings.swarm.migration.baselineAction')}
                        onPress={() => { void handleMigrationBaseline(); }}
                      />
                    </View>
                  </SettingsRow>

                  <If when={st().migration?.inventory !== null}>
                    <SettingsRow
                      testID="settings-swarm-migration-inventory-summary"
                      separated
                      label={t('settings.swarm.migration.inventorySummary', {
                        pairings: st().migration!.inventory!.countsByScope.pairings,
                        sshHosts: st().migration!.inventory!.countsByScope.sshHosts,
                        projects: st().migration!.inventory!.countsByScope.projects,
                        sessions: st().migration!.inventory!.countsByScope.sessions,
                      })}
                      description={
                        st().migration!.inventory!.failedSources.length > 0
                          ? t('settings.swarm.migration.inventoryPartial', {
                              scopes: st().migration!.inventory!.failedSources.map(f => `${f.scope}: ${f.reason}`).join(', '),
                            })
                          : undefined
                      }
                    >
                      <StatusPill
                        label={
                          st().migration!.inventory!.complete
                            ? t('settings.swarm.sync.scope.synced')
                            : t('settings.swarm.sync.scope.error')
                        }
                        tone={st().migration!.inventory!.complete ? 'online' : 'warn'}
                      />
                    </SettingsRow>
                  </If>

                  <If when={st().lastMigrationEnroll !== null}>
                    <SettingsRow
                      testID="settings-swarm-migration-enroll-summary"
                      separated
                      label={t('settings.swarm.migration.enrollSummary', {
                        verified: st().lastMigrationEnroll!.verifiedCount,
                        frozen: st().lastMigrationEnroll!.frozenCount,
                      })}
                    >
                      <StatusPill
                        label={
                          st().lastMigrationEnroll!.frozenCount === 0 && st().lastMigrationEnroll!.rejectedCount === 0
                            ? t('settings.swarm.sync.scope.synced')
                            : t('settings.swarm.sync.scope.error')
                        }
                        tone={
                          st().lastMigrationEnroll!.frozenCount === 0 && st().lastMigrationEnroll!.rejectedCount === 0
                            ? 'online'
                            : 'warn'
                        }
                      />
                    </SettingsRow>
                  </If>

                  <If when={st().lastMigrationBaseline !== null}>
                    <SettingsRow
                      testID="settings-swarm-migration-baseline-summary"
                      separated
                      label={t('settings.swarm.migration.baselineSummary', {
                        items: st().lastMigrationBaseline!.itemsVerified,
                        pages: st().lastMigrationBaseline!.pagesVerified,
                      })}
                      description={
                        !st().lastMigrationBaseline!.complete
                          ? t('settings.swarm.migration.baselineIncomplete', {
                              missing: st().lastMigrationBaseline!.missingPagesCount,
                            })
                          : undefined
                      }
                    >
                      <StatusPill
                        label={
                          st().lastMigrationBaseline!.complete
                            ? t('settings.swarm.sync.scope.synced')
                            : t('settings.swarm.sync.scope.error')
                        }
                        tone={st().lastMigrationBaseline!.complete ? 'online' : 'warn'}
                      />
                    </SettingsRow>
                  </If>

                  <SettingsRow separated layout="stacked">
                    <View class="flex-row flex-wrap items-center gap-2">
                      <SettingsActionButton
                        testID="settings-swarm-migration-import-preview"
                        compact
                        disabled={busy()}
                        spinning={st().busyAction === 'migration:import:preview'}
                        active={pageActive()}
                        label={t('settings.swarm.migration.importPreviewAction')}
                        onPress={() => { void handleMigrationImportPreview(); }}
                      />
                      <SettingsActionButton
                        testID="settings-swarm-migration-import-config"
                        compact
                        disabled={busy()}
                        spinning={st().busyAction === 'migration:import:config'}
                        active={pageActive()}
                        label={t('settings.swarm.migration.importConfigAction')}
                        onPress={() => { void handleMigrationImport('config'); }}
                      />
                      <SettingsActionButton
                        testID="settings-swarm-migration-import-knowledge"
                        compact
                        disabled={busy()}
                        spinning={st().busyAction === 'migration:import:knowledge'}
                        active={pageActive()}
                        label={t('settings.swarm.migration.importKnowledgeAction')}
                        onPress={() => { void handleMigrationImport('knowledge'); }}
                      />
                      <SettingsActionButton
                        testID="settings-swarm-migration-import-usage"
                        compact
                        disabled={busy()}
                        spinning={st().busyAction === 'migration:import:usage'}
                        active={pageActive()}
                        label={t('settings.swarm.migration.importUsageAction')}
                        onPress={() => { void handleMigrationImport('usage'); }}
                      />
                    </View>
                  </SettingsRow>

                  {/* Step 2: Preflight & Per-service Cutover / Rollback */}
                  <SettingsRow
                    separated
                    label={t('settings.swarm.migration.cutoverSection')}
                    description={
                      st().migrationPreflight && !st().migrationPreflight!.ready
                        ? st().migrationPreflight!.blockers.map(b => `${b.code}: ${b.message}`).join(' · ')
                        : undefined
                    }
                  >
                    <View class="flex-row items-center gap-2">
                      <If when={st().migrationPreflight !== null}>
                        <StatusPill
                          label={
                            st().migrationPreflight!.ready
                              ? t('settings.swarm.migration.preflightReady')
                              : t('settings.swarm.migration.preflightBlocked', {
                                  count: st().migrationPreflight!.blockers.length,
                                })
                          }
                          tone={st().migrationPreflight!.ready ? 'online' : 'warn'}
                        />
                      </If>
                      <SettingsActionButton
                        testID="settings-swarm-migration-preflight"
                        compact
                        disabled={busy()}
                        spinning={st().busyAction === 'migration:preflight'}
                        active={pageActive()}
                        label={t('settings.swarm.migration.preflightAction')}
                        onPress={() => { void handleMigrationPreflight(); }}
                      />
                    </View>
                  </SettingsRow>

                  <Each of={SWARM_CUTOVER_SERVICES} key={svc => svc}>
                    {svc => {
                      const cutover = () => cutoverStateByService(svc());
                      const readPath = () => cutover()?.readPath ?? 'legacy';
                      const writePath = () => cutover()?.writePath ?? 'legacy';
                      const gen = () => cutover()?.confirmedGeneration ?? 0;
                      const pathLabel = (path: 'legacy' | 'frozen' | 'swarm') =>
                        t(
                          path === 'swarm'
                            ? 'settings.swarm.migration.pathSwarm'
                            : path === 'frozen'
                              ? 'settings.swarm.migration.pathFrozen'
                              : 'settings.swarm.migration.pathLegacy',
                        );
                      const canRollback = () => readPath() === 'swarm' || writePath() !== 'legacy';
                      const statusDesc = () => {
                        const base = `${pathLabel(readPath())} / ${pathLabel(writePath())} · #${gen()}`;
                        return cutover()?.lastError ? `${base} · ${cutover()!.lastError}` : base;
                      };
                      return (
                        <SettingsRow
                          testID={`settings-swarm-migration-svc-${svc()}`}
                          separated
                          layout={compact() ? 'inline' : 'stacked'}
                          label={t(MIGRATION_SERVICE_LABEL_KEY[svc()])}
                          description={statusDesc()}
                        >
                          <View class="flex-row flex-wrap items-center gap-2">
                            <StatusPill
                              label={pathLabel(writePath())}
                              tone={
                                writePath() === 'swarm'
                                  ? 'online'
                                  : writePath() === 'frozen'
                                    ? 'warn'
                                    : 'neutral'
                              }
                            />
                            <If when={writePath() !== 'swarm'}>
                              <SettingsActionButton
                                testID={`settings-swarm-migration-cutover-${svc()}`}
                                compact
                                disabled={busy()}
                                spinning={st().busyAction === `migration:cutover:${svc()}`}
                                active={pageActive()}
                                label={t(
                                  writePath() === 'frozen'
                                    ? 'settings.swarm.migration.cutoverResume'
                                    : 'settings.swarm.migration.cutoverAction',
                                )}
                                onPress={() => { void handleMigrationCutover(svc(), cutover()); }}
                              />
                            </If>
                            <If when={canRollback()}>
                              <SettingsActionButton
                                testID={`settings-swarm-migration-rollback-${svc()}`}
                                compact
                                disabled={busy()}
                                spinning={st().busyAction === `migration:rollback:${svc()}`}
                                active={pageActive()}
                                label={t('settings.swarm.migration.rollbackAction')}
                                onPress={() => { void handleMigrationRollback(svc(), cutover()); }}
                              />
                            </If>
                          </View>
                        </SettingsRow>
                      );
                    }}
                  </Each>

                  {/* Step 3: Explicit Two-Step Confirmation to Retire Legacy Pairing */}
                  <SettingsRow
                    separated
                    layout="stacked"
                    label={t('settings.swarm.migration.retireSection')}
                    description={
                      st().lastMigrationRetire?.ok
                        ? t('settings.swarm.migration.retireSummary', {
                            pairings: st().lastMigrationRetire!.cancelledPairingIds.length,
                            clients: st().lastMigrationRetire!.revokedClientIds.length,
                          })
                        : undefined
                    }
                  >
                    <View class="gap-2">
                      <Button
                        testID="settings-swarm-migration-retire-ack"
                        role="checkbox"
                        accessibilityLabel={t('settings.swarm.migration.retireAcknowledge')}
                        accessibilityState={{ checked: ui.retireAcknowledged(), disabled: busy() }}
                        disabled={busy()}
                        onPress={() => setUi('retireAcknowledged', !ui.retireAcknowledged())}
                        class="flex-row items-start active:opacity-70"
                        style={{ gap: 8 }}
                      >
                        <View
                          accessible={false}
                          class="shrink-0 items-center justify-center"
                          style={{
                            width: 18,
                            height: 18,
                            borderRadius: 5,
                            marginTop: 1,
                            borderWidth: 1,
                            borderColor: ui.retireAcknowledged() ? p().accentLine : p().cardBorder,
                            backgroundColor: ui.retireAcknowledged() ? p().onlineBg : p().inset,
                          }}
                        >
                          <If when={ui.retireAcknowledged()}>
                            <Icon name="check" size={12} color={p().onlineText} strokeWidth={2.4} />
                          </If>
                        </View>
                        <Text style={{ ...settingsType('helper'), color: p().secondaryLabel, flex: 1 }}>
                          {t('settings.swarm.migration.retireAcknowledge')}
                        </Text>
                      </Button>
                      <View class="flex-row items-center justify-end">
                        <SettingsActionButton
                          testID="settings-swarm-migration-retire-submit"
                          compact
                          destructive
                          disabled={busy() || !ui.retireAcknowledged()}
                          spinning={st().busyAction === 'migration:retire'}
                          active={pageActive()}
                          label={t('settings.swarm.migration.retireAction')}
                          onPress={() => { void handleMigrationRetire(); }}
                        />
                      </View>
                    </View>
                  </SettingsRow>
                </If>
              </SettingsGroup>
            </SettingsTarget>
          </If>
        </If>

        {/* TAB 2: PUBLISHED SERVICES & TRAFFIC */}
        <If when={ui.tab() === 'services'}>
          <SettingsTarget id="swarm.services" target={props.target} onReveal={reveal}>
            <SettingsGroup label={t('settings.swarm.services.section')}>
              <If when={st().servicesPhase === 'unavailable'}>
                <SettingsRow label={t('settings.swarm.status.unavailable')}>
                  <StatusPill label={t('settings.swarm.status.unavailable')} tone="neutral" />
                </SettingsRow>
              </If>
              <If when={st().servicesPhase !== 'unavailable' && st().services.length === 0}>
                <SettingsRow layout="stacked">
                  <Text style={{ ...settingsType('helper'), color: p().secondaryLabel }}>
                    {t('settings.swarm.services.empty')}
                  </Text>
                </SettingsRow>
              </If>
              <Each of={st().services} key={s => `${s.service}:${s.instanceId}`}>
                {(offer, idx) => (
                  <SettingsRow
                    testID={`settings-swarm-offer-${offer().service}-${offer().deviceId}`}
                    separated={idx() > 0}
                    label={offer().service}
                    description={[
                      offer().deviceName || offer().deviceId,
                      t(TRANSPORT_LABEL_KEY[offer().transport]),
                      offer().latencyMs !== undefined ? `${Math.round(offer().latencyMs!)} ms` : undefined,
                      offer().revision || undefined,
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
            </SettingsGroup>

            <SettingsGroup label={t('settings.swarm.traffic.section')}>
              <If when={st().trafficPhase === 'unavailable'}>
                <SettingsRow label={t('settings.swarm.status.unavailable')}>
                  <StatusPill label={t('settings.swarm.status.unavailable')} tone="neutral" />
                </SettingsRow>
              </If>

              <If when={Boolean(st().traffic?.summary)}>
                <SettingsRow layout="stacked">
                  <View class="flex-row flex-wrap items-center" style={{ gap: 14 }}>
                    <If when={st().traffic?.summary?.activeStreams !== undefined}>
                      <Text style={{ ...settingsType('helper'), color: p().secondaryLabel, fontVariant: ['tabular-nums'] }}>
                        {`${t('settings.swarm.traffic.activeStreams')}: ${st().traffic!.summary!.activeStreams}`}
                      </Text>
                    </If>
                    <If when={st().traffic?.summary?.bytesSent !== undefined}>
                      <Text style={{ ...settingsType('helper'), color: p().secondaryLabel, fontVariant: ['tabular-nums'] }}>
                        {`${t('settings.swarm.traffic.sent')}: ${formatSwarmBytes(st().traffic!.summary!.bytesSent)}`}
                      </Text>
                    </If>
                    <If when={st().traffic?.summary?.bytesReceived !== undefined}>
                      <Text style={{ ...settingsType('helper'), color: p().secondaryLabel, fontVariant: ['tabular-nums'] }}>
                        {`${t('settings.swarm.traffic.received')}: ${formatSwarmBytes(st().traffic!.summary!.bytesReceived)}`}
                      </Text>
                    </If>
                    <If when={st().traffic?.summary?.retransmits !== undefined}>
                      <Text style={{ ...settingsType('helper'), color: p().secondaryLabel, fontVariant: ['tabular-nums'] }}>
                        {`${t('settings.swarm.traffic.retransmits')}: ${st().traffic!.summary!.retransmits}`}
                      </Text>
                    </If>
                  </View>
                </SettingsRow>
              </If>

              <If when={st().trafficPhase !== 'unavailable' && (st().traffic?.entries.length ?? 0) === 0}>
                <SettingsRow separated={Boolean(st().traffic?.summary)} layout="stacked">
                  <Text style={{ ...settingsType('helper'), color: p().secondaryLabel }}>
                    {t('settings.swarm.traffic.empty')}
                  </Text>
                </SettingsRow>
              </If>

              <Each of={st().traffic?.entries ?? []} key={e => e.callId}>
                {(entry, idx) => {
                  const expanded = () => ui.expandedCallId() === entry().callId;
                  const routeLine = () => {
                    const hop = [entry().sourceDevice, entry().targetDevice].filter(Boolean).join(' → ');
                    const via = t(TRANSPORT_LABEL_KEY[entry().transport]);
                    return [hop, via, entry().reason].filter(Boolean).join(' · ');
                  };
                  return (
                    <View>
                      <SettingsRow
                        layout="flush"
                        separated={idx() > 0 || Boolean(st().traffic?.summary)}
                      >
                        <Button
                          testID={`settings-swarm-traffic-row-${entry().callId}`}
                          accessibilityLabel={entry().operation}
                          accessibilityHint={routeLine()}
                          accessibilityState={{ expanded: expanded() }}
                          onPress={() => setUi('expandedCallId', expanded() ? null : entry().callId)}
                          class="flex-row items-center min-w-0 active:bg-accent"
                          style={{ paddingHorizontal: 15, paddingVertical: 11, gap: 10 }}
                          hoverStyle={{ backgroundColor: p().rowHover }}
                        >
                          <View class="flex-1 min-w-0" style={{ gap: 2 }}>
                            <Text style={{ ...settingsType('label'), color: p().label, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                              {entry().operation}
                            </Text>
                            <Text style={{ ...settingsType('helper'), color: p().secondaryLabel, numberOfLines: 2 }}>
                              {routeLine()}
                            </Text>
                          </View>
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
                          <Icon name={expanded() ? 'arrow-down-s' : 'arrow-right-s'} size={15} color={p().chevron} />
                        </Button>
                      </SettingsRow>
                      <If when={expanded()}>
                        <SettingsRow separated layout="stacked" testID={`settings-swarm-traffic-detail-${entry().callId}`}>
                          <View class="flex-row flex-wrap items-center" style={{ gap: 12 }}>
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
                            <Each of={Object.entries(entry().detail ?? {})} key={kv => kv[0]}>
                              {kv => (
                                <Text style={{ ...settingsType('helper'), color: p().secondaryLabel }}>
                                  {`${kv()[0]}: ${String(kv()[1])}`}
                                </Text>
                              )}
                            </Each>
                          </View>
                        </SettingsRow>
                      </If>
                    </View>
                  );
                }}
              </Each>
            </SettingsGroup>
          </SettingsTarget>
        </If>

        {/* TAB 3: FOLIO SYNC & HOSTING POLICY */}
        <If when={ui.tab() === 'sync'}>
          <SettingsTarget id="swarm.sync" target={props.target} onReveal={reveal}>
            {/* Unavailable when neither sync/status nor workspaceReady is active */}
            <If when={st().syncPhase === 'unavailable' && !workspaceReady()}>
              <SettingsGroup label={t('settings.swarm.sync.section')}>
                <SettingsRow label={t('settings.swarm.status.unavailable')}>
                  <StatusPill label={t('settings.swarm.status.unavailable')} tone="neutral" />
                </SettingsRow>
              </SettingsGroup>
            </If>

            {/* Real mounted POST /api/yuri/swarm/sync/trigger when sync/status is not mounted yet */}
            <If when={st().syncPhase === 'unavailable' && workspaceReady()}>
              <SettingsGroup
                label={t('settings.swarm.sync.section')}
                description={t('settings.swarm.sync.policyUnavailableHint')}
              >
                <If when={st().lastSyncTrigger !== null}>
                  <SettingsRow
                    testID="settings-swarm-sync-trigger-summary"
                    label={t(
                      st().lastSyncTrigger!.state === 'synced'
                        ? 'settings.swarm.sync.state.idle'
                        : st().lastSyncTrigger!.state === 'offline'
                          ? 'settings.swarm.sync.state.offline'
                          : 'settings.swarm.sync.state.syncing',
                    )}
                    description={t('settings.swarm.sync.triggerSummary', {
                      succeeded: st().lastSyncTrigger!.peersSucceeded,
                      attempted: st().lastSyncTrigger!.peersAttempted,
                      pushed: st().lastSyncTrigger!.pushedOps,
                      pulled: st().lastSyncTrigger!.pulledOps,
                    })}
                  >
                    <StatusPill
                      label={st().lastSyncTrigger!.state}
                      tone={st().lastSyncTrigger!.state === 'synced' ? 'online' : 'neutral'}
                    />
                  </SettingsRow>
                </If>
                <SettingsRow separated={st().lastSyncTrigger !== null} layout="stacked">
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

            {/* Full Folio sync status & policies when /sync/status is mounted */}
            <If when={st().syncPhase !== 'unavailable' && st().sync !== null}>
              <SettingsGroup label={t('settings.swarm.sync.section')}>
                <SettingsRow
                  label={t(`settings.swarm.sync.state.${st().sync!.state === 'unavailable' ? 'offline' : st().sync!.state}` as I18nKey)}
                  description={st().sync!.lastSyncedAt ? formatRelativeShort(st().sync!.lastSyncedAt!) : undefined}
                >
                  <StatusPill
                    label={t(`settings.swarm.sync.state.${st().sync!.state === 'unavailable' ? 'offline' : st().sync!.state}` as I18nKey)}
                    tone={st().sync!.state === 'idle' ? 'online' : st().sync!.state === 'syncing' ? 'warn' : 'neutral'}
                  />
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
                  description={t('settings.swarm.sync.hostedDescription')}
                  checked={st().sync!.hosted.enabled}
                  disabled={busy()}
                  onChange={next => { void handleHostedToggle(next); }}
                />
                <SettingsToggleRow
                  testID="settings-swarm-sync-relay-transit"
                  separated
                  label={t('settings.swarm.sync.relayTransit')}
                  description={t('settings.swarm.sync.relayTransitDescription')}
                  checked={st().sync!.allowRelayTransit}
                  disabled={busy()}
                  onChange={next => { void handleRelayTransitToggle(next); }}
                />
              </SettingsGroup>

              <SettingsGroup label={t('settings.swarm.sync.scopesSection')}>
                <If when={st().sync!.scopes.length === 0}>
                  <SettingsRow layout="stacked">
                    <Text style={{ ...settingsType('helper'), color: p().secondaryLabel }}>
                      {t('settings.swarm.sync.scopesEmpty')}
                    </Text>
                  </SettingsRow>
                </If>
                <Each of={st().sync!.scopes} key={sc => sc.scope}>
                  {(scope, idx) => {
                    const meta = () => {
                      const parts: string[] = [];
                      if (scope().appliedEntries !== undefined && scope().totalEntries !== undefined) {
                        parts.push(`${scope().appliedEntries}/${scope().totalEntries}`);
                      }
                      if (scope().remainingBytes !== undefined && scope().remainingBytes! > 0) {
                        parts.push(t('settings.swarm.sync.remainingBytes', { size: formatSwarmBytes(scope().remainingBytes) }));
                      }
                      if (scope().reason) parts.push(scope().reason!);
                      return parts.join(' · ') || undefined;
                    };
                    return (
                      <SettingsRow
                        testID={`settings-swarm-scope-${scope().scope}`}
                        separated={idx() > 0}
                        label={scope().label || scope().scope}
                        description={meta()}
                      >
                        <StatusPill
                          label={t(SCOPE_STATE_LABEL_KEY[scope().state])}
                          tone={
                            scope().state === 'synced'
                              ? 'online'
                              : scope().state === 'syncing' || scope().state === 'stale'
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
          </SettingsTarget>
        </If>

        {/* TAB 4: SHARED yuri.jsonc CONFIG & ONE-WAY OPENCODE IMPORT (YQ-api.md) */}
        <If when={ui.tab() === 'config'}>
          <SettingsTarget id="swarm.config" target={props.target} onReveal={reveal}>
            <If when={st().configPhase === 'unavailable'}>
              <SettingsGroup label={t('settings.swarm.config.section')}>
                <SettingsRow label={t('settings.swarm.status.unavailable')}>
                  <StatusPill label={t('settings.swarm.status.unavailable')} tone="neutral" />
                </SettingsRow>
              </SettingsGroup>
            </If>

            <If when={st().configPhase !== 'unavailable' && st().config !== null}>
              <SettingsGroup
                label={t('settings.swarm.config.section')}
                description={st().config!.lastError || st().config!.reason || undefined}
              >
                <SettingsRow label={t('settings.swarm.config.status')}>
                  <StatusPill
                    label={t(CONFIG_STATE_LABEL_KEY[st().config!.state])}
                    tone={st().config!.state === 'synced' ? 'online' : 'warn'}
                  />
                </SettingsRow>
                <If when={Boolean(st().config!.appliedRevision || st().config!.desiredRevision)}>
                  <SettingsRow testID="settings-swarm-config-revision" separated label={t('settings.swarm.config.revision')}>
                    <SettingsValue numeric>
                      {st().config!.appliedRevision && st().config!.desiredRevision && st().config!.appliedRevision !== st().config!.desiredRevision
                        ? `${st().config!.appliedRevision} → ${st().config!.desiredRevision}`
                        : st().config!.appliedRevision || st().config!.desiredRevision}
                    </SettingsValue>
                  </SettingsRow>
                </If>
                <If when={st().config!.servingInstances.length > 0}>
                  <SettingsRow separated label={t('settings.swarm.config.servingInstances')}>
                    <SettingsValue numeric>{String(st().config!.servingInstances.length)}</SettingsValue>
                  </SettingsRow>
                </If>
                <If when={st().config!.pendingRebuild}>
                  <SettingsRow separated label={t('settings.swarm.config.pendingRebuild')}>
                    <StatusPill label={t('settings.swarm.config.pendingRebuild')} tone="warn" />
                  </SettingsRow>
                </If>
                <SettingsRow separated layout="stacked">
                  <View class="flex-row flex-wrap items-center gap-2">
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
                <Each of={st().config!.conflicts} key={c => c.key}>
                  {conflict => (
                    <SettingsRow
                      testID={`settings-swarm-conflict-${conflict().key}`}
                      separated
                      layout="stacked"
                      label={`${t('settings.swarm.config.conflicts')}: ${conflict().key}`}
                      description={conflict().reason}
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
              </SettingsGroup>

              <SettingsGroup
                label={t('settings.swarm.config.secretsSection')}
                description={t('settings.swarm.config.secretsDescription')}
              >
                <If when={providerSecrets().length === 0}>
                  <SettingsRow layout="stacked">
                    <Text style={{ ...settingsType('helper'), color: p().secondaryLabel }}>
                      {t('settings.swarm.config.secretsEmpty')}
                    </Text>
                  </SettingsRow>
                </If>
                <Each of={providerSecrets()} key={entry => entry.secretRef}>
                  {(entry, idx) => {
                    const key = () => secretTestKey(entry().secretRef);
                    const draft = () => ui.secretDrafts()[entry().secretRef] ?? '';
                    const showWriteForm = () => !entry().hasLocalValue || ui.editingSecretRef() === entry().secretRef;
                    const summary = () =>
                      [entry().secretRef, entry().baseURL].filter(Boolean).join(' · ') || undefined;
                    return (
                      <View testID={`settings-swarm-secret-${key()}`}>
                        <SettingsRow
                          separated={idx() > 0}
                          label={entry().providerIds.length ? entry().providerIds.join(', ') : entry().secretRef}
                          description={summary()}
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

                        <SettingsRow
                          separated
                          layout="stacked"
                          label={t('settings.swarm.config.secretGrantDevices')}
                          description={
                            !entry().hasLocalValue
                              ? t('settings.swarm.config.secretGrantNeedsLocal')
                              : undefined
                          }
                        >
                          <If when={grantableDevices().length === 0}>
                            <Text style={{ ...settingsType('helper'), color: p().secondaryLabel }}>
                              {t('settings.swarm.config.secretGrantNoDevices')}
                            </Text>
                          </If>
                          <If when={grantableDevices().length > 0}>
                            <View class="flex-row flex-wrap items-center" style={{ gap: 6 }}>
                              <Each of={grantableDevices()} key={d => d.deviceId}>
                                {device => {
                                  const granted = () => entry().authorizedDevices.includes(device().deviceId);
                                  const disabled = () => busy() || !entry().hasLocalValue;
                                  const deviceLabel = () =>
                                    device().platform ? `${device().name} · ${device().platform}` : device().name;
                                  return (
                                    <Button
                                      testID={`settings-swarm-secret-grant-${key()}-${device().deviceId}`}
                                      role="switch"
                                      accessibilityLabel={deviceLabel()}
                                      accessibilityState={{ checked: granted(), disabled: disabled() }}
                                      disabled={disabled()}
                                      onPress={() => { void handleToggleSecretDeviceGrant(entry(), device()); }}
                                      class="flex-row items-center active:opacity-70 disabled:opacity-40"
                                      style={{
                                        minHeight: compact() ? 28 : 34,
                                        paddingHorizontal: 10,
                                        borderRadius: 999,
                                        gap: 5,
                                        borderWidth: 0.5,
                                        borderColor: granted() ? p().accentLine : p().cardBorder,
                                        backgroundColor: granted() ? p().onlineBg : p().inset,
                                      }}
                                    >
                                      <If when={granted()}>
                                        <Icon name="check" size={12} color={p().onlineText} strokeWidth={2.4} />
                                      </If>
                                      <Text
                                        style={{
                                          fontSize: 12,
                                          fontWeight: granted() ? '600' : '400',
                                          color: granted() ? p().onlineText : p().secondaryLabel,
                                          numberOfLines: 1,
                                        }}
                                      >
                                        {deviceLabel()}
                                      </Text>
                                    </Button>
                                  );
                                }}
                              </Each>
                            </View>
                          </If>
                        </SettingsRow>
                      </View>
                    );
                  }}
                </Each>
              </SettingsGroup>

              <SettingsGroup
                label={t('settings.swarm.config.editorSection')}
                description={!configValid() ? t('settings.swarm.config.invalidJson') : t('settings.swarm.config.editorDescription')}
              >
                <SettingsRow label={st().config!.fileName}>
                  <SettingsValue>{configValid() ? 'JSONC' : '!'}</SettingsValue>
                </SettingsRow>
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
              </SettingsGroup>

              <SettingsGroup
                label={t('settings.swarm.config.importSection')}
                description={t('settings.swarm.config.importDescription')}
              >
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
                        item().category,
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
                          style={{ paddingHorizontal: 15, paddingVertical: 11, gap: 10 }}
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
            </If>
          </SettingsTarget>
        </If>
      </Scroll>

      <If when={anyLoading()}>
        <SettingsSheetLoading active={pageActive()} />
      </If>
      <SettingsFeedback state={{ error: ui.error, notice: ui.notice }} testID="settings-swarm-feedback" />
    </View>
  );
}
