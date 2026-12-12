import { Scroll, Text, View, effect, platform, safeArea, signal } from 'nsh';
import { Button } from 'nsh/base';
import { assistantRequest, assistantURL } from './assistants-core';
import {
  readAssistantTriggers,
  readTriggerRuns,
  triggerDisplayName,
  triggerEventLabel,
  triggerScopeLabel,
  triggerStatusText,
  triggerSummary,
  type AssistantTriggerItem,
} from './assistants-triggers-core';
import { DESKTOP_BTN_TRANSITION, DESKTOP_SOLID_ACTIVE_STYLE, DesktopModalOverlay } from './desktop-motion';
import { desktopGlassDividerColor, desktopGlassHoverFill, desktopGlassModalStyle, desktopPalette } from './desktop-theme';
import { t } from './i18n';
import { Icon } from './Icon';
import { createQuery, createQueryClient, createRuntimeEvent, createScopeLane } from './kit';
import { record, text, type Row } from './model';
import { NativeSheet } from './native-sheet';
import { ScheduleCode, ScheduleDependencyWarning, ScheduleRunDetail } from './schedules-script-ui';
import { runStatusLabel } from './schedules-script';
import { scheduleSummary, type ScheduledTaskRun } from './schedules-state';
import {
  SettingsEditorSheetHeader,
  SettingsGroup,
  SettingsRow,
  SettingsValue,
  settingsPageContent,
} from './settings-controls';
import { app } from './state';

export type AssistantAutomationProps = {
  bot: Row;
  active?: boolean;
  tasks: Row[];
  tasksLoading: boolean;
  tasksIncomplete: boolean;
  taskStatus: (task: Row) => string;
  canOpenTask: boolean;
  onOpenTask?: (item: Row) => void;
};

/**
 * Unified read-only "Automation" section inside Assistant Settings.
 * Displays both assistant-owned scheduled tasks and active/configured Code Mode triggers
 * created when assigning work to the assistant.
 */
export function AssistantAutomation(props: AssistantAutomationProps) {
  const lane = createScopeLane({ active: () => props.active !== false });
  const selected = signal<AssistantTriggerItem | null>(null);
  const botId = () => text(props.bot.id);

  const triggersQuery = createQuery<AssistantTriggerItem[]>({
    lane,
    client: createQueryClient(),
    staleTime: 0,
    initialData: [],
    key: () => ['assistant-triggers', botId()],
    queryFn: async ctx => {
      try {
        return readAssistantTriggers(await assistantRequest(ctx, assistantURL(botId(), '/triggers')));
      } catch {
        // Older Hosts without /triggers gracefully show scheduled tasks only.
        return ctx.previous ?? [];
      }
    },
  });
  lane.onRetire(() => triggersQuery.invalidate());
  createRuntimeEvent(
    {
      events: ['yuri:assistant-trigger-changed', 'yuri:assistants-changed', 'yuri:scheduled-task-ran', 'reconnected'],
      active: () => props.active !== false && lane.displayCurrent(),
      debounceMs: 120,
    },
    () => { if (!triggersQuery.isFetching()) triggersQuery.invalidate(); },
  );

  const triggers = () => triggersQuery.data() ?? [];
  const projects = () => app.projects();
  const hasAny = () => props.tasks.length > 0 || triggers().length > 0;
  const stillLoading = () => props.tasksLoading || triggersQuery.isFetching();

  return <>
    <If when={stillLoading() || hasAny() || !props.tasksIncomplete}>
      <SettingsGroup testID="assistant-automation" label={t('assistants.settings.automation.title')}>
        <Each of={props.tasks}>{(entry, idx) => (
          <SettingsRow
            label={text(record(entry().task).name)}
            separated={idx() > 0}
            description={`${t('assistants.settings.automation.kind.scheduled')} · ${scheduleSummary(record(entry().task), true, true)} · ${props.taskStatus(record(entry().task))}`}
            labelDisabled={!props.onOpenTask || !props.canOpenTask}
            accessibilityLabel={t('assistants.settings.scheduledTasks.open', { name: text(record(entry().task).name) })}
            onLabelPress={() => { if (props.canOpenTask) props.onOpenTask?.(entry()); }}
          />
        )}</Each>
        <Each of={triggers()} key={item => item.id}>{(entry, idx) => {
          const title = () => triggerDisplayName(entry(), projects());
          return (
            <SettingsRow
              testID={`assistant-trigger-row-${entry().id}`}
              label={title()}
              separated={props.tasks.length > 0 || idx() > 0}
              description={triggerSummary(entry(), projects())}
              labelDisabled={!lane.current()}
              accessibilityLabel={t('assistants.settings.automation.openTrigger', { name: title() })}
              onLabelPress={() => { if (lane.current() && !selected()) selected.set(entry()); }}
            />
          );
        }}</Each>
        <If when={!stillLoading() && !props.tasksIncomplete && !hasAny()}>
          <SettingsRow testID="assistant-automation-empty" description={t('assistants.settings.automation.empty')} />
        </If>
      </SettingsGroup>
    </If>
    <Each of={selected() ? [selected()!] : []}>{item => (
      <TriggerDetailPanel
        bot={props.bot}
        trigger={item()}
        active={props.active}
        onClosed={() => selected.set(null)}
      />
    )}</Each>
  </>;
}

