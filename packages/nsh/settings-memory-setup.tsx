import {
  cleanup,
  computed,
  effect,
  Scroll,
  Text,
  untracked,
  View,
} from 'nsh';
import { Button } from 'nsh/base';
import { DesktopModalOverlay } from './desktop-motion';
import {
  DESKTOP_BUTTON_ACTIVE_STYLE,
  desktopGlassDividerColor,
  desktopGlassModalStyle,
  desktopHeaderBarStyle,
  desktopIconButtonHoverStyle,
  desktopIconButtonStyle,
} from './desktop-theme';
import { Icon } from './Icon';
import { t } from './i18n';
import type { Row } from './model';
import { NativeSheet } from './native-sheet';
import {
  createStore,
  SettingsActionButton,
  SettingsGroup,
  SettingsRow,
  SettingsSelectRow,
  settingsCanvasStyle,
  settingsPalette,
  settingsType,
  settingsWideSurface,
} from './settings-controls';
import { memoryT, type MemoryI18nKey } from './settings-memory-i18n';
import { SettingsMemoryModelDraftPicker } from './settings-memory-model';
import type { SettingsRequest } from './settings-protocol';
import {
  buildMemoryModelProviders,
  DEFAULT_INITIAL_MEMORY_DAYS,
  DEFAULT_REENABLE_MEMORY_DAYS,
  initializeMemory,
  initializeRequestId,
  isMemoryModelAvailable,
  MEMORY_BACKFILL_DAY_OPTIONS,
  MEMORY_HISTORY_ONLY_DAY_OPTIONS,
  memoryInitializePayloadKey,
  modelPath,
  parseModelConfigResponse,
  type MemoryBackfillDays,
  type MemoryPolicy,
  type ModelOption,
  type ModelRef,
} from './usage-memory-core';
import { notifyMemoryPolicyChanged } from './usage-memory-runtime';

export type MemorySetupMode = 'initial' | 'reenable' | 'backfill';

export function memoryDaysLabel(days: number | 'all'): string {
  if (days === 0) return memoryT('days.0');
  if (days === 7) return memoryT('days.7');
  if (days === 30) return memoryT('days.30');
  if (days === 90) return memoryT('days.90');
  if (days === 180) return memoryT('days.180');
  if (days === 'all') return memoryT('days.all');
  return memoryT('days.30');
}

function defaultDaysForMode(mode: MemorySetupMode): MemoryBackfillDays {
  if (mode === 'reenable') return DEFAULT_REENABLE_MEMORY_DAYS;
  return DEFAULT_INITIAL_MEMORY_DAYS;
}

function dayOptionsForMode(mode: MemorySetupMode): readonly MemoryBackfillDays[] {
  return mode === 'backfill' ? MEMORY_HISTORY_ONLY_DAY_OPTIONS : MEMORY_BACKFILL_DAY_OPTIONS;
}

function encodeDays(days: MemoryBackfillDays): string {
  return String(days);
}

function decodeDays(raw: string): MemoryBackfillDays {
  if (raw === 'all') return 'all';
  const num = Number(raw);
  if (num === 0 || num === 7 || num === 30 || num === 90 || num === 180) return num;
  return DEFAULT_INITIAL_MEMORY_DAYS;
}

type MemorySetupSharedProps = {
  mode: MemorySetupMode;
  desktop: boolean;
  send: SettingsRequest;
  active?: () => boolean;
  sourceKey?: () => string;
  estimateSessions?: (days: MemoryBackfillDays) => number | null;
  onOpenProviders?: () => void;
  onSuccess: (policy: MemoryPolicy) => void;
  onCancel?: () => void;
  submitTestID?: string;
  cancelTestID?: string;
};

