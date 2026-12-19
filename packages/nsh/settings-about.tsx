import { cleanup, effect, lifecycle, openUrl, platform, reduceMotion, Scroll, Text, untracked, View, type ScrollRef } from 'nsh';
import { Button } from 'nsh/base';
import { settingsPalette } from './settings-controls';
import { YuriMark } from './branding';
import { Icon } from './Icon';
import { t } from './i18n';
import { bindRawRequest, native } from './runtime';
import { app, clearHistoryCache } from './state';
import { confirmSettingsAction, createStore, createTimeout, SettingsErrorToast, SettingsGroup, SettingsRow, SettingsToggleRow, SettingsValue, settingsPageContent, settingsPageLifetime, settingsPullToRefresh, type SettingsOperation } from './settings-controls';
import { SettingsTarget } from './settings-target';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { createSettingsTargetNavigation } from './settings-search-core';
import { aboutReadResponse, aboutSubmitResponse, aboutUpdateActive, createSettingsAbout, type AboutDependencies, type AboutState } from './settings-about-core';
import { aboutDiagnosticsCall } from './settings-about-diagnostics';
import { discoverPublicRelease, readPackageReleaseNotes, readReleaseNotes, type PublicRelease, type ReleaseChannel } from './settings-about-release';
import { createSettingsClientUpdate } from './settings-client-update';
import { AboutAction, AboutUpdateSheet } from './settings-about-update-view';
import { NativeToast, type ToastMessage } from './error-notice';
import { runningPackage, shellInfo } from 'nsh/updater';

const githubUrl = 'https://github.com/yee94/yuri';
const GUIDANCE = { 'manual-global': 'settings.yuri.about.opencodeGuidance.manualGlobal', 'manual-external': 'settings.yuri.about.opencodeGuidance.manualExternal', bundled: 'settings.yuri.about.opencodeGuidance.bundled' } as const;
const RESOURCE_KEYS = ['client', 'host', 'opencode', 'diagnostics'] as const;

