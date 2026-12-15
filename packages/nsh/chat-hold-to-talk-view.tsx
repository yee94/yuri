import { Animated, AnimatedValue, Canvas, cleanup, computed, effect, Overlay, Path2D, platform, reduceMotion, safeArea, signal, Text, token, untracked, View, windowSize, type JSX, type LayoutAnimationAnimation, type ViewRef } from 'nsh';
import { Button } from 'nsh/base';
import voiceTheme from '../ui/src/lib/theme/themes/carbonfox-light.json';
import { Icon } from './Icon';
import { androidChatComposerSurface, nativeComposerSurface } from './composer-surface';
import { t } from './i18n';
import { mobilePressClass } from './mobile-press-motion';
import type { createChatHoldToTalk } from './chat-hold-to-talk';

type HoldToTalk = ReturnType<typeof createChatHoldToTalk>;
export type InlineVoice = { owner: HoldToTalk; visible: () => boolean };
const voiceCaptionStyle = { numberOfLines: 1, textOverflow: 'ellipsis-start' } as const;
const previewCaption = (owner: HoldToTalk) => owner.caption().trim().replace(/\s*[\r\n]+\s*/g, ' ');
export const inlineVoiceTransition: LayoutAnimationAnimation = { type: 'spring', stiffness: 360, damping: 31, mass: 1 };
const waveformCount = 26, waveformInterval = 180;
const { background: light, foreground: dark } = voiceTheme.colors.surface;
const cancelPath = 'M-50 74.564 A600 600 0 0 1 147.707 22.283 A38 38 0 0 1 154.330 97.994 A524 524 0 0 0 -18.333 143.653 Z';
const editPath = 'M450 74.564 A600 600 0 0 0 252.293 22.283 A38 38 0 0 0 245.670 97.994 A524 524 0 0 1 418.333 143.653 Z';
const holdPath = 'M-50 186.987 A500 500 0 0 1 450 186.987 L450 300 H-50 Z';
const shade = (alpha: number) => `${dark}${Math.round(alpha * 255).toString(16).padStart(2, '0')}`;
const tone = (f: number) => `rgb(${[1, 3, 5].map(s => Math.round(parseInt(dark.slice(s, s + 2), 16) * (1 - f) + parseInt(light.slice(s, s + 2), 16) * f)).join(', ')})`;

export function NativeHoldToTalkTouch(props: { owner: HoldToTalk; testID: string }) {
  const { down, move, up, interrupt } = props.owner;
  let touch: Parameters<typeof interrupt>[0] | undefined;
  const terminate = () => { if (touch) interrupt(touch); touch = undefined; }; cleanup(terminate);
  const start = (e: Parameters<typeof down>[0]) => { touch = e; down(e); };
  const release = (e: Parameters<typeof up>[0]) => { if (touch?.identifier === e.identifier) touch = undefined; up(e); };
  return <View testID={props.testID} class="absolute inset-0" accessible={false} onStartShouldSetResponder={e => e.touches.length === 1} onResponderGrant={start} onResponderMove={move} onResponderRelease={release} onResponderTerminationRequest={() => false} onResponderTerminate={terminate} onTouchMove={move} onTouchEnd={release} onTouchCancel={e => { interrupt(e); if (touch?.identifier === e.identifier) touch = undefined; }} />;
}

export function NativeInlineVoiceComposer(props: { voice: InlineVoice; controlsClass?: string; morphKey?: string; children: JSX.Element }) {
  const visible = () => props.voice.visible();
  const sharedBounds = () => reduceMotion() ? undefined : props.morphKey;
  return <View style={{ position: 'relative' }}>
    <View class={props.controlsClass} accessibilityElementsHidden={visible()} style={visible() ? { position: 'absolute', left: 0, right: 0, bottom: 0, opacity: 0, pointerEvents: 'none' } : undefined}>{props.children}</View>
    <If when={visible()}><NativeInlineVoiceBar owner={props.voice.owner} sharedBounds={sharedBounds()} /></If>
  </View>;
}

