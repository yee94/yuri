import { mount, setColorScheme, setTheme, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { nativeAppearance } from './appearance';
import { appearanceFromSettings, desktopRuntimeThemeDocument } from './appearance-core';
import { NativeMessageText } from './message-text';
import { nativeTranscriptMarkdownStyles } from './transcript-body-markdown';

const report = `\`\`\`openui-lang
root = Stack([Text("训练进度 · Epoch 6 / 8"), p, metrics, plots])
p = Progress("已完成 750 / 1000 步",75)
metrics = KeyValue([{label:"训练损失",value:0.42},{label:"验证损失",value:0.56},{label:"吞吐量",value:"1.8k tok/s"}])
plots = Tabs([Tab("损失曲线",[trend]),Tab("样本数量",[bars])])
epochs = ["1","2","3","4","5","6"]
trend = LineChart(epochs,[Series("训练",[1.91,1.28,1.06,0.78,0.52,0.42]),Series("验证",[2.02,1.65,1.17,1.04,0.73,0.56])])
bars = BarChart(["训练集","验证集"],[800,200])
\`\`\``;

function Fixture() {
  const enabled = signal(false);
  const html = signal(false);
  async function theme(mode: 'light' | 'dark') {
    const settings = await appearanceFromSettings({
      useSystemTheme: false, themeVariant: mode, lightThemeId: 'ayu-light', darkThemeId: 'vesper-dark',
      themeId: mode === 'dark' ? 'vesper-dark' : 'ayu-light',
    }, async () => ({ themes: [] }));
    const applied = {
      ...settings, uiFontFamily: 'system-ui', monoFontFamily: 'monospace',
      assistantFontFamilies: { light: 'system-ui', dark: 'system-ui' }, unsupportedFonts: [],
    };
    nativeAppearance.current.set(applied);
    setTheme(desktopRuntimeThemeDocument(applied));
    setColorScheme(mode);
  }
  return <View class="flex-1 bg-background items-center">
    <View class="flex-row gap-2">
      <Button testID="enable" onPress={() => enabled.set(!enabled())}><Text>Toggle</Text></Button>
      <Button testID="html" onPress={() => html.set(true)}><Text>HTML</Text></Button>
      <Button testID="light" onPress={() => void theme('light')}><Text>Light</Text></Button>
      <Button testID="dark" onPress={() => void theme('dark')}><Text>Dark</Text></Button>
    </View>
    <View testID="report" style={{ width: 600, maxWidth: '100%', padding: 16 }}>
      <NativeMessageText markdown={html() ? '```html-preview\n<button onclick="this.textContent=1">0</button>\n```' : report}
        assistantBlocks={enabled()} current={() => true} styles={nativeTranscriptMarkdownStyles('assistant')} />
    </View>
  </View>;
}
mount(Fixture);