/** Main owns route registration. No request, event or timer is added to the root. */
export function SettingsAbout(props: { target?: string; active?: boolean; dependencies?: Omit<AboutDependencies, 'changed'> }) {
  const runningClient = props.dependencies ? null : runningPackage() ?? shellInfo();
  const pageCurrent = () => props.active !== false && lifecycle() === 'active';
  const showHost = () => platform?.desktop !== true || (props.dependencies?.hostID ?? app.connection()?.id) !== 'local';
  const lifetime = settingsPageLifetime(pageCurrent), pollTimer = createTimeout();
  let authority: object | null = null, hostReleaseToken = 0, watchedTask: string | undefined, scroll!: ScrollRef;

  const dependencies = (op: SettingsOperation | null): AboutDependencies => {
    const tok = {}; authority = tok;
    const send = bindRawRequest(op?.scope ?? null), current = () => authority === tok && op?.current() === true, deviceCurrent = () => authority === tok && pageCurrent();
    const fenced = async <T,>(guard: () => boolean, fn: () => Promise<T>): Promise<T> => { if (!guard()) throw new Error('settings_operation_stale'); const r = await fn(); if (!guard()) throw new Error('settings_operation_stale'); return r; };
    return { current, deviceCurrent, hostID: op?.scope?.hostID ?? null, read: async p => aboutReadResponse(p, await fenced(current, () => send(p))), submitUpdate: async b => aboutSubmitResponse(await fenced(current, () => send('/api/system/update', 'POST', b))), call: (n, b) => aboutDiagnosticsCall((m, i) => fenced(m === 'native.diagnostics.export' ? current : deviceCurrent, () => native(m, i)), n, b) };
  };

  const navigation = createSettingsTargetNavigation(() => scroll, lifetime.current, undefined, androidNavigationHeaderTopInset);
  const controller = createSettingsAbout({ ...(props.dependencies ?? dependencies(lifetime.operation())), changed: next => setS('about', next) });
  const [s, setS] = createStore({ about: controller.state() as AboutState, toast: null as ToastMessage | null, hostOpen: false, cacheBusy: false, hostRelease: null as { key: string; status: 'loading' | 'ready' | 'failed'; release: PublicRelease | null } | null });
  const client = createSettingsClientUpdate(pageCurrent, msg => setS('toast', msg), !!props.dependencies, true);
  const ClientDialog = client.dialog, updateTask = () => s.about().hostUpdate.value?.task;
  cleanup(() => controller.dispose());

  let assigned = lifetime.operation(), loaded = false;
  effect(() => {
    const active = pageCurrent(), show = showHost(), selected = client.channel(), op = active && lifetime.current() ? lifetime.operation() : null;
    untracked(() => {
      if (!props.dependencies && assigned !== op) { assigned = op; loaded = false; controller.replaceLane({ ...dependencies(op), changed: next => setS('about', next) }); }
      if (!active) { loaded = false; return; }
      if (show && selected) controller.selectUpdateChannel(selected);
      if (!loaded) { loaded = true; void controller.refresh(show); }
    });
  });

  effect(() => {
    const visible = props.active !== false && lifecycle() === 'active', op = lifetime.operation(), watching = aboutUpdateActive(s.about().hostUpdate.value) || s.about().updateUncertain;
    pollTimer.clear();
    if (!visible || !showHost() || !watching) return;
    let stopped = false;
    const poll = () => pollTimer.schedule(() => { if (!stopped && op?.current()) void controller.reconcileUpdate().finally(() => { if (!stopped && op.current()) poll(); }); }, 2_000);
    untracked(poll);
    return () => { stopped = true; pollTimer.clear(); };
  });

  const closeHost = () => { watchedTask = undefined; hostReleaseToken++; controller.cancelUpdate(); setS({ hostOpen: false, hostRelease: null }); };

  effect(() => {
    if (!showHost() && s.hostOpen()) untracked(closeHost);
  });

  effect(() => {
    const task = updateTask();
    if (!s.hostOpen() || !pageCurrent() || !task || s.about().hostUpdate.status !== 'ready') return;
    if (aboutUpdateActive(s.about().hostUpdate.value)) watchedTask = task.id;
    else if (task.id === watchedTask && task.status === 'succeeded' && task.version === s.about().hostUpdate.value?.currentVersion) {
      untracked(() => { closeHost(); setS('toast', { kind: 'success', title: t('settings.yuri.about.hostUpdate.status.succeeded') }); });
    }
  });
  /** Display-only public metadata: unsupported Hosts return no plan, and Host plans may omit notes. Never executable. */
  const hostTarget = () => s.about().updateConfirm?.plan ?? (s.about().updateUncertain ? s.about().hostUpdate.value?.plan : null) ?? (aboutUpdateActive(s.about().hostUpdate.value) ? updateTask() : null);
  const hostReleaseQuery = (): { key: string; kind: 'discover' | 'notes'; from: string; to?: string; channel: ReleaseChannel; ota?: boolean } | null => {
    if (!s.hostOpen() || !pageCurrent()) return null;
    const v = s.about().hostUpdate.value, from = v?.currentVersion ?? s.about().host.value?.version, hostID = props.dependencies?.hostID ?? lifetime.operation()?.scope?.hostID ?? null;
    if (!from) return null;
    if (v?.supported === false && !aboutUpdateActive(v)) { const ch = v.channel ?? client.channel(); return ch ? { key: JSON.stringify(['discover', hostID, from, ch]), kind: 'discover', from, channel: ch } : null; }
    const target = hostTarget();
    if (!target || (target.kind === 'cli-package' && target.releaseNotes)) return null;
    const ch = 'channel' in target ? target.channel : s.about().updateConfirm?.channel ?? v?.channel;
    return ch ? { key: JSON.stringify(['notes', hostID, from, target.version, ch, target.kind]), kind: 'notes', from, to: target.version, channel: ch, ota: target.kind === 'ota' } : null;
  };
  effect(() => {
    const q = hostReleaseQuery();
    if (q) untracked(() => {
      if (s.hostRelease()?.key === q.key) return;
      const tok = ++hostReleaseToken, to = q.to;
      setS('hostRelease', { key: q.key, status: 'loading', release: null });
      const loadNotes = q.ota ? readPackageReleaseNotes : readReleaseNotes;
      void (to ? loadNotes(q.from, to, q.channel).then(notes => ({ version: to, notes })) : discoverPublicRelease(q.from, q.channel))
        .then(release => { if (tok === hostReleaseToken) setS('hostRelease', { key: q.key, status: 'ready', release }); }, () => { if (tok === hostReleaseToken) setS('hostRelease', { key: q.key, status: 'failed', release: null }); });
    });
  });

  const hostReleaseResult = () => { const q = hostReleaseQuery(), r = s.hostRelease(); return q && r?.key === q.key ? { ...r, kind: q.kind } : null; };
  const hostReleasePending = () => !!hostReleaseQuery() && !['ready', 'failed'].includes(hostReleaseResult()?.status ?? '');
  const discoveredRelease = () => { const r = hostReleaseResult(); return r?.kind === 'discover' && r.status === 'ready' ? r.release : null; };

  async function checkHost(retry = false) {
    const op = lifetime.operation();
    if (!op?.current() || !pageCurrent() || !showHost()) return;
    if (aboutUpdateActive(s.about().hostUpdate.value) || s.about().updateUncertain) { setS('hostOpen', true); await controller.reconcileUpdate(); return; }
    if (s.about().hostUpdate.refreshing || s.about().updateBusy) return;
    if (!s.about().hostUpdate.value?.plan && updateTask()?.status !== 'failed') await controller.reconcileUpdate();
    if (!op.current() || !pageCurrent()) return;
    const res = controller.state().hostUpdate;
    if (!retry && !res.value?.plan && res.value?.task?.status === 'failed') { setS('hostOpen', true); return; }
    if (retry || res.value?.plan) {
      const opened = s.hostOpen();
      const result = await controller.prepareUpdate();
      if (!op.current() || !pageCurrent()) return;
      if (opened && !s.hostOpen()) { controller.cancelUpdate(); return; }
      if (result === 'current') {
        closeHost();
        setS('toast', { kind: 'success', title: t('settings.yuri.about.toast.latestVersion') });
        return;
      }
      setS('hostOpen', true);
    } else if (aboutUpdateActive(res.value) || res.value?.supported === false) setS('hostOpen', true);
    else if (res.status === 'failed' || res.value?.checkFailed) setS('toast', { kind: 'error', title: t('settings.yuri.about.toast.checkFailed') });
    else if (res.value?.available === false) setS('toast', { kind: 'success', title: t('settings.yuri.about.toast.latestVersion') });
  }

  const unknown = () => t('settings.yuri.about.state.unknown');
  const fmtVer = (v?: { version?: string | null; build?: string | number | null } | null) => v?.version ? (v.build ? `${v.version} (${v.build})` : v.version) : null;
  const clientLabel = () => fmtVer(runningClient) ?? fmtVer(s.about().client.value) ?? unknown();
  const managementLabel = () => { const v = s.about().opencode.value, ver = v?.version ?? unknown(); return v?.canManage === false && v.management ? t('settings.yuri.about.opencodeVersionWithManagement', { version: ver, management: t(`settings.yuri.about.opencodeManagement.${v.management}`) }) : ver; };
  const guidance = () => { const v = s.about().opencode.value; return v?.canManage === false && v.management && v.management in GUIDANCE ? t(GUIDANCE[v.management as keyof typeof GUIDANCE]) : undefined; };
  const updateLabel = () => {
    const res = s.about().hostUpdate, v = res.value;
    if (s.about().updateUncertain || (res.status === 'failed' || v?.checkFailed) && aboutUpdateActive(v)) return t('settings.yuri.about.hostUpdate.reconnecting');
    if (res.status === 'failed' || v?.checkFailed) return t('settings.yuri.about.toast.checkFailed');
    if (s.about().updateBusy || res.refreshing && !aboutUpdateActive(v)) return t('settings.yuri.about.state.checking');
    if (v?.operation && v.operation !== 'failed') return t(`settings.yuri.about.hostUpdate.status.${v.operation}`);
    return !v ? undefined : !v.supported ? t('settings.yuri.about.hostUpdate.unsupported') : v.available === false ? t('settings.yuri.about.state.upToDate') : undefined;
  };
  const failedVersion = () => RESOURCE_KEYS.some(k => s.about()[k].status === 'failed'), refreshing = () => RESOURCE_KEYS.some(k => s.about()[k].refreshing);
  const hostBusy = () => aboutUpdateActive(s.about().hostUpdate.value) || s.about().updateUncertain, hostChecking = () => s.about().updateBusy || s.about().hostUpdate.refreshing;
  const hostOffer = () => s.about().hostUpdate.status === 'ready' && !s.about().hostUpdate.value?.checkFailed && !hostBusy() ? s.about().hostUpdate.value?.plan : null;
  const hostVersion = () => s.about().hostUpdate.value?.currentVersion ?? s.about().host.value?.version ?? unknown(), hostConfirmation = () => s.about().updateConfirm?.plan;
  const hostNotes = () => {
    const release = hostReleaseResult()?.release, target = hostTarget();
    return release?.notes || target?.releaseNotes || ((target || release) && !hostReleasePending() ? t('settings.yuri.about.hostUpdate.noNotes') : undefined);
  };
  const hostReleaseFailed = () => { const r = hostReleaseResult(); return r?.kind === 'discover' && r.status === 'failed'; };
  const hostError = () => {
    if (hostBusy() || hostChecking() || hostConfirmation()) return undefined;
    if (s.about().hostUpdate.value?.checkFailed || hostReleaseFailed()) return t('settings.yuri.about.toast.checkFailed');
    if (s.about().updateFailed || updateTask()?.status === 'failed') return t('settings.yuri.about.hostUpdate.status.failed');
    return undefined;
  };
  const openAboutLink = async (url: string) => { if (!pageCurrent()) return; try { if ((await openUrl(url)).opened || !pageCurrent()) return; } catch { if (!pageCurrent()) return; } lifetime.error.set(t('settings.view.unavailable.description')); };
  const requestCacheClear = async () => {
    if (!pageCurrent() || s.cacheBusy()) return;
    const confirmed = await confirmSettingsAction({
      title: t('settings.yuri.visual.transcriptCache.dialog.title'),
      description: t('settings.yuri.visual.transcriptCache.dialog.description'),
      confirmLabel: t('settings.yuri.visual.transcriptCache.action'),
      confirmId: 'clear',
      current: pageCurrent,
    });
    if (!confirmed || !pageCurrent()) return;
    setS('cacheBusy', true);
    try {
      await clearHistoryCache();
      if (pageCurrent()) setS('toast', { kind: 'success', title: t('filesView.editor.saved') });
    } catch {
      if (pageCurrent()) setS('toast', { kind: 'error', title: t('settings.yuri.visual.transcriptCache.toast.failed') });
    } finally {
      setS('cacheBusy', false);
    }
  };

  return <View class="flex-1"><Scroll testID="about-scroll" ref={scroll} onScroll={navigation.onScroll} class="flex-1" contentStyle={settingsPageContent()} onScrollDragEnd={settingsPullToRefresh(() => { if (props.active !== false && !refreshing()) void controller.refresh(showHost()); })}>
    <View class="items-center gap-4"><YuriMark pixelSize={72} decorative testID="about-brand-mark" /><Text testID="about-brand-name" class="text-base font-semibold" style={{ color: settingsPalette().label }}>Yuri</Text></View>
    <SettingsGroup testID="about-versions">
      <SettingsRow label={t('settings.yuri.about.field.clientVersion')} testID="about-client-version-row"><View testID="about-client-version" class="shrink min-w-0"><SettingsValue numeric>{clientLabel()}</SettingsValue></View></SettingsRow>
      <If when={showHost()}><SettingsRow label={t('settings.yuri.about.field.instanceYuriVersion')} separated>
        <View class="flex-row items-center justify-end gap-2 min-w-0">
          <View testID="about-host-version" class="relative shrink min-w-0">
            <SettingsValue numeric>{hostVersion()}</SettingsValue>
            <If when={!!hostOffer()}><View class="absolute -right-1.5 -top-0.5 size-1.5 rounded-full bg-destructive" accessibilityLabel={t('settings.yuri.about.hostUpdate.available')} /></If>
          </View>
          <SettingsTarget id="about.host-update" target={props.target} onReveal={navigation.reveal}>
            <Button testID="about-host-check" class={platform?.desktop === true ? 'size-7 shrink-0 items-center justify-center rounded-md hover:bg-accent active:bg-accent disabled:opacity-50' : 'size-9 shrink-0 items-center justify-center rounded-lg active:bg-accent disabled:opacity-50'} accessibilityLabel={t('settings.yuri.about.hostUpdate.title')} disabled={!lifetime.current() || !client.channel() || hostChecking() && !hostBusy()} onPress={() => { void checkHost(); }}>
              <View class={(hostChecking() || hostBusy()) && pageCurrent() && !reduceMotion() ? 'animate-spin' : undefined}><Icon name={hostChecking() || hostBusy() ? 'loader' : hostOffer() ? 'download' : 'refresh'} size={platform?.desktop === true ? 14 : 16} /></View>
            </Button>
          </SettingsTarget>
        </View>
      </SettingsRow></If>
      <SettingsRow label={t('settings.yuri.about.field.instanceOpenCodeVersion')} description={guidance()} separated><View testID="about-opencode-version" class="shrink min-w-0"><SettingsValue numeric>{managementLabel()}</SettingsValue></View></SettingsRow>
      <SettingsRow separated layout="stacked"><View class="flex-row flex-wrap items-center justify-end gap-2">
        <SettingsTarget id="about.feedback" target={props.target} onReveal={navigation.reveal}><AboutAction testID="about-feedback" label={t('settings.yuri.about.actions.submitFeedback')} icon="question" onPress={() => { void openAboutLink(`${githubUrl}/issues/new`); }} /></SettingsTarget>
        <SettingsTarget id="about.check-updates" target={props.target} onReveal={navigation.reveal}><AboutAction testID={client.offer() ? 'about-client-apply' : 'about-client-check'} label={client.actionLabel()} primary active={pageCurrent()} icon={client.busy() ? 'loader' : client.phase() === 'ready' ? 'refresh' : client.offer() ? 'download' : 'refresh'} disabled={client.phase() === 'checking' || client.phase() === 'restarting' || !pageCurrent()} onPress={() => { void client.pressUpdate(); }} /></SettingsTarget>
      </View></SettingsRow>
      <If when={client.showUnsupported()}><SettingsRow separated layout="stacked"><Text testID="about-client-unsupported" class="text-sm" style={{ color: settingsPalette().secondaryLabel }}>{t('settings.nsh.about.clientUnsupported')}</Text></SettingsRow></If>
      <If when={client.phase() === 'ready' || client.phase() === 'restarting' || client.phase() === 'checkFailed'}><SettingsRow separated layout="stacked"><Text class="text-sm" style={{ color: settingsPalette().secondaryLabel }}>{client.status()}</Text></SettingsRow></If>
      <SettingsTarget id="about.beta-updates" target={props.target} onReveal={navigation.reveal}><SettingsToggleRow testID="about-beta-toggle" label={t('settings.yuri.about.betaUpdates.label')} description={t('settings.yuri.about.betaUpdates.description')} separated checked={client.channel() === 'beta'} disabled={!client.channel() || client.busy() || client.phase() === 'ready' || s.about().updateBusy || !pageCurrent()} onChange={e => { void client.changeChannel(e); }} /></SettingsTarget>
      <SettingsTarget id="about.diagnostics" target={props.target} onReveal={navigation.reveal}>
        <If when={!!s.about().diagnostics.value} else={() => <SettingsRow separated label={t('settings.yuri.about.diagnostics.label')}><SettingsValue>{unknown()}</SettingsValue></SettingsRow>}>
          <SettingsToggleRow testID="about-diagnostics-toggle" label={t('settings.yuri.about.diagnostics.label')} separated checked={s.about().diagnostics.value?.enabled === true} disabled={s.about().diagnostics.refreshing || s.about().diagnosticsBusy || s.about().exporting || !pageCurrent()} onChange={e => { void controller.setDiagnostics(e); }} />
        </If>
      </SettingsTarget>
      <If when={s.about().diagnostics.value?.enabled === true || props.target === 'about.export-diagnostics'}>
        <SettingsTarget id="about.export-diagnostics" target={props.target} onReveal={navigation.reveal}>
          <SettingsRow label={t('settings.yuri.about.diagnostics.export')} separated><AboutAction testID="about-export" label={t(s.about().exporting ? 'settings.yuri.about.diagnostics.exporting' : 'settings.yuri.about.diagnostics.export')} disabled={s.about().exporting || s.about().diagnosticsBusy || s.about().diagnostics.value?.enabled !== true || !(props.dependencies?.hostID ?? app.connection()?.id) || !pageCurrent()} onPress={() => { void controller.exportDiagnostics(); }} /></SettingsRow>
        </SettingsTarget>
      </If>
      <If when={s.about().exportOutcome === 'shared'}><SettingsRow separated layout="stacked"><Text testID="about-export-success" class="text-sm" style={{ color: settingsPalette().secondaryLabel }}>{t(s.about().exportEventCount === 0 ? 'settings.yuri.about.diagnostics.toast.empty' : 'settings.yuri.about.diagnostics.toast.exported')}</Text></SettingsRow></If>
      <SettingsTarget id="about.clear-cache" target={props.target} onReveal={navigation.reveal}>
        <SettingsRow separated label={t('settings.yuri.visual.transcriptCache.label')}>
          <AboutAction testID="about-clear-cache" label={t('settings.yuri.visual.transcriptCache.action')} disabled={s.cacheBusy() || !pageCurrent()} onPress={() => { void requestCacheClear(); }} />
        </SettingsRow>
      </SettingsTarget>
    </SettingsGroup>
    <View class="items-center gap-3">
      <Button class={platform?.desktop === true ? 'h-8 px-2.5 rounded-md flex-row items-center justify-center gap-1.5' : 'min-h-9 flex-row items-center justify-center gap-1.5'} hoverStyle={{ backgroundColor: settingsPalette().rowHover }} onPress={() => { void openAboutLink(githubUrl); }}><Icon name="github-fill" size={20} color={settingsPalette().label} /><Text style={{ color: settingsPalette().secondaryLabel }}>GitHub</Text></Button>
      <Text class="text-sm text-center" style={{ color: settingsPalette().secondaryLabel }}>{t('aboutDialog.footerNote')}</Text>
    </View>
  </Scroll>
    <SettingsErrorToast testID={s.about().exportOutcome === 'failed' ? 'about-export-error' : 'about-error'} title={s.about().exportOutcome === 'failed' ? t('settings.yuri.about.diagnostics.toast.failed') : s.about().diagnosticsFailed ? t('settings.nsh.about.preferenceFailed') : lifetime.error() || (failedVersion() ? t('settings.nsh.about.versionFailed') : null)} />
    <AboutUpdateSheet
      open={s.hostOpen() && pageCurrent()} onClose={closeHost}
      title={t('settings.yuri.about.hostUpdate.title')} currentVersion={hostVersion()} version={hostTarget()?.version ?? discoveredRelease()?.version}
      description={t('settings.yuri.about.hostUpdate.description')}
      method={hostConfirmation() ? `${s.about().updateConfirm?.channel} · ${t(`settings.yuri.about.hostUpdate.kind.${hostConfirmation()!.kind}`)}` : undefined}
      notes={hostNotes()} warning={hostConfirmation()?.rollback ? t('settings.yuri.about.hostUpdate.downgrade') : undefined}
      status={updateLabel()} progress={aboutUpdateActive(s.about().hostUpdate.value) ? updateTask()?.progress : null}
      busy={hostBusy() || hostChecking()} progressID="about-host-progress" error={hostError()}
      action={hostConfirmation() ? { label: t('settings.yuri.about.hostUpdate.confirm'), testID: 'about-host-update', disabled: hostChecking() || !lifetime.current(), press: () => { void controller.confirmUpdate(); } }
        : hostError() && !hostReleaseFailed() ? { label: t('settings.voice.volcengine.retry'), testID: 'about-host-retry', disabled: !lifetime.current(), press: () => { void checkHost(true); } } : undefined}
    />
    <ClientDialog />
    <NativeToast testID="about-toast" message={s.toast()} active={pageCurrent()} />
  </View>;
}
