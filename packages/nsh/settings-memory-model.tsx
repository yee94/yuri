import { cleanup, computed, effect, platform, Text, untracked, View } from 'nsh';
import { t } from './i18n';
import { mobileSwarmAuthorizedAccountKey } from './mobile-swarm-home';
import type { Row } from './model';
import { ModelPicker } from './model-picker';
import {
  createStore,
  SettingsActionButton,
  settingsPalette,
  settingsType,
  type settingsPageLifetime,
} from './settings-controls';
import { memoryT } from './settings-memory-i18n';
import { swarmStatus } from './state';
import {
  buildMemoryModelProviders,
  isMemoryModelAvailable,
  modelPath,
  parseModelConfigResponse,
  sameModelRef,
  type ModelConfigResponse,
  type ModelOption,
  type ModelRef,
} from './usage-memory-core';
import { memoryPolicyVersion, mobileMemoryRequest, notifyMemoryPolicyChanged } from './usage-memory-runtime';

export function SettingsMemoryModel(props: {
  state: ReturnType<typeof settingsPageLifetime>;
  desktop?: boolean;
  onOpenProviders?: () => void;
}) {
  const state = props.state;
  const desktop = () => props.desktop ?? platform.desktop === true;
  const account = () => (desktop() ? null : mobileSwarmAuthorizedAccountKey(swarmStatus()));
  const [s, set] = createStore({
    loading: false,
    ready: false,
    selected: null as ModelRef | null,
    models: [] as ModelOption[],
    providers: [] as Row[],
  });
  let reload: () => Promise<void> = async () => {};
  let save: (model: ModelRef) => Promise<void> = async () => {};
  let lastVersion = untracked(() => memoryPolicyVersion());

  const modelUnavailable = computed(() => s.ready() && !isMemoryModelAvailable(s.selected(), s.models()));

  effect(() => {
    const op = state.operation(),
      key = account();
    set({ ready: false, loading: false, selected: null, models: [], providers: [] });
    if (!op || (!desktop() && !key)) return;
    const send = key ? mobileMemoryRequest(key) : op.request;
    let alive = true;
    cleanup(() => {
      alive = false;
    });
    const current = () => alive && op.current() && key === account();
    reload = async () => {
      if (!current() || s.loading()) return;
      set('loading', true);
      try {
        const parsed = parseModelConfigResponse(await send(modelPath));
        if (!current()) return;
        if (!parsed) throw new Error('invalid_model_config');
        set({
          selected: parsed.selected,
          models: parsed.models,
          providers: buildMemoryModelProviders(parsed.models),
          ready: true,
        });
      } catch {
        if (current()) set('ready', false);
      } finally {
        if (current()) set('loading', false);
      }
    };
    save = async ({ providerID, modelID }) => {
      const selected = providerID && modelID ? { providerID, modelID } : null;
      if (!current() || !s.ready() || s.loading() || sameModelRef(s.selected(), selected)) return;
      await state.perform(async () => {
        const result = (await send(modelPath, 'POST', { selected }).catch(() => null)) as Pick<
          ModelConfigResponse,
          'selected'
        > | null;
        if (!current()) return;
        if (result?.selected === undefined || !sameModelRef(result.selected, selected)) {
          throw new Error(t('insights.memory.stale'));
        }
        set('selected', result.selected);
        state.notice.set(t('filesView.editor.saved'));
        notifyMemoryPolicyChanged();
      }, op);
    };
    untracked(() => {
      void reload();
    });
  });

  effect(() => {
    const ver = memoryPolicyVersion();
    if (ver !== lastVersion) {
      lastVersion = ver;
      untracked(() => {
        void reload();
      });
    }
  });

  return (
    <View class="shrink min-w-0" style={{ gap: 6, alignItems: desktop() ? 'flex-end' : 'stretch' }}>
      <ModelPicker
        testID="settings-memory-model"
        sheetTestID="settings-memory-model-dialog"
        accessibilityLabel={t('settings.yuri.defaults.memoryModel')}
        value={s.selected() ?? { providerID: '', modelID: '' }}
        providers={s.providers()}
        providersReady={s.ready()}
        loading={s.loading()}
        error={!s.ready() && !s.loading() ? t('common.unavailable') : ''}
        current={state.current}
        disabled={state.busy() || !state.current() || (!desktop() && !account())}
        reload={() => reload()}
        onChange={next => save(next)}
        onOpenProviders={props.onOpenProviders}
        allowClear
        showVariants={false}
        rememberRecent={false}
        emptyLabel={t(s.ready() ? 'settings.yuri.defaults.followSummary' : s.loading() ? 'common.loading' : 'common.unavailable')}
      />
      <If when={modelUnavailable()}>
        <View
          testID="settings-memory-model-unavailable"
          style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}
        >
          <Text style={{ ...settingsType('helper'), color: settingsPalette().offlineText, flexShrink: 1 }}>
            {memoryT('setup.model.unavailable')}
          </Text>
          <If when={Boolean(props.onOpenProviders)}>
            <SettingsActionButton
              testID="settings-memory-model-configure"
              compact
              label={memoryT('setup.action.configureProviders')}
              onPress={() => props.onOpenProviders?.()}
            />
          </If>
        </View>
      </If>
    </View>
  );
}

/** Controlled draft picker over the shared `ModelPicker` for memory onboarding / re-enable / history backfill setup. */
export function SettingsMemoryModelDraftPicker(props: {
  testID?: string;
  sheetTestID?: string;
  value: ModelRef | null;
  providers: Row[];
  ready: boolean;
  loading: boolean;
  error: string;
  disabled?: boolean;
  current?: () => boolean;
  reload: () => void | Promise<void>;
  onChange: (next: ModelRef | null) => void;
  onOpenProviders?: () => void;
  fullWidth?: boolean;
}) {
  return (
    <ModelPicker
      testID={props.testID ?? 'settings-memory-setup-model'}
      sheetTestID={props.sheetTestID ?? 'settings-memory-setup-model-dialog'}
      accessibilityLabel={t('settings.yuri.defaults.memoryModel')}
      value={props.value ?? { providerID: '', modelID: '' }}
      providers={props.providers}
      providersReady={props.ready}
      loading={props.loading}
      error={props.error}
      current={props.current}
      disabled={props.disabled}
      reload={props.reload}
      onChange={next => {
        const ref = next.providerID && next.modelID ? { providerID: next.providerID, modelID: next.modelID } : null;
        props.onChange(ref);
      }}
      onOpenProviders={props.onOpenProviders}
      allowClear
      showVariants={false}
      rememberRecent={false}
      fullWidth={props.fullWidth}
      emptyLabel={t(props.ready ? 'settings.yuri.defaults.followSummary' : props.loading ? 'common.loading' : 'common.unavailable')}
    />
  );
}
