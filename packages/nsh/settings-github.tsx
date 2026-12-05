import { cleanup, effect, Image, lifecycle, openUrl, signal, Text, token, untracked, View, type ViewRef } from 'nsh';
import { Button } from 'nsh/base';
import { t } from './i18n';
import { bindRawRequest } from './runtime';
import { Icon } from './Icon';
import { SettingsErrorToast, SettingsField, SettingsGroup, SettingsRow, settingsAction, settingsActionCompact, settingsPageLifetime, type SettingsOperation } from './settings-controls';
import { app } from './state';
import { SettingsTarget } from './settings-target';
import { createSettingsGitHub, type GitHubDependencies, type GitHubState } from './settings-github-core';
import { gitSettingsResponse, type GitHubUser, type GitSettingsRequest } from './settings-github-protocol';

export const settingsGitHubSearchTarget = 'git.github-account';
export const settingsGitHubSearchItem = { page: 'git', id: settingsGitHubSearchTarget, title: 'settings.github.page.oauth.title', keywords: 'GitHub OAuth device account CLI 账户 授权' } as const;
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
  return <View class="shrink-0 items-center justify-center bg-muted border border-border overflow-hidden"
    style={{ width: size(), height: size(), borderRadius: size() / 2 }}>
    <If when={!!props.user?.avatarUrl}
      else={<Icon name="github-fill" size={props.small ? 12 : 16} color={token('muted-foreground')} />}>
      <Image src={props.user?.avatarUrl || ''} style={{ width: size(), height: size() }}
        accessibilityLabel={props.user?.login ? t('settings.github.page.avatarAlt.withLogin', { login: props.user.login }) : t('settings.github.page.avatarAlt.fallback')} />
    </If>
  </View>;
}

