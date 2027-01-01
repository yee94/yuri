import { cleanup, computed, effect, lifecycle, platform, Scroll, signal, Text, untracked, View, windowSize, type ScrollRef } from 'nsh';
import { showNativeConfirm } from './confirm-dialog';
import { Icon } from './Icon';
import { t } from './i18n';
import { createInterval, createRuntimeEvent } from './kit';
import { inspectMobileSwarmCatalogRoutes } from './mobile-swarm-client';
import { isMobileSwarmConnected } from './mobile-swarm-home';
import type { ChatTarget, RuntimeEvent } from './model';
import type { DesktopSwarmCatalogController } from './desktop-swarm-controller';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import {
  createStore,
  SettingsActionButton,
  SettingsActionRow,
  SettingsFeedback,
  SettingsGroup,
  SettingsHeaderIconButton,
  SettingsPageActions,
  SettingsRow,
  SettingsSheetLoading,
  SettingsToggleRow,
  settingsCanvasStyle,
  settingsPageContent,
  settingsPageLifetime,
  settingsPalette,
  settingsPullToRefresh,
  settingsType,
  settingsWideSurface,
} from './settings-controls';
import { memoryT } from './settings-memory-i18n';
import { MemoryIntro } from './settings-memory-intro';
import { SettingsMemoryModel } from './settings-memory-model';
import { MemorySetupDialog, MemorySetupFields, memoryDaysLabel, type MemorySetupMode } from './settings-memory-setup';
import type { SettingsRequest } from './settings-protocol';
import { createSettingsTargetNavigation } from './settings-search-core';
import { SettingsTarget } from './settings-target';
import { getNativeSwarmTransport, getSwarmServiceRouter, swarmStatus } from './state';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import {
  backfillBatchActions,
  backfillsPath,
  commandMemoryBackfill,
  estimateMemoryBackfillCount,
  formatRunTime,
  hasRunningBackfills,
  hasUnfinishedBackfills,
  parseMemoryBackfills,
  parseMemoryPolicy,
  policyPath,
  type MemoryBackfillAction,
  type MemoryBackfillBatch,
  type MemoryBackfillDays,
  type MemoryBackfillState,
  type MemoryPolicy,
} from './usage-memory-core';
import { MemoryRunConsole } from './usage-memory-console';
import { createDesktopMemorySourceBridge, createMobileMemorySourceBridge, mobileMemoryAccountKey } from './usage-memory-host';
import { memoryPolicyVersion, mobileMemoryRequest, notifyMemoryPolicyChanged } from './usage-memory-runtime';

const BACKFILL_EVENT_TYPES = ['yuri:tasks-changed', 'yuri:host-event', 'reconnected', 'yuri:event-stream-ready'] as const;
const BACKFILL_FALLBACK_POLL_MS = 4000;
const BACKFILL_MIN_INTERVAL_GAP_MS = 2500;

function matchesBackfillTaskEvent(event: RuntimeEvent): boolean {
  if (event.type === 'yuri:tasks-changed' || event.type === 'reconnected' || event.type === 'yuri:event-stream-ready') {
    return true;
  }
  if (event.type === 'yuri:host-event') {
    const payload = event.body && typeof event.body === 'object' ? (event.body as Record<string, unknown>).payload : null;
    const innerType = payload && typeof payload === 'object' ? (payload as Record<string, unknown>).type : null;
    return innerType === 'yuri:tasks-changed';
  }
  return false;
}

function backfillStateColor(state: MemoryBackfillState): string {
  const p = settingsPalette();
  if (state === 'running' || state === 'waiting') return p.accent;
  if (state === 'completed') return p.onlineText;
  if (state === 'paused') return p.offlineText;
  if (state === 'failed') return p.badgeDot;
  return p.secondaryLabel;
}

function backfillProgressText(batch: MemoryBackfillBatch): string {
  if (batch.total !== undefined) {
    return memoryT('backfill.progress.known', { completed: batch.completed, total: batch.total });
  }
  return memoryT('backfill.progress.unknown', { completed: batch.completed });
}

