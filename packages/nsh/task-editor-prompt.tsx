import { cleanup, computed, effect, keymap, lifecycle, List, Text, untracked, View, windowSize, type InputRef, type ListRef } from 'nsh';
import { Button } from 'nsh/base';
import { nativeDensity } from './appearance';
import { language, t } from './i18n';
import { SettingsTextInput, settingsPalette } from './settings-controls';
import { NativeAutocompleteRowIcon } from './composer-references-controls';
import { captureHostRequest } from './state';
import { createStore } from './kit';
import type { ReferenceScope } from './composer-references';
import { referencePanelMetrics, referenceRowDensity, referenceTitleStyle, referenceDescriptionStyle } from './composer-references-presentation';
import type { TaskCommandContext } from './task-editor-defaults';
import { createTaskPromptSearch, insertTaskPromptChoice, taskPromptTrigger, type TaskPromptSnapshot, type TaskPromptState } from './task-editor-prompt-core';

const emptyState: TaskPromptState = { rows: [], busy: false, failed: false };

/** Plain scheduled prompt text, not a Chat reference document or submission compiler. */
export function TaskEditorPrompt(props: {
  value: string; onChange: (value: string) => void; disabled: boolean;
  scope: ReferenceScope; active?: boolean; current: () => boolean; commandContext?: TaskCommandContext;
}) {
  const request = captureHostRequest();
  let input: InputRef | undefined, list: ListRef | undefined;
  const [st, setSt] = createStore({
    caret: null as { start: number; end: number } | null, selection: undefined as { start: number } | undefined,
    focused: false, composing: false, dismissed: '', retry: 0, activeID: '',
    state: emptyState, owner: null as TaskPromptSnapshot | null,
  });
  const enabled = () => (props.active ?? true) && lifecycle() === 'active' && props.current() && !props.disabled;
  const snapshot = computed((): TaskPromptSnapshot | null => {
    const range = st.caret(), value = props.value;
    if (!enabled() || !st.focused() || st.composing() || st.dismissed() === value || !props.scope.host || !props.scope.directory ||
      range && (range.start !== range.end || range.start < 0 || range.start > value.length)) return null;
    const cursor = range?.start ?? value.length, trigger = taskPromptTrigger(value, cursor);
    return trigger ? { scope: { ...props.scope }, text: value, cursor, trigger } : null;
  });
  const search = createTaskPromptSearch({ send: request, current: enabled, t, publish: (next, captured) => {
    setSt({ state: next, owner: captured, ...(!next.rows.some(r => r.presentation.id === st.activeID()) ? { activeID: next.rows[0]?.presentation.id ?? '' } : {}) });
  } });
  const dismiss = () => { search.close(); setSt({ dismissed: props.value, state: emptyState, owner: null }); };
  const choose = (id: string) => {
    const captured = st.owner(), current = snapshot(), row = st.state().rows.find(r => r.presentation.id === id);
    const inserted = captured && current && row ? insertTaskPromptChoice(captured, current, row) : null;
    if (!inserted) return;
    props.onChange(inserted.text);
    setSt({ selection: { start: inserted.caret }, caret: { start: inserted.caret, end: inserted.caret }, focused: true });
    dismiss(); input?.focus(); input?.setSelection(inserted.caret);
  };
  const key = (value: string) => {
    if (!snapshot()) return;
    if (value === 'escape') { dismiss(); return; }
    if (value === 'enter' || value === 'tab') { if (st.activeID()) choose(st.activeID()); return; }
    const rows = st.state().rows;
    if (!rows.length) return;
    const index = (Math.max(0, rows.findIndex(r => r.presentation.id === st.activeID())) + (value === 'down' ? 1 : -1) + rows.length) % rows.length;
    setSt('activeID', rows[index].presentation.id); list?.scrollToIndex({ index, animated: false, viewPosition: .5 });
  };
  effect(() => {
    const current = snapshot(); st.retry(); language(); const context = props.commandContext;
    untracked(() => { if (current) search.update(current, context); else { search.close(); setSt({ state: emptyState, owner: null, activeID: '' }); } });
  });
  effect(() => snapshot() ? keymap.bind({ up: () => key('up'), down: () => key('down'), enter: () => key('enter'), tab: () => key('tab'), escape: () => key('escape') }, { when: 'always', repeat: true }) : undefined);
  cleanup(search.dispose);
  return <View class="gap-2" style={nativeDensity().forms.compact}>
    <SettingsTextInput testID="features-task-prompt" ref={node => { input = node; }} multiline value={props.value} disabled={props.disabled} selectedRange={st.selection()} onSelectionChange={range => setSt({ selection: undefined, caret: range })} onCompositionChange={e => setSt('composing', e.composing)} onFocus={() => setSt('focused', true)} onBlur={() => setSt('focused', false)} submitBehavior={snapshot() ? 'submit' : 'newline'} onSubmit={() => key('enter')} onChange={value => { setSt({ selection: undefined, caret: null, dismissed: '' }); props.onChange(value); }} placeholder={t('sessions.scheduledTasks.editor.prompt.placeholder')} accessibilityLabel={t('sessions.scheduledTasks.editor.prompt.label')} />
    <If when={!!snapshot()}><View testID="task-editor-autocomplete" class="gap-1 py-2" style={{ backgroundColor: settingsPalette().inset, borderRadius: nativeDensity().settings.control.borderRadius }}>
      <View class="flex-row items-center justify-between px-3"><Text class="text-xs text-muted-foreground">{t(snapshot()?.trigger.kind === 'slash-command' ? 'chat.autocomplete.tabs.commands' : 'chat.autocomplete.tabs.files')}</Text><Button testID="task-editor-autocomplete-close" class="min-h-8 min-w-8 items-center justify-center" accessibilityLabel={t('gitView.common.close')} onPress={dismiss}><Text class="text-foreground">×</Text></Button></View>
      <If when={st.state().failed}><Button testID="task-editor-autocomplete-retry" class="min-h-11 px-3" onPress={() => setSt('retry', n => n + 1)}><Text class="text-xs text-muted-foreground">{t('chat.questionDelegate.retry')}</Text></Button></If>
      <If when={!!st.state().rows.length}><List testID="task-editor-autocomplete-list" ref={node => { list = node; }} keyboardDismissMode="none" each={st.state().rows} keyExtractor={row => row.presentation.id} style={{ height: referencePanelMetrics(st.state().rows, windowSize().height).listHeight }}>{row => <View testID={`task-editor-choice-${row().candidate?.kind ?? 'command'}-${row().candidate?.value ?? row().command}`} role="button" accessible focusable={false} accessibilityState={{ selected: st.activeID() === row().presentation.id }} class="active:bg-accent rounded-lg px-3 py-2 flex-row items-center gap-2" style={{ minHeight: referenceRowDensity.minHeight }} onPress={() => choose(row().presentation.id)}><NativeAutocompleteRowIcon row={row().presentation} /><View class="flex-1"><Text class="text-foreground" style={referenceTitleStyle}>{row().presentation.title}</Text><If when={!!row().presentation.subtitle}><Text class="text-muted-foreground" style={{ ...referenceDescriptionStyle, numberOfLines: 1 }}>{row().presentation.subtitle}</Text></If></View><If when={!!row().presentation.badge}><Text class="text-xs text-muted-foreground">{row().presentation.badge}</Text></If></View>}</List></If>
      <If when={!st.state().busy && !st.state().rows.length && !st.state().failed}><Text class="px-3 text-xs text-muted-foreground">{t(snapshot()?.trigger.kind === 'slash-command' ? 'chat.commandAutocomplete.empty' : 'chat.fileMentionAutocomplete.empty')}</Text></If>
    </View></If>
  </View>;
}