function NativeInlineVoiceBar(props: { owner: HoldToTalk; sharedBounds?: string }) {
  const bars = Array.from({ length: waveformCount }, () => new AnimatedValue(.12));
  const levels = Array<number>(waveformCount).fill(.12);
  const pulse = new AnimatedValue(1), elapsed = signal(0), startedAt = Date.now();
  const recording = () => props.owner.phase() === 'recording';
  const processing = () => props.owner.phase() === 'processing';
  const caption = computed(() => previewCaption(props.owner));
  const actionClass = `size-10 shrink-0 rounded-full items-center justify-center ${mobilePressClass('icon')} disabled:opacity-40`;
  const tint = () => String(token('voice-active-fill'));
  const hasGlass = platform.os === 'ios' && Number.parseInt(platform.version, 10) >= 26;
  const duration = () => `${Math.floor(elapsed() / 60)}:${String(elapsed() % 60).padStart(2, '0')}`;
  effect(() => {
    const reduced = reduceMotion();
    if (processing()) { pulse.set(1); return; }
    const beat = reduced ? undefined : Animated.loop(Animated.sequence([
      Animated.timing(pulse, { toValue: .42, duration: 550, easing: 'easeInOut' }),
      Animated.timing(pulse, { toValue: 1, duration: 550, easing: 'easeInOut' }),
    ]));
    void beat?.start();
    let wave: ReturnType<typeof Animated.parallel> | undefined;
    const update = () => {
      const seconds = Math.floor((Date.now() - startedAt) / 1000);
      if (elapsed() !== seconds) elapsed.set(seconds);
      const level = Math.max(0, Math.min(1, props.owner.level()));
      const restingLevel = reduced ? .12 : .12 + .05 * Math.sin((Date.now() - startedAt) / 130);
      levels.shift();
      levels.push(level < .015 ? restingLevel : .12 + .88 * Math.pow(level, .55));
      if (reduced) { bars.forEach((bar, i) => bar.set(levels[i])); return; }
      wave?.stop();
      wave = Animated.parallel(bars.map((bar, i) => Animated.timing(bar, { toValue: levels[i], duration: 165, easing: 'easeOut' })));
      void wave.start();
    };
    untracked(update);
    const timer = setInterval(update, waveformInterval);
    return () => { clearInterval(timer); beat?.stop(); wave?.stop(); };
  });
  return <View class="gap-2">
    <If when={!!caption() || processing()}>
      <View testID="voice-inline-transcript" class="min-h-10 flex-row items-center gap-2 px-3" style={{ ...(platform.os === 'android' ? androidChatComposerSurface() : nativeComposerSurface), borderRadius: 18 }}>
        <Text class="flex-1 min-w-0 text-sm font-medium text-foreground" accessibilityLiveRegion="polite" style={voiceCaptionStyle}>{caption() || t('chat.dictation.processing')}</Text>
        <If when={recording() && !!caption()}><Button testID="voice-inline-edit" class={`min-h-9 flex-row items-center gap-1.5 rounded-full bg-secondary px-2.5 ${mobilePressClass('icon')}`} accessibilityLabel={t('chat.dictation.edit')} onPress={() => props.owner.finishInline('edit')}>
          <Icon name="edit" size={14} /><Text class="text-xs font-semibold text-foreground">{t('chat.dictation.edit')}</Text>
        </Button></If>
      </View>
    </If>
    <View testID="voice-inline-bar" sharedBounds={props.sharedBounds} sharedTransition={props.sharedBounds ? inlineVoiceTransition : undefined}
      class="min-h-12 flex-row items-center gap-2 px-1.5"
      style={hasGlass ? { ...nativeComposerSurface, glassTintColor: tint() } : { borderRadius: 24, backgroundColor: tint() }}>
      <Button testID="voice-inline-cancel" class={actionClass} accessibilityLabel={t('chat.dictation.cancel')} onPress={props.owner.cancel}>
        <View class="size-8 rounded-full items-center justify-center" style={{ backgroundColor: `${light}50` }}><Icon name="close" size={17} color={dark} /></View>
      </Button>
      <View class="flex-1 min-w-0 flex-row items-center gap-2">
        <View accessible={false} class="size-1.5 rounded-full" style={{ backgroundColor: light, opacity: pulse }} />
        <Canvas testID="voice-inline-waveform" accessible={false} class="flex-1 min-w-0" style={{ height: 26 }} draw={(cx, { width, height }) => {
          if (width <= 0 || height <= 0) return;
          const step = width / waveformCount, barWidth = Math.min(3, step * .48), maxHeight = height - 2;
          cx.fillStyle = light;
          for (let i = 0; i < bars.length; i++) {
            const barHeight = bars[i].interpolate({ inputRange: [0, 1], outputRange: [2, maxHeight] });
            const top = bars[i].interpolate({ inputRange: [0, 1], outputRange: [(height - 2) / 2, 1] });
            cx.beginPath(); cx.roundRect(step * (i + .5) - barWidth / 2, top, barWidth, barHeight, barWidth / 2); cx.fill();
          }
        }} />
        <Text testID="voice-inline-duration" class="text-xs font-semibold" accessibilityLiveRegion={processing() ? 'polite' : undefined}
          style={{ color: dark, fontVariant: ['tabular-nums'], minWidth: 28, textAlign: 'right' }}>{processing() ? t('chat.dictation.processing') : duration()}</Text>
      </View>
      <Button testID="voice-inline-finish" class={actionClass} disabled={processing()} accessibilityLabel={t(caption() ? 'chat.dictation.send' : 'settings.voice.volcengine.finishRecording')} onPress={() => props.owner.finishInline('send')}>
        <View class="size-8 rounded-full items-center justify-center" style={{ backgroundColor: light }}>
          <If when={!!caption()} else={<View testID="voice-inline-stop-glyph" class="size-2.5 rounded-sm" style={{ backgroundColor: dark }} />}><Icon name="arrow-up" size={17} color={dark} /></If>
        </View>
      </Button>
    </View>
  </View>;
}

