import { cleanup, effect, lifecycle, platform, signal, Text, untracked, View, type ViewRef } from 'nsh';
import { Progress, Radio, RadioGroup } from 'nsh/base';
import { nativeDensity } from './appearance';
import { t } from './i18n';
import type { request } from './runtime';
import { confirmSettingsAction, SettingsActionButton, SettingsErrorToast, SettingsField, SettingsGroup, SettingsRow, SettingsSelectRow, SettingsValue, settingsPageLifetime } from './settings-controls';
import { SettingsTarget } from './settings-target';
import { createVoiceModelManager, voiceLocalModels, type VoiceModelStatus } from './settings-voice-models-core';

const kokoroVoices = ['Alloy (af)', 'Bella (af)', 'Nicole (af)', 'Sarah (af)', 'Sky (af)', 'Adam (am)', 'Michael (am)', 'Emma (bf)', 'Isabella (bf)', 'George (bm)', 'Lewis (bm)'];

/** Only manages Host files. It never synthesizes audio or changes a provider. */
export function SettingsVoiceModels(props: { stt: boolean; tts: boolean; selectedModel: string; voice: number; disabled: boolean; active?: boolean; current: () => boolean; target?: string; onReveal?: (node: ViewRef) => void; onSelect: (id: string) => void; onVoice: (id: number) => void; send?: typeof request }) {
  const revision = signal(0), lifetime = settingsPageLifetime(() => props.active !== false && props.current()), initial = lifetime.operation();
  const manager = createVoiceModelManager({ send: props.send ?? initial?.request ?? (async () => { throw new Error('Runtime changed'); }), current: props.send ? props.current : initial?.current ?? (() => false), changed: () => revision.set(revision() + 1), scope: () => props.send ? null : lifetime.operation()?.scope ?? null });
  lifetime.observeOperation(op => { if (!props.send) manager.replaceLane(op); });
  const snapshot = () => { revision(); return manager.snapshot(); };
  const failureText = (msg?: string) => msg?.startsWith('voice-model-') ? t('native.feedback.operation') : msg ?? '';
  effect(() => { const active = (props.active ?? true) && lifecycle() === 'active' && (props.stt || props.tts) && props.current() && (props.send ? true : lifetime.current()); untracked(() => manager.activate(active)); });
  cleanup(manager.dispose);

  const status = (id: string) => snapshot().models.find(m => m.id === id);
  const blocked = (m?: VoiceModelStatus) => props.disabled || !(props.active ?? true) || lifecycle() !== 'active' || !props.current() || !props.send && !lifetime.operation()?.scope || snapshot().loading || !!snapshot().pending || !!snapshot().error || !m;
  async function remove(id: string) {
    const op = manager.captureLane();
    if (!op?.current() || blocked(status(id))) return;
    if (await confirmSettingsAction({ title: t('settings.voice.page.stt.modelDelete'), description: id, confirmLabel: t('settings.common.actions.delete'), confirmId: 'delete', current: op.current }) && !blocked(status(id))) await manager.mutate(id, 'DELETE');
  }

  const statBar = (key: 'settings.voice.page.stt.meta.accuracy' | 'settings.voice.page.stt.meta.speed', score?: number) => <View class="flex-row items-center gap-1.5">
    <Progress value={(score ?? 0) * 20} accessibilityLabel={`${t(key)}: ${score}/5`} trackClass="h-1.5 w-12 overflow-hidden rounded-full bg-border" indicatorClass="h-full rounded-full bg-foreground" />
    <Text class="text-xs text-muted-foreground">{t(key)}</Text>
  </View>;

  const modelRow = (entry: typeof voiceLocalModels[number], separated: boolean) => <SettingsRow testID={`voice-local-row-${entry.id}`} layout="stacked" separated={separated}>
    <View class="flex-row items-center gap-2 min-w-0">
      <If when={entry.kind === 'stt'} else={<Text class="flex-1 min-w-0 text-sm text-foreground" style={{ numberOfLines: 1, textOverflow: 'ellipsis' }}>{entry.name}</Text>}>
        <Radio testID={`voice-local-select-${entry.id}`} class={platform?.desktop === true ? 'flex-1 min-w-0 min-h-8 px-1.5 rounded-md hover:bg-accent flex-row items-center gap-2' : 'flex-1 min-w-0 min-h-11 flex-row items-center gap-2'} checked={props.selectedModel === entry.id} disabled={props.disabled} accessibilityLabel={entry.label ? t(entry.label) : entry.id} onChange={() => props.onSelect(entry.id)}>
          <View class="size-4 shrink-0 rounded-full border border-border items-center justify-center"><If when={props.selectedModel === entry.id}><View class="size-2 rounded-full bg-foreground" /></If></View>
          <Text class="flex-1 min-w-0 text-sm text-foreground" style={{ numberOfLines: 1, textOverflow: 'ellipsis' }}>{entry.label ? t(entry.label) : entry.id}</Text>
        </Radio>
      </If>
      <SettingsValue numeric shrink={false}>{entry.sizeMB} MB</SettingsValue>
    </View>
    <If when={!!entry.badge}><Text class="text-xs text-muted-foreground">{entry.badge ? t(entry.badge) : ''}</Text></If>
    <If when={entry.kind === 'stt'}><View class="flex-row flex-wrap items-center gap-4">{statBar('settings.voice.page.stt.meta.accuracy', entry.accuracy)}{statBar('settings.voice.page.stt.meta.speed', entry.speed)}</View></If>
    <If when={!!status(entry.id)}>
      <Text testID={`voice-local-state-${entry.id}`} class="text-xs text-muted-foreground">{t(status(entry.id)?.downloading ? 'settings.voice.page.stt.modelDownloading' : status(entry.id)?.installed ? 'settings.voice.page.stt.modelInstalled' : 'settings.voice.page.stt.modelNotInstalled')}</Text>
      <If when={status(entry.id)?.downloading}><Progress testID={`voice-local-progress-${entry.id}`} value={status(entry.id)?.downloadProgress ?? undefined} indeterminate={status(entry.id)?.downloadProgress === null} accessibilityLabel={t('settings.voice.page.stt.modelDownloading')} trackClass="h-1 overflow-hidden rounded-full bg-border" indicatorClass={status(entry.id)?.downloadProgress === null ? 'h-full w-1/3 rounded-full bg-foreground' : 'h-full rounded-full bg-foreground'}><If when={typeof status(entry.id)?.downloadProgress === 'number'}><Text class="text-xs text-muted-foreground">{t('settings.voice.page.stt.modelDownloadingProgress', { percent: status(entry.id)?.downloadProgress ?? 0 })}</Text></If></Progress></If>
      <If when={!status(entry.id)?.downloading}><SettingsActionButton testID={`voice-local-${status(entry.id)?.installed ? 'delete' : 'download'}-${entry.id}`} label={t(status(entry.id)?.installed ? 'settings.voice.page.stt.modelDelete' : 'settings.voice.page.stt.modelDownload')} destructive={status(entry.id)?.installed} disabled={blocked(status(entry.id))} onPress={() => { if (status(entry.id)?.installed) void remove(entry.id); else void manager.mutate(entry.id, 'POST'); }} /></If>
    </If>
  </SettingsRow>;

  const failure = () => {
    if (snapshot().error) return { id: 'voice-local-status-error', title: failureText(snapshot().error) };
    const opErr = snapshot().operationError;
    if (opErr) return { id: `voice-local-action-error-${opErr.id}`, title: failureText(opErr.message) };
    const dl = voiceLocalModels.find(m => !!status(m.id)?.downloadError);
    return dl ? { id: `voice-local-download-error-${dl.id}`, title: status(dl.id)?.downloadError ?? '' } : null;
  };
  return <View class="flex-col min-w-0" style={{ gap: nativeDensity().settings.page.gap }}>
    <If when={platform?.desktop === true} else={<SettingsField layout="stacked" description={t('settings.voice.nativeModels.hostStorage')} descriptionPlacement="outside">
      <SettingsActionButton testID="voice-local-refresh" label={t('chat.questionDelegate.refreshStatus')} disabled={snapshot().loading || !!snapshot().pending || !(props.active ?? true)} onPress={() => { void manager.refresh(); }} />
    </SettingsField>}>
      <SettingsGroup><SettingsRow description={t('settings.voice.nativeModels.hostStorage')}>
        <SettingsActionButton compact icon="refresh" testID="voice-local-refresh" label={t('chat.questionDelegate.refreshStatus')} disabled={snapshot().loading || !!snapshot().pending || !(props.active ?? true)} onPress={() => { void manager.refresh(); }} />
      </SettingsRow></SettingsGroup>
    </If>
    <If when={props.stt}><SettingsTarget id="voice.sttLocalModel" target={props.target} onReveal={props.onReveal}><SettingsGroup label={t('settings.voice.page.field.model')}><RadioGroup><Each of={voiceLocalModels.filter(m => m.kind === 'stt')}>{(entry, i) => modelRow(entry(), i() > 0)}</Each></RadioGroup></SettingsGroup></SettingsTarget></If>
    <If when={props.tts}><SettingsGroup label={t('settings.voice.page.provider.local')}>
      <SettingsTarget id="voice.localTtsVoiceId" target={props.target} onReveal={props.onReveal}><SettingsSelectRow testID="voice-local-speaker" label={t('settings.voice.page.field.voice')} value={String(props.voice)} items={kokoroVoices.map((title, id) => ({ value: String(id), title }))} searchable disabled={props.disabled} onChange={v => props.onVoice(Number(v))} /></SettingsTarget>
      <Each of={voiceLocalModels.filter(m => m.kind === 'tts')}>{entry => modelRow(entry(), true)}</Each>
    </SettingsGroup></If>
    <SettingsErrorToast testID={failure()?.id ?? 'voice-local-error'} title={failure()?.title} />
  </View>;
}
