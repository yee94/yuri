import { cleanup, effect, lifecycle, openUrl, Scroll, signal, Text, untracked, View, type ScrollRef } from 'nsh';
import { AlertDialog, Button, Progress } from 'nsh/base';
import { YuriMark } from './branding';
import { Icon } from './Icon';
import { t } from './i18n';
import { bindRawRequest, native } from './runtime';
import { app } from './state';
import { SettingsGroup, SettingsRow, SettingsToggleRow, SettingsValue, settingsAction, settingsPageContent, settingsPageLifetime, type SettingsOperation } from './settings-controls';
import { SettingsTarget } from './settings-target';
import { createSettingsTargetNavigation } from './settings-search-core';
import { aboutReadResponse, aboutSubmitResponse, aboutUpdateActive, createSettingsAbout, type AboutState, type AboutDependencies } from './settings-about-core';
import { aboutDiagnosticsCall } from './settings-about-diagnostics';

const githubUrl = 'https://github.com/yee94/yuri';

/** Main owns route registration. No request, event or timer is added to the root. */
export function SettingsAbout(props: { target?: string; active?: boolean; dependencies?: Omit<AboutDependencies, 'changed'> }) {
  const lifetime = settingsPageLifetime(() => props.active !== false && lifecycle() === 'active');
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
    return { current, hostID: op?.scope?.hostID ?? null,
      read: async path => aboutReadResponse(path, await raw(path)),
      submitUpdate: async body => aboutSubmitResponse(await raw('/api/system/update', 'POST', body)),
      call: (name, body) => aboutDiagnosticsCall(async (method, input) => {
        if (!current()) throw new Error('settings_operation_stale');
        const result = await native(method, input);
        if (!current()) throw new Error('settings_operation_stale');
        return result;
      }, name, body),
    };
  };
  const pageCurrent = () => lifetime.current() && props.active !== false;
  let scroll!: ScrollRef;
  const navigation = createSettingsTargetNavigation(() => scroll, lifetime.current);
  const controller = createSettingsAbout({
    ...(props.dependencies ?? dependencies(lifetime.operation())), changed: next => state.set(next),
  });
  const state = signal<AboutState>(controller.state());
  cleanup(() => controller.dispose());
  let assigned = lifetime.operation(), loaded = false;
  effect(() => {
    const op = lifetime.current() ? lifetime.operation() : null;
    untracked(() => {
      if (!props.dependencies && assigned !== op) {
        assigned = op; loaded = false; controller.replaceLane({ ...dependencies(op), changed: next => state.set(next) });
      }
      if (props.active === false || !op?.current() || loaded) return;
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
  async function update() {
    const op = lifetime.operation();
    const token = authority;
    const current = () => authority === token && op?.current() === true;
    if (!op?.current()) return;
    await controller.prepareUpdate();
    const confirmation = controller.state().updateConfirm;
    if (!confirmation?.plan || !current() || !pageCurrent()) return;
    const plan = confirmation.plan;
    try {
      const answer = await AlertDialog.show({ title: t('settings.yuri.about.hostUpdate.title'),
        description: [t('settings.yuri.about.hostUpdate.description'), plan.version, confirmation.channel,
          t(`settings.yuri.about.hostUpdate.kind.${plan.kind}`), plan.rollback ? t('settings.yuri.about.hostUpdate.downgrade') : ''].filter(Boolean).join('\n'),
        actions: [{ id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' }, { id: 'confirm', label: t('settings.yuri.about.hostUpdate.confirm') }] });
      if (!current()) return;
      if (answer.action === 'confirm' && pageCurrent()) await controller.confirmUpdate();
      else controller.cancelUpdate();
    } catch { if (current()) controller.cancelUpdate(); }
  }
  const unknown = () => t('settings.yuri.about.state.unknown');
  const clientLabel = () => {
    const client = state().client.value;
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
    if (resource.refreshing) return t('settings.yuri.about.state.checking');
    if (resource.status === 'failed' || value?.checkFailed) return t('settings.yuri.about.toast.checkFailed');
    if (!value) return unknown();
    if (value.operation) return t(`settings.yuri.about.hostUpdate.status.${value.operation}`);
    if (!value.supported) return t('settings.yuri.about.hostUpdate.unsupported');
    if (value.availableVersion) return `${t('settings.yuri.about.hostUpdate.available')} · ${value.availableVersion}`;
    return value.currentVersion && value.available === false ? t('settings.yuri.about.state.upToDate') : unknown();
  };
  const failedVersion = () => (['client', 'host', 'opencode', 'diagnostics'] as const).some(key => state()[key].status === 'failed');
  const refreshing = () => (['client', 'host', 'opencode', 'diagnostics'] as const).some(key => state()[key].refreshing);
  const diagnosticsLabel = () => t('settings.yuri.about.diagnostics.label');
  const plan = () => state().hostUpdate.value?.plan;
  const planLabel = () => {
    const value = state().hostUpdate.value;
    if (value?.plan) return `${value.plan.version} · ${value.channel} · ${t(`settings.yuri.about.hostUpdate.kind.${value.plan.kind}`)}`;
  };
  async function openAboutLink(url: string) {
    const op = lifetime.operation(), token = authority;
    const current = () => authority === token && op?.current() === true;
    if (!current()) return;
    try {
      if ((await openUrl(url)).opened || !current()) return;
    } catch {
      if (!current()) return;
    }
    lifetime.error.set(t('settings.view.unavailable.description'));
  }

  return <Scroll testID="about-scroll" ref={scroll} onScroll={navigation.onScroll} class="flex-1" contentStyle={settingsPageContent()}>
    <View class="items-center gap-4">
      <YuriMark pixelSize={72} decorative testID="about-brand-mark" />
      <Text class="text-base font-semibold text-foreground">Yuri</Text>
    </View>
    <SettingsGroup testID="about-versions">
      <SettingsRow label={t('settings.yuri.about.field.clientVersion')} testID="about-client-version-row">
        <View testID="about-client-version" class="shrink min-w-0"><SettingsValue numeric>{clientLabel()}</SettingsValue></View>
      </SettingsRow>
      <SettingsRow label={t('settings.yuri.about.field.instanceYuriVersion')} separated>
        <View testID="about-host-version" class="shrink min-w-0"><SettingsValue numeric>{state().host.value?.version ?? unknown()}</SettingsValue></View>
      </SettingsRow>
      <SettingsRow label={t('settings.yuri.about.field.instanceOpenCodeVersion')} description={guidance()} separated>
        <View testID="about-opencode-version" class="shrink min-w-0"><SettingsValue numeric>{managementLabel()}</SettingsValue></View>
      </SettingsRow>
      <SettingsRow separated>
        <View class="flex-row flex-wrap items-center justify-end gap-2">
          <SettingsTarget id="about.feedback" target={props.target} onReveal={navigation.reveal}>
            <Button testID="about-feedback" class={`${settingsAction} flex-row gap-2`} onPress={() => { void openAboutLink(`${githubUrl}/issues/new`); }}>
              <Icon name="question" size={16} />
              <Text class="text-foreground">{t('settings.yuri.about.actions.submitFeedback')}</Text>
            </Button>
          </SettingsTarget>
          <Button testID="about-refresh" class={settingsAction} disabled={props.active === false || refreshing()} onPress={() => { void controller.refresh(); }}>
            <Text class="text-foreground">{t('settings.usage.sidebar.actions.refreshTitle')}</Text>
          </Button>
        </View>
      </SettingsRow>
      <If when={!!lifetime.error()}><SettingsRow separated layout="stacked"><Text class="text-sm text-destructive">{lifetime.error()}</Text></SettingsRow></If>
      <If when={failedVersion()}><SettingsRow separated layout="stacked"><Text class="text-sm text-destructive">{t('settings.nsh.about.versionFailed')}</Text></SettingsRow></If>
    </SettingsGroup>
    <SettingsTarget id="about.host-update" target={props.target} onReveal={navigation.reveal}><SettingsGroup description={t('settings.yuri.about.hostUpdate.description')}>
      <SettingsRow label={t('settings.yuri.about.hostUpdate.title')}>
        <View testID="about-host-update-status" class="shrink min-w-0"><SettingsValue>{updateLabel()}</SettingsValue></View>
      </SettingsRow>
      <If when={aboutUpdateActive(state().hostUpdate.value)}>
        <SettingsRow separated layout="stacked">
          <Progress testID="about-host-progress" value={state().hostUpdate.value?.task?.progress ?? undefined} indeterminate={state().hostUpdate.value?.task?.progress == null} accessibilityLabel={updateLabel()} trackClass="h-1 overflow-hidden rounded-full bg-border" indicatorClass={state().hostUpdate.value?.task?.progress == null ? 'h-full w-1/3 rounded-full bg-foreground' : 'h-full rounded-full bg-foreground'} />
        </SettingsRow>
      </If>
      <If when={!!plan()}>
        <SettingsRow separated layout="stacked" label={planLabel()} description={plan()?.releaseNotes || t('settings.yuri.about.hostUpdate.noNotes')}>
          <If when={plan()?.rollback}><Text class="text-sm text-destructive">{t('settings.yuri.about.hostUpdate.downgrade')}</Text></If>
        </SettingsRow>
      </If>
      <If when={state().updateFailed}><SettingsRow separated layout="stacked"><Text testID="about-host-update-error" class="text-sm text-destructive">{t('settings.yuri.about.hostUpdate.status.failed')}</Text></SettingsRow></If>
      <If when={state().updateUncertain || state().hostUpdate.status === 'failed' && aboutUpdateActive(state().hostUpdate.value)}><SettingsRow separated description={t('settings.yuri.about.hostUpdate.reconnecting')} /></If>
      <SettingsRow separated>
        <View class="flex-row flex-wrap items-center justify-end gap-2">
          <Button testID="about-host-check" class={settingsAction} disabled={state().hostUpdate.refreshing || state().updateBusy || props.active === false} onPress={() => { void controller.reconcileUpdate(); }}><Text class="text-foreground">{t(state().hostUpdate.refreshing ? 'settings.yuri.about.state.checking' : 'settings.yuri.about.actions.checkForUpdates')}</Text></Button>
          <If when={!aboutUpdateActive(state().hostUpdate.value) && (plan() || state().hostUpdate.value?.operation === 'failed')}><Button testID="about-host-update" class={settingsAction} disabled={state().updateBusy || state().updateUncertain || !!state().updateConfirm || state().hostUpdate.refreshing || props.active === false} onPress={() => { void update(); }}><Text class="text-foreground">{t(state().hostUpdate.value?.operation === 'failed' ? 'settings.voice.volcengine.retry' : 'settings.yuri.about.hostUpdate.confirm')}</Text></Button></If>
        </View>
      </SettingsRow>
    </SettingsGroup></SettingsTarget>
    <SettingsGroup>
      <SettingsTarget id="about.check-updates" target={props.target} onReveal={navigation.reveal}>
        <SettingsRow label={t('settings.yuri.about.field.clientVersion')} footer={
          <Text testID="about-client-unsupported" class="text-xs text-muted-foreground">{t('settings.nsh.about.clientUnsupported')}</Text>
        }>
          <Button testID="about-client-update" class={settingsAction} disabled={state().client.refreshing || props.active === false} onPress={() => { void controller.client(); }}><Text class="text-foreground">{t('settings.usage.sidebar.actions.refreshTitle')}</Text></Button>
        </SettingsRow>
      </SettingsTarget>
      <SettingsTarget id="about.beta-updates" target={props.target} onReveal={navigation.reveal}><SettingsRow label={t('settings.yuri.about.betaUpdates.label')} separated><SettingsValue>{unknown()}</SettingsValue></SettingsRow></SettingsTarget>
    </SettingsGroup>
    <SettingsGroup description={t('settings.yuri.about.diagnostics.description')}>
      <SettingsTarget id="about.diagnostics" target={props.target} onReveal={navigation.reveal}>
        <If when={!!state().diagnostics.value} else={() => <SettingsRow label={diagnosticsLabel()}><SettingsValue>{unknown()}</SettingsValue></SettingsRow>}>
          <SettingsToggleRow testID="about-diagnostics-toggle" label={diagnosticsLabel()} checked={state().diagnostics.value?.enabled === true} disabled={state().diagnostics.status !== 'ready' || state().diagnostics.refreshing || state().diagnosticsBusy || state().exporting || props.active === false} onChange={enabled => { void controller.setDiagnostics(enabled); }} />
        </If>
      </SettingsTarget>
      <If when={state().diagnostics.value?.enabled === true || props.target === 'about.export-diagnostics'}>
        <SettingsTarget id="about.export-diagnostics" target={props.target} onReveal={navigation.reveal}>
          <SettingsRow label={t('settings.yuri.about.diagnostics.export')} separated>
            <Button testID="about-export" class={settingsAction} disabled={state().exporting || state().diagnosticsBusy || state().diagnostics.value?.enabled !== true || !(props.dependencies?.hostID ?? app.connection()?.id) || props.active === false} onPress={() => { void controller.exportDiagnostics(); }}><Text class="text-foreground">{t(state().exporting ? 'settings.yuri.about.diagnostics.exporting' : 'settings.yuri.about.diagnostics.export')}</Text></Button>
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
  </Scroll>;
}