/** Shared model + history range fields and initialize submission for memory onboarding, re-enable, and history backfill. */
export function MemorySetupFields(props: MemorySetupSharedProps & { inline?: boolean }) {
  const [st, set] = createStore({
    days: defaultDaysForMode(props.mode) as MemoryBackfillDays,
    selected: null as ModelRef | null,
    userEditedModel: false,
    models: [] as ModelOption[],
    providers: [] as Row[],
    modelsLoading: false,
    modelsReady: false,
    modelsError: '',
    submitting: false,
    submitError: '',
  });

  let alive = true;
  let loadEpoch = 0;
  let submitEpoch = 0;
  let pendingRequest: { key: string; requestId: string } | null = null;
  let lastScope: { mode: MemorySetupMode; source: string; send: SettingsRequest } | null = null;

  cleanup(() => {
    alive = false;
    loadEpoch++;
    submitEpoch++;
    pendingRequest = null;
  });

  const currentSource = () => props.sourceKey?.() ?? '';
  const isMounted = () => alive;
  const isVisible = () => alive && (props.active ? props.active() : true);

  async function loadModels() {
    if (!alive) return;
    const reqMode = props.mode;
    const reqSource = currentSource();
    const reqSend = props.send;
    const id = ++loadEpoch;
    const matchesRequest = () =>
      alive && id === loadEpoch && props.mode === reqMode && currentSource() === reqSource && props.send === reqSend;

    set({ modelsLoading: true, modelsError: '' });
    try {
      const parsed = parseModelConfigResponse(await reqSend(modelPath));
      if (!matchesRequest()) return;
      if (!parsed) throw new Error('invalid_model_config');
      set({
        models: parsed.models,
        providers: buildMemoryModelProviders(parsed.models),
        modelsReady: true,
        ...(st.userEditedModel() ? {} : { selected: parsed.selected }),
      });
    } catch {
      if (matchesRequest()) {
        set({ modelsReady: false, modelsError: t('common.unavailable') });
      }
    } finally {
      if (matchesRequest()) {
        set('modelsLoading', false);
      }
    }
  }

  effect(() => {
    const mode = props.mode;
    const source = currentSource();
    const send = props.send;
    const active = props.active ? props.active() : true;

    untracked(() => {
      const scopeChanged =
        !lastScope || lastScope.mode !== mode || lastScope.source !== source || lastScope.send !== send;
      if (scopeChanged) {
        lastScope = { mode, source, send };
        loadEpoch++;
        submitEpoch++;
        pendingRequest = null;
        set({
          days: defaultDaysForMode(mode),
          selected: null,
          userEditedModel: false,
          models: [],
          providers: [],
          modelsLoading: false,
          modelsReady: false,
          modelsError: '',
          submitting: false,
          submitError: '',
        });
      }
      if (active && !st.modelsReady() && !st.modelsLoading()) {
        void loadModels();
      }
    });
  });

  const rangeItems = computed(() =>
    dayOptionsForMode(props.mode).map(days => ({
      value: encodeDays(days),
      title: memoryDaysLabel(days),
    })),
  );

  const estimatedCount = computed<number | null>(() => {
    const days = st.days();
    if (days === 0) return 0;
    return props.estimateSessions ? props.estimateSessions(days) : null;
  });

  const modelUnavailable = computed(() => st.modelsReady() && !isMemoryModelAvailable(st.selected(), st.models()));
  const modelCatalogUnavailable = computed(() => !st.modelsReady());
  const canSubmit = computed(
    () => !st.submitting() && !st.modelsLoading() && st.modelsReady() && !modelUnavailable(),
  );

  const submitLabel = computed(() => {
    const key: MemoryI18nKey = props.mode === 'backfill' ? 'setup.action.start' : 'setup.action.enable';
    return memoryT(key);
  });

  async function submit() {
    if (!isVisible() || !canSubmit()) return;
    const reqMode = props.mode;
    const reqSource = currentSource();
    const reqSend = props.send;
    const days = st.days();
    const selected = st.selected();
    const payloadKey = memoryInitializePayloadKey(days, selected);
    const requestId =
      pendingRequest && pendingRequest.key === payloadKey ? pendingRequest.requestId : initializeRequestId();
    pendingRequest = { key: payloadKey, requestId };

    const id = ++submitEpoch;
    const matchesSubmit = () =>
      alive && id === submitEpoch && props.mode === reqMode && currentSource() === reqSource && props.send === reqSend;

    set({ submitting: true, submitError: '' });
    try {
      const policy = await initializeMemory(reqSend, { days, selected, requestId });
      if (!matchesSubmit()) return;
      pendingRequest = null;
      notifyMemoryPolicyChanged();
      props.onSuccess(policy);
    } catch {
      if (matchesSubmit()) {
        set('submitError', t('insights.memory.stale'));
      }
    } finally {
      if (matchesSubmit()) {
        set('submitting', false);
      }
    }
  }

  const estimateSummary = computed(() => {
    const days = st.days();
    if (days === 0) return memoryT('setup.estimate.newOnly');
    const count = estimatedCount();
    if (count !== null) return memoryT('setup.estimate.sessions', { count: count.toLocaleString() });
    return memoryT('setup.estimate.pending');
  });

  const usageNote = computed(() => {
    if (st.days() === 0) return '';
    return st.days() === 'all' ? memoryT('setup.usage.allWarning') : memoryT('setup.usage.normal');
  });

  const rowLayout = () => (props.desktop || settingsWideSurface() ? 'inline' : 'stacked');

  return (
    <View testID="settings-memory-setup-fields" style={{ width: '100%', gap: 14 }}>
      <SettingsGroup>
        <SettingsRow
          label={t('settings.yuri.defaults.memoryModel')}
          description={t('settings.memory.field.modelDescription')}
          layout={rowLayout()}
        >
          <SettingsMemoryModelDraftPicker
            testID="settings-memory-setup-model"
            sheetTestID="settings-memory-setup-model-dialog"
            value={st.selected()}
            providers={st.providers()}
            ready={st.modelsReady()}
            loading={st.modelsLoading()}
            error={st.modelsError()}
            current={isMounted}
            disabled={st.submitting()}
            reload={() => loadModels()}
            onChange={next => {
              set({ selected: next, userEditedModel: true, submitError: '' });
            }}
            onOpenProviders={props.onOpenProviders}
            fullWidth={rowLayout() === 'stacked'}
          />
        </SettingsRow>

        <SettingsSelectRow
          separated
          testID="settings-memory-setup-days"
          label={memoryT('setup.field.range')}
          description={memoryT('setup.field.rangeDescription')}
          value={encodeDays(st.days())}
          items={rangeItems()}
          disabled={st.submitting()}
          onChange={value => {
            set({ days: decodeDays(value), submitError: '' });
          }}
        />
      </SettingsGroup>

      {/* Model unavailable warning (preserves selected model and blocks submission until resolved) */}
      <If when={modelUnavailable()}>
        <View
          testID="settings-memory-setup-model-unavailable"
          style={{
            paddingHorizontal: 12,
            paddingVertical: 10,
            borderRadius: 12,
            backgroundColor: settingsPalette().offlineBg,
            gap: 8,
          }}
        >
          <Text style={{ ...settingsType('helper'), color: settingsPalette().offlineText }}>
            {memoryT('setup.model.unavailable')}
          </Text>
          <If when={Boolean(props.onOpenProviders)}>
            <View style={{ flexDirection: 'row' }}>
              <SettingsActionButton
                testID="settings-memory-setup-configure-providers"
                compact
                label={memoryT('setup.action.configureProviders')}
                onPress={() => props.onOpenProviders?.()}
              />
            </View>
          </If>
        </View>
      </If>

      {/* Model list load failure in any mode (including initial) prevents silent null submission */}
      <If when={modelCatalogUnavailable() && Boolean(st.modelsError()) && !st.modelsLoading()}>
        <View
          testID="settings-memory-setup-model-retry"
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            paddingHorizontal: 12,
            paddingVertical: 9,
            borderRadius: 12,
            backgroundColor: settingsPalette().offlineBg,
          }}
        >
          <Text style={{ ...settingsType('helper'), color: settingsPalette().offlineText, flex: 1 }}>
            {memoryT('setup.model.loadFailed')}
          </Text>
          <SettingsActionButton
            testID="settings-memory-setup-model-retry-btn"
            compact
            label={t('usageInsights.actions.retry')}
            onPress={() => void loadModels()}
          />
        </View>
      </If>

      {/* Session count estimate (unknown -> pending, never fabricated) & quota note */}
      <View testID="settings-memory-setup-summary" style={{ paddingHorizontal: 4, gap: 4 }}>
        <Text style={{ ...settingsType('helper'), color: settingsPalette().secondaryLabel }}>
          {estimateSummary()}
        </Text>
        <If when={Boolean(usageNote())}>
          <Text
            style={{
              ...settingsType('helper'),
              color: st.days() === 'all' ? settingsPalette().offlineText : settingsPalette().secondaryLabel,
            }}
          >
            {usageNote()}
          </Text>
        </If>
      </View>

      <If when={Boolean(st.submitError())}>
        <Text testID="settings-memory-setup-error" role="alert" style={{ ...settingsType('helper'), color: settingsPalette().badgeDot, paddingHorizontal: 4 }}>
          {st.submitError()}
        </Text>
      </If>

      {/* Action buttons */}
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: props.inline ? 'center' : 'flex-end',
          gap: 10,
          paddingTop: 2,
        }}
      >
        <If when={Boolean(props.onCancel)}>
          <SettingsActionButton
            testID={props.cancelTestID ?? 'settings-memory-setup-cancel'}
            label={t('settings.common.actions.cancel')}
            disabled={st.submitting()}
            onPress={() => props.onCancel?.()}
          />
        </If>
        <SettingsActionButton
          testID={props.submitTestID ?? 'settings-memory-setup-confirm'}
          desktopPrimary
          label={submitLabel()}
          spinning={st.submitting()}
          disabled={!canSubmit()}
          onPress={() => {
            void submit();
          }}
        />
      </View>
    </View>
  );
}

