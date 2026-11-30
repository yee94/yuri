import { cleanup, effect, lifecycle, Scroll, signal, Text, untracked, View, type ViewRef } from 'nsh';
import { Button } from 'nsh/base';
import { t } from './i18n';
import { SettingsActionHeader, SettingsGroup, SettingsRow, settingsAction, settingsPageContent, settingsPageLifetime, type SettingsOperation } from './settings-controls';
import { SettingsTarget } from './settings-target';
import { NativeSheet } from './native-sheet';
import { gitSettingsNativeRequest } from './settings-github';
import { createSettingsGitCredentials, unimportedGitCredentials, type GitCredentialsDependencies, type GitCredentialsState } from './settings-git-credentials-core';
import { GitIdentityFields } from './settings-git-fields';

export const settingsGitCredentialsSearchTarget = 'git.discovered-credentials';
export const settingsGitCredentialsSearchItem = { page: 'git', id: settingsGitCredentialsSearchTarget, title: 'settings.gitIdentities.page.discoveredCredentials.title', keywords: 'git credentials token import discovered 凭据 导入' } as const;
/** Discovered metadata is never a token input. Editing a profile does not read/copy the source credential. */
export function SettingsGitCredentials(props: { active: boolean; target?: string; onReveal?: (node: ViewRef) => void; onSaved?: () => void; dependencies?: GitCredentialsDependencies; id?: () => string }) {
  const lifetime = settingsPageLifetime(() => props.active === true && lifecycle() === 'active');
  const createID = props.id ?? (() => `profile-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`);
  let authority: object | null = null;
  const dependencies = (op: SettingsOperation | null): GitCredentialsDependencies => {
    const token = {}; authority = token;
    const current = () => authority === token && op?.current() === true;
    return { current, request: gitSettingsNativeRequest(current, op?.scope ?? null), id: createID };
  };
  const deps: GitCredentialsDependencies = props.dependencies ?? dependencies(lifetime.operation());
  const controller = createSettingsGitCredentials({ ...deps, changed: next => { state.set(next); deps.changed?.(next); }, onSaved: () => { deps.onSaved?.(); props.onSaved?.(); } });
  const state = signal<GitCredentialsState>(controller.state());
  const candidates = () => {
    const { credentials, profiles } = state();
    return credentials.value && profiles.value ? unimportedGitCredentials(credentials.value, profiles.value) : [];
  };
  const current = () => props.dependencies ? deps.current() : lifetime.current();
  const active = () => props.active === true && lifecycle() === 'active' && current();
  const disabled = () => !active() || state().busy || state().refreshing || !!state().pending;
  let assigned = lifetime.operation();
  effect(() => {
    const visible = active(), op = visible ? lifetime.operation() : null;
    untracked(() => {
      if (!props.dependencies && assigned !== op) {
        assigned = op; controller.replaceLane({ ...dependencies(op), changed: next => state.set(next), onSaved: () => props.onSaved?.() });
      }
      void controller.setActive(visible);
    });
  });
  cleanup(() => controller.dispose());
  const error = () => t(state().issue === 'unknown' ? 'settings.github.native.unknown' : state().issue === 'duplicate' ? 'settings.github.native.duplicate' : state().issue === 'source' ? 'settings.github.native.identity' : state().issue === 'required' ? 'settings.gitIdentities.editor.toast.userNameEmailRequired' : state().issue === 'host' ? 'settings.gitIdentities.editor.toast.hostRequiredForToken' : state().issue === 'signing' ? 'settings.gitIdentities.editor.toast.signingKeyRequired' : 'settings.nsh.about.versionFailed');
  const refreshDisabled = () => !active() || state().busy || state().refreshing;
  const refresh = () => { void controller.refresh(); };
  return <><SettingsTarget id={settingsGitCredentialsSearchTarget} target={props.target} onReveal={props.onReveal}>
    <SettingsGroup label={t('settings.gitIdentities.page.discoveredCredentials.title')} actions={
      <Button testID="git-credentials-refresh" class={settingsAction} disabled={refreshDisabled()} onPress={refresh}><Text class="text-foreground">{t('settings.usage.sidebar.actions.refreshTitle')}</Text></Button>
    }>
      <If when={!!state().issue && !state().draft}><SettingsRow label={error()} testID="git-credentials-error" /></If>
      <If when={state().saved}><SettingsRow label={t('settings.gitIdentities.editor.toast.profileCreated')} testID="git-credentials-saved" /></If>
      <Each of={candidates()} key={credential => JSON.stringify([credential.host, credential.username])}>{(credential, index) => <SettingsRow
        label={credential().host.split('/').length >= 3 ? credential().host.split('/').at(-1) : credential().host}
        description={credential().host.includes('/') ? credential().host : credential().username}
        separated={index() > 0 || state().saved || !!state().issue && !state().draft}>
        <Button testID={`git-credential-import-${credential().host}-${credential().username}`} class="min-h-9 justify-center"
          disabled={disabled() || state().credentials.failed || state().profiles.failed || !!state().draft} onPress={() => controller.begin(credential())}>
          <Text class="text-foreground">{t('settings.gitIdentities.page.actions.import')}</Text>
        </Button>
      </SettingsRow>}</Each>
    </SettingsGroup>
    </SettingsTarget>
    <NativeSheet testID="git-credential-editor" open={!!state().draft} detents={[.85, 1]}
      closeOnSwipe={false} closeOnEscape={false} closeOnBackdropPress={false} popupClass="bg-background"
      onOpenChange={event => { if (!event.open) controller.cancel(); }}>
      <Scroll class="flex-1" keyboardShouldPersistTaps="handled" contentStyle={settingsPageContent()}>
        <SettingsActionHeader actions={<Button testID="git-credential-save" class={settingsAction} disabled={disabled()} onPress={() => { void controller.save(); }}>
          <Text class="text-foreground">{t('settings.gitIdentities.editor.actions.create')}</Text>
        </Button>}><Text class="text-sm text-foreground">{t('settings.gitIdentities.editor.title.importCredential')}</Text></SettingsActionHeader>
        <If when={!!state().issue}><Text testID="git-credentials-error" class="text-sm text-destructive">{error()}</Text></If>
        <GitIdentityFields draft={state().draft ?? {}} importing disabled={disabled()} onChange={controller.edit} onSignCommits={controller.setSignCommits} />
        <View class="flex-row flex-wrap justify-end gap-2">
          <If when={!!state().pending || state().issue === 'read'}><Button testID="git-credential-editor-refresh" class={settingsAction} disabled={refreshDisabled()} onPress={refresh}><Text class="text-foreground">{t('settings.usage.sidebar.actions.refreshTitle')}</Text></Button></If>
          <If when={!!state().pending && state().inspected}><Button testID="git-credential-accept-state" class={settingsAction} disabled={refreshDisabled()} onPress={() => controller.acknowledgeUnknown()}><Text class="text-foreground">{t('settings.github.native.accept')}</Text></Button></If>
          <Button testID="git-credential-cancel" class="min-h-9 justify-center" disabled={disabled()} onPress={() => controller.cancel()}><Text class="text-foreground">{t('settings.common.actions.cancel')}</Text></Button>
        </View>
      </Scroll>
    </NativeSheet>
  </>;
}
