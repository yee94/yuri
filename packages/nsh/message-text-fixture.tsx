import { colorScheme, mount, setColorScheme, setTheme, signal, Text, View } from 'nsh';
import { Button, type TextViewRef } from 'nsh/base';
import { nativeAppearance } from './appearance';
import { appearanceFromSettings, desktopRuntimeThemeDocument } from './appearance-core';
import { NativeMessageText } from './message-text';
import { nativeMessageReferenceContext } from './message-references';
import { nativeAssistantMarkdownTextStyle, nativeTranscriptMarkdownStyles } from './transcript-body-markdown';

const table = '| 状态 | 项目 | 总计 |\n| --- | :---: | ---: |\n| 已完成 | `Yuri NSH` | 123 |\n| 待处理 | WebView | 45 |';
const wideTable = '| Alpha column | Beta column | Gamma column | Delta column | Epsilon column |\n| --- | --- | --- | --- | --- |\n| Left edge | 中间一列 | Middle column | Another column | Right edge |';

/** Original Markdown, canonical references and replacement identity; no Host calls. */
function Fixture() {
  const source = signal('使用 **[skill:review]** 看看 [photo.png]，保留 `literal [skill:code]`。'), opened = signal('');
  const selection = signal<{ view: TextViewRef; text: string } | null>(null), quote = signal('');
  const themeSampleMounted = signal(false), themeSnapshotMode = signal('');
  const applyThemeSnapshot = async (mode: 'light' | 'dark') => {
    const parsed = await appearanceFromSettings(
      { useSystemTheme: false, themeVariant: mode, themeId: mode === 'dark' ? 'vesper-dark' : 'ayu-light', lightThemeId: 'ayu-light', darkThemeId: 'vesper-dark' },
      async () => ({ themes: [] }),
    );
    const applied = {
      ...parsed,
      uiFontFamily: 'system-ui',
      monoFontFamily: 'monospace',
      assistantFontFamilies: { light: 'system-ui', dark: 'system-ui' },
      unsupportedFonts: [],
      fontStatus: 'ready' as const,
    };
    nativeAppearance.current.set(applied);
    setTheme(desktopRuntimeThemeDocument(applied));
    themeSnapshotMode.set(mode);
  };
  return <View class="flex-1 bg-background"><View style={{ width: 360, maxWidth: '100%' }}>
    <NativeMessageText testID="message-reference-body" markdown={source()} selectable referenceContext={nativeMessageReferenceContext([], source())} onOpenSkill={value => opened.set(value)} />
    <Text testID="opened-skill">{opened()}</Text>
    <Button testID="replace-reference-text" onPress={() => source.set('替换后 [skill:build]，原技能不再显示。')}><Text>Replace</Text></Button>
    <NativeMessageText testID="message-selection-body" style={{ width: 80, alignSelf: 'flex-start' }} markdown="**Selectable**" selectable onQuoteSelection={(view, text) => selection.set(text ? { view, text } : null)} />
    <If when={selection()}>{selected => <Button testID="capture-message-quote" onPress={async () => {
      const { view } = selected();
      quote.set(await view.selectedText({ format: 'markdown' }));
      view.node.clearSelection();
    }}><Text>{selected().text}</Text></Button>}</If>
    <Text testID="captured-message-quote">{quote()}</Text>
    <NativeMessageText testID="reply-table" markdown={table} selectable styles={nativeTranscriptMarkdownStyles('assistant')} />
    <NativeMessageText testID="framed-table" markdown={table} selectable styles={nativeTranscriptMarkdownStyles('user')} />
    <NativeMessageText testID="wide-table" markdown={wideTable} selectable styles={nativeTranscriptMarkdownStyles('user')} />
    <Button testID="table-theme" onPress={() => setColorScheme(colorScheme() === 'dark' ? 'light' : 'dark')}><Text>{colorScheme()}</Text></Button>
    <Button testID="theme-snapshot-light" onPress={() => { void applyThemeSnapshot('light'); }}><Text>{`snap:${themeSnapshotMode()}`}</Text></Button>
    <Button testID="theme-snapshot-dark" onPress={() => { void applyThemeSnapshot('dark'); }}><Text>SnapDark</Text></Button>
    <Button testID="theme-sample-mount" onPress={() => themeSampleMounted.set(true)}><Text>MountSample</Text></Button>
    <If when={themeSampleMounted()}>
      <NativeMessageText testID="theme-switch-body" class="text-foreground" style={nativeAssistantMarkdownTextStyle()} styles={nativeTranscriptMarkdownStyles('assistant')} selectable markdown={'ThemeSwitchProse\n\n`ThemeSwitchCode`\n\n[ThemeSwitchLink](https://example.com)'} />
    </If>
  </View></View>;
}
mount(Fixture);