/** Native modal (desktop overlay / mobile sheet) for initial memory setup, re-enabling, or history backfill. */
export function MemorySetupDialog(
  props: MemorySetupSharedProps & {
    open: () => boolean;
    onClose: () => void;
  },
) {
  const title = computed(() => {
    if (props.mode === 'reenable') return memoryT('setup.reenable.title');
    if (props.mode === 'backfill') return memoryT('setup.backfill.title');
    return memoryT('setup.initial.title');
  });

  const description = computed(() => {
    if (props.mode === 'reenable') return memoryT('setup.reenable.description');
    if (props.mode === 'backfill') return memoryT('setup.backfill.description');
    return memoryT('setup.initial.description');
  });

  const body = () => (
    <View testID="settings-memory-setup-dialog" style={{ flexDirection: 'column', ...(props.desktop ? {} : { flex: 1, minHeight: 0 }) }}>
      <View
        style={
          props.desktop
            ? desktopHeaderBarStyle(50)
            : {
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                paddingHorizontal: 18,
                paddingTop: 14,
                paddingBottom: 12,
                borderBottomWidth: 0.5,
                borderBottomColor: settingsPalette().divider,
                gap: 10,
              }
        }
      >
        <Text style={{ ...settingsType('label'), fontSize: props.desktop ? 14.5 : 16, fontWeight: '600', color: settingsPalette().label, flex: 1 }}>
          {title()}
        </Text>
        <Button
          testID="settings-memory-setup-close"
          accessibilityLabel={t('settings.common.actions.cancel')}
          style={
            props.desktop
              ? desktopIconButtonStyle('ghost', 'sm')
              : {
                  width: 30,
                  height: 30,
                  borderRadius: 15,
                  backgroundColor: settingsPalette().inset,
                  alignItems: 'center',
                  justifyContent: 'center',
                }
          }
          hoverStyle={props.desktop ? desktopIconButtonHoverStyle('ghost') : undefined}
          activeStyle={props.desktop ? DESKTOP_BUTTON_ACTIVE_STYLE : undefined}
          onPress={() => props.onClose()}
        >
          <Icon name="close" size={15} color={settingsPalette().secondaryLabel} />
        </Button>
      </View>

      <Scroll
        class={props.desktop ? undefined : 'flex-1'}
        style={props.desktop ? { maxHeight: 460 } : undefined}
        contentStyle={{ paddingHorizontal: props.desktop ? 18 : 16, paddingTop: 14, paddingBottom: props.desktop ? 18 : 28, gap: 14 }}
      >
        <Text style={{ ...settingsType('helper'), color: settingsPalette().secondaryLabel }}>
          {description()}
        </Text>
        <MemorySetupFields
          mode={props.mode}
          desktop={props.desktop}
          send={props.send}
          active={props.open}
          sourceKey={props.sourceKey}
          estimateSessions={props.estimateSessions}
          onOpenProviders={props.onOpenProviders}
          onCancel={props.onClose}
          onSuccess={policy => {
            props.onSuccess(policy);
          }}
          submitTestID={props.submitTestID}
          cancelTestID={props.cancelTestID}
        />
      </Scroll>
    </View>
  );

  if (props.desktop) {
    return (
      <DesktopModalOverlay open={props.open} onClose={props.onClose} zIndex={96}>
        <View
          style={{
            ...desktopGlassModalStyle(20),
            width: '100%',
            maxWidth: 468,
            overflow: 'hidden',
            borderColor: desktopGlassDividerColor(),
          }}
        >
          <If when={props.open()}>{body()}</If>
        </View>
      </DesktopModalOverlay>
    );
  }

  return (
    <NativeSheet
      open={props.open()}
      accessibilityLabel={title()}
      closeOnSwipe
      closeOnBackdropPress
      closeOnEscape
      detents={[0.72, 0.92]}
      popupStyle={settingsCanvasStyle()}
      onOpenChange={event => {
        if (!event.open) props.onClose();
      }}
    >
      <If when={props.open()}>{body()}</If>
    </NativeSheet>
  );
}
