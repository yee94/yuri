import { cleanup, effect, host, Scroll, signal, Text, token, untracked, View } from 'nsh';
import { Button } from 'nsh/base';
import { NavPage } from './navigation-page';
import { nativeChatTextStyle, nativeDensity } from './appearance';
import { assistantRequest, readAssistantSnapshot, snapshotBots, type AssistantFence } from './assistants-core';
import { AssistantAvatar } from './assistants-avatar-live';
import { Icon } from './Icon';
import { t } from './i18n';
import { runtimeEventFrom, text, type Row } from './model';
import { app } from './state';
import { createPageOperations } from './page-operations';
import { settingsCanvasStyle, SettingsGroup, settingsPalette, SettingsRow, SettingsSheetLoading, settingsAction, settingsPageContent, settingsPullToRefresh } from './settings-controls';

export type AssistantSettingsProps = { onCreate: () => void; onEdit: (bot: Row) => void; active?: boolean };

/** Settings owns configuration selection; it never opens a contact chat on row press. */
export function AssistantSettings(props: AssistantSettingsProps) {
  const operations = createPageOperations(() => props.active !== false);
  let alive = true, sequence = 0, revision = -1;
  const active = () => alive && operations.current();
  const loading = signal(true), error = signal(''), supported = signal<boolean | null>(null), enabled = signal(false);
  async function load() {
    if (!active()) return;
    const fence: AssistantFence = operations.capture();
    const attempt = ++sequence;
    loading.set(true);
    try {
      const capability = await assistantRequest(fence, '/api/yuri/assistants/capability');
      if (attempt !== sequence || !fence.current()) return;
      if (typeof capability.supported !== 'boolean' || typeof capability.enabled !== 'boolean') throw new Error(t('assistants.state.unavailable'));
      supported.set(capability.supported);
      if (!capability.supported || !capability.enabled) { enabled.set(false); error.set(''); return; }
      const snapshot = await readAssistantSnapshot(fence);
      if (attempt !== sequence || !fence.current() || Number(snapshot.revision) < revision) return;
      revision = Number(snapshot.revision);
      enabled.set(snapshot.enabled === true); app.bots.set(snapshotBots(snapshot)); error.set('');
    } catch (failure) {
      if (attempt === sequence && fence.current()) error.set(failure instanceof Error ? failure.message : String(failure));
    } finally { if (attempt === sequence && fence.current()) loading.set(false); }
  }
  operations.onRetire(() => { sequence++; loading.set(false); });
  effect(() => { if (active()) untracked(() => { void load(); }); else { sequence++; loading.set(false); } });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = host.on('runtime.event', value => {
    const event = runtimeEventFrom(value);
    if (!active() || timer || event?.key !== 'global' || !['assistants-changed', 'yuri:assistants-changed', 'event-stream-ready', 'yuri:event-stream-ready', 'reconnected'].includes(event.type)) return;
    timer = setTimeout(() => { timer = undefined; if (active()) void load(); }, 120);
  });
  cleanup(() => { alive = false; sequence++; stop(); if (timer) clearTimeout(timer); });
  const bots = () => enabled() && operations.displayCurrent() ? app.bots() : [];
  return <NavPage title={t('assistants.title')} headerBackTitle="" overlayContent class="flex-1" style={settingsCanvasStyle()} fadeColor={settingsPalette().canvas}>
    <Scroll testID="assistant-settings-catalog" class="flex-1" contentStyle={settingsPageContent()}
      onScrollDragEnd={settingsPullToRefresh(() => { if (!loading()) void load(); })}>
      <SettingsGroup testID="assistant-settings-group" label={t('assistants.settings.listTitle')} actions={
        <Button testID="assistant-settings-create" class="min-w-11 min-h-11 rounded-xl items-center justify-center active:bg-accent disabled:opacity-40"
          disabled={!enabled() || !active()} accessibilityLabel={t('assistants.settings.create')}
          onPress={() => { if (enabled() && active()) props.onCreate(); }}><Icon name="add" size={16} /></Button>
      }>
        <If when={!!error()}>
          <SettingsRow layout="stacked">
            <Text role="alert" class="text-destructive">{error()}</Text>
            <View class="flex-row">
              <Button testID="assistant-settings-retry" class={settingsAction} accessibilityLabel={t('assistants.actions.retry')}
                disabled={loading() || !active()} onPress={() => { void load(); }}><Text class="text-foreground">{t('assistants.actions.retry')}</Text></Button>
            </View>
          </SettingsRow>
        </If>
        <Each of={bots()} key={bot => text(bot.id)}>{(bot, index) =>
          <SettingsRow layout="flush" separated={index() > 0 || !!error()}>
            <Button testID={`assistant-settings-edit-${text(bot().id)}`} class="flex-row items-center active:bg-accent"
              style={{ ...nativeDensity().settings.row, ...nativeDensity().settings.rowColumns }}
              accessibilityLabel={text(bot().name)} disabled={!active()}
              onPress={() => { if (enabled() && active()) props.onEdit(bot()); }}>
              <AssistantAvatar bot={bot()} size={32} active={false} />
              <Text class="flex-1 min-w-0 text-foreground" style={{ ...nativeChatTextStyle('uiLabel'), lineHeight: 22, numberOfLines: 1 }}>{text(bot().name)}</Text>
              <Icon name="arrow-right-s" size={16} color={token('muted-foreground')} />
            </Button>
          </SettingsRow>
        }</Each>
        <If when={!loading() && !error() && supported() !== null && !bots().length}>
          <SettingsRow description={t(supported() === false ? 'assistants.state.unsupportedDescription' : !enabled() ? 'assistants.state.instanceDisabledDescription' : 'assistants.settings.empty')} />
        </If>
      </SettingsGroup>
    </Scroll>
    <If when={loading()}><SettingsSheetLoading /></If>
  </NavPage>;
}
