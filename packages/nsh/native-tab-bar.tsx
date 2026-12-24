import { colorScheme, computed, effect, host, Image, nativeComponent, OffscreenCanvas, Path2D, platform, safeArea, signal, token, View, type JSX } from 'nsh';
import { Icon as TabBarIcon, TabBar, type TabBarItem } from 'nsh/mobile';
import { Button } from 'nsh/base';
import { Icon } from './Icon';
import { iconSpriteData } from '../ui/src/components/icon/sprite';
import { androidFloatingSurface, androidGlassMotion } from './glass-surface';
import { nativeAppearance } from './appearance';
import { nativeWebThemeForVariant } from './appearance-core';
import { assistantAvatarArtboard, assistantAvatarStillModel, assistantAvatarSvg } from '../ui/src/lib/assistant-avatar/engine';
import { resolveAssistantAvatar } from '../ui/src/lib/assistant-avatar/recipe';
import { androidFloatingTabBar } from './native-density';
import { mobilePressActiveStyle, mobilePressTransition } from './mobile-press-motion';
import { tabBarFrame, usesSystemTabBar } from './wide-shell';

const filledGlyphs = {
  folder: 'folder-fill', sparkling: 'sparkling-fill', calendar: 'calendar-fill', 'settings-3': 'settings-3-fill',
} as const satisfies Record<string, Parameters<typeof Icon>[0]['name']>;
export interface NativeTabItem { title: string; icon: string; glyph: keyof typeof filledGlyphs }
const avatarSize = androidFloatingTabBar.avatarSize, eyeColor = () => colorScheme() === 'dark' ? 'black' : 'white';
// NSH rasterizes iOS TabBar SVGs into a 24pt template slot; padding the viewBox scales the glyph slightly smaller (~20.6pt).
const IOS_TAB_ICON_VIEWBOX = '-2 -2 28 28';
const IOS_TAB_ICON_STROKE = 1.9;
const iosTabIconCache = new Map<keyof typeof iconSpriteData, string>();
function iosTabIconSvg(name: keyof typeof iconSpriteData): string {
  const cached = iosTabIconCache.get(name);
  if (cached) return cached;
  const paths = iconSpriteData[name].replace(/currentColor/g, '#000000');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="${IOS_TAB_ICON_VIEWBOX}" fill="none" stroke="#000000" stroke-width="${IOS_TAB_ICON_STROKE}" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
  iosTabIconCache.set(name, svg);
  return svg;
}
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

