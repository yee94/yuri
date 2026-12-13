import { colorScheme, computed, effect, Image, nativeComponent, OffscreenCanvas, Path2D, platform, reduceMotion, safeArea, ShaderEffect, signal, token, Text, View, type JSX, type ViewStyle } from 'nsh';
import { TabBar } from 'nsh/mobile';
import { Button } from 'nsh/base';
import { Icon } from './Icon';
import { androidFloatingSurface } from './glass-surface';
import { assistantAvatarArtboard, assistantAvatarStillModel, assistantAvatarSvg } from '../ui/src/lib/assistant-avatar/engine';
import { resolveAssistantAvatar } from '../ui/src/lib/assistant-avatar/recipe';
import { androidFloatingTabBar } from './native-density';
import { mobilePressActiveStyle, mobilePressTransition } from './mobile-press-motion';

export interface NativeTabItem { title: string; icon: string; glyph: Parameters<typeof Icon>[0]['name'] }
const avatarSize = 23, eyeColor = () => colorScheme() === 'dark' ? 'black' : 'white';
const TabAvatarImage = nativeComponent<{ index: number; png: string; title: string; deselected?: boolean }>('yuri.tabAvatar', { props: ['index', 'png', 'title', 'deselected'] });

async function avatarPng(seed: string, eyes: ReturnType<typeof eyeColor>) {
  const recipe = resolveAssistantAvatar(seed), model = assistantAvatarStillModel(recipe, eyes), board = assistantAvatarArtboard(recipe);
  const canvas = new OffscreenCanvas(avatarSize, avatarSize), ctx = canvas.getContext('2d'), scale = avatarSize / board.size;
  ctx.scale(scale, scale); ctx.translate(board.size / 2 - board.cx, board.size / 2 - board.cy);
  const body = new Path2D(model.mode === 'sphere' ? model.bodyD : undefined);
  const face = new Path2D(model.mode === 'sphere' ? model.eyesD ?? undefined : undefined);
  if (model.mode === 'morph') {
    const poly = (p: Path2D, pts: typeof model.bodyPts) => { if (!pts.length) return; p.moveTo(...pts[0]); for (let i = 1; i < pts.length; i++) p.lineTo(...pts[i]); p.closePath(); };
    poly(body, model.bodyPts); for (const pts of model.eyesPts) poly(face, pts);
  }
  ctx.fillStyle = model.inkPaint; ctx.fill(body, 'evenodd'); ctx.clip(body, 'evenodd');
  ctx.fillStyle = model.spotPaint; ctx.fill(face);
  return btoa(String.fromCharCode(...new Uint8Array(await (await canvas.convertToBlob({ scale: 3 })).arrayBuffer())));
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
  const png = () => { const img = source(); return img && img.seed === props.seed && img.eyes === eyeColor() ? img.png : ''; };
  return <TabAvatarImage index={props.index} title={props.title} png={png()} deselected={props.deselected === true} style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: 1, pointerEvents: 'none' }} accessible={false} />;
}

// Only the tab strip's children enter the lens. Never sample a window, wallpaper or page behind it.
const tabLens = `
struct Uniforms { center: f32, halfWidth: f32 }
fn shade(uv: vec2f) -> vec4f {
  let p = uv * nsh.size - vec2f(uniforms.center, nsh.size.y * 0.5);
  let radius = nsh.size.y * 0.45;
  let q = vec2f(max(abs(p.x) - max(uniforms.halfWidth - radius, 0.0), 0.0), p.y);
  let d = length(q) / radius;
  let lens = 1.0 - smoothstep(0.72, 1.0, d);
  let c = sample_content(uv - p * (0.105 * lens) / nsh.size);
  let rim = (1.0 - smoothstep(0.0, 0.065, abs(d - 0.965))) * (0.18 - 0.12 * p.y / radius);
  return vec4f(mix(c.rgb, vec3f(1.0), rim), max(c.a, rim));
}`;

