import { cleanup, effect, lifecycle, Scroll, signal, Text, untracked, type ViewRef } from 'nsh';
import { NavPage } from './navigation-page';
import { t } from './i18n';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { bindRawRequest } from './runtime';
import { app } from './state';
import { SettingsActionButton, SettingsConfirmButton, SettingsErrorToast, SettingsGroup, SettingsInputRow, SettingsRow, settingsCanvasStyle, settingsPageContent, settingsPalette } from './settings-controls';
import { SettingsTarget } from './settings-target';
import { createQuotaCredentials, quotaCredentialFields, quotaCredentialResponse, type QuotaCredentialAction, type QuotaCredentialField, type QuotaCredentialProvider, type QuotaCredentialsDependencies, type QuotaCredentialsState } from './settings-quota-credentials-core';
import { createScopeLane, type ScopeLane } from './kit';

export type SettingsQuotaCredentialsProps = {
  providerId: QuotaCredentialProvider; providerName: string; active: boolean;
  /** Directory fences the page lifetime, but is not appended to these Host-global routes. */
  directory?: string; target?: string; dependencies?: Pick<QuotaCredentialsDependencies, 'send' | 'current'>;
};
const fieldLabels: Record<QuotaCredentialField, I18nKey> = {
  workspaceId: 'settings.providers.page.openCodeGo.workspaceId', authCookie: 'settings.providers.page.openCodeGo.authCookie',
  cookie: 'settings.providers.page.openCodeGo.authCookie', accessToken: 'settings.providers.quota.accessToken', refreshToken: 'settings.providers.quota.refreshToken',
};

function quotaOwner(props: SettingsQuotaCredentialsProps, form: boolean) {
  const provider = props.providerId, directory = props.directory, scope = createScopeLane({ active: () => props.active });
  const current = () => scope.displayCurrent() && provider === props.providerId && directory === props.directory && (props.dependencies ? props.dependencies.current() : !!app.connection());
  const controller = createQuotaCredentials({ providerId: provider, current, send: props.dependencies?.send ?? (async () => { throw new Error('quota_operation_unavailable'); }), changed: next => state.set(next) });
  const state = signal<QuotaCredentialsState>(controller.state());
  async function refresh() {
    await controller.read();
    if (form && !controller.state().open && (!controller.state().notice || controller.state().notice === 'validate')) controller.open();
  }
  let wasActive = false, lastLane: ScopeLane | null = null;
  effect(() => {
    const lane = scope.lane(), enabled = props.active && lifecycle() === 'active', admitted = props.dependencies ? props.dependencies.current() : !!lane;
    untracked(() => {
      if (!current()) { controller.dispose(); wasActive = false; lastLane = null; return; }
      if (!enabled || !admitted) { controller.setActive(false); wasActive = false; lastLane = null; controller.replaceOperation(null); return; }
      const renewed = !props.dependencies && !!lane && lane !== lastLane;
      if (renewed) {
        lastLane = lane; const raw = bindRawRequest(lane.scope);
        controller.replaceOperation({ current: lane.current, send: async (path, method = 'GET', body) => { if (!lane.current()) throw new Error('quota_operation_stale'); const r = await raw(path, method, body); if (!lane.current()) throw new Error('quota_operation_stale'); return quotaCredentialResponse(r); } });
      } else if (props.dependencies) controller.replaceOperation(props.dependencies);
      controller.setActive(true);
      if (!wasActive || renewed) void refresh();
      wasActive = true;
    });
  });
  cleanup(() => controller.dispose());
  return { controller, state, refresh };
}

const statusLabel = (state: QuotaCredentialsState) => state.error !== 'load' && (state.loading || !state.status) ? ''
  : t(state.error === 'load' ? 'settings.providers.quota.loadFailed' : state.status?.configured ? 'settings.providers.quota.configured' : 'settings.providers.quota.optional');

/** Provider-detail row only. Main owns navigation; no nested NavStack or credential modal. */
export function SettingsQuotaCredentials(props: SettingsQuotaCredentialsProps & { onManage: () => void; onReveal?: (node: ViewRef) => void; embedded?: boolean }) {
  const { state, refresh } = quotaOwner(props, false);
  const row = () => (
    <SettingsRow separated={props.embedded} label={props.embedded ? t('settings.providers.quota.title') : undefined} testID={`quota-${props.providerId}-status`} description={statusLabel(state())}>
      <SettingsActionButton compact={props.embedded} testID={`quota-${props.providerId}-manage`} label={t(state().error === 'load' ? 'settings.providers.quota.retry' : 'settings.providers.quota.manage')}
        disabled={!props.active || state().loading || (!state().status && state().error !== 'load')} onPress={() => { if (state().error === 'load') void refresh(); else props.onManage(); }} />
    </SettingsRow>
  );
  if (props.embedded) {
    return <SettingsTarget id={`providers.${props.providerId}-credentials`} target={props.target} onReveal={props.onReveal}>{row()}</SettingsTarget>;
  }
  return <SettingsTarget id={`providers.${props.providerId}-credentials`} target={props.target} onReveal={props.onReveal}>
    <SettingsGroup label={t('settings.providers.quota.title')}>
      {row()}
    </SettingsGroup>
  </SettingsTarget>;
}

