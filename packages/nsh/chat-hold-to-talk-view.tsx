import { Animated, AnimatedValue, Canvas, cleanup, colorScheme, computed, effect, lifecycle, Overlay, platform, reduceMotion, safeArea, signal, Text, token, untracked, View, windowSize, type JSX, type LayoutAnimationAnimation, type ViewRef } from 'nsh';
import { Button } from 'nsh/base';
import { Icon } from './Icon';
import { androidChatComposerSurface, nativeComposerSurface } from './composer-surface';
import { t } from './i18n';
import { mobilePressClass } from './mobile-press-motion';
import { tailHoldTranscript, type createChatHoldToTalk } from './chat-hold-to-talk';

type HoldToTalk = ReturnType<typeof createChatHoldToTalk>;
export type InlineVoice = { owner: HoldToTalk; visible: () => boolean };
const voiceCaptionStyle = { numberOfLines: 1, textOverflow: 'ellipsis-start' } as const;
const previewCaption = (owner: HoldToTalk) => owner.caption().trim().replace(/\s*[\r\n]+\s*/g, ' ');
export const inlineVoiceTransition: LayoutAnimationAnimation = { type: 'spring', stiffness: 360, damping: 31, mass: 1 };
const waveformCount = 24, waveformInterval = 180;
function waveEnvelope(index: number, count: number): number {
  const t = count <= 1 ? 0 : (index / (count - 1)) * 2 - 1;
  return .28 + .72 * Math.cos(t * Math.PI * .46);
}

