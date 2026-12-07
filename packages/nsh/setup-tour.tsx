import { cleanup, computed, effect, Image, lifecycle, openUrl, Scroll, Text, untracked, View, type JSX } from 'nsh';
import { Button, TextView } from 'nsh/base';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { nativeCodeTextViewStyles } from './appearance';
import doubao from './assets/model-icons/doubao.svg';
import anthropic from './assets/provider-logos/anthropic.svg';
import deepseek from './assets/provider-logos/deepseek.svg';
import copilot from './assets/provider-logos/github-copilot.svg';
import google from './assets/provider-logos/google.svg';
import magpie from './assets/provider-logos/magpie.svg';
import openai from './assets/provider-logos/openai.svg';
import openrouter from './assets/provider-logos/openrouter.svg';
import { Icon } from './Icon';
import { t } from './i18n';
import { createStore } from './kit';
import { NativeSheet as Sheet } from './native-sheet';
import { NavPage } from './navigation-page';
import { SettingsGroup, SettingsRow, settingsAction, settingsCanvasStyle, settingsPageContent, settingsPalette } from './settings-controls';
import { createSetupTour, setupTourHasPlugin, setupTourPlugins, setupTourProviders, setupTourSteps, type SetupTourController, type SetupTourMetadata, type SetupTourSnapshot, type SetupTourStep } from './setup-tour-core';
import type { SetupTourLane } from './setup-tour-operation';
import { app, captureHostOperation } from './state';

export type SetupTourDetail = { kind: 'provider'; providerID?: string } | { kind: 'voice'; section: 'asr' | 'tts' | 'doubao' };
const logos = { openai, anthropic, google, 'github-copilot': copilot, deepseek, openrouter };
const stepKeys: Record<SetupTourStep, I18nKey> = { models: 'tour.models', plugins: 'tour.plugins', voice: 'tour.voice' };

/** Capture once at route/controller construction, never at press/retry time. */
export function createNativeSetupTour(input: { directory?: string; step?: SetupTourStep; onMove?: (step: SetupTourStep) => void; onClose?: () => void; operation?: ReturnType<typeof captureHostOperation> }) {
  const conn = app.connection(), hostID = conn?.id, origin = conn?.url, authorizationID = conn?.authorizationID;
  let retiredIdentity = false;
  const identityCurrent = () => { if (hostID !== app.connection()?.id || origin !== app.connection()?.url || authorizationID !== app.connection()?.authorizationID) retiredIdentity = true; return !retiredIdentity; };
  const operation = input.operation ?? captureHostOperation();
  const tour = createSetupTour({ ...input, send: operation.request, displayCurrent: identityCurrent, current: () => identityCurrent() && operation.current() });
  return {
    ...tour,
    async replaceLane(next: ReturnType<typeof captureHostOperation> | SetupTourLane) {
      if (!identityCurrent()) { tour.dispose(); return false; }
      if (!next.current()) return false;
      await tour.replaceLane({ send: 'request' in next ? next.request : next.send, current: () => identityCurrent() && next.current() });
      return tour.current();
    },
  };
}

/** Owns one native NavPage, not a NavStack or a WebView. Main keeps the controller
 * across pushed settings pages and supplies real top-route activity. */