function TriggerDetailPanel(props: {
  bot: Row;
  trigger: AssistantTriggerItem;
  active?: boolean;
  onClosed: () => void;
}) {
  const open = signal(true);
  const close = () => open.set(false);
  const desktop = platform?.desktop === true;
  const lane = createScopeLane({ active: () => open() && props.active !== false });
  const botId = () => text(props.bot.id);
  const expandedRunId = signal('');
  const projects = () => app.projects();
  const isCodeTrigger = props.trigger.origin === 'trigger';

  const runsQuery = isCodeTrigger ? createQuery<ScheduledTaskRun[]>({
    lane,
    client: createQueryClient(),
    staleTime: 0,
    initialData: [],
    key: () => ['assistant-trigger-runs', botId(), props.trigger.id],
    queryFn: async ctx => readTriggerRuns(await assistantRequest(ctx, assistantURL(botId(), `/triggers/${encodeURIComponent(props.trigger.id)}/runs?limit=15&detail=1`))),
  }) : null;
  if (runsQuery) {
    createRuntimeEvent(
      { events: ['yuri:assistant-trigger-changed', 'yuri:scheduled-task-ran', 'reconnected'], active: () => open() && props.active !== false && lane.displayCurrent(), debounceMs: 120 },
      () => { if (!runsQuery.isFetching()) runsQuery.invalidate(); },
    );
  }

  const title = () => triggerDisplayName(props.trigger, projects());
  const statusKey = () => `assistants.settings.automation.trigger.status.${props.trigger.config.status ?? 'complete'}` as const;
  const overlapKey = () => `assistants.settings.automation.trigger.overlap.${props.trigger.overlap}` as const;

  const content = () => <View class="gap-4">
    <SettingsGroup>
      <SettingsRow label={t('assistants.settings.automation.trigger.state')}>
        <SettingsValue>{triggerStatusText(props.trigger)}</SettingsValue>
      </SettingsRow>
      <SettingsRow separated label={t('assistants.settings.automation.trigger.event')}>
        <SettingsValue>{triggerEventLabel(props.trigger)}</SettingsValue>
      </SettingsRow>
      <SettingsRow separated label={t('assistants.settings.automation.trigger.scope')}>
        <SettingsValue>{triggerScopeLabel(props.trigger, projects())}</SettingsValue>
      </SettingsRow>
      <SettingsRow separated label={t('assistants.settings.automation.trigger.status')}>
        <SettingsValue>{t(statusKey())}</SettingsValue>
      </SettingsRow>
      <SettingsRow separated label={t('assistants.settings.automation.trigger.mode')}>
        <SettingsValue>{t(props.trigger.once ? 'assistants.settings.automation.trigger.mode.once' : 'assistants.settings.automation.trigger.mode.continuous')}</SettingsValue>
      </SettingsRow>
      <SettingsRow separated label={t('assistants.settings.automation.trigger.overlap')}>
        <SettingsValue>{t(overlapKey())}</SettingsValue>
      </SettingsRow>
    </SettingsGroup>

    <SettingsGroup label={t('sessions.scheduledTasks.script.editor.code.label')}>
      <If when={!!props.trigger.missingDependencies?.length}>
        <ScheduleDependencyWarning dependencies={props.trigger.missingDependencies} />
      </If>
      <SettingsRow layout="stacked">
        <ScheduleCode
          source={props.trigger.source}
          label={t('sessions.scheduledTasks.script.editor.code.label')}
          active={open() && props.active !== false}
        />
      </SettingsRow>
    </SettingsGroup>

    <If when={isCodeTrigger && !!runsQuery}>
      <SettingsGroup label={t('assistants.settings.automation.trigger.runs')}>
        <Each of={runsQuery?.data() ?? []} key={run => run.id}>{(run, idx) => (
          <>
            <SettingsRow
              separated={idx() > 0}
              label={runStatusLabel(run())}
              description={new Date(run().startedAt).toLocaleString()}
              onLabelPress={() => expandedRunId.set(expandedRunId() === run().id ? '' : run().id)}
            />
            <If when={expandedRunId() === run().id}>
              <SettingsRow layout="stacked">
                <ScheduleRunDetail
                  initial={run()}
                  active={() => open() && props.active !== false && expandedRunId() === run().id}
                  onOpenSession={() => {}}
                />
              </SettingsRow>
            </If>
          </>
        )}</Each>
        <If when={!runsQuery?.isFetching() && !(runsQuery?.data()?.length)}>
          <SettingsRow description={t('assistants.settings.automation.trigger.runsEmpty')} />
        </If>
      </SettingsGroup>
    </If>
  </View>;

  if (desktop) {
    let wasOpen = open();
    effect(() => {
      const now = open();
      if (wasOpen && !now) props.onClosed();
      wasOpen = now;
    });
    const p = () => desktopPalette();
    return <DesktopModalOverlay open={() => open()} onClose={close} zIndex={100} padding={24}>
      <View
        style={{
          ...desktopGlassModalStyle(20),
          width: '100%',
          maxWidth: 560,
          height: 520,
          maxHeight: '85%',
          overflow: 'hidden',
          flexDirection: 'column',
          position: 'relative',
        }}
      >
        <View
          style={{
            height: 48,
            paddingHorizontal: 16,
            borderBottomWidth: 0.5,
            borderBottomColor: desktopGlassDividerColor(),
            flexDirection: 'row',
            alignItems: 'center',
            gap: 10,
            flexShrink: 0,
          }}
        >
          <Text
            style={{
              flex: 1,
              minWidth: 0,
              fontSize: 14,
              fontWeight: '600',
              color: p().foreground,
              numberOfLines: 1,
              textOverflow: 'ellipsis',
            }}
          >
            {title()}
          </Text>
          <Button
            testID="assistant-trigger-close"
            accessibilityLabel={t('dialog.common.actions.close')}
            style={{
              width: 28,
              height: 28,
              borderRadius: 6,
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
            activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
            onPress={close}
          >
            <Icon name="close" size={16} color={p().mutedForeground} />
          </Button>
        </View>
        <Scroll class="flex-1" contentStyle={{ paddingHorizontal: 16, paddingVertical: 16, gap: 16 }}>
          {content()}
        </Scroll>
      </View>
    </DesktopModalOverlay>;
  }

  return <NativeSheet
    open={open()}
    detents={[.85, 1]}
    popupClass="bg-background"
    closeOnSwipe
    closeOnBackdropPress
    closeOnEscape
    onOpenChange={(e: { open: boolean }) => { if (!e.open) close(); }}
    onClose={props.onClosed}
  >
    <SettingsEditorSheetHeader title={title()} closeTestID="assistant-trigger-close" onClose={close} />
    <Scroll class="flex-1" contentStyle={settingsPageContent(safeArea().bottom)} keyboardShouldPersistTaps="handled">
      {content()}
    </Scroll>
  </NativeSheet>;
}
