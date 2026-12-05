import { colorScheme, computed, effect, Image, nativeComponent, OffscreenCanvas, Path2D, platform, safeArea, signal, token, Text, View, type JSX } from 'nsh';
import { TabBar } from 'nsh/mobile';
import { Button } from 'nsh/base';
import { Icon } from './Icon';
import { androidFloatingSurface } from './glass-surface';
import { assistantAvatarArtboard, assistantAvatarStillModel, assistantAvatarSvg } from '../ui/src/lib/assistant-avatar/engine';
import { resolveAssistantAvatar } from '../ui/src/lib/assistant-avatar/recipe';
import { androidFloatingTabBar } from './native-density';

export interface NativeTabItem { title: string; icon: string; glyph: Parameters<typeof Icon>[0]['name'] }

const avatarSize = 23;
const eyeColor = () => colorScheme() === 'dark' ? 'black' : 'white';
const TabAvatarImage = nativeComponent<{ index: number; png: string; title: string; deselected?: boolean }>('yuri.tabAvatar', { props: ['index', 'png', 'title', 'deselected'] });

async function avatarPng(seed: string, eyes: ReturnType<typeof eyeColor>) {
  const recipe = resolveAssistantAvatar(seed);
  const model = assistantAvatarStillModel(recipe, eyes);
  const board = assistantAvatarArtboard(recipe);
  const canvas = new OffscreenCanvas(avatarSize, avatarSize);
  const context = canvas.getContext('2d');
  const scale = avatarSize / board.size;
  context.scale(scale, scale);
  context.translate(board.size / 2 - board.cx, board.size / 2 - board.cy);
  const body = new Path2D(model.mode === 'sphere' ? model.bodyD : undefined);
  const face = new Path2D(model.mode === 'sphere' ? model.eyesD ?? undefined : undefined);
  if (model.mode === 'morph') {
    const polygon = (path: Path2D, points: typeof model.bodyPts) => {
      const [first, ...rest] = points;
      if (!first) return;
      path.moveTo(...first);
      for (const point of rest) path.lineTo(...point);
      path.closePath();
    };
    polygon(body, model.bodyPts);
    for (const points of model.eyesPts) polygon(face, points);
  }
  context.fillStyle = model.inkPaint;
  context.fill(body, 'evenodd');
  context.clip(body, 'evenodd');
  context.fillStyle = model.spotPaint;
  context.fill(face);
  const png = await canvas.convertToBlob({ scale: 3 });
  return btoa(String.fromCharCode(...new Uint8Array(await png.arrayBuffer())));
}

function SystemTabAvatar(props: { seed?: string; index: number; title: string; deselected?: boolean }) {
  const source = signal<{ seed: string; eyes: ReturnType<typeof eyeColor>; png: string }>();
  effect(() => {
    const seed = props.seed, eyes = eyeColor();
    if (!seed) { source.set(undefined); return; }
    let current = true;
    void avatarPng(seed, eyes).then(png => { if (current) source.set({ seed, eyes, png }); }, () => {});
    return () => { current = false; };
  });
  const png = () => {
    const image = source();
    return image && image.seed === props.seed && image.eyes === eyeColor() ? image.png : '';
  };
  return <TabAvatarImage index={props.index} title={props.title} png={png()} deselected={props.deselected === true} style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: 1, pointerEvents: 'none' }} accessible={false} />;
}

/** iOS uses its system TabBar. Android uses a floating pill with a solid theme fill. */
export function NativeTabBar(props: { testID?: string; items: NativeTabItem[]; avatar?: { index: number; seed: string }; selectedIndex: number; onChange: (index: number) => void; onHeight: (height: number) => void; trailing?: JSX.Element }) {
  if (platform.os === 'ios') {
    const items = computed(() => props.items.map(({ title, icon }) => ({ title, icon })));
    const avatarIndex = () => props.avatar?.index ?? -1;
    const isDetachedTab = () => props.selectedIndex < 0 || props.selectedIndex >= props.items.length;
    const trailingBottom = () => Math.max(12, safeArea().bottom - 13);
    return <View class="flex-row items-end" style={{ position: 'absolute', left: 0, right: 0, bottom: 0, pointerEvents: 'box-none' }}>
      <View class="flex-1 min-w-0" style={{ marginRight: props.trailing ? -12 : 0, pointerEvents: 'box-none' }}>
        <TabBar testID={props.testID} style={{ backgroundColor: 'transparent' }}
          onLayout={event => props.onHeight(event.bounds.size.height)}
          selectedIndex={isDetachedTab() ? -1 : props.selectedIndex} onChange={e => props.onChange(e.index)} items={items()} />
        <SystemTabAvatar index={avatarIndex()} title={props.items[avatarIndex()]?.title ?? ''} seed={props.avatar?.seed} deselected={isDetachedTab()} />
      </View>
      <If when={!!props.trailing}>{() => (
        <View class="shrink-0" style={{ paddingRight: 20, paddingBottom: trailingBottom(), pointerEvents: 'box-none' }}>
          {props.trailing}
        </View>
      )}</If>
    </View>;
  }
  const bar = androidFloatingTabBar;
  return <View testID={props.testID} class="flex-row items-center" style={{ position: 'absolute', left: 0, right: 0, bottom: 0, paddingLeft: bar.horizontalInset, paddingRight: bar.horizontalInset, paddingTop: bar.topPadding, paddingBottom: Math.max(bar.minBottomPadding, safeArea().bottom + bar.bottomGap), gap: bar.trailingGap, pointerEvents: 'box-none' }}
    onLayout={event => props.onHeight(event.bounds.size.height)}>
    <View class="flex-1 min-w-0 flex-row items-center" style={{ height: bar.height, borderRadius: bar.height / 2, padding: bar.padding, ...(platform.os === 'android' ? androidFloatingSurface() : { glassEffect: 'regular' as const, backdropFilter: 'blur(24px) saturate(1.25)' }) }}>
      {props.items.map((item, index) => {
        const selected = () => index === props.selectedIndex;
        const avatar = computed(() => {
          const seed = props.avatar?.index === index ? props.avatar.seed : undefined;
          return seed ? 'data:image/svg+xml,' + encodeURIComponent(assistantAvatarSvg(seed, eyeColor())) : undefined;
        });
        const mutedForeground = () => `color-mix(in srgb, ${token('foreground')} 55%, transparent)`;
        return <Button class="flex-1 items-center justify-center" accessibilityLabel={item.title} role="tab" selected={selected()}
           style={{ flexBasis: 0, flexGrow: 1, flexShrink: 1, minWidth: 0, height: bar.tabHeight, borderRadius: bar.tabHeight / 2, gap: 2, backgroundColor: selected() ? token('accent') : 'transparent', borderWidth: 0.5, borderColor: 'transparent' }}
          onPress={() => props.onChange(index)}>
          <If when={!!avatar()} else={<Icon name={item.glyph} size={bar.iconSize} color={String(token('foreground'))} opacity={selected() ? undefined : 0.55} />}>
             <Image src={avatar()} accessible={false} fadeDuration={0} style={{ width: bar.avatarSize, height: bar.avatarSize }} />
          </If>
          <Text style={{ fontSize: bar.labelSize, lineHeight: bar.labelLineHeight, fontWeight: selected() ? '600' : '500', color: selected() ? token('foreground') : mutedForeground(), numberOfLines: 1 }}>{item.title}</Text>
        </Button>;
      })}
    </View>
    <If when={!!props.trailing}>{() => props.trailing}</If>
  </View>;
}