function VoiceLoading(props: { label: string }) {
  const orbit = new AnimatedValue(0), rotate = orbit.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] });
  effect(() => { if (reduceMotion()) { orbit.set(0); return; } const loop = Animated.loop(Animated.timing(orbit, { toValue: 1, duration: 3300, easing: 'linear' })); loop.start(); return () => loop.stop(); });
  return <View testID="voice-hold-loading" accessible accessibilityLabel={props.label} accessibilityLiveRegion="polite" style={{ width: 72, height: 72 }}>
    <View accessible={false} class="absolute inset-0" style={{ transform: [{ rotate }] }}>
      {[0, 1, 2].map(i => <View style={{ position: 'absolute', left: 27 + 17 * Math.sin(i * Math.PI * 2 / 3), top: 27 + 17 * Math.cos(i * Math.PI * 2 / 3), width: 18, height: 18, borderRadius: 9, backgroundColor: token('voice-active-fill'), opacity: [1, .55, .28][i] }} />)}
    </View>
  </View>;
}

function VoiceTargets(props: { owner: HoldToTalk }) {
  const paths = { cancel: new Path2D(cancelPath), edit: new Path2D(editPath), hold: new Path2D(holdPath) }, cancelP = new AnimatedValue(0), editP = new AnimatedValue(0);
  effect(() => {
    const sel = props.owner.intent(), left = sel === 'cancel' ? 1 : 0, right = sel === 'edit' ? 1 : 0;
    if (reduceMotion()) { cancelP.set(left); editP.set(right); return; }
    const anim = Animated.parallel([Animated.timing(cancelP, { toValue: left, duration: 180, easing: 'easeOut' }), Animated.timing(editP, { toValue: right, duration: 180, easing: 'easeOut' })]);
    void anim.start(); return () => anim.stop();
  });
  const scale = () => Math.min(windowSize().width, 600) / 400; let stage: ViewRef | null = null;
  const measure = () => { const v = stage; void v?.measure().then(f => { if (!f || stage !== v || !props.owner.held()) return; const u = f.bounds.size.width / 400; props.owner.setTargets({ middle: f.pagePosition.x + 200 * u, top: f.pagePosition.y + 22 * u, bottom: f.pagePosition.y + 144 * u }); }).catch(() => {}); };
  const labelStyle = (left: number, rotate: string) => ({ position: 'absolute' as const, left: left * scale(), top: 54 * scale(), width: 160 * scale(), color: light, fontSize: 20 * scale(), fontWeight: '600' as const, textAlign: 'center' as const, transform: [{ rotate }] });
  return <View class="absolute items-center" style={{ left: 0, right: 0, bottom: 0, pointerEvents: 'none' }}>
    <View ref={v => { stage = v; }} onLayout={measure} style={{ width: 400 * scale(), height: 226 * scale() }}>
      <Canvas accessible={false} class="absolute inset-0" draw={(cx, size) => {
        const u = size.width / 400; cx.scale(u, u);
        const arc = cx.createLinearGradient(0, 120, 0, 226); arc.addColorStop(0, tone(.55)); arc.addColorStop(1, tone(.72));
        cx.fillStyle = arc; cx.fill(paths.hold); cx.strokeStyle = tone(.65); cx.lineWidth = 4; cx.stroke(paths.hold);
        cx.fillStyle = tone(.12); cx.fill(paths.cancel); cx.fill(paths.edit);
        cx.fillStyle = tone(.4); cx.globalAlpha = cancelP; cx.fill(paths.cancel); cx.globalAlpha = editP; cx.fill(paths.edit);
      }} />
      <Text style={labelStyle(15, '-11deg')}>{t('chat.dictation.cancelGesture')}</Text>
      <Text style={labelStyle(225, '11deg')}>{t('chat.dictation.edit')}</Text>
    </View>
    <View style={{ width: '100%', height: safeArea().bottom + 32, backgroundColor: tone(.72) }} />
  </View>;
}