function holdPalette(dark: boolean) {
  return dark
    ? {
        scrim: [[0, 'rgba(10, 10, 12, 0.74)'], [0.45, 'rgba(10, 10, 12, 0.88)'], [1, 'rgba(10, 10, 12, 0.96)']] as const,
        emerald: '#36d687',
        emeraldSoft: 'rgba(54, 214, 135, 0.18)',
        danger: '#e5484d',
        dangerText: '#ff787c',
        dangerBorder: 'rgba(248, 113, 113, 0.52)',
        editFill: '#f4f4f6',
        editFg: '#141416',
        editBorder: 'rgba(255, 255, 255, 0.34)',
        bubbleBg: '#23232a',
        bubbleBorder: 'rgba(255, 255, 255, 0.14)',
        bubbleCancelBg: '#361a1e',
        bubbleEditBg: '#2a2a32',
        text: '#f5f3f0',
        cancelText: 'rgba(255, 232, 232, 0.78)',
        subtle: '#74716d',
        divider: 'rgba(255, 255, 255, 0.08)',
        btnIdleBg: 'rgba(46, 46, 54, 0.92)',
        btnIdleBorder: 'rgba(255, 255, 255, 0.14)',
        btnIdleFg: 'rgba(245, 243, 240, 0.86)',
        dockTopActive: '#3b3b45',
        dockMidActive: '#2b2b33',
        dockTopIdle: '#1d1d23',
        dockBottom: '#16161b',
        dockBottomIdle: '#16161b',
        dockSheen: 'rgba(255, 255, 255, 0.12)',
        dockSheenEnd: 'rgba(255, 255, 255, 0)',
        dockRimActive: 'rgba(255, 255, 255, 0.30)',
        dockRimIdle: 'rgba(255, 255, 255, 0.08)',
        dockGlyphActive: 'rgba(245, 243, 240, 0.86)',
        dockGlyphIdle: 'rgba(245, 243, 240, 0.22)',
        auraSend: ['rgba(54, 214, 135, 0.24)', 'rgba(54, 214, 135, 0)'] as const,
        auraCancel: ['rgba(229, 72, 77, 0.30)', 'rgba(229, 72, 77, 0)'] as const,
        auraEdit: ['rgba(255, 255, 255, 0.14)', 'rgba(255, 255, 255, 0)'] as const,
        bubbleShadow: '0 26px 56px -14px rgba(0, 0, 0, 0.82)',
        cancelShadow: '0 24px 52px -12px rgba(229, 72, 77, 0.38)',
        circleShadowIdle: '0 10px 24px -8px rgba(0, 0, 0, 0.56)',
        circleShadowCancel: '0 14px 32px -6px rgba(229, 72, 77, 0.62)',
        circleShadowEdit: '0 14px 32px -6px rgba(255, 255, 255, 0.30)',
      }
    : {
        scrim: [[0, 'rgba(235, 236, 240, 0.80)'], [0.48, 'rgba(224, 226, 232, 0.92)'], [1, 'rgba(213, 216, 224, 0.97)']] as const,
        emerald: '#149e5c',
        emeraldSoft: 'rgba(20, 158, 92, 0.14)',
        danger: '#e5484d',
        dangerText: '#d92d34',
        dangerBorder: 'rgba(220, 38, 38, 0.34)',
        editFill: '#18181c',
        editFg: '#ffffff',
        editBorder: 'rgba(24, 24, 28, 0.26)',
        bubbleBg: '#ffffff',
        bubbleBorder: 'rgba(15, 23, 42, 0.07)',
        bubbleCancelBg: '#fff5f5',
        bubbleEditBg: '#ffffff',
        text: '#141418',
        cancelText: '#991b1b',
        subtle: '#7c818d',
        divider: 'rgba(15, 23, 42, 0.06)',
        btnIdleBg: '#ffffff',
        btnIdleBorder: 'rgba(15, 23, 42, 0.07)',
        btnIdleFg: '#24262e',
        dockTopActive: '#ffffff',
        dockMidActive: '#f7f8fb',
        dockTopIdle: '#e3e6ed',
        dockBottom: '#eef0f5',
        dockBottomIdle: '#dbe0e9',
        dockSheen: 'rgba(255, 255, 255, 0.85)',
        dockSheenEnd: 'rgba(255, 255, 255, 0)',
        dockRimActive: 'rgba(15, 23, 42, 0.09)',
        dockRimIdle: 'rgba(15, 23, 42, 0.05)',
        dockGlyphActive: 'rgba(20, 20, 24, 0.72)',
        dockGlyphIdle: 'rgba(20, 20, 24, 0.20)',
        auraSend: ['rgba(20, 158, 92, 0.14)', 'rgba(20, 158, 92, 0)'] as const,
        auraCancel: ['rgba(229, 72, 77, 0.16)', 'rgba(229, 72, 77, 0)'] as const,
        auraEdit: ['rgba(15, 23, 42, 0.06)', 'rgba(15, 23, 42, 0)'] as const,
        bubbleShadow: '0 24px 52px -12px rgba(15, 23, 42, 0.14), 0 4px 14px -4px rgba(15, 23, 42, 0.05)',
        cancelShadow: '0 22px 46px -12px rgba(220, 38, 38, 0.16)',
        circleShadowIdle: '0 10px 24px -6px rgba(15, 23, 42, 0.13), 0 2px 6px -2px rgba(15, 23, 42, 0.05)',
        circleShadowCancel: '0 14px 32px -6px rgba(229, 72, 77, 0.42)',
        circleShadowEdit: '0 14px 32px -6px rgba(24, 24, 28, 0.30)',
      };
}

export function NativeHoldToTalkTouch(props: { owner: HoldToTalk; testID: string; onTap?: () => void; hitSlop?: number | { top?: number; right?: number; bottom?: number; left?: number } }) {
  const { down, move, up, interrupt } = props.owner;
  let touch: Parameters<typeof interrupt>[0] | undefined;
  const terminate = () => { if (touch) interrupt(touch); touch = undefined; }; cleanup(terminate);
  const start = (e: Parameters<typeof down>[0]) => { touch = e; down(e); return true; };
  const release = (e: Parameters<typeof up>[0]) => {
    if (touch?.identifier !== e.identifier) return;
    const wasHeld = props.owner.held();
    touch = undefined;
    if (wasHeld || !props.onTap) up(e);
    else { interrupt(e); props.onTap(); }
  };
  return <View testID={props.testID} class="absolute inset-0" hitSlop={props.hitSlop} accessible={false} onStartShouldSetResponder={e => e.touches.length === 1} onResponderGrant={start} onResponderMove={move} onResponderRelease={release} onResponderTerminationRequest={() => false} onResponderTerminate={terminate} onTouchMove={move} onTouchEnd={release} onTouchCancel={e => { interrupt(e); if (touch?.identifier === e.identifier) touch = undefined; }} />;
}

