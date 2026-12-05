import { cleanup, effect, lifecycle, openUrl, reduceMotion, Scroll, signal, Text, untracked, View, type ScrollRef } from 'nsh';
import { Button } from 'nsh/base';
import { YuriMark } from './branding';
import { Icon } from './Icon';
import { t } from './i18n';
import { bindRawRequest, native } from './runtime';
import { app } from './state';
import { SettingsGroup, SettingsRow, SettingsToggleRow, SettingsValue, settingsPageContent, settingsPageLifetime, settingsPullToRefresh, type SettingsOperation } from './settings-controls';
import { SettingsTarget } from './settings-target';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { createSettingsTargetNavigation } from './settings-search-core';
import { aboutReadResponse, aboutSubmitResponse, aboutUpdateActive, createSettingsAbout, type AboutState, type AboutDependencies } from './settings-about-core';
import { aboutDiagnosticsCall } from './settings-about-diagnostics';
import { discoverPublicRelease, readReleaseNotes, type PublicRelease, type ReleaseChannel } from './settings-about-release';
import { createSettingsClientUpdate } from './settings-client-update';
import { AboutAction, AboutUpdateSheet } from './settings-about-update-view';
import { NativeToast, type ToastMessage } from './error-notice';
import { runningPackage, shellInfo } from 'nsh/updater';

const githubUrl = 'https://github.com/yee94/yuri';

