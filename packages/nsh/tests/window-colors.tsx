import { context, mount, View, Text, setColorScheme } from 'nsh';
import { createDesktopAppearance, type DesktopAppearance } from '../desktop-appearance';
import { nativeAppearance } from '../appearance';
import { appearanceFromSettings } from '../appearance-core';
import { setWindowColorReader } from '../appearance-colors';
import { NativeTranscriptBody } from '../transcript-body';
import { nativeBodyRows } from '../transcript-body-model';
import { messageFrom } from '../model';
import { DiffView, HoverCard, Popover } from 'nsh/base';
import { desktopGlassComposerStyle, desktopGlassPopoverStyle, desktopGlassSidebarStyle } from '../desktop-theme';

const owner = context<DesktopAppearance | undefined>(undefined);
const path = '/fixture/yuri-prompt-attachments/' + 'a'.repeat(64) + '.png';
function Panel(props: { mode: 'light' | 'dark' }) {
  const window = createDesktopAppearance(props.mode);
  const apply = (themeVariant: 'light' | 'dark') => appearanceFromSettings({ themeVariant, useSystemTheme: false }, async () => []).then(v => window.current.set({
    ...v, uiFontFamily: v.fonts.ui, monoFontFamily: v.fonts.mono, unsupportedFonts: [],
    assistantFontFamilies: { light: v.fonts.assistantLight, dark: v.fonts.assistantDark },
  }));
  void apply(props.mode === 'dark' ? 'light' : 'dark');
  setTimeout(() => void apply(props.mode), 400);
  const rows = nativeBodyRows([
    messageFrom({ type: 'user', id: 'out', text: `[${path}] 这些地方还有残留啊`, files: [{ type: 'file', filename: 'image-1.png', mime: 'image/png', url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=' }] }),
    messageFrom({ type: 'assistant', id: 'reply', parentID: 'out', content: [{ type: 'text', text: '```ts\nconst label = "text-foreground";\n```' }] }),
  ]);
  return <owner.Provider value={window}><View testID={props.mode} class={window.scheme() === 'dark' ? 'group/yuri-window-dark' : 'group/yuri-window-light'} style={{ height: 310, backgroundColor: props.mode === 'dark' ? '#1a1a1a' : '#ffffff' }}>
    <Text testID={props.mode + '-sample'} class="text-foreground">Theme sample</Text>
    <Each of={rows}>{row => <View testID={props.mode + (row().head.role === 'user' ? '-message' : '-code')}>
      <NativeTranscriptBody row={row()} target={{ kind: 'session', id: 'fixture', directory: '/fixture', title: 'Fixture' }} current={() => true} renderCard={() => null} />
    </View>}</Each>
    <View testID={props.mode + '-diff'} style={{ height: 48 }}>
      <DiffView class="flex-1" language="sample.ts" oldValue={'const answer = 1;\nreturn answer;'} newValue={'const answer = 2;\nreturn answer;'} />
    </View>
    <View style={{ flexDirection: 'row', gap: 12, padding: 4 }}>
      <View testID={props.mode + '-sidebar'} style={{ ...desktopGlassSidebarStyle(), flex: 1, padding: 10 }}>
        <If when={props.mode === 'light'} else={() => (
          <Popover open placement="right" trigger={<Text class="text-foreground">Sidebar</Text>} popupStyle={{ ...desktopGlassPopoverStyle(), padding: 12 }}>
            <View testID="dark-popup"><Text class="text-foreground">Local</Text></View>
          </Popover>
        )}>
          <HoverCard open placement="right" trigger={<Text class="text-foreground">Sidebar</Text>} popupStyle={{ ...desktopGlassPopoverStyle(12), padding: 12, overflow: 'hidden' }}>
            <View testID="light-popup"><Text class="text-foreground">Session details</Text></View>
          </HoverCard>
        </If>
      </View>
      <View testID={props.mode + '-composer'} style={{ ...desktopGlassComposerStyle(), flex: 2, padding: 10 }}><Text class="text-foreground">Composer</Text></View>
    </View>
  </View></owner.Provider>;
}
mount(() => {
  nativeAppearance.desktop = owner;
  setWindowColorReader(owner);
  setColorScheme('dark');
  return <View class="flex-1"><Panel mode="light" /><Panel mode="dark" /></View>;
});