export function NativeInlineVoiceComposer(props: { voice: InlineVoice; controlsClass?: string; morphKey?: string; children: JSX.Element }) {
  const visible = () => props.voice.visible();
  const sharedBounds = () => reduceMotion() ? undefined : props.morphKey;
  const content = props.children;
  return <View style={{ position: 'relative' }}>
    <View class={props.controlsClass} accessibilityElementsHidden={visible()} style={visible() ? { position: 'absolute', left: 0, right: 0, bottom: 0, opacity: 0, pointerEvents: 'none' } : undefined}>{content}</View>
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
  const hasTranscript = () => !!caption() || processing();
  const isDark = () => colorScheme() === 'dark';
  const actionClass = `size-10 shrink-0 rounded-full items-center justify-center ${mobilePressClass('icon')} disabled:opacity-40`;
  const surfaceStyle = () => (platform.os === 'android' ? androidChatComposerSurface() : nativeComposerSurface);
  const cancelBg = () => (isDark() ? 'rgba(255, 255, 255, 0.10)' : 'rgba(0, 0, 0, 0.06)');
  const editSurface = () => (isDark()
    ? { backgroundColor: 'rgba(255, 255, 255, 0.09)', borderWidth: 1, borderColor: 'rgba(255, 255, 255, 0.08)' }
    : { backgroundColor: 'rgba(0, 0, 0, 0.055)', borderWidth: 1, borderColor: 'rgba(0, 0, 0, 0.05)' });
  const dividerColor = () => (isDark() ? 'rgba(255, 255, 255, 0.07)' : 'rgba(0, 0, 0, 0.06)');
  const dotColor = () => (processing() ? String(token('muted-foreground')) : isDark() ? '#36cf84' : '#22b56b');
  const dotGlow = () => (platform.os === 'android' || processing() ? {} : { boxShadow: isDark() ? '0 0 8px rgba(54, 207, 132, 0.45)' : '0 0 6px rgba(34, 181, 107, 0.32)' });
  const sendFill = () => (isDark() ? '#27b870' : '#22ab66');
  const duration = () => `${Math.floor(elapsed() / 60)}:${String(elapsed() % 60).padStart(2, '0')}`;
  effect(() => {
    const reduced = reduceMotion();
    if (processing()) {
      pulse.set(.6);
      levels.fill(.12);
      if (reduced) { bars.forEach(bar => bar.set(.12)); return; }
      const settle = Animated.parallel(bars.map(bar => Animated.timing(bar, { toValue: .12, duration: 220, easing: 'easeOut' })));
      void settle.start();
      return () => settle.stop();
    }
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
      const restingLevel = reduced ? .12 : .12 + .04 * Math.sin((Date.now() - startedAt) / 150);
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
  return <View testID="voice-inline-surface" sharedBounds={props.sharedBounds} sharedTransition={props.sharedBounds ? inlineVoiceTransition : undefined} style={surfaceStyle()}>
    <If when={hasTranscript()}>
      <View testID="voice-inline-transcript" class="flex-row items-center gap-2.5" style={{ minHeight: 42, paddingLeft: 14, paddingRight: 8, paddingVertical: 6 }}>
        <Text class={processing() ? 'flex-1 min-w-0 text-sm font-medium text-muted-foreground' : 'flex-1 min-w-0 text-sm font-medium text-foreground'} accessibilityLiveRegion="polite" style={voiceCaptionStyle}>{caption() || t('chat.dictation.processing')}</Text>
        <If when={recording() && !!caption()}><Button testID="voice-inline-edit" class={`flex-row items-center gap-1 rounded-full ${mobilePressClass('icon')}`} style={{ height: 28, paddingHorizontal: 10, ...editSurface() }} hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }} accessibilityLabel={t('chat.dictation.edit')} onPress={() => props.owner.finishInline('edit')}>
          <Icon name="edit" size={12.5} opacity={.82} /><Text class="text-xs font-medium text-foreground">{t('chat.dictation.edit')}</Text>
        </Button></If>
      </View>
      <View testID="voice-inline-divider" accessible={false} style={{ height: 1, marginHorizontal: 12, backgroundColor: dividerColor() }} />
    </If>
    <View testID="voice-inline-bar" class="min-h-12 flex-row items-center gap-2 px-1">
      <Button testID="voice-inline-cancel" class={actionClass} accessibilityLabel={t('chat.dictation.cancel')} onPress={props.owner.cancel}>
        <View class="size-8 rounded-full items-center justify-center" style={{ backgroundColor: cancelBg() }}><Icon name="close" size={16} strokeWidth={2.1} opacity={isDark() ? .88 : .82} /></View>
      </Button>
      <View class="flex-1 min-w-0 flex-row items-center gap-2">
        <View testID="voice-inline-dot" accessible={false} class="size-2 rounded-full" style={{ backgroundColor: dotColor(), opacity: pulse, ...dotGlow() }} />
        <Canvas testID="voice-inline-waveform" accessible={false} class="flex-1 min-w-0" style={{ height: 26 }} draw={(cx, { width, height }) => {
          if (width <= 0 || height <= 0) return;
          const step = width / waveformCount, barWidth = Math.min(2.5, step * .48), maxHeight = height - 2;
          const idleAlpha = isDark() ? .3 : .22, activeAlpha = isDark() ? .92 : .86;
          cx.fillStyle = String(token('foreground'));
          for (let i = 0; i < bars.length; i++) {
            const barHeight = bars[i].interpolate({ inputRange: [0, 1], outputRange: [3, maxHeight] });
            const top = bars[i].interpolate({ inputRange: [0, 1], outputRange: [(height - 3) / 2, 1] });
            cx.globalAlpha = bars[i].interpolate({ inputRange: [.17, .34, 1], outputRange: [idleAlpha, activeAlpha, activeAlpha], extrapolate: 'clamp' });
            cx.beginPath(); cx.roundRect(step * (i + .5) - barWidth / 2, top, barWidth, barHeight, barWidth / 2); cx.fill();
          }
        }} />
        <Text testID="voice-inline-duration" class="text-xs font-medium" accessibilityLiveRegion={processing() ? 'polite' : undefined}
          style={{ color: token('foreground'), opacity: isDark() ? .68 : .56, fontVariant: ['tabular-nums'], minWidth: 32, textAlign: 'right' }}>{processing() ? t('chat.dictation.processing') : duration()}</Text>
      </View>
      <Button testID="voice-inline-finish" class={actionClass} disabled={processing()} accessibilityLabel={t(caption() ? 'chat.dictation.send' : 'settings.voice.volcengine.finishRecording')} onPress={() => props.owner.finishInline('send')}>
        <View class="size-8 rounded-full items-center justify-center" style={{ backgroundColor: sendFill() }}>
          <If when={processing()} else={<If when={!!caption()} else={<View testID="voice-inline-stop-glyph" class="size-2.5 rounded-sm" style={{ backgroundColor: '#ffffff' }} />}><Icon name="arrow-up" size={17} strokeWidth={2.3} color="#ffffff" /></If>}>
            <View class={lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : undefined}><Icon name="loader-4" size={15} color="#ffffff" /></View>
          </If>
        </View>
      </Button>
    </View>
  </View>;
}

