import { ModelPicker } from './model-picker';
import type { ModelRef } from './chat-models-helpers';
import type { Row } from './model';
import { t } from './i18n';

type Props = {
  providers: Row[];
  selected: ModelRef;
  directory?: string;
  disabled: boolean;
  loading: boolean;
  error: string;
  partial: boolean;
  current: () => boolean;
  request: (path: string, method?: string, body?: unknown) => Promise<unknown>;
  reload: () => void;
  onChange: (value: ModelRef) => void;
  required?: boolean;
};

/** Thin adapter preserving the existing editor/collection prop contract over the shared `ModelPicker`. */
export function FeaturesModelPicker(props: Props) {
  const hasModels = () =>
    props.providers.some(provider => {
      const models = provider.models;
      return !!models && typeof models === 'object' && Object.keys(models as Record<string, unknown>).length > 0;
    });
  return (
    <ModelPicker
      testID="features-model-picker"
      sheetTestID="features-model-sheet"
      value={props.selected}
      directory={props.directory}
      providers={props.providers}
      providersReady={hasModels() || !props.loading}
      loading={props.loading && !hasModels()}
      error={props.error}
      partial={props.partial}
      current={props.current}
      request={props.request}
      reload={props.reload}
      disabled={props.disabled}
      required={props.required}
      allowClear
      showVariants
      emptyLabel={t('settings.agents.modelSelector.notSelected')}
      accessibilityLabel={t('chat.modelControls.selectModel')}
      onChange={next => props.onChange({ providerID: next.providerID, modelID: next.modelID, variant: next.variant ?? '' })}
    />
  );
}