/** iOS uses its system TabBar. Android uses a floating pill with a solid theme fill. */
export function NativeTabBar(props: { testID?: string; nativeGlass?: boolean; items: NativeTabItem[]; avatar?: { index: number; seed: string }; selectedIndex: number; onChange: (index: number) => void; onHeight: (height: number) => void; trailing?: JSX.Element; /** Limits the bar to the two-pane list column instead of the whole screen. */ width?: number }) {
  if (usesSystemTabBar(platform.os, props.width)) {
    const laidOut = signal(false);
    // Keep the localized title bound even when there is no avatar, so UIKit updates on language changes.
    const hasAvatar = () => !!props.avatar?.seed;
    const avatarIndex = () => props.avatar?.index ?? props.items.findIndex(item => item.glyph === 'sparkling');
    const detached = () => props.selectedIndex < 0 || props.selectedIndex >= props.items.length;
    const items = computed<TabBarItem[]>(() => props.items.map(({ title, glyph }, index) => (
      hasAvatar() && index === avatarIndex()
        ? { title }
        : {
            title,
            icon: <TabBarIcon svg={iosTabIconSvg(glyph)} />,
            selectedIcon: <TabBarIcon svg={iosTabIconSvg(filledGlyphs[glyph])} />,
          }
    )));
    return <View class="flex-row items-end" style={{ ...tabBarFrame(props.width), pointerEvents: 'box-none' }}>
      <View class="flex-1 min-w-0" style={{ marginRight: props.trailing ? -12 : 0, pointerEvents: 'box-none' }}>
        {/* An index past the items leaves the glass selection unset until UIKit has valid bounds. */}
        <TabBar testID={props.testID} labelVisibility="hidden" style={{ backgroundColor: 'transparent' }}
          items={items()} selectedIndex={!laidOut() || detached() ? items().length : props.selectedIndex} onChange={e => props.onChange(e.index)}
          onLayout={e => {
            const { width, height } = e.bounds.size;
            if (!laidOut() && width > 0 && height > 0) laidOut.set(true);
            props.onHeight(height);
          }} />
        <SystemTabAvatar index={avatarIndex()} title={props.items[avatarIndex()]?.title ?? ''} seed={props.avatar?.seed} deselected={detached()} />
      </View>
      <If when={!!props.trailing}>{() => <View class="shrink-0" style={{ paddingRight: 20, paddingBottom: Math.max(12, safeArea().bottom - 13), pointerEvents: 'box-none' }}>{props.trailing}</View>}</If>
    </View>;
  }
  const bar = androidFloatingTabBar;
  // GlassMotion translates the first child natively. Only commit navigation on release.
  let width = 0, dragging = false, blocked = false, suppressUntil = 0;
  const enabled = () => platform.os === 'android' && props.nativeGlass === true && props.items.length > 0;
  const measured = signal(0);
  const slotWidth = () => (measured() - 2 * bar.padding) / props.items.length;
  const showPlate = () => enabled() && androidGlassMotion() && slotWidth() > 0 && props.selectedIndex >= 0 && props.selectedIndex < props.items.length;
  const plateStyle = () => ({ position: 'absolute' as const, pointerEvents: 'none' as const, top: bar.padding, left: bar.padding + props.selectedIndex * slotWidth(), width: slotWidth(), height: bar.tabHeight, borderRadius: bar.tabHeight / 2 });
  const cancel = () => {
    if (dragging) suppressUntil = performance.now() + 80;
    blocked = true;
    dragging = false;
  };
  const selectedColor = computed(() => nativeWebThemeForVariant(nativeAppearance.current(), colorScheme())?.colors.primary.base ?? String(token('ring')));
  return <View testID={props.testID} class="flex-row items-center" style={{ ...tabBarFrame(props.width), paddingLeft: bar.horizontalInset, paddingRight: bar.horizontalInset, paddingTop: bar.topPadding, paddingBottom: Math.max(bar.minBottomPadding, safeArea().bottom + bar.bottomGap), gap: bar.trailingGap, pointerEvents: 'box-none' }}
    onLayout={e => props.onHeight(e.bounds.size.height)}>
    <View class="flex-1 min-w-0 flex-row items-center" style={{ height: bar.height, borderRadius: bar.height / 2, padding: bar.padding, ...(platform.os === 'android' ? androidFloatingSurface() : { glassEffect: 'regular' as const, backdropFilter: 'blur(24px) saturate(1.25)' }), ...(enabled() && androidGlassMotion() ? { glassEffect: 'regular interactive' as const } : {}) }}
      panActivation={enabled() ? { activeOffsetX: 5, failOffsetY: 10 } : undefined}
      onLayout={e => { if (width !== e.bounds.size.width) { cancel(); width = e.bounds.size.width; measured.set(width); } }}
      onTouchStartCapture={e => {
        if (!enabled() || e.touches.length !== 1) { cancel(); return; }
        blocked = false; suppressUntil = 0;
      }}
      onTouchCancelCapture={cancel}
      onMoveShouldSetResponderCapture={(_, g) => {
        if (!enabled() || blocked || g.numberActiveTouches !== 1) return false;
        if (Math.abs(g.dy) > 10 && Math.abs(g.dy) >= Math.abs(g.dx)) cancel();
        return !blocked && Math.abs(g.dx) > 5 && Math.abs(g.dx) > Math.abs(g.dy);
      }}
      onResponderGrant={() => { dragging = enabled() && !blocked; }}
      onResponderTerminate={cancel}
      onResponderRelease={e => {
        if (!dragging || !enabled() || width <= 2 * bar.padding) { cancel(); return; }
        const slot = (width - 2 * bar.padding) / props.items.length;
        const next = Math.max(0, Math.min(props.items.length - 1, Math.floor((e.pageX - bar.horizontalInset - bar.padding) / slot)));
        cancel();
        if (next !== props.selectedIndex) props.onChange(next);
      }}>
      <If when={showPlate()}><View accessible={false} style={{ ...plateStyle(), backgroundColor: token('accent') }} /></If>
      {props.items.map((item, index) => {
        const highlighted = () => props.selectedIndex === index;
        const avatar = computed(() => props.avatar?.index === index ? 'data:image/svg+xml,' + encodeURIComponent(assistantAvatarSvg(props.avatar.seed, eyeColor())) : undefined);
        return <Button testID={props.testID ? `${props.testID}-${index}` : undefined} class="flex-1 items-center justify-center" accessibilityLabel={item.title} role="tab" selected={index === props.selectedIndex}
          style={{ flexBasis: 0, flexGrow: 1, flexShrink: 1, minWidth: 0, height: bar.tabHeight, borderRadius: bar.tabHeight / 2, backgroundColor: highlighted() && !showPlate() ? token('accent') : 'transparent', borderWidth: 0.5, borderColor: 'transparent', ...(enabled() ? {} : mobilePressTransition('control')) }}
          activeStyle={enabled() ? undefined : mobilePressActiveStyle('control')}
          onPress={() => { if (!dragging && (!suppressUntil || performance.now() >= suppressUntil)) props.onChange(index); }}>
          <If when={!!avatar()} else={<Icon name={highlighted() ? filledGlyphs[item.glyph] : item.glyph} size={bar.iconSize} color={highlighted() ? selectedColor() : String(token('foreground'))} opacity={highlighted() ? undefined : 0.55} />}>
            <Image src={avatar()} accessible={false} fadeDuration={0} style={{ width: bar.avatarSize, height: bar.avatarSize }} />
          </If>
        </Button>;
      })}
      <If when={showPlate() && host.params?.glassSlider === true}><View accessible={false} style={plateStyle()} /></If>
    </View>
    <If when={!!props.trailing}>{() => props.trailing}</If>
  </View>;
}