/** Fragment owned by the Git page's Scroll/NavPage. Route owner passes actual top-route active. */
export function SettingsGitHub(props: { active: boolean; target?: string; onReveal?: (node: ViewRef) => void; dependencies?: GitHubDependencies; open?: GitHubDependencies['open'] }) {
  const lifetime = settingsPageLifetime(() => props.active === true && lifecycle() === 'active');
  const open = props.open ?? (async (url: string) => (await openUrl(url)).opened);
  // Each assigned lane owns one raw sender; replacement never redirects lease cleanup.
  let authority: object | null = null;
  const dependencies = (op: SettingsOperation | null): GitHubDependencies => {
    const token = {}; authority = token;
    const current = () => authority === token && op?.current() === true;
    return { current, request: gitSettingsNativeRequest(current, op?.scope ?? null),
      open: async url => { if (!current()) return false; const opened = await open(url); return current() && opened; },
    };
  };
  const deps: GitHubDependencies = props.dependencies ?? dependencies(lifetime.operation());
  const controller = createSettingsGitHub({ ...deps, changed: next => { state.set(next); deps.changed?.(next); } });
  const state = signal<GitHubState>(controller.state());
  const current = () => props.dependencies ? deps.current() : lifetime.current();
  const active = () => props.active === true && lifecycle() === 'active' && current();
  const disabled = () => !active() || state().busy || state().refreshing || state().exchanging || state().needsReadback || !!state().pending || !!state().flow || !state().status;
  const currentAccount = () => state().status?.accounts.find(account => account.current);
  let assigned = lifetime.operation();
  effect(() => {
    const visible = active(), op = visible ? lifetime.operation() : null;
    untracked(() => {
      if (!props.dependencies && assigned !== op) {
        assigned = op; controller.replaceLane({ ...dependencies(op), changed: next => state.set(next) });
      }
      void controller.setActive(visible);
    });
  });
  cleanup(() => controller.dispose());
  const issueText = () => {
    const issue = state().issue;
    if (issue === 'unknown' || issue === 'expired' || issue === 'denied' || issue === 'identity' || issue === 'unsupported') return t(`settings.github.native.${issue}`);
    return t(issue === 'read' ? 'settings.nsh.about.versionFailed' : issue === 'open' ? 'settings.providers.page.toast.oauthStartFailed' : 'settings.github.page.toast.startConnectFailed');
  };
  const status = () => state().status;
  const cli = () => status()?.ghCli;
  const others = () => status()?.accounts.filter(account => !account.current) ?? [];
  const readback = () => state().issue === 'read' || state().needsReadback;
  const hasFeedback = () => readback() || !!state().cancellation;
  const connect = () => { void controller.connect(); };
  const toggleCli = () => { void controller.setCliDisabled(!cli()?.disabled); };
  return <><SettingsErrorToast testID="github-error" title={state().issue ? issueText() : null} />
    <SettingsTarget id={settingsGitHubSearchTarget} target={props.target} onReveal={props.onReveal}>
    <SettingsGroup label={t('settings.github.page.oauth.title')}>
      <If when={readback()}><SettingsRow layout="stacked">
        <Button testID="github-refresh" class={settingsAction} disabled={!active() || state().refreshing || state().busy} onPress={() => { void controller.refresh(); }}><Text class="text-sm font-medium text-foreground">{t('chat.questionDelegate.retry')}</Text></Button>
      </SettingsRow></If>
      <If when={!!state().cancellation}><SettingsRow separated={readback()} testID="github-cancellation" description={t(state().cancellation === 'stopping' ? 'settings.github.native.cancelling' : state().cancellation === 'unknown' ? 'settings.github.native.cancelUnknown' : state().cancellation === 'unsupported' ? 'settings.github.native.unsupported' : 'settings.github.native.cancelled')} /></If>
      <If when={!!state().status}>
        <If when={status()?.connected} else={<SettingsRow layout="stacked" separated={hasFeedback()}>
          <Text testID="github-current" class="text-sm text-foreground">{t('settings.github.page.status.notConnected')}</Text>
          <Button testID="github-connect" class={settingsAction} disabled={disabled()} onPress={connect}><Text class="text-sm font-medium text-foreground">{t('settings.github.page.actions.connect')}</Text></Button>
        </SettingsRow>}>
          <SettingsRow layout="stacked" separated={hasFeedback()}>
            <View class="flex-row items-center gap-3">
              <GitHubAvatar user={status()?.user} />
              <View class="flex-1 min-w-0">
                <Text testID="github-current" class="text-sm text-foreground">{status()?.user?.name?.trim() || status()?.user?.login || t('settings.github.page.label.unknownUser')}</Text>
                <Text class="text-xs text-muted-foreground">{[status()?.user?.login, status()?.user?.email, t(cli()?.active ? 'settings.github.page.accountSource.cli' : 'settings.github.page.accountSource.oauth')].filter(Boolean).join(' · ')}</Text>
                <If when={!!status()?.scope}><Text class="text-xs text-muted-foreground">{t('settings.github.page.label.scopes', { value: status()?.scope || '' })}</Text></If>
                <If when={cli()?.active}><Text class="text-xs text-muted-foreground">{t('settings.github.page.ghCli.activeDescription')}</Text></If>
              </View>
            </View>
            <If when={cli()?.active && cli()?.available}><Button testID="github-cli-toggle" class={settingsAction} disabled={disabled()} onPress={toggleCli}><Text class="text-sm font-medium text-foreground">{t('settings.github.page.ghCli.actions.disable')}</Text></Button></If>
            <If when={currentAccount()?.source === 'oauth'}><Button testID="github-remove" class={settingsAction} disabled={disabled()} onPress={() => { const account = currentAccount(); if (account) controller.requestRemoval(account); }}><Text class="text-sm font-medium text-destructive">{t('settings.github.page.actions.disconnect')}</Text></Button></If>
          </SettingsRow>
        </If>
        <If when={!!others().length}><SettingsRow layout="stacked" separated label={t('settings.github.page.label.otherAccounts')}>
          <Each of={others()} key={account => JSON.stringify([account.source, account.id])}>{account => <View class="min-w-0 flex-row items-center gap-2">
            <GitHubAvatar user={account().user} small />
            <View class="flex-1 min-w-0">
              <Text class="text-sm text-foreground" style={{ numberOfLines: 1 }}>{account().user.name?.trim() || account().user.login}</Text>
              <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>{account().user.login} · {t(account().source === 'gh-cli' ? 'settings.github.page.accountSource.cli' : 'settings.github.page.accountSource.oauth')}</Text>
            </View>
            <Button testID={`github-activate-${account().source}-${account().id}`} class={settingsActionCompact} disabled={disabled()} onPress={() => { void controller.activate(account()); }}><Text class="text-sm font-medium text-foreground">{t('settings.github.page.actions.switchTo')}</Text></Button>
            <If when={account().source === 'oauth'}><Button testID={`github-remove-${account().source}-${account().id}`} class="size-9 items-center justify-center" accessibilityLabel={t('settings.common.actions.delete')} disabled={disabled()} onPress={() => controller.requestRemoval(account())}><Icon name="delete-bin" color={token('destructive')} /></Button></If>
          </View>}</Each>
        </SettingsRow></If>
        <If when={status()?.connected}><SettingsRow layout="stacked" separated>
          <Button testID="github-connect" class={settingsAction} disabled={disabled()} onPress={connect}><Text class="text-sm font-medium text-foreground">{t('settings.github.page.actions.addAccount')}</Text></Button>
        </SettingsRow></If>
        <SettingsRow description={t('settings.github.native.removeHint')} layout="stacked" separated />
      </If>
      <If when={!!state().pending && state().reconciled}><SettingsRow layout="stacked" separated><Button testID="github-accept-state" class={settingsAction} disabled={!active() || state().busy || state().refreshing || state().exchanging} onPress={() => controller.acknowledgeUnknown()}><Text class="text-sm font-medium text-foreground">{t('settings.github.native.accept')}</Text></Button></SettingsRow></If>
    </SettingsGroup>
    </SettingsTarget>
    <If when={!!state().flow}><SettingsField testID="github-flow" label={t('settings.github.page.flow.title')} description={t('settings.github.page.flow.description')} layout="stacked">
        <If when={!state().flow?.cancellable}><Text class="text-xs text-muted-foreground">{t('settings.github.native.unsupported')}</Text></If>
        <Text testID="github-user-code" class="font-mono text-xl text-foreground">{state().flow?.userCode}</Text>
        <Button testID="github-open" class={settingsAction} disabled={!active()} onPress={() => { void controller.open(); }}><Text class="text-sm font-medium text-foreground">{t('settings.github.page.actions.openGithub')}</Text></Button>
        <Text class="text-xs text-muted-foreground">{t('settings.github.page.flow.waiting')}</Text>
        <Button testID="github-cancel" class={settingsAction} disabled={!active()} onPress={() => { void controller.cancel(); }}><Text class="text-sm font-medium text-foreground">{t('settings.common.actions.cancel')}</Text></Button>
    </SettingsField></If>
    <If when={!!state().removal}><SettingsField testID="github-delete-confirmation" layout="stacked"
      label={`${t('settings.github.page.actions.disconnect')} · ${state().removal?.user.login ?? ''} · ${t('settings.github.page.accountSource.oauth')}`}
      description={t('settings.github.native.removeHint')}>
        <Button testID="github-delete-confirm" class={settingsAction} disabled={!active() || state().busy} onPress={() => { void controller.confirmRemoval(); }}><Text class="text-sm font-medium text-destructive">{t('settings.common.actions.delete')}</Text></Button>
        <Button testID="github-delete-cancel" class={settingsAction} disabled={state().busy} onPress={() => controller.cancelRemoval()}><Text class="text-sm font-medium text-foreground">{t('settings.common.actions.cancel')}</Text></Button>
    </SettingsField></If>
    <If when={cli()?.available && (!cli()?.active || !status()?.connected)}>
      <SettingsGroup label={t('settings.github.page.ghCli.title')}>
        <SettingsRow layout="stacked" description={t(cli()?.disabled ? 'settings.github.page.ghCli.disabledDescription' : 'settings.github.page.ghCli.fallbackDescription')}>
          <Button testID="github-cli-toggle" class={settingsAction} disabled={disabled()} onPress={toggleCli}>
            <Text class="text-sm font-medium text-foreground">{t(cli()?.disabled ? 'settings.github.page.ghCli.actions.enable' : 'settings.github.page.ghCli.actions.disable')}</Text>
          </Button>
        </SettingsRow>
      </SettingsGroup>
    </If>
  </>;
}