export function SettingsMemory(
  props: SettingsCallbacks &
    SettingsRoute & {
      active?: boolean;
      swarmCatalog?: DesktopSwarmCatalogController;
      onOpenSession?: (target: ChatTarget) => void;
    },
) {
  const isDesktop = () => platform?.desktop === true || Boolean(props.swarmCatalog);
  const state = settingsPageLifetime();
  const pageActive = () => props.active !== false && lifecycle() === 'active';
  const mobileAccount = computed(() => (isDesktop() ? null : mobileMemoryAccountKey()));
  const needsSignIn = computed(() => (isDesktop() ? props.swarmCatalog?.authenticated() === false : !mobileAccount()));

  const [s, setS] = createStore({
    loading: false,
    saving: false,
    policy: null as MemoryPolicy | null,
    backfills: [] as MemoryBackfillBatch[],
    backfillBusyId: '',
    setupModal: null as Exclude<MemorySetupMode, 'initial'> | null,
  });
  const consoleRefreshTick = signal(0);

  let scroll: ScrollRef | undefined;
  const navigation = createSettingsTargetNavigation(
    () => scroll,
    state.current,
    () => {
      const op = state.operation();
      return () => Boolean(op?.current());
    },
    () => androidNavigationHeaderTopInset(),
  );

  let activeSend: SettingsRequest | null = null;
  let activeValid: () => boolean = () => false;
  const sendReady = signal(false);
  const sendToken = signal(0);
  let loadEpoch = 0;
  let backfillEpoch = 0;
  let backfillInFlight = false;
  let backfillQueued = false;
  let lastBackfillFetchAt = 0;
  let lastPolicyVersion = untracked(() => memoryPolicyVersion());

  async function loadBackfills(
    send: SettingsRequest,
    valid: () => boolean,
    options: { force?: boolean } = {},
  ) {
    if (!valid()) return;
    if (backfillInFlight) {
      backfillQueued = true;
      return;
    }
    if (!options.force && Date.now() - lastBackfillFetchAt < BACKFILL_MIN_INTERVAL_GAP_MS) {
      return;
    }
    const id = ++backfillEpoch;
    backfillInFlight = true;
    try {
      const parsed = parseMemoryBackfills(await send(backfillsPath));
      if (!valid() || id !== backfillEpoch) return;
      lastBackfillFetchAt = Date.now();
      if (parsed) {
        const wasRunning = hasRunningBackfills(untracked(s.backfills));
        setS('backfills', parsed);
        if (wasRunning && !hasRunningBackfills(parsed)) {
          consoleRefreshTick.set(consoleRefreshTick() + 1);
        }
      }
    } catch {
      // Backfill listing is optional when older hosts have not exposed the endpoint yet.
    } finally {
      if (id === backfillEpoch) {
        backfillInFlight = false;
        if (backfillQueued) {
          backfillQueued = false;
          if (valid() && untracked(pageActive)) {
            void loadBackfills(send, valid, { force: true });
          }
        }
      }
    }
  }

  async function loadPolicy(send: SettingsRequest, valid: () => boolean) {
    const id = ++loadEpoch;
    setS('loading', true);
    state.error.set('');
    try {
      const parsed = parseMemoryPolicy(await send(policyPath));
      if (!valid() || id !== loadEpoch) return;
      if (!parsed) throw new Error('invalid_policy');
      setS('policy', parsed);
      state.ready.set(true);
      if (parsed.configured) {
        void loadBackfills(send, valid, { force: true });
      } else {
        setS('backfills', []);
      }
    } catch {
      if (valid() && id === loadEpoch) {
        state.error.set(t('common.unavailable'));
      }
    } finally {
      if (valid() && id === loadEpoch) {
        setS('loading', false);
      }
    }
  }

  effect(() => {
    const op = state.operation();
    const account = mobileAccount();
    const desktopAccount = props.swarmCatalog?.accountScopeKey();
    setS({ loading: false, saving: false, policy: null, backfills: [], backfillBusyId: '', setupModal: null });
    state.ready.set(false);
    state.error.set('');
    activeSend = null;
    activeValid = () => false;
    sendReady.set(false);
    backfillInFlight = false;
    backfillQueued = false;
    lastBackfillFetchAt = 0;

    if (!op || needsSignIn()) return;
    const send = account ? mobileMemoryRequest(account) : op.request;
    let alive = true;
    cleanup(() => {
      alive = false;
      loadEpoch++;
      backfillEpoch++;
      backfillInFlight = false;
      backfillQueued = false;
    });
    const valid = () =>
      alive && op.current() && account === mobileAccount() && desktopAccount === props.swarmCatalog?.accountScopeKey();
    activeSend = send;
    activeValid = valid;
    sendToken.set(untracked(sendToken) + 1);
    sendReady.set(true);
    untracked(() => {
      void loadPolicy(send, valid);
    });
  });

  const canObserveBackfillEvents = computed(
    () =>
      pageActive() &&
      sendReady() &&
      !needsSignIn() &&
      s.policy()?.configured === true &&
      (s.policy()?.enabled === true || hasUnfinishedBackfills(s.backfills())),
  );

  const shouldWatchRunningBackfills = computed(
    () =>
      pageActive() &&
      sendReady() &&
      !needsSignIn() &&
      s.policy()?.configured === true &&
      hasRunningBackfills(s.backfills()),
  );

  // Desktop: reuse shared runtime event stream (`yuri:tasks-changed` / reconnect) for live backfill updates.
  createRuntimeEvent(
    {
      events: BACKFILL_EVENT_TYPES,
      match: matchesBackfillTaskEvent,
      debounceMs: 250,
      active: () => isDesktop() && canObserveBackfillEvents(),
    },
    () => {
      if (activeSend && activeValid()) {
        void loadBackfills(activeSend, activeValid, { force: true });
      }
    },
  );

  // Mobile: reuse the authorized Tandem catalog `/watch` event stream while active backfills are running.
  effect(() => {
    if (isDesktop() || !shouldWatchRunningBackfills()) return;
    const native = getNativeSwarmTransport();
    const status = swarmStatus();
    if (!native?.transport || !isMobileSwarmConnected(status)) return;
    const chosen = inspectMobileSwarmCatalogRoutes({
      status,
      router: getSwarmServiceRouter(),
      transport: native.transport,
      startWatch: native.startWatch,
    }).readyRoutes[0];
    if (!chosen) return;
    let streamAlive = true;
    const handle = native.transport.openStream(
      chosen,
      { service: 'catalog', method: 'GET', path: '/watch?scope=tasks' },
      {
        onReady() {
          if (!streamAlive) handle.close();
        },
        onEvent(frame) {
          if (!streamAlive) return;
          const type = frame.type?.trim() ?? '';
          const innerType =
            frame.data && typeof frame.data === 'object' && typeof (frame.data as Record<string, unknown>).type === 'string'
              ? String((frame.data as Record<string, unknown>).type).trim()
              : '';
          if (type === 'yuri:tasks-changed' || innerType === 'yuri:tasks-changed' || type === 'resync_required') {
            if (activeSend && activeValid()) {
              void loadBackfills(activeSend, activeValid, { force: true });
            }
          }
        },
        onClosed() {
          streamAlive = false;
        },
      },
    );
    cleanup(() => {
      streamAlive = false;
      handle.close();
    });
  });

  // Low-frequency fallback refresh ONLY while running/waiting backfills exist on an active page.
  createInterval(
    () => {
      if (activeSend && activeValid()) {
        void loadBackfills(activeSend, activeValid);
      }
    },
    BACKFILL_FALLBACK_POLL_MS,
    { active: shouldWatchRunningBackfills },
  );

  // Re-sync backfill progress once when returning to foreground if unfinished batches exist.
  let wasPageActive = untracked(pageActive);
  effect(() => {
    const active = pageActive();
    if (active && !wasPageActive) {
      untracked(() => {
        if (sendReady() && !needsSignIn() && s.policy()?.configured && hasUnfinishedBackfills(s.backfills()) && activeSend && activeValid()) {
          void loadBackfills(activeSend, activeValid, { force: true });
        }
      });
    }
    wasPageActive = active;
  });

  effect(() => {
    const ver = memoryPolicyVersion();
    if (ver !== lastPolicyVersion) {
      lastPolicyVersion = ver;
      if (untracked(() => pageActive() && sendReady() && !needsSignIn())) {
        void refreshAll();
      }
    }
  });

  async function refreshAll() {
    if (s.saving() || s.loading()) return;
    const op = state.operation();
    const account = mobileAccount();
    if (!op?.current() || (!isDesktop() && !account) || !activeSend) return;
    const send = activeSend;
    const valid = () => op.current() && account === mobileAccount() && activeSend === send;
    await loadPolicy(send, valid);
    if (valid() && s.policy()?.configured) {
      consoleRefreshTick.set(consoleRefreshTick() + 1);
    }
  }

  async function disablePolicy() {
    const op = state.operation();
    const account = mobileAccount();
    if (s.saving() || s.loading() || !op?.current() || needsSignIn() || !activeSend) return;
    const send = activeSend;
    const valid = () => op.current() && account === mobileAccount() && activeSend === send;
    setS('saving', true);
    state.error.set('');
    try {
      const parsed = parseMemoryPolicy(await send(policyPath, 'POST', { enabled: false }));
      if (!valid()) return;
      if (!parsed || parsed.enabled !== false) throw new Error('policy_not_applied');
      setS('policy', { enabled: false, configured: true });
      state.ready.set(true);
      state.notice.set(t('filesView.editor.saved'));
      lastPolicyVersion = memoryPolicyVersion() + 1;
      notifyMemoryPolicyChanged();
      void loadBackfills(send, valid, { force: true });
    } catch {
      if (valid()) state.error.set(t('insights.memory.stale'));
    } finally {
      if (valid()) setS('saving', false);
    }
  }

  function handleInitialized(policy: MemoryPolicy) {
    setS({ policy, setupModal: null });
    state.ready.set(true);
    state.error.set('');
    state.notice.set(t('filesView.editor.saved'));
    lastPolicyVersion = memoryPolicyVersion();
    const op = state.operation();
    const account = mobileAccount();
    if (activeSend && op?.current()) {
      const send = activeSend;
      const valid = () => op.current() && account === mobileAccount() && activeSend === send;
      void loadBackfills(send, valid, { force: true });
    }
    consoleRefreshTick.set(consoleRefreshTick() + 1);
  }

  async function runBackfillAction(batch: MemoryBackfillBatch, action: MemoryBackfillAction) {
    const op = state.operation();
    const account = mobileAccount();
    if (s.backfillBusyId() || !op?.current() || !activeSend) return;
    if (action === 'cancel') {
      const confirm = await showNativeConfirm({
        title: memoryT('backfill.cancel.title'),
        description: memoryT('backfill.cancel.description'),
        actions: [
          { id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' },
          { id: 'confirm', label: memoryT('backfill.cancel.confirm'), role: 'destructive' },
        ],
      });
      if (confirm.action !== 'confirm' || !op.current()) return;
    }
    const send = activeSend;
    const valid = () => op.current() && account === mobileAccount() && activeSend === send;
    setS('backfillBusyId', batch.id);
    state.error.set('');
    try {
      const accepted = await commandMemoryBackfill(send, batch.id, action);
      if (!valid()) return;
      if (!accepted) throw new Error('command_rejected');
      await loadBackfills(send, valid, { force: true });
      consoleRefreshTick.set(consoleRefreshTick() + 1);
    } catch {
      if (valid()) state.error.set(t('insights.memory.stale'));
    } finally {
      if (valid()) setS('backfillBusyId', '');
    }
  }

  const estimateSessions = (days: MemoryBackfillDays): number | null => {
    if (!props.swarmCatalog) return days === 0 ? 0 : null;
    return estimateMemoryBackfillCount({
      days,
      snapshot: props.swarmCatalog.snapshot(),
      self: props.swarmCatalog.status().self,
    });
  };

  const hasActiveBackfill = computed(() => hasUnfinishedBackfills(s.backfills()));
  const setupSourceKey = () =>
    `${mobileAccount() ?? props.swarmCatalog?.accountScopeKey() ?? 'local'}:${sendToken()}`;

  const desktopBridge = createDesktopMemorySourceBridge({
    active: () => pageActive() && state.current(),
    account: () => props.swarmCatalog?.accountScopeKey() ?? '',
    catalog: props.swarmCatalog,
    send: () => activeSend,
    onOpen: target => props.onOpenSession?.(target),
  });

  const mobileBridge = createMobileMemorySourceBridge({
    active: () => pageActive() && state.current(),
    account: mobileAccount,
  });

  const sourceBridge = () => (isDesktop() ? desktopBridge : mobileBridge);
  const boundRequest: SettingsRequest = (path, method, body) => {
    if (!activeSend) return Promise.reject(new Error('unavailable'));
    return activeSend(path, method, body);
  };

  const compactIntro = () => !settingsWideSurface() && (!isDesktop() || windowSize().width < 600);
  const openProviders = () => props.onOpen({ page: 'providers' });

  return (
    <View testID="settings-memory-page" class="flex-1" style={settingsCanvasStyle()}>
      <SettingsPageActions register={props.registerHeader}>
        <View class="flex-row items-center gap-2">
          <SettingsHeaderIconButton
            testID="settings-memory-refresh"
            placement={props.registerHeader ? 'navigation' : 'sheet'}
            accessibilityLabel={t('settings.globalConfig.actions.reload')}
            disabled={s.loading() || s.saving() || needsSignIn()}
            onPress={() => {
              void refreshAll();
            }}
          >
            <Icon name="refresh" size={isDesktop() ? 15 : 18} />
          </SettingsHeaderIconButton>
        </View>
      </SettingsPageActions>

      <Scroll
        testID="settings-memory-scroll"
        ref={n => {
          scroll = n;
        }}
        onScroll={navigation.onScroll}
        class="flex-1"
        contentClass={compactIntro() && needsSignIn() ? 'grow justify-center' : ''}
        contentStyle={settingsPageContent()}
        onScrollDragEnd={settingsPullToRefresh(() => {
          void refreshAll();
        })}
      >
        <SettingsFeedback state={state} testID="settings-memory-feedback" />

        {/* Mobile not signed into swarm */}
        <If when={needsSignIn()}>
          <View
            testID="settings-memory-signin"
            style={{ alignSelf: 'center', width: '100%', maxWidth: 540, gap: 20, paddingTop: 16 }}
          >
            <MemoryIntro
              compact={compactIntro()}
              testID="settings-memory-art"
              summary={t('settings.memory.onboarding.signInHint')}
            />
            <View style={{ width: '100%', alignItems: 'center' }}>
              <View style={{ flexDirection: 'row', justifyContent: 'center' }}>
                <SettingsActionButton
                  testID="settings-memory-open-swarm"
                  desktopPrimary
                  label={t('settings.swarm.page.title')}
                  onPress={() => props.onOpen({ page: 'swarm' })}
                />
              </View>
            </View>
          </View>
        </If>

        {/* Unconfigured onboarding: pick extraction model & history range (default 30 days) before confirming. */}
        <If when={!needsSignIn() && s.policy() !== null && !s.policy()!.configured && sendReady()}>
          <View
            testID="settings-memory-onboarding"
            style={{ alignSelf: 'center', width: '100%', maxWidth: 540, gap: 20, paddingTop: 12 }}
          >
            <MemoryIntro compact={compactIntro()} testID="settings-memory-art" />
            <MemorySetupFields
              inline
              mode="initial"
              desktop={isDesktop()}
              send={boundRequest}
              active={() => pageActive() && sendReady() && s.policy()?.configured === false}
              sourceKey={setupSourceKey}
              estimateSessions={estimateSessions}
              onOpenProviders={openProviders}
              onSuccess={handleInitialized}
              submitTestID="settings-memory-enable"
            />
          </View>
        </If>

        {/* Configured settings: global switch + extraction model + history backfill batches + embedded run console */}
        <If when={!needsSignIn() && s.policy()?.configured === true}>
          <View class="gap-5">
            <SettingsGroup
              label={t('settings.memory.section.capture')}
              description={s.policy()?.enabled === false ? t('insights.memory.disabled') : undefined}
            >
              <SettingsTarget id="memory.enabled" target={props.target} onReveal={navigation.reveal}>
                <SettingsToggleRow
                  testID="settings-memory-enabled"
                  label={t('settings.memory.field.autoCapture')}
                  description={t('settings.memory.field.autoCaptureDescription')}
                  checked={s.policy()?.enabled === true}
                  disabled={s.saving() || s.loading() || !state.current()}
                  onChange={next => {
                    if (next) {
                      setS('setupModal', 'reenable');
                    } else {
                      void disablePolicy();
                    }
                  }}
                />
              </SettingsTarget>

              <SettingsTarget id="memory.model" target={props.target} onReveal={navigation.reveal}>
                <SettingsRow
                  separated
                  label={t('settings.yuri.defaults.memoryModel')}
                  description={t('settings.memory.field.modelDescription')}
                  layout={isDesktop() || settingsWideSurface() ? 'inline' : 'stacked'}
                >
                  <SettingsMemoryModel state={state} desktop={isDesktop()} onOpenProviders={openProviders} />
                </SettingsRow>
              </SettingsTarget>

              <If when={s.policy()?.enabled === true && !hasActiveBackfill()}>
                <SettingsActionRow
                  separated
                  testID="settings-memory-organize-history"
                  label={memoryT('setup.action.organizeHistory')}
                  tone="accent"
                  disabled={s.saving() || s.loading() || !state.current()}
                  onPress={() => setS('setupModal', 'backfill')}
                />
              </If>
            </SettingsGroup>

            {/* Real history backfill batches from GET /knowledge/backfills */}
            <If when={s.backfills().length > 0}>
              <SettingsGroup label={memoryT('backfill.section')} testID="settings-memory-backfills">
                <Each of={s.backfills()} key={b => b.id}>
                  {(batch, index) => {
                    const actions = computed(() => backfillBatchActions(batch().state));
                    const busy = computed(() => s.backfillBusyId() === batch().id);
                    const detailLine = computed(() =>
                      [
                        backfillProgressText(batch()),
                        batch().modelID ?? '',
                        formatRunTime(batch().updatedAt),
                      ]
                        .filter(Boolean)
                        .join(' · '),
                    );
                    return (
                      <SettingsRow
                        testID={`settings-memory-backfill-${index()}`}
                        separated={index() > 0}
                        label={memoryDaysLabel(batch().days)}
                        description={detailLine()}
                        layout={isDesktop() || settingsWideSurface() ? 'inline' : 'stacked'}
                      >
                        <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                          <Text
                            style={{
                              ...settingsType('helper'),
                              fontWeight: '600',
                              color: backfillStateColor(batch().state),
                            }}
                          >
                            {memoryT(`backfill.state.${batch().state}`)}
                          </Text>
                          <Each of={actions()} key={a => a}>
                            {action => (
                              <SettingsActionButton
                                testID={`settings-memory-backfill-${batch().id}-${action()}`}
                                compact
                                destructive={action() === 'cancel'}
                                disabled={busy() || s.saving() || !state.current()}
                                label={memoryT(`backfill.action.${action()}`)}
                                onPress={() => {
                                  void runBackfillAction(batch(), action());
                                }}
                              />
                            )}
                          </Each>
                        </View>
                      </SettingsRow>
                    );
                  }}
                </Each>
              </SettingsGroup>
            </If>

            <SettingsTarget id="memory.console" target={props.target} onReveal={navigation.reveal}>
              <SettingsGroup label={t('insights.memory.console.title')}>
                <View testID="settings-memory-console">
                  <MemoryRunConsole
                    embedded
                    open={() => pageActive() && sendReady() && s.policy()?.configured === true}
                    desktop={isDesktop()}
                    refreshTrigger={consoleRefreshTick}
                    send={boundRequest}
                    projectName={id => sourceBridge().projectName(id)}
                    sourceTitle={ref => sourceBridge().sourceTitle(ref)}
                    openSource={ref => sourceBridge().openSource(ref)}
                  />
                </View>
              </SettingsGroup>
            </SettingsTarget>
          </View>
        </If>
      </Scroll>

      <If when={sendReady()}>
        <MemorySetupDialog
          mode={s.setupModal() ?? 'reenable'}
          open={() => s.setupModal() !== null}
          desktop={isDesktop()}
          send={boundRequest}
          sourceKey={setupSourceKey}
          estimateSessions={estimateSessions}
          onOpenProviders={() => {
            setS('setupModal', null);
            openProviders();
          }}
          onClose={() => setS('setupModal', null)}
          onSuccess={handleInitialized}
        />
      </If>

      <If when={s.loading() && !s.policy() && !needsSignIn()}>
        <SettingsSheetLoading active={pageActive()} />
      </If>
    </View>
  );
}
