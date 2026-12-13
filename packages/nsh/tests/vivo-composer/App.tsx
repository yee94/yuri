import { mount, setColorScheme, signal, Text, View } from 'nsh';
import { Button, Input } from 'nsh/base';
import { androidFloatingSurface, androidGlass } from '../../glass-surface';
import { androidChatComposerSurface } from '../../composer-surface';
import { AndroidComposerGlass } from '../../android-composer-glass';
import { Icon } from '../../Icon';
import { NativeComposerAttachmentMenu } from '../../composer-attachment-menu';
import { NativeSelect } from '../../native-select';

const draft = signal(''), expanded = signal(false), dark = signal(true), selected = signal('');
androidGlass.set(true);
setColorScheme('dark');
mount(() => <View class="flex-1 bg-background px-3 pt-16 gap-6">
  <View class="flex-row items-center justify-between">
    <Button class="rounded-full size-11 items-center justify-center" style={androidFloatingSurface()} onPress={() => { dark.set(!dark()); setColorScheme(dark() ? 'dark' : 'light'); }}><Icon name="arrow-left-s" size={20} /></Button>
    <View class="rounded-full h-11 w-52 items-center justify-center" style={androidFloatingSurface()}><Text class="text-foreground font-semibold">Yuri Native</Text></View>
    <Button testID="toggle" class="rounded-full size-11 items-center justify-center" style={androidFloatingSurface()} onPress={() => expanded.set(!expanded())}><Text class="text-foreground">•••</Text></Button>
  </View>
  <NativeSelect settingsMenu testID="setting" value={selected()} items={[{ title: 'First', value: 'first' }, { title: 'Second', value: 'second' }]}
    trigger={<Text>Choose</Text>} onChange={e => selected.set(e.value ?? '')} />
  <View class="flex-1" />
  <Text>{selected()}</Text>
  <View class="mb-16 px-3 flex-row items-center gap-2" style={{ ...androidChatComposerSurface(true), height: expanded() ? 132 : 48 }}>
    <AndroidComposerGlass visible />
    <NativeComposerAttachmentMenu testID="attach" disabled={false} onSelect={kind => selected.set(kind)} />
    <Input testID="draft" class="flex-1 text-foreground android:placeholder:text-foreground/70" style={{ backgroundColor: 'transparent', borderWidth: 0 }} value={draft()} onChange={e => draft.set(e.value)} placeholder="发消息，按住说话" />
    <Icon name="mic" size={18} />
  </View>
</View>);