function VoiceHoldWaveform(props: {
  owner: HoldToTalk;
  count: number;
  height: number;
  barWidth: number;
  color: () => string;
  idleAlpha: () => number;
  activeAlpha: () => number;
}) {
  const bars = Array.from({ length: props.count }, () => new AnimatedValue(.16));
  const levels = Array<number>(props.count).fill(.16);
  const startedAt = Date.now();
  effect(() => {
    const reduced = reduceMotion(), active = lifecycle() === 'active';
    let wave: ReturnType<typeof Animated.parallel> | undefined;
    const update = (levelValue: number) => {
      const elapsed = Date.now() - startedAt;
      const level = Math.max(0, Math.min(1, levelValue));
      const energy = level < .015 ? 0 : Math.pow(level, .55);
      for (let i = 0; i < props.count; i++) {
        const envelope = waveEnvelope(i, props.count);
        if (energy === 0) {
          const breath = reduced || !active ? .2 : .18 + .1 * Math.sin(elapsed / 220 + i * .55);
          levels[i] = breath * (.55 + .45 * envelope);
        } else {
          const harmonic = reduced || !active
            ? .68 + .32 * Math.sin(i * 1.15 + .6)
            : .52 + .28 * Math.sin(elapsed / 125 + i * .85) + .2 * Math.cos(elapsed / 190 - i * 1.45);
          levels[i] = Math.max(.16, Math.min(1, .16 + .84 * energy * envelope * harmonic));
        }
      }
      if (reduced || !active) { bars.forEach((bar, i) => bar.set(levels[i])); return; }
      wave?.stop();
      wave = Animated.parallel(bars.map((bar, i) => Animated.timing(bar, { toValue: levels[i], duration: waveformInterval - 15, easing: 'easeOut' })));
      void wave.start();
    };
    if (reduced || !active) { update(props.owner.level()); return; }
    untracked(() => update(props.owner.level()));
    const timer = setInterval(() => update(props.owner.level()), waveformInterval);
    return () => { clearInterval(timer); wave?.stop(); };
  });
  return <Canvas testID="voice-hold-waveform" accessible={false} style={{ width: '100%', height: props.height }} draw={(cx, { width, height }) => {
    if (width <= 0 || height <= 0) return;
    const step = width / props.count, barWidth = Math.min(props.barWidth, step * .52), maxHeight = height - 2;
    const idleAlpha = props.idleAlpha(), activeAlpha = props.activeAlpha();
    cx.fillStyle = props.color();
    for (let i = 0; i < bars.length; i++) {
      const barHeight = bars[i].interpolate({ inputRange: [0, 1], outputRange: [3.5, maxHeight] });
      const top = bars[i].interpolate({ inputRange: [0, 1], outputRange: [(height - 3.5) / 2, 1] });
      cx.globalAlpha = bars[i].interpolate({ inputRange: [.18, .34, 1], outputRange: [idleAlpha, activeAlpha, activeAlpha], extrapolate: 'clamp' });
      cx.beginPath(); cx.roundRect(step * (i + .5) - barWidth / 2, top, barWidth, barHeight, barWidth / 2); cx.fill();
    }
  }} />;
}