/** Owns exactly one NavPage. Mount directly in the existing native route stack. */
export function SettingsQuotaCredentialsPage(props: SettingsQuotaCredentialsProps & { onBack: () => void; onSaved?: (status: NonNullable<QuotaCredentialsState['status']>, action: 'save' | 'import' | 'delete') => void }) {
  const { controller, state, refresh } = quotaOwner(props, true);
  const blocked = () => !props.active || lifecycle() !== 'active' || !!state().busy || state().loading || !state().open || state().error === 'load' || state().recovery === 'read-required';
  const close = () => { controller.close(); props.onBack(); };
  async function perform(action: QuotaCredentialAction) {
    if (blocked()) return;
    const current = controller.captureOperation();
    await controller.act(action);
    if (!current()) return;
    const result = controller.state();
    if (action !== 'validate' && result.notice === action && !result.open && result.status) { props.onSaved?.(result.status, action); props.onBack(); }
  }
  return <NavPage title={`${props.providerName} · ${t('settings.providers.quota.title')}`} headerBackTitle="" overlayContent class="flex-1" style={settingsCanvasStyle()} fadeColor={settingsPalette().canvas} popOnBack={false} onBackPress={close}
    headerRight={<If when={state().open}><SettingsConfirmButton inNavigationBar testID="quota-form-save" label={t('settings.providers.page.openCodeGo.save')} disabled={blocked()} onPress={() => { void perform('save'); }} /></If>}>
    <Scroll class="flex-1" contentStyle={settingsPageContent()}>
      <SettingsGroup description={t('settings.providers.quota.description')}><SettingsRow testID="quota-form-status" description={statusLabel(state())} /></SettingsGroup>
      <If when={state().error === 'load' || state().recovery !== null}><SettingsActionButton testID="quota-form-read" label={t('settings.providers.quota.retry')} disabled={state().loading || !!state().busy || !props.active} onPress={() => { void refresh(); }} /></If>
      <If when={state().notice === 'validate'}><Text testID="quota-form-validated" class="text-sm text-muted-foreground">{t('settings.providers.quota.validated')}</Text></If>
      <If when={state().open}>
        <SettingsGroup description={props.providerId === 'opencode-go' ? t('settings.providers.page.openCodeGo.help') : undefined}>
          <Each of={quotaCredentialFields[props.providerId]}>{(field, index) => <SettingsInputRow testID={`quota-field-${field()}`} label={t(fieldLabels[field()])} separated={index() > 0} value={state().values[field()] ?? ''} masked={field() !== 'workspaceId'} disabled={blocked()} onChange={value => controller.change(field(), value)} />}</Each>
        </SettingsGroup>
        <If when={props.providerId === 'cursor'}><SettingsActionButton testID="quota-form-import" label={t('settings.providers.quota.importCursor')} disabled={blocked()} onPress={() => { void perform('import'); }} /></If>
        <If when={state().status?.configured === true}>
          <SettingsActionButton testID="quota-form-validate" label={t('settings.providers.page.openCodeGo.validate')} disabled={blocked()} onPress={() => { void perform('validate'); }} />
          <SettingsActionButton testID="quota-form-delete" label={t('settings.providers.page.openCodeGo.delete')} destructive disabled={blocked()} onPress={() => controller.confirmDelete(!state().confirmDelete)} />
        </If>
        <If when={state().confirmDelete && state().status?.configured === true}>
          <SettingsGroup description={t('settings.providers.quota.deleteHint')}><SettingsRow><SettingsActionButton testID="quota-form-delete-confirm" label={t('settings.common.actions.delete')} destructive disabled={blocked()} onPress={() => { void perform('delete'); }} /></SettingsRow></SettingsGroup>
        </If>
      </If>
    </Scroll>
    <SettingsErrorToast testID="quota-form-error" title={state().error !== null || state().recovery !== null ? t(state().error === 'load' ? 'settings.providers.quota.loadFailed' : 'settings.providers.quota.failed') : null} />
  </NavPage>;
}
