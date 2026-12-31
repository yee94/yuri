import { cleanup, effect, platform, untracked } from 'nsh';
import { t } from './i18n';
import { mobileSwarmAuthorizedAccountKey } from './mobile-swarm-home';
import type { Row } from './model';
import { ModelPicker } from './model-picker';
import { createStore, type settingsPageLifetime } from './settings-controls';
import { swarmStatus } from './state';
import { modelPath, sameModelRef, type ModelConfigResponse, type ModelRef } from './usage-memory-core';
import { mobileMemoryRequest } from './usage-memory-runtime';

export function SettingsMemoryModel(props: { state: ReturnType<typeof settingsPageLifetime>; desktop?: boolean }) {
  const state = props.state;
  const desktop = () => props.desktop ?? platform.desktop === true;
  const account = () => desktop() ? null : mobileSwarmAuthorizedAccountKey(swarmStatus());
  const [s, set] = createStore({
    loading: false, ready: false, selected: null as ModelRef | null, providers: [] as Row[],
  });
  let reload: () => Promise<void> = async () => {};
  let save: (model: ModelRef) => Promise<void> = async () => {};

  effect(() => {
    const op = state.operation(), key = account();
    set({ ready: false, loading: false, selected: null, providers: [] });
    if (!op || (!desktop() && !key)) return;
    const send = key ? mobileMemoryRequest(key) : op.request;
    let alive = true;
    cleanup(() => { alive = false; });
    const current = () => alive && op.current() && key === account();
    reload = async () => {
      if (!current() || s.loading()) return;
      set('loading', true);
      try {
        const data = await send(modelPath) as ModelConfigResponse;
        if (!current()) return;
        if (!Array.isArray(data?.models) || (data.selected !== null && (!data.selected?.providerID || !data.selected.modelID))) throw new Error('invalid_model_config');
        const groups = new Map<string, Map<string, Row>>();
        for (const { providerID, modelID, label } of data.models) {
          let models = groups.get(providerID);
          if (!models) groups.set(providerID, models = new Map());
          models.set(modelID, { id: modelID, providerID, name: label });
        }
        const providers = Array.from(groups, ([id, models]) => ({ id, name: id, models: Object.fromEntries(models) }));
        set({ selected: data.selected, providers, ready: true });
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
        const result = await send(modelPath, 'POST', { selected }).catch(() => null) as Pick<ModelConfigResponse, 'selected'> | null;
        if (!current()) return;
        if (result?.selected === undefined || !sameModelRef(result.selected, selected)) throw new Error(t('insights.memory.stale'));
        set('selected', result.selected);
        state.notice.set(t('filesView.editor.saved'));
      }, op);
    };
    untracked(() => { void reload(); });
  });

  return <ModelPicker
    testID="settings-memory-model" sheetTestID="settings-memory-model-dialog"
    accessibilityLabel={t('settings.yuri.defaults.memoryModel')}
    value={s.selected() ?? { providerID: '', modelID: '' }}
    providers={s.providers()} providersReady={s.ready()} loading={s.loading()}
    error={!s.ready() && !s.loading() ? t('common.unavailable') : ''}
    current={state.current} disabled={state.busy() || !state.current() || (!desktop() && !account())}
    reload={() => reload()} onChange={next => save(next)} allowClear showVariants={false} rememberRecent={false}
    emptyLabel={t(s.ready() ? 'settings.yuri.defaults.followSummary' : s.loading() ? 'common.loading' : 'common.unavailable')}
  />;
}