function VoiceSpeechBubble(props: { owner: HoldToTalk }) {
  const caption = computed(() => previewCaption(props.owner));
  const phase = () => props.owner.phase();
  const intent = () => props.owner.intent();
  const isDark = () => colorScheme() === 'dark';
  const palette = () => holdPalette(isDark());
  const processing = () => phase() === 'processing';
  const hasCaption = () => phase() === 'recording' && !!caption();
  const compact = () => !processing() && !hasCaption();
  const bubbleWidth = () => {
    const screenW = windowSize().width;
    const maxW = Math.max(240, Math.min(screenW - 32, 380));
    if (compact()) return Math.min(screenW - 88, 276);
    if (processing()) return caption() ? Math.min(maxW, 312) : 92;
    return maxW;
  };
  const scaleAnim = new AnimatedValue(1), shiftY = new AnimatedValue(0), tailShift = new AnimatedValue(0);
  effect(() => {
    const sel = intent(), travel = Math.round(bubbleWidth() * .27);
    const nextScale = sel === 'cancel' ? .95 : sel === 'edit' ? 1.015 : 1;
    const nextY = sel === 'cancel' ? 8 : 0;
    const nextTail = sel === 'cancel' ? -travel : sel === 'edit' ? travel : 0;
    if (reduceMotion()) { scaleAnim.set(nextScale); shiftY.set(nextY); tailShift.set(nextTail); return; }
    const anim = Animated.parallel([
      Animated.timing(scaleAnim, { toValue: nextScale, duration: 180, easing: 'easeOut' }),
      Animated.timing(shiftY, { toValue: nextY, duration: 180, easing: 'easeOut' }),
      Animated.timing(tailShift, { toValue: nextTail, duration: 180, easing: 'easeOut' }),
    ]);
    void anim.start();
    return () => anim.stop();
  });
  const bg = () => {
    const p = palette(), sel = intent();
    return sel === 'cancel' ? p.bubbleCancelBg : sel === 'edit' ? p.bubbleEditBg : p.bubbleBg;
  };
  const borderColor = () => {
    const p = palette(), sel = intent();
    return sel === 'cancel' ? p.dangerBorder : sel === 'edit' ? p.editBorder : p.bubbleBorder;
  };
  const textColor = () => (intent() === 'cancel' ? palette().cancelText : palette().text);
  const waveColor = () => {
    const p = palette(), sel = intent();
    return sel === 'cancel' ? p.dangerText : sel === 'edit' ? p.text : p.emerald;
  };
  const waveIdleAlpha = () => (intent() === 'edit' ? (isDark() ? .28 : .20) : .32);
  const waveActiveAlpha = () => (intent() === 'edit' ? (isDark() ? .94 : .88) : .98);
  const visibleCaption = () => {
    const raw = caption();
    if (!raw) return '';
    const innerW = Math.max(160, bubbleWidth() - 44);
    const unitsPerLine = Math.max(8, innerW / 20.5);
    return tailHoldTranscript(raw, Math.floor(unitsPerLine * 4.6));
  };
  const surfaceDecor = () => (platform.os === 'android'
    ? {}
    : { borderCurve: 'continuous' as const, boxShadow: intent() === 'cancel' ? palette().cancelShadow : palette().bubbleShadow });
  return <View style={{ alignItems: 'center', transform: [{ translateY: shiftY }, { scale: scaleAnim }] }}>
    <View testID={processing() || phase() === 'starting' ? 'voice-hold-loading' : 'voice-hold-bubble'}
      accessible={processing() || compact()}
      accessibilityLabel={processing() ? t('chat.dictation.processing') : phase() === 'starting' ? t('common.loading') : compact() ? t('chat.dictation.listening') : undefined}
      accessibilityLiveRegion={processing() || compact() ? 'polite' : undefined}
      style={{
        width: bubbleWidth(),
        minHeight: compact() ? 116 : processing() ? 68 : 168,
        borderRadius: 28, borderWidth: 1,
        backgroundColor: bg(), borderColor: borderColor(), ...surfaceDecor(),
        justifyContent: compact() || processing() ? 'center' : 'space-between',
        paddingHorizontal: compact() ? 28 : 22,
        paddingTop: compact() ? 24 : processing() ? 18 : 22,
        paddingBottom: compact() ? 24 : processing() ? 18 : 18,
      }}>
      <If when={processing()} else={<If when={hasCaption()} else={<VoiceHoldWaveform owner={props.owner} count={18} height={46} barWidth={4} color={waveColor} idleAlpha={waveIdleAlpha} activeAlpha={waveActiveAlpha} />}>
        <Text testID="voice-hold-transcript" accessibilityLiveRegion="polite" style={{ color: textColor(), fontSize: 19, lineHeight: 29, fontWeight: '600', numberOfLines: 5 }}>{visibleCaption()}</Text>
        <View style={{ marginTop: 18 }}>
          <View accessible={false} style={{ height: 1, marginBottom: 14, backgroundColor: palette().divider }} />
          <VoiceHoldWaveform owner={props.owner} count={24} height={30} barWidth={3.5} color={waveColor} idleAlpha={waveIdleAlpha} activeAlpha={waveActiveAlpha} />
        </View>
      </If>}>
        <View class="flex-row items-center justify-center gap-3">
          <View class={lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : undefined}><Icon name="loader-4" size={20} color={palette().emerald} /></View>
          <If when={!!caption()}><Text class="flex-1 min-w-0" style={{ ...voiceCaptionStyle, color: palette().text, opacity: .85, fontSize: 16, lineHeight: 24, fontWeight: '500' }}>{caption()}</Text></If>
        </View>
      </If>
    </View>
    <If when={!processing()}>
      <View accessible={false} style={{ width: 38, height: 18, marginTop: -2, zIndex: 2, transform: [{ translateX: tailShift }] }}>
        <Canvas accessible={false} style={{ width: 38, height: 18 }} draw={cx => {
          const fill = bg(), stroke = borderColor();
          cx.fillStyle = fill;
          cx.fillRect(2, 0, 34, 3);
          cx.beginPath();
          cx.moveTo(2, 2);
          cx.bezierCurveTo(8, 2, 13.5, 15.5, 19, 16.5);
          cx.bezierCurveTo(24.5, 15.5, 30, 2, 36, 2);
          cx.fillStyle = fill; cx.fill();
          cx.strokeStyle = stroke; cx.lineWidth = 1.1; cx.stroke();
        }} />
      </View>
    </If>
  </View>;
}

