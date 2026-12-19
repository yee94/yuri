import { computed, platform, Scroll, signal, Text, token, View, type ScrollRef } from 'nsh';
import { NativeToast, type ToastMessage } from './error-notice';
import { Button } from 'nsh/base';
import { nativeChatTextStyle, nativeDensity } from './appearance';
import { Icon } from './Icon';
import { t } from './i18n';
import { nativeEditorTextStyle } from './native-editor-style';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import { SettingsConfirmButton, SettingsGroup, SettingsHeaderIconButton, SettingsPageActions, SettingsRow, SettingsSheetLoading, SettingsTextInput, settingsAction, settingsPageContent, settingsPageLifetime, settingsPullToRefresh, settingsWideSurface, type SettingsHeaderRegistration } from './settings-controls';
import { nativeMagicDescriptions, nativeMagicPlaceholders } from './settings-magic-defaults';
import { createMagicPromptsEditor, emptyMagicPromptsSnapshot, magicPromptGroups, type MagicPromptEntry } from './settings-magic-state';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { createSettingsTargetNavigation } from './settings-search-core';
import { SettingsTarget } from './settings-target';

const blockTargets = { visible: 'magic-prompts.visible-prompt', instructions: 'magic-prompts.instructions' } as const;
const resetTarget = 'magic-prompts.reset-overrides';

export function SettingsMagicPrompts(props: SettingsCallbacks & SettingsRoute & { selectedEntity?: string }) {
  const isDesktop = () => platform?.desktop === true;
  const fromSearch = props.target === resetTarget || props.target === blockTargets.visible || props.target === blockTargets.instructions;
  const entity = props.entity ?? (fromSearch ? magicPromptGroups[0].entries[0].id : undefined);
  const entry = magicPromptGroups.flatMap(g => [...g.entries]).find(i => i.id === entity);
  if (!entity) return <Scroll testID="magic-catalog" class="flex-1" contentStyle={settingsPageContent()}>
    <Text class="text-muted-foreground" style={nativeChatTextStyle('uiLabel')}>{t('settings.magicPrompts.sidebar.description')}</Text>
    <Each of={magicPromptGroups} key={g => g.group}>{g => <SettingsGroup label={t(`settings.magicPrompts.sidebar.group.${g().group}`)} testID={`magic-catalog-${g().group}`}>
      <Each of={g().entries as readonly MagicPromptEntry[]} key={i => i.id}>{(item, idx) => <SettingsRow layout="flush" separated={idx() > 0}>
        <Button testID={`magic-group-${item().id}`} class={isDesktop() || settingsWideSurface() ? `min-h-9 px-3 py-1.5 flex-row items-center hover:bg-accent active:bg-accent ${props.selectedEntity === item().id ? 'bg-accent' : ''}` : 'flex-row items-center active:bg-accent'} style={isDesktop() || settingsWideSurface() ? { gap: 8 } : { ...nativeDensity().settings.row, ...nativeDensity().settings.rowColumns }} accessibilityLabel={t(`settings.magicPrompts.sidebar.item.${item().label}`)} onPress={() => props.onOpen({ page: 'magic-prompts', entity: item().id })}>
          <Text class="flex-1 min-w-0 text-foreground" style={{ ...nativeChatTextStyle('uiLabel'), lineHeight: 22, numberOfLines: 1 }}>{t(`settings.magicPrompts.sidebar.item.${item().label}`)}</Text>
          <Icon name="arrow-right-s" size={16} color={token('muted-foreground')} />
        </Button>
      </SettingsRow>}</Each>
    </SettingsGroup>}</Each>
  </Scroll>;
  if (!entry) return <Scroll class="flex-1" contentStyle={settingsPageContent()}><SettingsRow layout="flush" description={t('settings.view.unavailable.description')} /></Scroll>;
  return <MagicPromptsEditor entry={entry} target={props.target} registerHeader={props.registerHeader} />;
}

