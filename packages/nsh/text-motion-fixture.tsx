/** Synthetic labels only; exercises the production text motion components. */
import { mount, setColorScheme, signal, Text, token, View } from 'nsh';
import { Button } from 'nsh/base';
import { NativeFlipUpText, NativeShimmerText } from './text-motion';

function App() {
  const label = signal('Read 1 file'), enabled = signal(true);
  const style = () => ({ fontSize: 14, lineHeight: 20, color: token('muted-foreground') });
  return <View class="flex-1 bg-background p-5 gap-4">
    <NativeShimmerText testID="motion-shimmer" text="Thinking · 正在思考" active={enabled()} style={style()} />
    <NativeFlipUpText class="w-full" text={label()} active={enabled()} style={style()} />
    <View class="flex-row flex-wrap gap-2">
      <Button testID="motion-summary" onPress={() => label.set('Read 2 files')}><Text>Summary</Text></Button>
      <Button testID="motion-burst" onPress={() => {
        label.set('Read 3 files');
        setTimeout(() => label.set('Read 4 files'), 40);
        setTimeout(() => label.set('Read 5 files'), 80);
      }}><Text>Burst</Text></Button>
      <Button testID="motion-stop" onPress={() => enabled.set(false)}><Text>Stop</Text></Button>
      <Button testID="motion-dark" onPress={() => setColorScheme('dark')}><Text>Dark</Text></Button>
    </View>
  </View>;
}
mount(App);