function VoiceTargets(props: { owner: HoldToTalk }) {
  const cancelScale = new AnimatedValue(1), editScale = new AnimatedValue(1);
  effect(() => {
    const sel = props.owner.intent();
    const left = sel === 'cancel' ? 1.16 : 1, right = sel === 'edit' ? 1.16 : 1;
    if (reduceMotion()) { cancelScale.set(left); editScale.set(right); return; }
    const anim = Animated.parallel([
      Animated.timing(cancelScale, { toValue: left, duration: 180, easing: 'easeOut' }),
      Animated.timing(editScale, { toValue: right, duration: 180, easing: 'easeOut' }),
    ]);
    void anim.start(); return () => anim.stop();
  });
  let stage: ViewRef | null = null;
  const measure = () => {
    const v = stage;
    void v?.measure().then(f => {
      if (!f || stage !== v || !props.owner.held()) return;
      props.owner.setTargets({
        middle: f.pagePosition.x + f.bounds.size.width / 2,
        top: f.pagePosition.y - 24,
        bottom: f.pagePosition.y + f.bounds.size.height + 24,
      });
    }).catch(() => {});
  };
  const isDark = () => colorScheme() === 'dark';
  const palette = () => holdPalette(isDark());
  const intent = () => props.owner.intent();
  const isCancel = () => intent() === 'cancel';
  const isEdit = () => intent() === 'edit';
  const isSend = () => intent() === 'send';
  const dockHeight = () => 148 + safeArea().bottom;
  const rowWidth = () => Math.min(windowSize().width, 420);
  const circleShadow = (kind: 'cancel' | 'edit') => (platform.os === 'android'
    ? {}
    : { boxShadow: kind === 'cancel' ? (isCancel() ? palette().circleShadowCancel : palette().circleShadowIdle) : (isEdit() ? palette().circleShadowEdit : palette().circleShadowIdle) });
  return <View style={{ width: '100%', alignItems: 'center', pointerEvents: 'none' }}>
    <View ref={v => { stage = v; }} onLayout={measure} class="flex-row items-center justify-between" style={{ width: rowWidth(), paddingHorizontal: 38, marginBottom: 22 }}>
      <View testID="voice-hold-cancel" accessible={false} class="items-center justify-center rounded-full" style={{
        width: 74, height: 74, borderWidth: 1,
        backgroundColor: isCancel() ? palette().danger : palette().btnIdleBg,
        borderColor: isCancel() ? 'rgba(255, 255, 255, 0.24)' : palette().btnIdleBorder,
        transform: [{ scale: cancelScale }], ...circleShadow('cancel'),
      }}>
        <Icon name="close" size={28} strokeWidth={2.2} color={isCancel() ? '#ffffff' : palette().btnIdleFg} />
      </View>
      <View testID="voice-hold-edit" accessible={false} class="items-center justify-center rounded-full" style={{
        width: 74, height: 74, borderWidth: 1,
        backgroundColor: isEdit() ? palette().editFill : palette().btnIdleBg,
        borderColor: isEdit() ? palette().editBorder : palette().btnIdleBorder,
        transform: [{ scale: editScale }], ...circleShadow('edit'),
      }}>
        <Icon name="edit" size={25} strokeWidth={2.1} color={isEdit() ? palette().editFg : palette().btnIdleFg} />
      </View>
    </View>
    <View testID="voice-hold-dock" class="w-full items-center justify-center" style={{ height: dockHeight() }}>
      <Canvas accessible={false} class="absolute inset-0" draw={(cx, { width, height }) => {
        if (width <= 0 || height <= 0) return;
        const p = palette(), active = isSend();
        const midX = width / 2;
        const fill = cx.createLinearGradient(0, 0, 0, height);
        if (active) {
          fill.addColorStop(0, p.dockTopActive);
          fill.addColorStop(.55, p.dockMidActive);
          fill.addColorStop(1, p.dockBottom);
        } else {
          fill.addColorStop(0, p.dockTopIdle);
          fill.addColorStop(1, p.dockBottomIdle);
        }
        cx.beginPath();
        cx.moveTo(-28, 52);
        cx.quadraticCurveTo(midX, -32, width + 28, 52);
        cx.lineTo(width + 28, height);
        cx.lineTo(-28, height);
        cx.closePath();
        cx.fillStyle = fill; cx.fill();
        if (active) {
          cx.save();
          cx.clip();
          const sheen = cx.createRadialGradient(midX, 24, 0, midX, 24, width * .52);
          sheen.addColorStop(0, p.dockSheen);
          sheen.addColorStop(1, p.dockSheenEnd);
          cx.fillStyle = sheen;
          cx.fillRect(0, 0, width, height);
          cx.restore();
        }
        cx.beginPath();
        cx.moveTo(-28, 52);
        cx.quadraticCurveTo(midX, -32, width + 28, 52);
        cx.strokeStyle = active ? p.dockRimActive : p.dockRimIdle;
        cx.lineWidth = active ? 1.5 : 1.1; cx.stroke();
      }} />
      <View accessible={false} class="items-center justify-center" style={{ marginTop: 14, marginBottom: Math.round(safeArea().bottom * .45) }}>
        <Icon name="mic-fill" size={30} color={isSend() ? palette().dockGlyphActive : palette().dockGlyphIdle} />
      </View>
    </View>
  </View>;
}

