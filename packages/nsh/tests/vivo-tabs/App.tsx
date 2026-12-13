import { mount, signal, Text, View } from 'nsh';
import { NativeTabBar } from '../../native-tab-bar';

const index = signal(0), count = signal(0);
const items = ['One', 'Two', 'Three', 'Four'].map(title => ({ title, icon: 'folder', glyph: 'folder' as const }));
mount(() => <View class="flex-1 bg-background pt-20">
  <Text>{`${index()}/${count()}`}</Text>
  <NativeTabBar vivo items={items} selectedIndex={index()} onHeight={() => {}}
    onChange={i => { index.set(i); count.set(count() + 1); }} />
</View>);
