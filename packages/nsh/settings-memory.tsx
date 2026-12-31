import { cleanup, computed, effect, lifecycle, platform, Scroll, signal, untracked, View, windowSize, type ScrollRef } from 'nsh';
import { Icon } from './Icon';
import { t } from './i18n';
import type { ChatTarget } from './model';
import type { DesktopSwarmCatalogController } from './desktop-swarm-controller';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import {
  createStore,
  SettingsActionButton,
  SettingsFeedback,
  SettingsGroup,
  SettingsHeaderIconButton,
  SettingsPageActions,
  SettingsRow,
  SettingsSheetLoading,
  SettingsSwitch,
  SettingsToggleRow,
  settingsCanvasStyle,
  settingsPageContent,
  settingsPageLifetime,
  settingsPullToRefresh,
  settingsWideSurface,
} from './settings-controls';
import { MemoryIntro } from './settings-memory-intro';
import { SettingsMemoryModel } from './settings-memory-model';
import type { SettingsRequest } from './settings-protocol';
import { createSettingsTargetNavigation } from './settings-search-core';
import { SettingsTarget } from './settings-target';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { parseMemoryPolicy, policyPath, type MemoryPolicy } from './usage-memory-core';
import { MemoryRunConsole } from './usage-memory-console';
import { createDesktopMemorySourceBridge, createMobileMemorySourceBridge, mobileMemoryAccountKey } from './usage-memory-host';
import { mobileMemoryRequest, notifyMemoryPolicyChanged } from './usage-memory-runtime';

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
  const needsSignIn = computed(() => isDesktop() ? props.swarmCatalog?.authenticated() === false : !mobileAccount());

  const [s, setS] = createStore({
    loading: false,
    saving: false,
    policy: null as MemoryPolicy | null,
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
  const sendReady = signal(false);
  let loadEpoch = 0;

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
    setS({ loading: false, saving: false, policy: null });
    state.ready.set(false);
    state.error.set('');
    activeSend = null;
    sendReady.set(false);

    if (!op || needsSignIn()) return;
    const send = account ? mobileMemoryRequest(account) : op.request;
    let alive = true;
    cleanup(() => {
      alive = false;
      loadEpoch++;
    });
    const valid = () => alive && op.current() && account === mobileAccount() && desktopAccount === props.swarmCatalog?.accountScopeKey();
    activeSend = send;
    sendReady.set(true);
    untracked(() => {
      void loadPolicy(send, valid);
    });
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

  async function savePolicy(enabled: boolean) {
    const op = state.operation();
    const account = mobileAccount();
    if (s.saving() || s.loading() || !op?.current() || needsSignIn() || !activeSend) return;
    const send = activeSend;
    const valid = () => op.current() && account === mobileAccount() && activeSend === send;
    setS('saving', true);
    state.error.set('');
    try {
      const parsed = parseMemoryPolicy(await send(policyPath, 'POST', { enabled }));
      if (!valid()) return;
      if (!parsed || parsed.enabled !== enabled) throw new Error('policy_not_applied');
      setS('policy', { enabled: parsed.enabled, configured: true });
      state.ready.set(true);
      state.notice.set(t('filesView.editor.saved'));
      notifyMemoryPolicyChanged();
    } catch {
      if (valid()) state.error.set(t('insights.memory.stale'));
    } finally {
      if (valid()) setS('saving', false);
    }
  }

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
  const consoleRequest: SettingsRequest = (path, method, body) => {
    if (!activeSend) return Promise.reject(new Error('unavailable'));
    return activeSend(path, method, body);
  };

  const compactIntro = () => !settingsWideSurface() && (!isDesktop() || windowSize().width < 600);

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
        contentClass={compactIntro() && (needsSignIn() || s.policy()?.configured === false) ? 'grow justify-center' : ''}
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

        {/* Unconfigured onboarding: the switch stays off until the user opts in. */}
        <If when={!needsSignIn() && s.policy() !== null && !s.policy()!.configured}>
          <View
            testID="settings-memory-onboarding"
            style={{ alignSelf: 'center', width: '100%', maxWidth: 540, gap: 22, paddingTop: 16 }}
          >
            <MemoryIntro compact={compactIntro()} testID="settings-memory-art" />
            <View class="items-center">
              <SettingsSwitch
                testID="settings-memory-enable"
                size="large"
                accessibilityLabel={t('settings.memory.onboarding.enable')}
                checked={s.saving() || s.policy()?.enabled === true}
                disabled={s.saving() || s.loading() || !state.current()}
                onChange={enabled => void savePolicy(enabled)}
              />
            </View>
          </View>
        </If>

        {/* Configured settings: global switch + extraction model + embedded run console */}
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
                    void savePolicy(next);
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
                  <SettingsMemoryModel state={state} desktop={isDesktop()} />
                </SettingsRow>
              </SettingsTarget>
            </SettingsGroup>

            <SettingsTarget id="memory.console" target={props.target} onReveal={navigation.reveal}>
              <SettingsGroup label={t('insights.memory.console.title')}>
                <View testID="settings-memory-console">
                  <MemoryRunConsole
                    embedded
                    open={() => pageActive() && sendReady() && s.policy()?.configured === true}
                    desktop={isDesktop()}
                    refreshTrigger={consoleRefreshTick}
                    send={consoleRequest}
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

      <If when={s.loading() && !s.policy() && !needsSignIn()}>
        <SettingsSheetLoading active={pageActive()} />
      </If>
    </View>
  );
}