export function NativeHoldToTalkOverlay(props: { owner: HoldToTalk }) {
  const opacity = new AnimatedValue(0), glow = new AnimatedValue(0);
  effect(() => { if (reduceMotion()) { opacity.set(1); return; } const fade = Animated.timing(opacity, { toValue: 1, duration: 220, easing: 'easeOut' }); fade.start(); return () => fade.stop(); });
  effect(() => { const energy = Math.pow(props.owner.level(), .6); if (reduceMotion()) { glow.set(energy); return; } const res = Animated.timing(glow, { toValue: energy, duration: 110, easing: 'easeOut' }); void res.start(); return () => res.stop(); });
  const isDark = () => colorScheme() === 'dark';
  const palette = () => holdPalette(isDark());
  const auraColors = () => {
    const p = palette(), sel = props.owner.intent();
    return sel === 'cancel' ? p.auraCancel : sel === 'edit' ? p.auraEdit : p.auraSend;
  };
  const hint = () => props.owner.intent() === 'cancel' ? 'chat.dictation.releaseCancel' : props.owner.intent() === 'edit' ? 'chat.dictation.releaseEdit' : 'chat.dictation.releaseSend';
  return <Overlay testID="voice-hold-overlay" class="inset-0" style={{ position: 'fixed', opacity, pointerEvents: 'none' }}>
    <Canvas accessible={false} class="absolute inset-0" draw={(cx, { width, height }) => {
      const g = cx.createLinearGradient(0, 0, 0, height);
      for (const [stop, color] of palette().scrim) g.addColorStop(stop, color);
      cx.fillStyle = g; cx.fillRect(0, 0, width, height);
    }} />
    <View accessible={false} class="absolute inset-0 items-center justify-center" style={{ paddingBottom: 170, pointerEvents: 'none' }}>
      <Canvas accessible={false} style={{ width: 350, height: 240, opacity: glow.interpolate({ inputRange: [0, 1], outputRange: [.58, 1] }), transform: [{ scale: glow.interpolate({ inputRange: [0, 1], outputRange: [.86, 1.22] }) }] }}
        draw={(cx, { width, height }) => {
          cx.scale(1, height / width);
          const r = width * .5, cy = (height / 2) * (width / height);
          const [startColor, endColor] = auraColors();
          const g = cx.createRadialGradient(width / 2, cy, 0, width / 2, cy, r);
          g.addColorStop(0, startColor); g.addColorStop(1, endColor);
          cx.fillStyle = g; cx.fillRect(0, 0, width, width);
        }} />
    </View>
    <View class="flex-1 justify-between" style={{ pointerEvents: 'none' }}>
      <View class="flex-1 items-center justify-center" style={{ paddingTop: Math.max(safeArea().top, 20) + 48, paddingBottom: 16, paddingHorizontal: 16 }}>
        <VoiceSpeechBubble owner={props.owner} />
      </View>
      <If when={props.owner.held()}><VoiceTargets owner={props.owner} /><View accessible accessibilityLiveRegion="polite" accessibilityLabel={t(hint())} style={{ width: 0, height: 0 }} /></If>
    </View>
  </Overlay>;
}