/** Main owns route registration. No request, event or timer is added to the root. */
export function SettingsAbout(props: { target?: string; active?: boolean; dependencies?: Omit<AboutDependencies, 'changed'> }) {
  const runningClient = props.dependencies ? null : runningPackage() ?? shellInfo();
  const pageCurrent = () => props.active !== false && lifecycle() === 'active';
  const lifetime = settingsPageLifetime(pageCurrent);
  let authority: object | null = null;
  const dependencies = (op: SettingsOperation | null): AboutDependencies => {
    const token = {}; authority = token;
    const send = bindRawRequest(op?.scope ?? null);
    const current = () => authority === token && op?.current() === true;
    const raw: typeof send = async (path, method, body) => {
      if (!current()) throw new Error('settings_operation_stale');
      const result = await send(path, method, body);
      if (!current()) throw new Error('settings_operation_stale');
      return result;
    };
    const deviceCurrent = () => authority === token && pageCurrent();
    return { current, deviceCurrent, hostID: op?.scope?.hostID ?? null,
      read: async path => aboutReadResponse(path, await raw(path)),
      submitUpdate: async body => aboutSubmitResponse(await raw('/api/system/update', 'POST', body)),
      call: (name, body) => aboutDiagnosticsCall(async (method, input) => {
        const isCurrent = method === 'native.diagnostics.export' ? current : deviceCurrent;
        if (!isCurrent()) throw new Error('settings_operation_stale');
        const result = await native(method, input);
        if (!isCurrent()) throw new Error('settings_operation_stale');
        return result;
      }, name, body),
    };
  };
  let scroll!: ScrollRef;
  const navigation = createSettingsTargetNavigation(() => scroll, lifetime.current, undefined, androidNavigationHeaderTopInset);
  const controller = createSettingsAbout({
    ...(props.dependencies ?? dependencies(lifetime.operation())), changed: next => state.set(next),
  });
  const state = signal<AboutState>(controller.state());
  const toast = signal<ToastMessage | null>(null);
  const client = createSettingsClientUpdate(pageCurrent, toast.set, !!props.dependencies);
  const hostOpen = signal(false);
  const displayPlan = signal<NonNullable<NonNullable<AboutState['hostUpdate']['value']>['plan']> | null>(null);
  const hostRelease = signal<{ key: string; status: 'loading' | 'ready' | 'failed'; release: PublicRelease | null } | null>(null);
  let hostReleaseToken = 0;
  const updateTask = () => state().hostUpdate.value?.task;
  let watchedTask: string | undefined;
  cleanup(() => controller.dispose());
  let assigned = lifetime.operation(), loaded = false;
  effect(() => {
    const active = pageCurrent();
    const selected = client.channel();
    const op = active && lifetime.current() ? lifetime.operation() : null;
    untracked(() => {
      if (!props.dependencies && assigned !== op) {
        assigned = op; loaded = false; controller.replaceLane({ ...dependencies(op), changed: next => state.set(next) });
      }
      if (!active) { loaded = false; return; }
      if (selected) controller.selectUpdateChannel(selected);
      if (loaded) return;
      loaded = true; void controller.refresh();
    });
  });
  effect(() => {
    const visible = props.active !== false && lifecycle() === 'active';
    const op = lifetime.operation();
    const watching = aboutUpdateActive(state().hostUpdate.value) || state().updateUncertain;
    if (!visible || !watching) return;
    let stopped = false, timer: ReturnType<typeof setTimeout> | undefined;
    const poll = () => {
      timer = setTimeout(() => {
        if (stopped || !op?.current()) return;
        void controller.reconcileUpdate().finally(() => { if (!stopped && op.current()) poll(); });
      }, 2_000);
    };
    untracked(poll);
    return () => { stopped = true; if (timer) clearTimeout(timer); };
  });
  effect(() => {
    const task = updateTask(), visible = hostOpen() && pageCurrent();
    if (!visible || !task || state().hostUpdate.status !== 'ready') return;
    if (aboutUpdateActive(state().hostUpdate.value)) watchedTask = task.id;
    else if (task.id === watchedTask && task.status === 'succeeded' && task.version === state().hostUpdate.value?.currentVersion) {
      untracked(() => {
        closeHost();
        toast.set({ kind: 'success', title: t('settings.yuri.about.hostUpdate.status.succeeded') });
      });
    }
  });
  function closeHost() {
    hostOpen.set(false); displayPlan.set(null); watchedTask = undefined; controller.cancelUpdate();
    hostReleaseToken++; hostRelease.set(null);
  }
  /** Display-only public metadata: unsupported Hosts return no plan, and Host plans may omit notes. Never executable. */
  const hostReleaseQuery = (): { key: string; kind: 'discover' | 'notes'; from: string; to?: string; channel: ReleaseChannel } | null => {
    if (!hostOpen() || !pageCurrent()) return null;
    const value = state().hostUpdate.value, from = value?.currentVersion ?? state().host.value?.version;
    const hostID = props.dependencies?.hostID ?? lifetime.operation()?.scope?.hostID ?? null;
    if (!from) return null;
    if (value?.supported === false && !aboutUpdateActive(value)) {
      const channel = value.channel ?? client.channel();
      return channel ? { key: JSON.stringify(['discover', hostID, from, channel]), kind: 'discover', from, channel } : null;
    }
    const confirmation = state().updateConfirm, plan = confirmation?.plan ?? displayPlan();
    const channel = confirmation?.channel ?? value?.channel ?? client.channel();
    if (!plan || plan.releaseNotes || !channel) return null;
    return { key: JSON.stringify(['notes', hostID, from, plan.version, channel]), kind: 'notes', from, to: plan.version, channel };
  };
  effect(() => {
    const query = hostReleaseQuery();
    if (!query) return;
    untracked(() => {
      if (hostRelease()?.key === query.key) return;
      const token = ++hostReleaseToken, to = query.to;
      hostRelease.set({ key: query.key, status: 'loading', release: null });
      const read = to ? readReleaseNotes(query.from, to, query.channel).then(notes => ({ version: to, notes })) : discoverPublicRelease(query.from, query.channel);
      void read.then(release => { if (token === hostReleaseToken) hostRelease.set({ key: query.key, status: 'ready', release }); },
        () => { if (token === hostReleaseToken) hostRelease.set({ key: query.key, status: 'failed', release: null }); });
    });
  });
  const hostReleaseResult = () => {
    const query = hostReleaseQuery(), result = hostRelease();
    return query && result?.key === query.key ? { ...result, kind: query.kind } : null;
  };
  const hostReleasePending = () => !!hostReleaseQuery() && !['ready', 'failed'].includes(hostReleaseResult()?.status ?? '');
  const discoveredRelease = () => { const result = hostReleaseResult(); return result?.kind === 'discover' && result.status === 'ready' ? result.release : null; };
  async function checkHost() {
    const op = lifetime.operation();
    if (!op?.current() || !pageCurrent()) return;
    if (aboutUpdateActive(state().hostUpdate.value) || state().updateUncertain) {
      hostOpen.set(true);
      await controller.reconcileUpdate();
      return;
    }
    if (state().hostUpdate.refreshing || state().updateBusy) return;
    if (!state().hostUpdate.value?.plan && updateTask()?.status !== 'failed') await controller.reconcileUpdate();
    if (!op.current() || !pageCurrent()) return;
    const resource = controller.state().hostUpdate;
    if (resource.value?.plan || resource.value?.task?.status === 'failed') {
      const opened = hostOpen();
      await controller.prepareUpdate();
      if (!op.current() || !pageCurrent()) return;
      if (opened && !hostOpen()) { controller.cancelUpdate(); return; }
      displayPlan.set(controller.state().updateConfirm?.plan ?? null);
      hostOpen.set(true);
    } else if (aboutUpdateActive(resource.value)) hostOpen.set(true);
    else if (resource.status === 'failed' || resource.value?.checkFailed) toast.set({ kind: 'error', title: t('settings.yuri.about.toast.checkFailed') });
    else if (resource.value?.supported === false) hostOpen.set(true);
    else if (resource.value?.available === false) toast.set({ kind: 'success', title: t('settings.yuri.about.toast.latestVersion') });
  }
  const unknown = () => t('settings.yuri.about.state.unknown');
  const clientLabel = () => {
    const client = state().client.value;
    if (runningClient?.version) return runningClient.build ? `${runningClient.version} (${runningClient.build})` : runningClient.version;
    return client?.version ? client.build ? `${client.version} (${client.build})` : client.version : unknown();
  };
  const managementLabel = () => {
    const value = state().opencode.value;
    const version = value?.version ?? unknown();
    return value?.canManage === false && value.management
      ? t('settings.yuri.about.opencodeVersionWithManagement', { version, management: t(`settings.yuri.about.opencodeManagement.${value.management}`) }) : version;
  };
  const guidance = () => {
    const value = state().opencode.value;
    if (value?.canManage !== false) return;
    if (value.management === 'manual-global') return t('settings.yuri.about.opencodeGuidance.manualGlobal');
    if (value.management === 'manual-external') return t('settings.yuri.about.opencodeGuidance.manualExternal');
    if (value.management === 'bundled') return t('settings.yuri.about.opencodeGuidance.bundled');
  };
  const updateLabel = () => {
    const resource = state().hostUpdate, value = resource.value;
    if (state().updateUncertain || (resource.status === 'failed' || value?.checkFailed) && aboutUpdateActive(value)) return t('settings.yuri.about.hostUpdate.reconnecting');
    if (resource.status === 'failed' || value?.checkFailed) return t('settings.yuri.about.toast.checkFailed');
    if (state().updateBusy || resource.refreshing && !aboutUpdateActive(value)) return t('settings.yuri.about.state.checking');
    if (value?.operation) return t(`settings.yuri.about.hostUpdate.status.${value.operation}`);
    if (!value) return undefined;
    if (!value.supported) return t('settings.yuri.about.hostUpdate.unsupported');
    return value.available === false ? t('settings.yuri.about.state.upToDate') : undefined;
  };
  const failedVersion = () => (['client', 'host', 'opencode', 'diagnostics'] as const).some(key => state()[key].status === 'failed');
  const refreshing = () => (['client', 'host', 'opencode', 'diagnostics'] as const).some(key => state()[key].refreshing);
  const diagnosticsLabel = () => t('settings.yuri.about.diagnostics.label');
  const hostBusy = () => aboutUpdateActive(state().hostUpdate.value) || state().updateUncertain;
  const hostChecking = () => state().updateBusy || state().hostUpdate.refreshing;
  const hostOffer = () => state().hostUpdate.status === 'ready' && !state().hostUpdate.value?.checkFailed && !hostBusy() ? state().hostUpdate.value?.plan : null;
  const hostVersion = () => state().hostUpdate.value?.currentVersion ?? state().host.value?.version ?? unknown();
  const hostConfirmation = () => state().updateConfirm?.plan;
  const hostNotes = () => {
    const plan = hostConfirmation(), shown = displayPlan(), task = updateTask(), discovered = discoveredRelease();
    const fallback = hostReleaseResult()?.release?.notes, noNotes = hostReleasePending() ? undefined : t('settings.yuri.about.hostUpdate.noNotes');
    if (plan) return plan.releaseNotes || fallback || noNotes;
    if (shown && task?.version === shown.version && task.kind === shown.kind && (shown.releaseNotes || fallback)) return shown.releaseNotes || fallback;
    if (task) return t('settings.yuri.about.hostUpdate.noNotes');
    if (discovered) return discovered.notes || noNotes;
  };
  const hostReleaseFailed = () => { const result = hostReleaseResult(); return result?.kind === 'discover' && result.status === 'failed'; };
  async function openAboutLink(url: string) {
    if (!pageCurrent()) return;
    try {
      if ((await openUrl(url)).opened || !pageCurrent()) return;
    } catch {
      if (!pageCurrent()) return;
    }
    lifetime.error.set(t('settings.view.unavailable.description'));
  }

  return <View class="flex-1"><Scroll testID="about-scroll" ref={scroll} onScroll={navigation.onScroll} class="flex-1" contentStyle={settingsPageContent()}
    onScrollDragEnd={settingsPullToRefresh(() => { if (props.active !== false && !refreshing()) void controller.refresh(); })}>
    <View class="items-center gap-4">
      <YuriMark pixelSize={72} decorative testID="about-brand-mark" />
      <Text class="text-base font-semibold text-foreground">Yuri</Text>
    </View>
    <SettingsGroup testID="about-versions">
      <SettingsRow label={t('settings.yuri.about.field.clientVersion')} testID="about-client-version-row">
        <View testID="about-client-version" class="shrink min-w-0"><SettingsValue numeric>{clientLabel()}</SettingsValue></View>
      </SettingsRow>
      <SettingsRow label={t('settings.yuri.about.field.instanceYuriVersion')} separated>
        <View class="flex-row items-center justify-end gap-2 min-w-0">
          <View testID="about-host-version" class="relative shrink min-w-0">
            <SettingsValue numeric>{hostVersion()}</SettingsValue>
            <If when={!!hostOffer()}><View class="absolute -right-1.5 -top-0.5 size-1.5 rounded-full bg-destructive" accessibilityLabel={t('settings.yuri.about.hostUpdate.available')} /></If>
          </View>
          <SettingsTarget id="about.host-update" target={props.target} onReveal={navigation.reveal}>
            <Button testID="about-host-check" class="size-9 shrink-0 items-center justify-center rounded-lg active:bg-accent disabled:opacity-50"
              accessibilityLabel={t('settings.yuri.about.hostUpdate.title')} disabled={!lifetime.current() || !client.channel() || hostChecking() && !hostBusy()}
              onPress={() => { void checkHost(); }}>
              <View class={(hostChecking() || hostBusy()) && !reduceMotion() ? 'animate-spin' : undefined}>
                <Icon name={hostChecking() || hostBusy() ? 'loader' : hostOffer() ? 'download' : 'refresh'} size={16} />
              </View>
            </Button>
          </SettingsTarget>
        </View>
      </SettingsRow>
      <SettingsRow label={t('settings.yuri.about.field.instanceOpenCodeVersion')} description={guidance()} separated>
        <View testID="about-opencode-version" class="shrink min-w-0"><SettingsValue numeric>{managementLabel()}</SettingsValue></View>
      </SettingsRow>
      <SettingsRow separated>
        <View class="flex-row flex-wrap items-center justify-end gap-2">
          <SettingsTarget id="about.feedback" target={props.target} onReveal={navigation.reveal}>
            <AboutAction testID="about-feedback" label={t('settings.yuri.about.actions.submitFeedback')} icon="question" onPress={() => { void openAboutLink(`${githubUrl}/issues/new`); }} />
          </SettingsTarget>
          <SettingsTarget id="about.check-updates" target={props.target} onReveal={navigation.reveal}>
            <AboutAction testID={client.offer() ? 'about-client-apply' : 'about-client-check'} label={client.actionLabel()}
              icon={client.phase() === 'checking' || client.phase() === 'downloading' ? 'loader' : client.offer() ? 'download' : 'refresh'}
              disabled={client.phase() === 'checking' || !pageCurrent()} onPress={() => { void client.pressUpdate(); }} />
          </SettingsTarget>
        </View>
      </SettingsRow>
      <If when={client.showUnsupported()}><SettingsRow separated layout="stacked"><Text testID="about-client-unsupported" class="text-sm text-muted-foreground">{t('settings.nsh.about.clientUnsupported')}</Text></SettingsRow></If>
      <If when={client.phase() === 'ready' || client.phase() === 'checkFailed'}><SettingsRow separated layout="stacked"><Text class={client.phase() === 'checkFailed' ? 'text-sm text-destructive' : 'text-sm text-muted-foreground'}>{client.status()}</Text></SettingsRow></If>
      <If when={!!lifetime.error()}><SettingsRow separated layout="stacked"><Text class="text-sm text-destructive">{lifetime.error()}</Text></SettingsRow></If>
      <If when={failedVersion()}><SettingsRow separated layout="stacked"><Text class="text-sm text-destructive">{t('settings.nsh.about.versionFailed')}</Text></SettingsRow></If>
      <SettingsTarget id="about.beta-updates" target={props.target} onReveal={navigation.reveal}>
        <SettingsToggleRow testID="about-beta-toggle" label={t('settings.yuri.about.betaUpdates.label')} description={t('settings.yuri.about.betaUpdates.description')} separated
          checked={client.channel() === 'beta'} disabled={!client.channel() || client.busy() || client.phase() === 'ready' || state().updateBusy || !pageCurrent()}
          onChange={enabled => { void client.changeChannel(enabled); }} />
      </SettingsTarget>
      <SettingsTarget id="about.diagnostics" target={props.target} onReveal={navigation.reveal}>
        <If when={!!state().diagnostics.value} else={() => <SettingsRow separated label={diagnosticsLabel()}><SettingsValue>{unknown()}</SettingsValue></SettingsRow>}>
          <SettingsToggleRow testID="about-diagnostics-toggle" label={diagnosticsLabel()} separated checked={state().diagnostics.value?.enabled === true}
            disabled={state().diagnostics.refreshing || state().diagnosticsBusy || state().exporting || !pageCurrent()}
            onChange={enabled => { void controller.setDiagnostics(enabled); }} />
        </If>
      </SettingsTarget>
      <If when={state().diagnostics.value?.enabled === true || props.target === 'about.export-diagnostics'}>
        <SettingsTarget id="about.export-diagnostics" target={props.target} onReveal={navigation.reveal}>
          <SettingsRow label={t('settings.yuri.about.diagnostics.export')} separated>
            <AboutAction testID="about-export" label={t(state().exporting ? 'settings.yuri.about.diagnostics.exporting' : 'settings.yuri.about.diagnostics.export')}
              disabled={state().exporting || state().diagnosticsBusy || state().diagnostics.value?.enabled !== true || !(props.dependencies?.hostID ?? app.connection()?.id) || !pageCurrent()}
              onPress={() => { void controller.exportDiagnostics(); }} />
          </SettingsRow>
        </SettingsTarget>
      </If>
      <If when={state().diagnosticsFailed}><SettingsRow separated layout="stacked"><Text class="text-sm text-destructive">{t('settings.nsh.about.preferenceFailed')}</Text></SettingsRow></If>
      <If when={state().exportOutcome === 'failed'}><SettingsRow separated layout="stacked"><Text testID="about-export-error" class="text-sm text-destructive">{t('settings.yuri.about.diagnostics.toast.failed')}</Text></SettingsRow></If>
      <If when={state().exportOutcome === 'shared'}><SettingsRow separated layout="stacked"><Text testID="about-export-success" class="text-sm text-muted-foreground">{t(state().exportEventCount === 0 ? 'settings.yuri.about.diagnostics.toast.empty' : 'settings.yuri.about.diagnostics.toast.exported')}</Text></SettingsRow></If>
    </SettingsGroup>
    <View class="items-center gap-3">
      <Button class="min-h-9 flex-row items-center justify-center gap-1.5" onPress={() => { void openAboutLink(githubUrl); }}>
        <Icon name="github-fill" size={20} />
        <Text class="text-muted-foreground">GitHub</Text>
      </Button>
      <Text class="text-sm text-center text-muted-foreground">{t('aboutDialog.footerNote')}</Text>
    </View>
  </Scroll>
    <AboutUpdateSheet open={hostOpen() && pageCurrent()} onClose={closeHost} title={t('settings.yuri.about.hostUpdate.title')}
      currentVersion={hostVersion()} version={hostConfirmation()?.version ?? updateTask()?.version ?? discoveredRelease()?.version}
      description={t('settings.yuri.about.hostUpdate.description')}
      method={hostConfirmation() ? `${state().updateConfirm?.channel} · ${t(`settings.yuri.about.hostUpdate.kind.${hostConfirmation()!.kind}`)}` : undefined}
      notes={hostNotes()} warning={hostConfirmation()?.rollback ? t('settings.yuri.about.hostUpdate.downgrade') : undefined}
      status={updateLabel()} progress={updateTask()?.progress} busy={hostBusy() || state().updateBusy} progressID="about-host-progress"
      error={state().updateFailed && !state().updateUncertain ? t('settings.yuri.about.hostUpdate.status.failed') : hostReleaseFailed() ? t('settings.yuri.about.toast.checkFailed') : undefined}
      action={hostConfirmation() ? { label: t('settings.yuri.about.hostUpdate.confirm'), testID: 'about-host-update',
        disabled: hostChecking() || !lifetime.current(), press: () => { void controller.confirmUpdate(); },
      } : updateTask()?.status === 'failed' && !state().updateUncertain ? { label: t('settings.voice.volcengine.retry'), testID: 'about-host-retry',
        disabled: hostChecking() || !lifetime.current(), press: () => { void checkHost(); },
      } : undefined} />
    {client.dialog()}
    <NativeToast testID="about-toast" message={toast()} active={pageCurrent()} />
  </View>;
}
