import { colorScheme, mount, setColorScheme, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { androidGlass, androidGlassSelectionFill } from '../../glass-surface';
import { NativeTabBar } from '../../native-tab-bar';

const index = signal(0), count = signal(0);
androidGlass.set(true);
setColorScheme('light');
const items = ['One', 'Two', 'Three', 'Four'].map(title => ({ title, icon: 'folder', glyph: 'folder' as const }));
mount(() => <View class="flex-1 bg-background pt-20">
  <Text>{`${index()}/${count()}`}</Text>
  <Button testID="theme" onPress={() => setColorScheme(colorScheme() === 'light' ? 'dark' : 'light')}><Text>Theme</Text></Button>
  <View testID="category" style={{ height: 34, backgroundColor: androidGlassSelectionFill() }} />
  <View testID="segment" style={{ height: 38, backgroundColor: androidGlassSelectionFill(colorScheme() === 'dark' ? '#000000' : '#f2f2f7', colorScheme() === 'dark' ? '#eef0f6' : '#16181f', colorScheme() === 'dark' ? 5 : 6) }} />
  <NativeTabBar testID="tabs" nativeGlass items={items} selectedIndex={index()} onHeight={() => {}}
    onChange={i => { index.set(i); count.set(count() + 1); }} />
</View>);
