import { computed, Scroll, signal, Text, token, View, type ScrollRef } from 'nsh';
import { NativeToast, type ToastMessage } from './error-notice';
import { Button } from 'nsh/base';
import { nativeChatTextStyle, nativeDensity } from './appearance';
import { Icon } from './Icon';
import { t } from './i18n';
import { nativeEditorTextStyle } from './native-editor-style';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import { SettingsConfirmButton, SettingsGroup, SettingsPageActions, SettingsRow, SettingsSheetLoading, SettingsTextInput, settingsAction, settingsPageContent, settingsPageLifetime, settingsPullToRefresh, type SettingsHeaderRegistration } from './settings-controls';
import { navigationIconActionClass } from './navigation-actions';
import { nativeMagicDescriptions, nativeMagicPlaceholders } from './settings-magic-defaults';
import { createMagicPromptsEditor, emptyMagicPromptsSnapshot, magicPromptGroups, type MagicPromptEntry } from './settings-magic-state';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { createSettingsTargetNavigation } from './settings-search-core';
import { SettingsTarget } from './settings-target';

const blockTargets = { visible: 'magic-prompts.visible-prompt', instructions: 'magic-prompts.instructions' } as const;
const resetTarget = 'magic-prompts.reset-overrides';

export function SettingsMagicPrompts(props: SettingsCallbacks & SettingsRoute) {
  const fromSearch = props.target === resetTarget || props.target === blockTargets.visible || props.target === blockTargets.instructions;
  const entity = props.entity ?? (fromSearch ? magicPromptGroups[0].entries[0].id : undefined);
  const entry = magicPromptGroups.flatMap(group => [...group.entries]).find(item => item.id === entity);
  if (!entity) return <Scroll testID="magic-catalog" class="flex-1" contentStyle={settingsPageContent()}>
    <Text class="text-muted-foreground" style={nativeChatTextStyle('uiLabel')}>{t('settings.magicPrompts.sidebar.description')}</Text>
    <Each of={magicPromptGroups} key={group => group.group}>{group =>
      <SettingsGroup label={t(`settings.magicPrompts.sidebar.group.${group().group}`)} testID={`magic-catalog-${group().group}`}>
        <Each of={group().entries as readonly MagicPromptEntry[]} key={item => item.id}>{(item, index) =>
          <SettingsRow layout="flush" separated={index() > 0}>
            <Button testID={`magic-group-${item().id}`} class="flex-row items-center active:bg-accent"
              style={{ ...nativeDensity().settings.row, ...nativeDensity().settings.rowColumns }}
              accessibilityLabel={t(`settings.magicPrompts.sidebar.item.${item().label}`)}
              onPress={() => props.onOpen({ page: 'magic-prompts', entity: item().id })}>
              <Text class="flex-1 min-w-0 text-foreground" style={{ ...nativeChatTextStyle('uiLabel'), lineHeight: 22, numberOfLines: 1 }}>{t(`settings.magicPrompts.sidebar.item.${item().label}`)}</Text>
              <Icon name="arrow-right-s" size={16} color={token('muted-foreground')} />
            </Button>
          </SettingsRow>
        }</Each>
      </SettingsGroup>
    }</Each>
  </Scroll>;
  if (!entry) return <Scroll class="flex-1" contentStyle={settingsPageContent()}>
    <SettingsRow layout="flush" description={t('settings.view.unavailable.description')} />
  </Scroll>;

  return <MagicPromptsEditor entry={entry} target={props.target} registerHeader={props.registerHeader} />;
}