export function NativeTabBar(props: { testID?: string; vivo?: boolean; items: NativeTabItem[]; avatar?: { index: number; seed: string }; selectedIndex: number; onChange: (index: number) => void; onHeight: (height: number) => void; trailing?: JSX.Element }) {
  if (platform.os === 'ios') {
    const items = computed(() => props.items.map(({ title, icon }) => ({ title, icon })));
    const avatarIndex = () => props.avatar?.index ?? -1, detached = () => props.selectedIndex < 0 || props.selectedIndex >= props.items.length;
    return <View class="flex-row items-end" style={{ position: 'absolute', left: 0, right: 0, bottom: 0, pointerEvents: 'box-none' }}>
      <View class="flex-1 min-w-0" style={{ marginRight: props.trailing ? -12 : 0, pointerEvents: 'box-none' }}>
        <TabBar testID={props.testID} style={{ backgroundColor: 'transparent' }} onLayout={e => props.onHeight(e.bounds.size.height)}
          selectedIndex={detached() ? -1 : props.selectedIndex} onChange={e => props.onChange(e.index)} items={items()} />
        <SystemTabAvatar index={avatarIndex()} title={props.items[avatarIndex()]?.title ?? ''} seed={props.avatar?.seed} deselected={detached()} />
      </View>
      <If when={!!props.trailing}>{() => <View class="shrink-0" style={{ paddingRight: 20, paddingBottom: Math.max(12, safeArea().bottom - 13), pointerEvents: 'box-none' }}>{props.trailing}</View>}</If>
    </View>;
  }
  const bar = androidFloatingTabBar;
  const width = signal(0), drag = signal<number | null>(null), held = signal(false);
  const enabled = () => platform.os === 'android' && props.vivo === true && props.items.length > 0;
  const slot = () => Math.max(0, width() - 2 * bar.padding) / Math.max(1, props.items.length);
  const ready = () => enabled() && slot() > 0;
  const position = () => drag() ?? props.selectedIndex;
  const preview = computed(() => Math.round(position()));
  const selected = (index: number) => index === (ready() ? preview() : props.selectedIndex);
  // The full-width root starts at x=0. locationX would instead be relative to the hit icon or label.
  const point = (pageX: number) => Math.max(0, Math.min(props.items.length - 1, (pageX - bar.horizontalInset - bar.padding) / slot() - 0.5));
  let blocked = false, suppressUntil = 0;
  const cancel = () => {
    if (drag() !== null) suppressUntil = performance.now() + 80;
    blocked = true; drag.set(null); held.set(false);
  };
  const refract = () => ready() && drag() !== null && !reduceMotion();
  const lensStyle = (): ViewStyle => {
    const moving = drag() !== null, lifted = (moving || held()) && !reduceMotion();
    const fg = token('foreground');
    return {
      position: 'absolute', left: bar.padding, top: bar.padding, width: slot(), height: bar.tabHeight,
      pointerEvents: 'none', borderRadius: bar.tabHeight / 2, borderWidth: 0.75,
      borderColor: `color-mix(in srgb, ${fg} ${lifted ? 32 : 11}%, transparent)`,
      backgroundColor: `color-mix(in srgb, ${fg} ${lifted ? 19 : 11}%, transparent)`,
      backgroundImage: `linear-gradient(to bottom, color-mix(in srgb, ${fg} 13%, transparent), transparent 44%, color-mix(in srgb, ${fg} 5%, transparent))`,
      transform: [{ translateX: position() * slot() }, { scaleX: lifted ? 1.1 : 1 }, { scaleY: lifted ? 1.06 : 1 }],
      transitionProperty: 'transform', transitionDuration: moving || reduceMotion() ? 0 : 280,
      transitionTimingFunction: 'spring(440, 29)',
    };
  };
  return <View testID={props.testID} class="flex-row items-center" style={{ position: 'absolute', left: 0, right: 0, bottom: 0, paddingLeft: bar.horizontalInset, paddingRight: bar.horizontalInset, paddingTop: bar.topPadding, paddingBottom: Math.max(bar.minBottomPadding, safeArea().bottom + bar.bottomGap), gap: bar.trailingGap, pointerEvents: 'box-none' }}
    onLayout={e => props.onHeight(e.bounds.size.height)}>
    <ShaderEffect class="flex-1 min-w-0 flex-row items-center" style={{ height: bar.height, borderRadius: bar.height / 2, padding: bar.padding, ...(platform.os === 'android' ? androidFloatingSurface() : { glassEffect: 'regular' as const, backdropFilter: 'blur(24px) saturate(1.25)' }) }}
      source={refract() ? tabLens : undefined} uniforms={refract() ? { center: bar.padding + (position() + 0.5) * slot(), halfWidth: slot() * 0.55 } : undefined}
      onLayout={e => { if (width() !== e.bounds.size.width) { cancel(); width.set(e.bounds.size.width); } }}
      panActivation={ready() ? { activeOffsetX: 5, failOffsetY: 10 } : undefined}
      onTouchStartCapture={e => {
        if (!ready() || e.touches.length !== 1) { cancel(); return; }
        blocked = false; suppressUntil = 0;
        held.set(Math.round(point(e.pageX)) === props.selectedIndex);
      }}
      onTouchEndCapture={() => held.set(false)} onTouchCancelCapture={cancel}
      onMoveShouldSetResponderCapture={(_, g) => {
        if (!ready() || blocked || g.numberActiveTouches !== 1) return false;
        if (Math.abs(g.dy) > 10 && Math.abs(g.dy) >= Math.abs(g.dx)) cancel();
        return !blocked && Math.abs(g.dx) > 5 && Math.abs(g.dx) > Math.abs(g.dy);
      }}
      onResponderGrant={e => { if (ready() && !blocked) drag.set(point(e.pageX)); }}
      onResponderMove={e => { if (e.touches.length > 1 || !ready()) cancel(); else if (drag() !== null) drag.set(point(e.pageX)); }}
      onResponderTerminate={cancel}
      onResponderRelease={e => {
        if (drag() === null || !ready()) { cancel(); return; }
        const next = Math.round(point(e.pageX));
        cancel();
        if (next !== props.selectedIndex) props.onChange(next);
      }}>
      <If when={ready() && position() >= 0 && position() < props.items.length}><View testID="vivo-tab-lens" accessible={false} style={lensStyle()} /></If>
      {props.items.map((item, index) => {
        const highlighted = () => selected(index);
        const avatar = computed(() => props.avatar?.index === index ? 'data:image/svg+xml,' + encodeURIComponent(assistantAvatarSvg(props.avatar.seed, eyeColor())) : undefined);
        return <Button class="flex-1 items-center justify-center" accessibilityLabel={item.title} role="tab" selected={index === props.selectedIndex}
          style={{ flexBasis: 0, flexGrow: 1, flexShrink: 1, minWidth: 0, height: bar.tabHeight, borderRadius: bar.tabHeight / 2, gap: 2, backgroundColor: !ready() && highlighted() ? token('accent') : 'transparent', borderWidth: 0.5, borderColor: 'transparent', ...mobilePressTransition('control') }}
          activeStyle={mobilePressActiveStyle('control')}
          onPress={() => { if (drag() === null && (!suppressUntil || performance.now() >= suppressUntil)) props.onChange(index); }}>
          <If when={!!avatar()} else={<Icon name={item.glyph} size={bar.iconSize} color={String(token('foreground'))} opacity={highlighted() ? undefined : 0.55} />}>
            <Image src={avatar()} accessible={false} fadeDuration={0} style={{ width: bar.avatarSize, height: bar.avatarSize }} />
          </If>
          <Text style={{ fontSize: bar.labelSize, lineHeight: bar.labelLineHeight, fontWeight: highlighted() ? '600' : '500', color: highlighted() ? token('foreground') : `color-mix(in srgb, ${token('foreground')} 55%, transparent)`, numberOfLines: 1 }}>{item.title}</Text>
        </Button>;
      })}
    </ShaderEffect>
    <If when={!!props.trailing}>{() => props.trailing}</If>
  </View>;
}
