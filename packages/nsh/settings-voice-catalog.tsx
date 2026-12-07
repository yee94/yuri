import { computed, effect, lifecycle, untracked } from 'nsh';
import { t } from './i18n';
import { native } from './runtime';
import { createStore, SettingsActionButton, SettingsErrorToast, SettingsField, SettingsSelect, type SettingsOperation } from './settings-controls';
import { parseNativeVoiceCatalog, readSayVoiceCatalog } from './settings-voice-catalog-core';

export function SettingsVoiceCatalog(props: { provider: () => unknown; value: () => string; active: () => boolean; operation: () => SettingsOperation | null; disabled: () => boolean; onChange: (key: 'sayVoice' | 'browserVoice', value: string) => void }) {
  const [s, setS] = createStore({ items: [] as { value: string; title: string }[], failed: false, busy: false });
  const provider = computed(() => props.provider());
  let generation = 0;
  async function load() {
    const selected = provider(), op = props.operation(), ticket = ++generation;
    setS({ items: [], failed: false, busy: false });
    if (!props.active() || lifecycle() !== 'active' || !op?.current() || (selected !== 'say' && selected !== 'browser')) return;
    const current = () => ticket === generation && props.active() && lifecycle() === 'active' && provider() === selected && op.current();
    setS('busy', true);
    try {
      let rows: { value: string; title: string }[];
      if (selected === 'say') {
        const res = await readSayVoiceCatalog(op.request);
        rows = res.available ? res.voices.map(v => ({ value: v.name, title: `${v.name} · ${v.locale}` })) : [];
      } else {
        const res = parseNativeVoiceCatalog(await native('speech.voices', { expectedHost: op.scope }));
        // Duplicate native names cannot round-trip the Web name setting safely.
        const counts = new Map<string, number>();
        for (const v of res.voices) counts.set(v.name, (counts.get(v.name) ?? 0) + 1);
        rows = res.voices.length ? [{ value: '', title: t('settings.voice.page.field.auto') }, ...res.voices.filter(v => counts.get(v.name) === 1).map(v => ({ value: v.name, title: `${v.name} · ${v.language}` }))] : [];
      }
      if (current()) setS('items', rows);
    } catch { if (current()) setS('failed', true); }
    finally { if (current()) setS('busy', false); }
  }
  effect(() => { provider(); props.active(); props.operation(); lifecycle(); untracked(() => { void load(); }); });
  const label = () => t('settings.voice.page.field.voice');
  return <If when={s.items().length > 0 || s.failed()}>
    <SettingsErrorToast testID="settings-voice-catalog-error" title={s.failed() ? t('native.feedback.operation') : ''} />
    <SettingsField label={label()}>
      <If when={s.items().length > 0}><SettingsSelect testID="settings-voice-catalog" label={label()} value={props.value()} items={s.items()} searchable disabled={props.disabled() || s.busy()} onChange={v => { if (s.items().some(i => i.value === v)) props.onChange(provider() === 'say' ? 'sayVoice' : 'browserVoice', v); }} /></If>
      <If when={s.failed()}><SettingsActionButton testID="settings-voice-catalog-retry" label={t('settings.voice.volcengine.retry')} disabled={s.busy() || !props.active()} onPress={() => { void load(); }} /></If>
    </SettingsField>
  </If>;
}