function MagicPromptsEditor(props: { entry: MagicPromptEntry; target?: string; registerHeader?: SettingsHeaderRegistration }) {
  const lifetime = settingsPageLifetime(), snapshot = signal(emptyMagicPromptsSnapshot());
  const initial = lifetime.operation();
  const editor = createMagicPromptsEditor(initial?.request ?? (async () => { throw new Error('Runtime changed'); }), initial?.current ?? (() => false), next => snapshot.set(next));
  lifetime.observeOperation(operation => { editor.replaceLane(operation); if (operation) void editor.load(); });
  const disabled = () => !lifetime.current() || !!snapshot().busy;
  let scroll!: ScrollRef;
  const navigation = createSettingsTargetNavigation(() => scroll, lifetime.current, () => lifetime.operation()?.current ?? (() => false), androidNavigationHeaderTopInset);
  void editor.load();
  const errorKey = computed(() => snapshot().error ?? null), errorDetail = computed(() => snapshot().detail ?? ''), noticeKey = computed(() => snapshot().notice ?? null);
  const feedback = computed<ToastMessage | null>(() => {
    const error = errorKey(), notice = noticeKey();
    return error ? { kind: 'error', title: t(error), description: errorDetail() || undefined } : notice ? { kind: 'success', title: t(notice) } : null;
  });
  // A failed first read recovers by pulling down, the gesture every Settings page refreshes with, instead of an inline retry row.
  const pull = settingsPullToRefresh(() => { if (!snapshot().ready && !disabled()) void editor.load(); });
  return <View class="flex-1"><Scroll testID="magic-editor" ref={scroll} onScroll={navigation.onScroll} onScrollDragEnd={pull} class="flex-1" contentStyle={settingsPageContent()} keyboardShouldPersistTaps="handled">
    <SettingsPageActions register={props.registerHeader}>
      <Button testID="magic-reset-all" class={navigationIconActionClass(props.registerHeader ? 'navigation' : 'sheet')}
        accessibilityLabel={t(snapshot().busy === 'all' ? 'settings.magicPrompts.page.actions.resetting' : 'settings.magicPrompts.page.actions.resetAllOverrides')}
        disabled={!snapshot().ready || disabled() || !Object.keys(snapshot().overrides).length} onPress={() => { void editor.resetAll(); }}>
        <Icon name="restart" size={20} />
      </Button>
    </SettingsPageActions>
    <SettingsTarget id={resetTarget} target={props.target} onReveal={navigation.reveal}>
      <View testID="magic-actions"><SettingsRow layout="flush" label={t(`settings.magicPrompts.page.group.${props.entry.section}.title`)} /></View>
    </SettingsTarget>
    <SettingsRow layout="flush" description={t(`settings.magicPrompts.page.group.${props.entry.section}.description`)} />
    <If when={snapshot().ready}>
      <Each of={['visible', 'instructions'] as const}>{block => {
        const id = () => `${props.entry.id}.${block()}`;
        const label = () => t(block() === 'visible' ? 'settings.magicPrompts.page.block.visiblePrompt' : 'settings.magicPrompts.page.block.instructions');
        const dirty = () => { snapshot(); return editor.dirty(id()); };
        const overridden = () => { snapshot(); return editor.overridden(id()); };
        const draft = () => { snapshot(); return editor.value(id()); };
        const invalid = () => block() === 'visible' && !draft().trim();
        const placeholders = () => (nativeMagicPlaceholders[id()] ?? []).map(key => `{{${key}}}`).join(', ');
        return <SettingsTarget id={blockTargets[block()]} target={props.target} onReveal={navigation.reveal}>
          <SettingsGroup testID={`magic-block-${block()}`} label={label()} description={nativeMagicDescriptions[id()]} actions={<>
            <Button testID={`magic-reset-${block()}`} class={settingsAction} disabled={disabled() || !overridden()} onPress={() => { void editor.reset(id()); }}>
              <Text class="text-sm font-medium text-foreground">{t('settings.magicPrompts.page.actions.resetToDefault')}</Text>
            </Button>
            <SettingsConfirmButton testID={`magic-save-${block()}`} label={t('settings.magicPrompts.page.actions.save')} disabled={disabled() || !dirty() || invalid()} onPress={() => { void editor.save(id()); }} />
          </>}>
            <SettingsRow layout="stacked" description={placeholders() ? `${t('settings.magicPrompts.page.placeholdersLabel')} ${placeholders()}` : undefined}
              footer={<>
                <If when={invalid()}><Text class="text-sm text-destructive">{t('settings.magicPrompts.page.validation.visiblePromptRequired')}</Text></If>
                <SettingsRow layout="flush" description={t(dirty() ? 'settings.magicPrompts.page.status.unsavedChanges' : overridden() ? 'settings.magicPrompts.page.status.usingSavedOverride' : 'settings.magicPrompts.page.status.usingBuiltinDefault')} />
              </>}>
              <SettingsTextInput testID={`magic-draft-${block()}`} accessibilityLabel={label()} value={draft()} multiline inputStyle={nativeEditorTextStyle()}
                autoCapitalize="none" autoCorrect={false} disabled={disabled()} onChange={next => editor.setDraft(id(), next)} />
            </SettingsRow>
          </SettingsGroup>
        </SettingsTarget>;
      }}</Each>
    </If>
  </Scroll><If when={snapshot().busy === 'load'}><SettingsSheetLoading active={lifetime.current()} /></If><NativeToast testID="magic-feedback" message={feedback()} /></View>;
}