export function NativeSetupTourPage(props: { controller: SetupTourController; active: boolean; onOpenDetail: (detail: SetupTourDetail) => void; onOpenReadmeLink: (url: string) => Promise<void> }) {
  const [ui, setUi] = createStore({ state: props.controller.snapshot() as SetupTourSnapshot, readme: null as SetupTourMetadata | null, linkError: false });
  const selectedStep = computed(() => ui.state().step), writing = computed(() => ui.state().busy);
  const unsubscribe = props.controller.subscribe(value => setUi('state', value));
  cleanup(() => { unsubscribe(); props.controller.activate(false); });
  const active = () => props.active && lifecycle() === 'active' && props.controller.current(), blocked = () => !active() || ui.state().busy;
  effect(() => { const visible = active(); selectedStep(); const busy = writing(); untracked(() => { props.controller.activate(visible); if (!visible) setUi('readme', null); else if (!busy) void props.controller.refresh(); }); });
  const detail = (value: SetupTourDetail) => { if (!blocked()) { if (value.kind === 'provider') props.controller.selectProvider('other'); props.onOpenDetail(value); } };
  const runLink = async (work: () => Promise<void>) => { if (blocked()) return; setUi('linkError', false); try { await work(); } catch { if (active()) setUi('linkError', true); } };
  const docs = (url: string) => runLink(async () => { if (!(await openUrl(url)).opened) throw new Error('not-opened'); });
  const voiceGroup = (label: string, description: string, testID: string, cta: string, section: 'asr' | 'tts' | 'doubao', rowContent: JSX.Element, opts?: { rowDescription?: string; extraDisabled?: boolean }) => (
    <SettingsGroup label={label} description={description}>
      <SettingsRow layout="stacked" description={opts?.rowDescription}>{rowContent}</SettingsRow>
      <SettingsRow separated><Button testID={testID} class={settingsAction} disabled={blocked() || !!opts?.extraDisabled} onPress={() => detail({ kind: 'voice', section })}><Text class="text-foreground">{cta}</Text></Button></SettingsRow>
    </SettingsGroup>
  );

  return <NavPage testID="setup-tour-page" title={t('tour.title')} headerBackTitle="" overlayContent class="flex-1" style={settingsCanvasStyle()} fadeColor={settingsPalette().canvas} popOnBack={!ui.state().busy} onDismiss={() => props.controller.dismissNavigation()}>
    <Scroll class="flex-1" contentStyle={settingsPageContent()}>
      <Text class="text-sm text-muted-foreground">{t('tour.description')}</Text>
      <View class="flex-row flex-wrap gap-2"><Each of={setupTourSteps}>{step => <Button testID={`setup-tour-step-${step()}`} class={settingsAction + ' selected:bg-accent'} selected={ui.state().step === step()} disabled={blocked()} accessibilityLabel={t(stepKeys[step()])} onPress={() => props.controller.move(step())}><Text class="text-foreground">{setupTourSteps.indexOf(step()) + 1} · {t(stepKeys[step()])}</Text></Button>}</Each></View>
      <If when={!!ui.state().error || ui.linkError()}><View class="gap-2">
        <Text testID="setup-tour-error" class="text-sm text-destructive">{t(ui.state().error ?? 'tour.operationFailed', { names: ui.state().failedNames.join(', ') })}</Text>
        <Button testID="setup-tour-retry" class={settingsAction} disabled={blocked()} onPress={() => { setUi('linkError', false); void props.controller.refresh(); }}><Text class="text-foreground">{t('settings.plugins.status.retry')}</Text></Button>
      </View></If>
      <If when={ui.state().step === 'models'}>
        <SettingsGroup label={t('tour.models')} description={t('tour.magpieNote')}>
          <SettingsRow layout="stacked" description={t('tour.magpieDescription')}><Button testID="setup-tour-magpie" class="min-h-12 flex-row items-center gap-3" disabled={blocked()} accessibilityLabel="Magpie" selected={ui.state().provider === 'magpie'} onPress={() => props.controller.selectProvider(ui.state().provider === 'magpie' ? 'other' : 'magpie')}>
            <Icon name={ui.state().provider === 'magpie' ? 'checkbox-circle' : 'checkbox-blank'} /><Image src={magpie} style={{ width: 32, height: 32 }} /><Text class="text-base text-foreground">Magpie</Text><Text class="text-xs text-muted-foreground">{t('tour.recommended')}</Text>
          </Button></SettingsRow>
          <SettingsRow separated><Button class={settingsAction} disabled={blocked()} onPress={() => { void docs('https://usemagpie.ai/docs/start'); }}><Text class="text-foreground">{t('tour.docs')}</Text></Button></SettingsRow>
        </SettingsGroup>
        <SettingsGroup label="OpenCode">
          <Each of={setupTourProviders}>{(provider, index) => <SettingsRow layout="stacked" separated={index() > 0}><Button testID={`setup-tour-provider-${provider().id}`} class="flex-row items-center gap-3" disabled={blocked()} onPress={() => detail({ kind: 'provider', providerID: provider().id })}><Image src={logos[provider().id]} style={{ width: 24, height: 24 }} /><Text class="flex-1 text-sm text-foreground">{provider().name}</Text><Icon name="arrow-right-s" size={16} color={settingsPalette().chevron} /></Button></SettingsRow>}</Each>
          <SettingsRow separated>
            <Button testID="setup-tour-other-provider" class={settingsAction} disabled={blocked()} onPress={() => detail({ kind: 'provider' })}><Text class="text-foreground">{t('tour.otherProvider')}</Text></Button>
            <Button class={settingsAction} disabled={blocked()} onPress={() => { void docs('https://opencode.ai/docs/providers/'); }}><Text class="text-foreground">{t('tour.docs')}</Text></Button>
          </SettingsRow>
        </SettingsGroup>
      </If>
      <If when={ui.state().step === 'plugins'}>
        <Each of={setupTourPlugins.slice(1)}>{spec => {
          const meta = () => ui.state().metadata[spec()];
          return <SettingsGroup label={meta()?.name || spec()}>
            <SettingsRow layout="stacked">
              <Button testID={`setup-tour-plugin-${spec()}`} class="min-h-12 flex-row items-center gap-3" disabled={blocked()} accessibilityLabel={meta()?.name || spec()} selected={ui.state().selected.includes(spec())} onPress={() => props.controller.togglePlugin(spec())}>
                <Icon name={ui.state().selected.includes(spec()) ? 'checkbox-circle' : 'checkbox-blank'} /><If when={!!meta()?.icon}><Image src={meta()?.icon || ''} style={{ width: 30, height: 30 }} /></If><Text class="flex-1 text-foreground">{meta()?.name || spec()}</Text>
              </Button>
              <Text class="text-xs text-muted-foreground">{spec()}</Text>
              <If when={!!meta()?.latestVersion}><Text class="text-xs text-muted-foreground">{meta()?.latestVersion}</Text></If>
              <Text class="text-sm text-muted-foreground">{meta()?.description || (ui.state().loading ? '' : t('tour.metadataUnavailable'))}</Text>
              <If when={!!ui.state().entries && setupTourHasPlugin(ui.state().entries || [], spec())}><Text class="text-xs text-muted-foreground">{t('tour.saved')}</Text></If>
            </SettingsRow>
            <SettingsRow separated><Button testID={`setup-tour-readme-${spec()}`} class={settingsAction} disabled={blocked() || !meta()} onPress={() => setUi('readme', meta() || null)}><Text class="text-foreground">README</Text></Button></SettingsRow>
          </SettingsGroup>;
        }}</Each>
        <Button class={settingsAction} disabled={blocked()} onPress={() => { void docs('https://opencode.ai/docs/ecosystem/#plugins'); }}><Text class="text-foreground">{t('tour.morePlugins')}</Text></Button>
      </If>
      <If when={ui.state().step === 'voice'}>
        <Text class="text-base text-foreground">{t('tour.voiceHeading')}</Text><Text class="text-sm text-muted-foreground">{t('tour.voiceIntro')}</Text>
        {voiceGroup(t('settings.voice.page.section.speechRecognition'), t('tour.dictationDescription'), 'setup-tour-asr', t('tour.configureInput'), 'asr', <View class="flex-row flex-wrap items-center gap-2"><Image src={doubao} style={{ width: 20, height: 20 }} /><Text class="text-sm text-foreground">{t('settings.voice.volcengine.name')}</Text><Text class="text-sm text-muted-foreground">{t('settings.voice.page.provider.local')} · {t('settings.voice.page.provider.server')}</Text></View>)}
        {voiceGroup(t('tour.readAloudTitle'), t('tour.readAloudDescription'), 'setup-tour-tts', t('tour.configureReadAloud'), 'tts', <View class="flex-row flex-wrap items-center gap-2"><Image src={doubao} style={{ width: 20, height: 20 }} /><Text class="text-sm text-foreground">{t('settings.voice.volcengine.name')}</Text><Image src={openai} style={{ width: 20, height: 20 }} /><Text class="text-sm text-foreground">OpenAI</Text><Text class="text-sm text-muted-foreground">{t('settings.voice.page.provider.browser')} · {t('settings.voice.page.provider.custom')}</Text></View>)}
        {voiceGroup(t('settings.voice.volcengine.name'), t('tour.voiceQuota'), 'setup-tour-doubao', t('tour.configureVoice'), 'doubao', <View class="flex-row items-center gap-2"><Image src={doubao} style={{ width: 28, height: 28 }} /><Text class="text-xs text-muted-foreground">{t('tour.recommended')}</Text></View>, { rowDescription: t('tour.voiceAllowance'), extraDisabled: !ui.state().speech })}
      </If>
    </Scroll>
    <View class="flex-row flex-wrap justify-end gap-2 p-4" style={{ glassEffect: 'regular' }}>
      <Button testID="setup-tour-later" class={settingsAction} disabled={blocked()} onPress={() => props.controller.later()}><Text class="text-foreground">{t('tour.later')}</Text></Button>
      <Button testID="setup-tour-continue" class={settingsAction} disabled={blocked() || ((ui.state().step === 'models' || ui.state().step === 'plugins') && !ui.state().entries)} onPress={() => { void props.controller.proceed(); }}><Text class="text-foreground">{t(ui.state().step === 'voice' ? 'tour.finish' : 'tour.continue')}</Text></Button>
    </View>
    <Sheet testID="setup-tour-readme" open={!!ui.readme()} detents={[.85]} viewportDetents closeOnSwipe onOpenChange={event => { if (!event.open) setUi('readme', null); }} popupClass="rounded-t-3xl" popupStyle={settingsCanvasStyle()} backdropClass="bg-background/50">
      <Scroll class="flex-1" contentStyle={settingsPageContent()}><Text class="text-base text-foreground">{ui.readme()?.name} · README</Text><TextView markdown={ui.readme()?.readme || t('tour.metadataUnavailable')} selectable styles={nativeCodeTextViewStyles()} links="report" onLinkPress={event => { void runLink(async () => { if (!props.onOpenReadmeLink) throw new Error('Resource route unavailable'); await props.onOpenReadmeLink(event.url); }); }} class="text-foreground" /><If when={ui.linkError()}><Text class="text-sm text-destructive">{t('tour.operationFailed')}</Text></If><Button class={settingsAction} onPress={() => setUi('readme', null)}><Text class="text-foreground">{t('onboarding.common.actions.back')}</Text></Button></Scroll>
    </Sheet>
  </NavPage>;
}
