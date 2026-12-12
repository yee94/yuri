import { Image, openUrl, platform, Text, View, type ViewRef } from 'nsh';
import { token } from './appearance-colors';
import { Button } from 'nsh/base';
import { t } from './i18n';
import { bindRawRequest } from './runtime';
import { Icon } from './Icon';
import { SettingsActionButton, SettingsErrorToast, SettingsField, SettingsGroup, SettingsRow, settingsPalette, settingsType, useSettingsLaneController } from './settings-controls';
import { app } from './state';
import { SettingsTarget } from './settings-target';
import { createSettingsGitHub, type GitHubDependencies, type GitHubState } from './settings-github-core';
import { gitSettingsResponse, type GitHubUser, type GitSettingsRequest } from './settings-github-protocol';

const isDesktop = () => platform?.desktop === true;

export const settingsGitHubSearchTarget = 'git.github-account';
export const settingsGitHubSearchItem = { page: 'git', id: settingsGitHubSearchTarget, title: 'settings.github.page.oauth.title', keywords: 'GitHub OAuth device account CLI 账户 授权' } as const;
export const useGitSettingsLane = useSettingsLaneController;

export function gitSettingsNativeRequest(current: () => boolean, scope = app.runtimeScope()): GitSettingsRequest {
  const send = bindRawRequest(scope);
  return async (path, method = 'GET', body) => {
    if (!current()) throw new Error('Inactive Git settings scope');
    const result = await send(path, method, body);
    if (!current()) throw new Error('Inactive Git settings scope');
    return gitSettingsResponse(result);
  };
}

function GitHubAvatar(props: { user?: GitHubUser; small?: boolean }) {
  const size = () => props.small ? 24 : 40;
  return <View class="shrink-0 items-center justify-center border overflow-hidden" style={{ backgroundColor: token('muted'), borderColor: token('border'), width: size(), height: size(), borderRadius: size() / 2 }}>
    <If when={!!props.user?.avatarUrl} else={<Icon name="github-fill" size={props.small ? 12 : 16} color={token('muted-foreground')} />}>
      <Image src={props.user?.avatarUrl || ''} style={{ width: size(), height: size() }} accessibilityLabel={props.user?.login ? t('settings.github.page.avatarAlt.withLogin', { login: props.user.login }) : t('settings.github.page.avatarAlt.fallback')} />
    </If>
  </View>;
}

const CANCEL_KEYS = { stopping: 'settings.github.native.cancelling', unknown: 'settings.github.native.cancelUnknown', unsupported: 'settings.github.native.unsupported', cancelled: 'settings.github.native.cancelled' } as const;