function MagicPromptsEditor(props: { entry: MagicPromptEntry; target?: string; registerHeader?: SettingsHeaderRegistration }) {
  const lifetime = settingsPageLifetime(), snapshot = signal(emptyMagicPromptsSnapshot()), initial = lifetime.operation();
  const editor = createMagicPromptsEditor(initial?.request ?? (async () => { throw new Error('Runtime changed'); }), initial?.current ?? (() => false), next => snapshot.set(next));
  lifetime.observeOperation(op => { editor.replaceLane(op); if (op) void editor.load(); });
  const disabled = () => !lifetime.current() || !!snapshot().busy;
  let scroll!: ScrollRef;
  const navigation = createSettingsTargetNavigation(() => scroll, lifetime.current, () => lifetime.operation()?.current ?? (() => false), androidNavigationHeaderTopInset);
  void editor.load();
  const feedback = computed((): ToastMessage | null => { const err = snapshot().error, notice = snapshot().notice; return err ? { kind: 'error', title: t(err), description: snapshot().detail || undefined } : notice ? { kind: 'success', title: t(notice) } : null; });
  // A failed first read recovers by pulling down, the gesture every Settings page refreshes with, instead of an inline retry row.
  return <View class="flex-1"><Scroll testID="magic-editor" ref={scroll} onScroll={navigation.onScroll} onScrollDragEnd={settingsPullToRefresh(() => { if (!snapshot().ready && !disabled()) void editor.load(); })} class="flex-1" contentStyle={settingsPageContent()} keyboardShouldPersistTaps="handled">
    <SettingsPageActions register={props.registerHeader}><SettingsHeaderIconButton testID="magic-reset-all" placement={props.registerHeader ? 'navigation' : 'sheet'} accessibilityLabel={t(snapshot().busy === 'all' ? 'settings.magicPrompts.page.actions.resetting' : 'settings.magicPrompts.page.actions.resetAllOverrides')} disabled={!snapshot().ready || disabled() || !Object.keys(snapshot().overrides).length} onPress={() => { void editor.resetAll(); }}><Icon name="restart" size={platform?.desktop ? 15 : 20} /></SettingsHeaderIconButton></SettingsPageActions>
    <SettingsTarget id={resetTarget} target={props.target} onReveal={navigation.reveal}><View testID="magic-actions"><SettingsRow layout="flush" label={t(`settings.magicPrompts.page.group.${props.entry.section}.title`)} /></View></SettingsTarget>
    <SettingsRow layout="flush" description={t(`settings.magicPrompts.page.group.${props.entry.section}.description`)} />
    <If when={snapshot().ready}><Each of={['visible', 'instructions'] as const}>{block => {
      const id = () => `${props.entry.id}.${block()}`, label = () => t(block() === 'visible' ? 'settings.magicPrompts.page.block.visiblePrompt' : 'settings.magicPrompts.page.block.instructions');
      const dirty = () => { snapshot(); return editor.dirty(id()); }, overridden = () => { snapshot(); return editor.overridden(id()); }, draft = () => { snapshot(); return editor.value(id()); };
      const invalid = () => block() === 'visible' && !draft().trim(), placeholders = () => (nativeMagicPlaceholders[id()] ?? []).map(k => `{{${k}}}`).join(', ');
      return <SettingsTarget id={blockTargets[block()]} target={props.target} onReveal={navigation.reveal}>
        <SettingsGroup testID={`magic-block-${block()}`} label={label()} description={nativeMagicDescriptions[id()]} actions={<>
          <Button testID={`magic-reset-${block()}`} class={settingsAction} disabled={disabled() || !overridden()} onPress={() => { void editor.reset(id()); }}><Text class="text-sm font-medium text-foreground">{t('settings.magicPrompts.page.actions.resetToDefault')}</Text></Button>
          <SettingsConfirmButton testID={`magic-save-${block()}`} label={t('settings.magicPrompts.page.actions.save')} disabled={disabled() || !dirty() || invalid()} onPress={() => { void editor.save(id()); }} />
        </>}>
          <SettingsRow layout="stacked" description={placeholders() ? `${t('settings.magicPrompts.page.placeholdersLabel')} ${placeholders()}` : undefined} footer={<>
            <If when={invalid()}><Text class="text-sm text-destructive">{t('settings.magicPrompts.page.validation.visiblePromptRequired')}</Text></If>
            <SettingsRow layout="flush" description={t(dirty() ? 'settings.magicPrompts.page.status.unsavedChanges' : overridden() ? 'settings.magicPrompts.page.status.usingSavedOverride' : 'settings.magicPrompts.page.status.usingBuiltinDefault')} />
          </>}>
            <SettingsTextInput testID={`magic-draft-${block()}`} accessibilityLabel={label()} value={draft()} multiline inputStyle={nativeEditorTextStyle()} autoCapitalize="none" autoCorrect={false} disabled={disabled()} onChange={next => editor.setDraft(id(), next)} />
          </SettingsRow>
        </SettingsGroup>
      </SettingsTarget>;
    }}</Each></If>
  </Scroll><If when={snapshot().busy === 'load'}><SettingsSheetLoading active={lifetime.current()} /></If><NativeToast testID="magic-feedback" message={feedback()} /></View>;
}
