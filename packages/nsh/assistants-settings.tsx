import { Scroll, Text, token } from 'nsh';
import { Button } from 'nsh/base';
import { NavPage } from './navigation-page';
import { nativeChatTextStyle, nativeDensity } from './appearance';
import { assistantRequest, readAssistantSnapshot, snapshotBots } from './assistants-core';
import { AssistantAvatar } from './assistants-avatar-live';
import { Icon } from './Icon';
import { t } from './i18n';
import { text, type Row } from './model';
import { app } from './state';
import { createQuery, createQueryClient, createScopeLane, createStore } from './kit';
import { settingsCanvasStyle, SettingsErrorToast, SettingsGroup, settingsPalette, SettingsRow, SettingsSheetLoading, settingsPageContent, settingsPullToRefresh } from './settings-controls';

export type AssistantSettingsProps = { onCreate: () => void; onEdit: (bot: Row) => void; active?: boolean };

/** Settings owns configuration selection; it never opens a contact chat on row press. */
export function AssistantSettings(props: AssistantSettingsProps) {
  const lane = createScopeLane({ active: () => props.active !== false });
  const [state, setState] = createStore({ supported: null as boolean | null, enabled: false });
  let revision = -1;
  const query = createQuery<Row | null>({
    lane, client: createQueryClient(), staleTime: 0, key: () => ['assistant-settings'],
    invalidateOn: { events: ['assistants-changed', 'yuri:assistants-changed', 'event-stream-ready', 'yuri:event-stream-ready', 'reconnected'], debounceMs: 120 },
    queryFn: async ctx => {
      const cap = await assistantRequest(ctx, '/api/yuri/assistants/capability');
      if (!ctx.current()) return null;
      if (typeof cap.supported !== 'boolean' || typeof cap.enabled !== 'boolean') throw new Error(t('assistants.state.unavailable'));
      setState('supported', cap.supported);
      if (!cap.supported || !cap.enabled) { setState('enabled', false); return null; }
      const snap = await readAssistantSnapshot(ctx);
      if (!ctx.current() || Number(snap.revision) < revision) return null;
      revision = Number(snap.revision); setState('enabled', snap.enabled === true); app.bots.set(snapshotBots(snap));
      return snap;
    },
  });
  lane.onRetire(() => query.invalidate());
  const load = () => query.refetch(true), loading = query.isFetching, error = query.error, active = lane.current;
  const bots = () => state.enabled() && lane.displayCurrent() ? app.bots() : [];
  return <NavPage title={t('assistants.title')} headerBackTitle="" overlayContent class="flex-1" style={settingsCanvasStyle()} fadeColor={settingsPalette().canvas}>
    <Scroll testID="assistant-settings-catalog" class="flex-1" contentStyle={settingsPageContent()} onScrollDragEnd={settingsPullToRefresh(() => { if (!loading()) void load(); })}>
      <SettingsGroup testID="assistant-settings-group" label={t('assistants.settings.listTitle')} actions={
        <Button testID="assistant-settings-create" class="min-w-11 min-h-11 rounded-xl items-center justify-center active:bg-accent disabled:opacity-40" disabled={!state.enabled() || !active()} accessibilityLabel={t('assistants.settings.create')} onPress={() => { if (state.enabled() && active()) props.onCreate(); }}><Icon name="add" size={16} /></Button>
      }>
        <Each of={bots()} key={b => text(b.id)}>{(bot, idx) => <SettingsRow layout="flush" separated={idx() > 0}>
          <Button testID={`assistant-settings-edit-${text(bot().id)}`} class="flex-row items-center active:bg-accent" style={{ ...nativeDensity().settings.row, ...nativeDensity().settings.rowColumns }} accessibilityLabel={text(bot().name)} disabled={!active()} onPress={() => { if (state.enabled() && active()) props.onEdit(bot()); }}>
            <AssistantAvatar bot={bot()} size={32} active={false} />
            <Text class="flex-1 min-w-0 text-foreground" style={{ ...nativeChatTextStyle('uiLabel'), lineHeight: 22, numberOfLines: 1 }}>{text(bot().name)}</Text>
            <Icon name="arrow-right-s" size={16} color={token('muted-foreground')} />
          </Button>
        </SettingsRow>}</Each>
        <If when={!loading() && !error() && state.supported() !== null && !bots().length}><SettingsRow description={t(state.supported() === false ? 'assistants.state.unsupportedDescription' : !state.enabled() ? 'assistants.state.instanceDisabledDescription' : 'assistants.settings.empty')} /></If>
      </SettingsGroup>
    </Scroll>
    <If when={loading()}><SettingsSheetLoading active={active()} /></If>
    <SettingsErrorToast testID="assistant-settings-error" title={error()} />
  </NavPage>;
}