export function NativeHoldToTalkOverlay(props: { owner: HoldToTalk }) {
  const opacity = new AnimatedValue(0), glow = new AnimatedValue(0);
  const caption = computed(() => previewCaption(props.owner));
  effect(() => { if (reduceMotion()) { opacity.set(1); return; } const fade = Animated.timing(opacity, { toValue: 1, duration: 240, easing: 'easeOut' }); fade.start(); return () => fade.stop(); });
  effect(() => { const energy = Math.pow(props.owner.level(), .6); if (reduceMotion()) { glow.set(energy); return; } const res = Animated.timing(glow, { toValue: energy, duration: 100, easing: 'easeOut' }); void res.start(); return () => res.stop(); });
  const hint = () => props.owner.intent() === 'cancel' ? 'chat.dictation.releaseCancel' : props.owner.intent() === 'edit' ? 'chat.dictation.releaseEdit' : 'chat.dictation.releaseSend';
  return <Overlay testID="voice-hold-overlay" class="inset-0" style={{ position: 'fixed', opacity, pointerEvents: 'none' }}>
    <Canvas accessible={false} class="absolute inset-0" draw={(cx, { width, height }) => { const g = cx.createLinearGradient(0, 0, 0, height); for (const [s, a] of [[0, .94], [.3, .82], [.5, .48], [.7, .82], [1, .94]]) g.addColorStop(s, shade(a)); cx.fillStyle = g; cx.fillRect(0, 0, width, height); }} />
    <Canvas accessible={false} class="absolute" style={{ top: 0, left: 0, right: 0, height: 225, opacity: glow.interpolate({ inputRange: [0, 1], outputRange: [.38, 1] }), transformOrigin: '50% 0%', transform: [{ scale: glow.interpolate({ inputRange: [0, 1], outputRange: [.74, 1.58] }) }] }}
      draw={(cx, { width, height }) => { cx.scale(1, .5); const g = cx.createRadialGradient(width / 2, 12, 0, width / 2, 12, width * .55); g.addColorStop(0, `${light}73`); g.addColorStop(1, `${light}00`); cx.fillStyle = g; cx.fillRect(0, 0, width, height * 2); }} />
    <View class="absolute items-center" style={{ top: Math.max(safeArea().top, 20) + 68, left: 32, right: 32 }}>
      <If when={props.owner.phase() !== 'recording'} else={<Text testID="voice-hold-transcript" accessibilityLiveRegion="polite" style={{ ...voiceCaptionStyle, color: light, fontSize: 18, lineHeight: 32, fontWeight: '600', textAlign: 'center', maxWidth: '100%', textDecorationLine: caption() ? 'underline' : 'none' }}>{caption() || t('chat.dictation.listening')}</Text>}><VoiceLoading label={t(props.owner.phase() === 'processing' ? 'chat.dictation.processing' : 'common.loading')} /></If>
    </View>
    <If when={props.owner.held()}><VoiceTargets owner={props.owner} /><View accessible accessibilityLiveRegion="polite" accessibilityLabel={t(hint())} style={{ width: 0, height: 0 }} /></If>
  </Overlay>;
}
