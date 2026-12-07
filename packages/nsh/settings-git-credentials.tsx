import { safeArea, Scroll, View, type ViewRef } from 'nsh';
import { t } from './i18n';
import { SettingsActionButton, SettingsConfirmButton, SettingsEditorSheetHeader, SettingsErrorToast, SettingsGroup, SettingsRow, settingsCanvasStyle, settingsPageContent } from './settings-controls';
import { SettingsTarget } from './settings-target';
import { NativeSheet } from './native-sheet';
import { gitSettingsNativeRequest, useGitSettingsLane } from './settings-github';
import { createSettingsGitCredentials, unimportedGitCredentials, type GitCredentialsDependencies, type GitCredentialsState } from './settings-git-credentials-core';
import { GitIdentityFields } from './settings-git-fields';

export const settingsGitCredentialsSearchTarget = 'git.discovered-credentials';
export const settingsGitCredentialsSearchItem = { page: 'git', id: settingsGitCredentialsSearchTarget, title: 'settings.gitIdentities.page.discoveredCredentials.title', keywords: 'git credentials token import discovered 凭据 导入' } as const;
const ISSUE_KEYS = { unknown: 'settings.github.native.unknown', duplicate: 'settings.github.native.duplicate', source: 'settings.github.native.identity', required: 'settings.gitIdentities.editor.toast.userNameEmailRequired', host: 'settings.gitIdentities.editor.toast.hostRequiredForToken', signing: 'settings.gitIdentities.editor.toast.signingKeyRequired', read: 'settings.nsh.about.versionFailed' } as const;

/** Discovered metadata is never a token input. Editing a profile does not read/copy the source credential. */
export function SettingsGitCredentials(props: { active: boolean; target?: string; onReveal?: (node: ViewRef) => void; onSaved?: () => void; dependencies?: GitCredentialsDependencies; id?: () => string }) {
  const createID = props.id ?? (() => `profile-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`);
  const { controller, state, active } = useGitSettingsLane<GitCredentialsState, GitCredentialsDependencies, ReturnType<typeof createSettingsGitCredentials>>({
    active: () => props.active === true, create: createSettingsGitCredentials,
    injected: props.dependencies ? { ...props.dependencies, onSaved: () => { props.dependencies!.onSaved?.(); props.onSaved?.(); } } : undefined,
    buildDeps: (current, op, changed) => ({ current, changed, id: createID, request: gitSettingsNativeRequest(current, op?.scope ?? null), onSaved: () => props.onSaved?.() }),
  });
  const candidates = () => { const { credentials, profiles } = state(); return credentials.value && profiles.value ? unimportedGitCredentials(credentials.value, profiles.value) : []; };
  const disabled = () => !active() || state().busy || state().refreshing || !!state().pending;
  const refreshDisabled = () => !active() || state().busy || state().refreshing;
  const error = () => t(state().issue ? ISSUE_KEYS[state().issue!] : 'settings.nsh.about.versionFailed');
  const refresh = () => { void controller.refresh(); };

  return <>
    <SettingsTarget id={settingsGitCredentialsSearchTarget} target={props.target} onReveal={props.onReveal}>
      <SettingsGroup label={t('settings.gitIdentities.page.discoveredCredentials.title')}>
        <If when={state().credentials.failed || state().profiles.failed}><SettingsRow layout="stacked"><SettingsActionButton testID="git-credentials-refresh" disabled={refreshDisabled()} label={t('chat.questionDelegate.retry')} onPress={refresh} /></SettingsRow></If>
        <If when={!!state().issue && !state().draft}><SettingsRow label={error()} testID="git-credentials-error" /></If>
        <If when={state().saved}><SettingsRow label={t('settings.gitIdentities.editor.toast.profileCreated')} testID="git-credentials-saved" /></If>
        <Each of={candidates()} key={c => JSON.stringify([c.host, c.username])}>{(c, i) => <SettingsRow
          label={c().host.split('/').length >= 3 ? c().host.split('/').at(-1) : c().host}
          description={c().host.includes('/') ? c().host : c().username}
          separated={i() > 0 || state().saved || (!!state().issue && !state().draft)}>
          <SettingsActionButton testID={`git-credential-import-${c().host}-${c().username}`} compact disabled={disabled() || state().credentials.failed || state().profiles.failed || !!state().draft} label={t('settings.gitIdentities.page.actions.import')} onPress={() => controller.begin(c())} />
        </SettingsRow>}</Each>
      </SettingsGroup>
    </SettingsTarget>
    <NativeSheet testID="git-credential-editor" open={!!state().draft} detents={[.85, 1]} closeOnSwipe={false} closeOnEscape={false} closeOnBackdropPress={false} popupStyle={settingsCanvasStyle()} onOpenChange={e => { if (!e.open) controller.cancel(); }}>
      <SettingsEditorSheetHeader title={t('settings.gitIdentities.editor.title.importCredential')} closeTestID="git-credential-cancel" onClose={() => controller.cancel()} closeDisabled={disabled()}
        actions={<SettingsConfirmButton testID="git-credential-save" label={t('settings.gitIdentities.editor.actions.create')} disabled={disabled()} onPress={() => { void controller.save(); }} />} />
      <Scroll class="flex-1" keyboardShouldPersistTaps="handled" contentStyle={settingsPageContent(safeArea().bottom)}>
        <GitIdentityFields draft={state().draft ?? {}} importing disabled={disabled()} onChange={controller.edit} onSignCommits={controller.setSignCommits} />
        <View class="flex-row flex-wrap justify-end gap-2">
          <If when={!!state().pending || state().issue === 'read'}><SettingsActionButton testID="git-credential-editor-refresh" disabled={refreshDisabled()} label={t('chat.questionDelegate.retry')} onPress={refresh} /></If>
          <If when={!!state().pending && state().inspected}><SettingsActionButton testID="git-credential-accept-state" disabled={refreshDisabled()} label={t('settings.github.native.accept')} onPress={() => controller.acknowledgeUnknown()} /></If>
        </View>
      </Scroll>
      <SettingsErrorToast testID="git-credentials-error" title={state().issue ? error() : null} />
    </NativeSheet>
  </>;
}
