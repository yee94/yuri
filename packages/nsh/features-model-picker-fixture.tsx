import { mount, safeArea, signal, View } from 'nsh';
import { FeaturesModelPicker } from './features-model-picker';
import type { ModelRef } from './chat-models-helpers';

const providers = Array.from({ length: 8 }, (_, p) => ({ id: `p${p}`, name: `Provider ${p}`, models: Object.fromEntries(Array.from({ length: 50 }, (_, m) => {
  const id = `m${p}-${m}`;
  return [id, { id, name: `Bulk ${p}-${m}`, variants: { low: {}, high: {} } }];
})) }));

function PickerFixture() {
  const selected = signal<ModelRef>({ providerID: 'p0', modelID: 'm0-0' });
  return <View class="flex-1" style={{ paddingTop: safeArea().top }}>
    <FeaturesModelPicker providers={providers} selected={selected()} disabled={false} loading={false} error="" partial={false}
      current={() => true} request={async () => ({})} reload={() => {}} onChange={value => selected.set(value)} />
  </View>;
}
mount(PickerFixture);
