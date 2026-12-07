import { platform, Scroll, signal, Text, token, View, type ScrollRef } from 'nsh';
import { Button } from 'nsh/base';
import { nativeChatTextStyle, nativeDensity } from './appearance';
import { Icon } from './Icon';
import { t } from './i18n';
import { nativeEditorTextStyle } from './native-editor-style';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import { SettingsActionHeader, SettingsGroup, SettingsRow, SettingsSheetLoading, SettingsTextInput, settingsAction, settingsPageContent, settingsPageLifetime } from './settings-controls';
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
  const entry = magicPromptGroups.flatMap(group => [...group.entries]).find(item => item.id === entity);
  if (!entity) return <Scroll testID="magic-catalog" class="flex-1" contentStyle={settingsPageContent()}>
    <Text class="text-muted-foreground" style={nativeChatTextStyle('uiLabel')}>{t('settings.magicPrompts.sidebar.description')}</Text>
    <Each of={magicPromptGroups} key={group => group.group}>{group =>
      <SettingsGroup label={t(`settings.magicPrompts.sidebar.group.${group().group}`)} testID={`magic-catalog-${group().group}`}>
        <Each of={group().entries as readonly MagicPromptEntry[]} key={item => item.id}>{(item, index) =>
          <SettingsRow layout="flush" separated={index() > 0}>
            <Button testID={`magic-group-${item().id}`} class={isDesktop() ? `h-8 px-2.5 flex-row items-center hover:bg-accent active:bg-accent ${props.selectedEntity === item().id ? 'bg-accent' : ''}` : 'flex-row items-center active:bg-accent'}
              style={isDesktop() ? { gap: 8 } : { ...nativeDensity().settings.row, ...nativeDensity().settings.rowColumns }}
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
    <Text class="text-destructive">{t('settings.view.unavailable.description')}</Text>
  </Scroll>;

  return <MagicPromptsEditor entry={entry} target={props.target} />;
}

function MagicPromptsEditor(props: { entry: MagicPromptEntry; target?: string }) {
  const lifetime = settingsPageLifetime(), snapshot = signal(emptyMagicPromptsSnapshot());
  const initial = lifetime.operation();
  const editor = createMagicPromptsEditor(initial?.request ?? (async () => { throw new Error('Runtime changed'); }), initial?.current ?? (() => false), next => snapshot.set(next));
  lifetime.observeOperation(operation => { editor.replaceLane(operation); if (operation) void editor.load(); });
  const disabled = () => !lifetime.current() || !!snapshot().busy;
  let scroll!: ScrollRef;
  const navigation = createSettingsTargetNavigation(() => scroll, lifetime.current, () => lifetime.operation()?.current ?? (() => false), androidNavigationHeaderTopInset);
  void editor.load();
  return <View class="flex-1"><Scroll testID="magic-editor" ref={scroll} onScroll={navigation.onScroll} class="flex-1" contentStyle={settingsPageContent()} keyboardShouldPersistTaps="handled">
    <SettingsActionHeader testID="magic-actions" actions={
      <SettingsTarget id={resetTarget} target={props.target} onReveal={navigation.reveal}>
        <Button testID="magic-reset-all" class={settingsAction} disabled={!snapshot().ready || disabled() || !Object.keys(snapshot().overrides).length}
          onPress={() => { void editor.resetAll(); }}>
          <Text class="text-foreground">{t(snapshot().busy === 'all' ? 'settings.magicPrompts.page.actions.resetting' : 'settings.magicPrompts.page.actions.resetAllOverrides')}</Text>
        </Button>
      </SettingsTarget>
    }>
      <SettingsRow layout="flush" label={t(`settings.magicPrompts.page.group.${props.entry.section}.title`)} />
    </SettingsActionHeader>
    <SettingsRow layout="flush" description={t(`settings.magicPrompts.page.group.${props.entry.section}.description`)} />
    <If when={!!snapshot().error}><View class="gap-2"><Text class="text-sm text-destructive">{t(snapshot().error!)}</Text><If when={!!snapshot().detail}><Text class="text-xs text-destructive">{snapshot().detail}</Text></If><If when={!snapshot().ready}><Button testID="magic-retry" class={settingsAction} disabled={disabled()} onPress={() => { void editor.load(); }}><Text class="text-foreground">{t('settings.voice.volcengine.retry')}</Text></Button></If></View></If>
    <If when={!!snapshot().notice}><Text class="text-sm text-muted-foreground">{t(snapshot().notice!)}</Text></If>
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
              <Text class="text-foreground">{t('settings.magicPrompts.page.actions.resetToDefault')}</Text>
            </Button>
            <Button testID={`magic-save-${block()}`} class={settingsAction} disabled={disabled() || !dirty() || invalid()} onPress={() => { void editor.save(id()); }}>
              <Text class="text-foreground">{t('settings.magicPrompts.page.actions.save')}</Text>
            </Button>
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
  </Scroll><If when={snapshot().busy === 'load'}><SettingsSheetLoading /></If></View>;
}