/** Fragment owned by the Git page's Scroll/NavPage. Route owner passes actual top-route active. */
export function SettingsGitHub(props: { active: boolean; target?: string; onReveal?: (node: ViewRef) => void; dependencies?: GitHubDependencies; open?: GitHubDependencies['open'] }) {
  const open = props.open ?? (async (url: string) => (await openUrl(url)).opened);
  const { controller, state, active } = useSettingsLaneController<GitHubState, GitHubDependencies, ReturnType<typeof createSettingsGitHub>>({
    active: () => props.active === true, injected: props.dependencies, create: createSettingsGitHub,
    buildDeps: (current, op, changed) => ({
      current, changed, request: gitSettingsNativeRequest(current, op?.scope ?? null),
      open: async url => current() && (await open(url)) && current(),
    }),
  });
  const disabled = () => !active() || state().busy || state().refreshing || state().exchanging || state().needsReadback || !!state().pending || !!state().flow || !state().status;
  const status = () => state().status, cli = () => status()?.ghCli;
  const currentAccount = () => status()?.accounts.find(a => a.current);
  const others = () => status()?.accounts.filter(a => !a.current) ?? [];
  const readback = () => state().issue === 'read' || state().needsReadback, hasFeedback = () => readback() || !!state().cancellation;
  const issueText = () => {
    const issue = state().issue;
    if (issue === 'unknown' || issue === 'expired' || issue === 'denied' || issue === 'identity' || issue === 'unsupported') return t(`settings.github.native.${issue}`);
    return t(issue === 'read' ? 'settings.nsh.about.versionFailed' : issue === 'open' ? 'settings.providers.page.toast.oauthStartFailed' : 'settings.github.page.toast.startConnectFailed');
  };
  const connect = () => { void controller.connect(); }, toggleCli = () => { void controller.setCliDisabled(!cli()?.disabled); };

  return <>
    <SettingsErrorToast testID="github-error" title={state().issue ? issueText() : null} />
    <SettingsTarget id={settingsGitHubSearchTarget} target={props.target} onReveal={props.onReveal}>
      <SettingsGroup
        label={t('settings.github.page.oauth.title')}
        actions={<If when={status()?.connected}><SettingsActionButton testID="github-connect" compact icon="add" disabled={disabled()} label={t('settings.github.page.actions.addAccount')} onPress={connect} /></If>}
      >
        <If when={readback()}>
          <SettingsRow description={issueText()}>
            <SettingsActionButton testID="github-refresh" compact icon="refresh" disabled={!active() || state().refreshing || state().busy} label={t('chat.questionDelegate.retry')} onPress={() => { void controller.refresh(); }} />
          </SettingsRow>
        </If>
        <If when={!!state().cancellation}><SettingsRow separated={readback()} testID="github-cancellation" description={t(CANCEL_KEYS[state().cancellation!])} /></If>
        <If when={!!status()}>
          <If when={status()?.connected} else={<SettingsRow layout="stacked" separated={hasFeedback()}>
            <View class="flex-row items-center justify-between gap-3">
              <Text testID="github-current" class="flex-1 min-w-0" style={{ ...settingsType('label'), color: settingsPalette().label }}>{t('settings.github.page.status.notConnected')}</Text>
              <SettingsActionButton testID="github-connect" compact disabled={disabled()} label={t('settings.github.page.actions.connect')} onPress={connect} />
            </View>
          </SettingsRow>}>
            <SettingsRow layout="stacked" separated={hasFeedback()}>
              <View class="flex-row items-center gap-3">
                <GitHubAvatar user={status()?.user} />
                <View class="flex-1 min-w-0">
                  <Text testID="github-current" style={{ ...settingsType('label'), color: settingsPalette().label, numberOfLines: 1 }}>{status()?.user?.name?.trim() || status()?.user?.login || t('settings.github.page.label.unknownUser')}</Text>
                  <Text style={{ ...settingsType('helper'), color: settingsPalette().secondaryLabel, numberOfLines: 1 }}>{[status()?.user?.login, status()?.user?.email, t(cli()?.active ? 'settings.github.page.accountSource.cli' : 'settings.github.page.accountSource.oauth')].filter(Boolean).join(' · ')}</Text>
                  <If when={!!status()?.scope}><Text style={{ ...settingsType('helper'), color: settingsPalette().secondaryLabel }}>{t('settings.github.page.label.scopes', { value: status()?.scope || '' })}</Text></If>
                  <If when={cli()?.active}><Text style={{ ...settingsType('helper'), color: settingsPalette().secondaryLabel }}>{t('settings.github.page.ghCli.activeDescription')}</Text></If>
                </View>
                <View class="flex-row items-center gap-2 shrink-0">
                  <If when={cli()?.active && cli()?.available}><SettingsActionButton testID="github-cli-toggle" compact disabled={disabled()} label={t('settings.github.page.ghCli.actions.disable')} onPress={toggleCli} /></If>
                  <If when={currentAccount()?.source === 'oauth'}><SettingsActionButton testID="github-remove" compact destructive disabled={disabled()} label={t('settings.github.page.actions.disconnect')} onPress={() => { const a = currentAccount(); if (a) controller.requestRemoval(a); }} /></If>
                </View>
              </View>
            </SettingsRow>
          </If>
          <If when={!!others().length}><SettingsRow layout="stacked" separated label={t('settings.github.page.label.otherAccounts')}>
            <Each of={others()} key={a => JSON.stringify([a.source, a.id])}>{a => <View class="min-w-0 flex-row items-center gap-2.5">
              <GitHubAvatar user={a().user} small />
              <View class="flex-1 min-w-0">
                <Text style={{ ...settingsType('label'), color: settingsPalette().label, numberOfLines: 1 }}>{a().user.name?.trim() || a().user.login}</Text>
                <Text style={{ ...settingsType('helper'), color: settingsPalette().secondaryLabel, numberOfLines: 1 }}>{a().user.login} · {t(a().source === 'gh-cli' ? 'settings.github.page.accountSource.cli' : 'settings.github.page.accountSource.oauth')}</Text>
              </View>
              <SettingsActionButton testID={`github-activate-${a().source}-${a().id}`} compact disabled={disabled()} label={t('settings.github.page.actions.switchTo')} onPress={() => { void controller.activate(a()); }} />
              <If when={a().source === 'oauth'}>
                <Button
                  testID={`github-remove-${a().source}-${a().id}`}
                  hoverStyle={{ backgroundColor: token('accent') }} class={isDesktop() ? 'size-7 rounded-lg items-center justify-center disabled:opacity-40' : 'size-9 items-center justify-center disabled:opacity-40'}
                  accessibilityLabel={t('settings.common.actions.delete')}
                  disabled={disabled()}
                  onPress={() => controller.requestRemoval(a())}
                >
                  <Icon name="delete-bin" size={isDesktop() ? 14 : 16} color={token('destructive')} />
                </Button>
              </If>
            </View>}</Each>
          </SettingsRow></If>
        </If>
        <If when={!!state().pending && state().reconciled}>
          <SettingsRow separated>
            <SettingsActionButton testID="github-accept-state" compact disabled={!active() || state().busy || state().refreshing || state().exchanging} label={t('settings.github.native.accept')} onPress={() => controller.acknowledgeUnknown()} />
          </SettingsRow>
        </If>
      </SettingsGroup>
    </SettingsTarget>
    <If when={!!state().flow}><SettingsField testID="github-flow" label={t('settings.github.page.flow.title')} description={t('settings.github.page.flow.description')} layout="stacked">
      <If when={!state().flow?.cancellable}><Text style={{ ...settingsType('helper'), color: settingsPalette().secondaryLabel }}>{t('settings.github.native.unsupported')}</Text></If>
      <View class="flex-row items-center justify-between gap-3">
        <View class="px-3 py-1.5 rounded-lg" style={{ backgroundColor: settingsPalette().inset }}>
          <Text testID="github-user-code" class="font-mono text-base font-semibold" style={{ color: settingsPalette().label, letterSpacing: 2 }}>{state().flow?.userCode}</Text>
        </View>
        <SettingsActionButton testID="github-open" compact disabled={!active()} label={t('settings.github.page.actions.openGithub')} onPress={() => { void controller.open(); }} />
      </View>
      <View class="flex-row items-center justify-between gap-3">
        <Text class="flex-1 min-w-0" style={{ ...settingsType('helper'), color: settingsPalette().secondaryLabel }}>{t('settings.github.page.flow.waiting')}</Text>
        <SettingsActionButton testID="github-cancel" compact disabled={!active()} label={t('settings.common.actions.cancel')} onPress={() => { void controller.cancel(); }} />
      </View>
    </SettingsField></If>
    <If when={!!state().removal}><SettingsField testID="github-delete-confirmation" layout="stacked" label={`${t('settings.github.page.actions.disconnect')} · ${state().removal?.user.login ?? ''} · ${t('settings.github.page.accountSource.oauth')}`} description={t('settings.github.native.removeHint')}>
      <View class="flex-row items-center justify-end gap-2">
        <SettingsActionButton testID="github-delete-cancel" compact disabled={state().busy} label={t('settings.common.actions.cancel')} onPress={() => controller.cancelRemoval()} />
        <SettingsActionButton testID="github-delete-confirm" compact destructive disabled={!active() || state().busy} label={t('settings.common.actions.delete')} onPress={() => { void controller.confirmRemoval(); }} />
      </View>
    </SettingsField></If>
    <If when={cli()?.available && (!cli()?.active || !status()?.connected)}>
      <SettingsGroup label={t('settings.github.page.ghCli.title')}>
        <SettingsRow description={t(cli()?.disabled ? 'settings.github.page.ghCli.disabledDescription' : 'settings.github.page.ghCli.fallbackDescription')}>
          <SettingsActionButton testID="github-cli-toggle" compact disabled={disabled()} label={t(cli()?.disabled ? 'settings.github.page.ghCli.actions.enable' : 'settings.github.page.ghCli.actions.disable')} onPress={toggleCli} />
        </SettingsRow>
      </SettingsGroup>
    </If>
  </>;
}
