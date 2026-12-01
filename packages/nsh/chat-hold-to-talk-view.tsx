import { Animated, AnimatedValue, Canvas, cleanup, effect, Overlay, Path2D, reduceMotion, safeArea, Text, token, View, windowSize, type ViewRef } from 'nsh';
import voiceTheme from '../ui/src/lib/theme/themes/carbonfox-light.json';
import { t } from './i18n';
import type { createChatHoldToTalk } from './chat-hold-to-talk';

type HoldToTalk = ReturnType<typeof createChatHoldToTalk>;
const { background: light, foreground: dark } = voiceTheme.colors.surface;
const cancelPath = 'M-50 74.564 A600 600 0 0 1 147.707 22.283 A38 38 0 0 1 154.330 97.994 A524 524 0 0 0 -18.333 143.653 Z';
const editPath = 'M450 74.564 A600 600 0 0 0 252.293 22.283 A38 38 0 0 0 245.670 97.994 A524 524 0 0 1 418.333 143.653 Z';
const holdPath = 'M-50 186.987 A500 500 0 0 1 450 186.987 L450 300 H-50 Z';
const shade = (alpha: number) => `${dark}${Math.round(alpha * 255).toString(16).padStart(2, '0')}`;
function tone(fraction: number) {
  const color = (start: number) => Math.round(parseInt(dark.slice(start, start + 2), 16) * (1 - fraction) + parseInt(light.slice(start, start + 2), 16) * fraction);
  return `rgb(${color(1)}, ${color(3)}, ${color(5)})`;
}

export function NativeHoldToTalkTouch(props: { owner: HoldToTalk; testID: string }) {
  const { down, move, up, interrupt } = props.owner;
  let touch: Parameters<typeof interrupt>[0] | undefined;
  const terminate = () => { if (touch) interrupt(touch); touch = undefined; };
  cleanup(terminate);
  const start = (event: Parameters<typeof down>[0]) => { touch = event; down(event); };
  const release = (event: Parameters<typeof up>[0]) => { if (touch?.identifier === event.identifier) touch = undefined; up(event); };
  return <View testID={props.testID} class="absolute inset-0" accessible={false}
    onStartShouldSetResponder={event => event.touches.length === 1}
    onResponderGrant={start} onResponderMove={move} onResponderRelease={release}
    onResponderTerminationRequest={() => false} onResponderTerminate={terminate}
    onTouchMove={move} onTouchEnd={release}
    onTouchCancel={event => { interrupt(event); if (touch?.identifier === event.identifier) touch = undefined; }} />;
}

function VoiceLoading(props: { label: string }) {
  const orbit = new AnimatedValue(0);
  const rotate = orbit.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] });
  effect(() => {
    if (reduceMotion()) { orbit.set(0); return; }
    const loop = Animated.loop(Animated.timing(orbit, { toValue: 1, duration: 3300, easing: 'linear' }));
    loop.start();
    return () => loop.stop();
  });
  return <View testID="voice-hold-loading" accessible accessibilityLabel={props.label} accessibilityLiveRegion="polite" style={{ width: 72, height: 72 }}>
    <View accessible={false} class="absolute inset-0" style={{ transform: [{ rotate }] }}>
      {[0, 1, 2].map(index => {
        const angle = index * Math.PI * 2 / 3;
        return <View style={{ position: 'absolute', left: 27 + 17 * Math.sin(angle), top: 27 + 17 * Math.cos(angle), width: 18, height: 18, borderRadius: 9, backgroundColor: token('voice-active-fill'), opacity: [1, .55, .28][index] }} />;
      })}
    </View>
  </View>;
}

function VoiceTargets(props: { owner: HoldToTalk }) {
  const paths = { cancel: new Path2D(cancelPath), edit: new Path2D(editPath), hold: new Path2D(holdPath) };
  const cancelProgress = new AnimatedValue(0), editProgress = new AnimatedValue(0);
  effect(() => {
    const selection = props.owner.intent();
    const left = selection === 'cancel' ? 1 : 0, right = selection === 'edit' ? 1 : 0;
    if (reduceMotion()) { cancelProgress.set(left); editProgress.set(right); return; }
    const animation = Animated.parallel([
      Animated.timing(cancelProgress, { toValue: left, duration: 180, easing: 'easeOut' }),
      Animated.timing(editProgress, { toValue: right, duration: 180, easing: 'easeOut' }),
    ]);
    void animation.start();
    return () => animation.stop();
  });
  const scale = () => Math.min(windowSize().width, 600) / 400;
  let stage: ViewRef | null = null;
  function measure() {
    const view = stage;
    void view?.measure().then(frame => {
      if (!frame || stage !== view || !props.owner.held()) return;
      const units = frame.bounds.size.width / 400;
      props.owner.setTargets({ middle: frame.pagePosition.x + 200 * units, top: frame.pagePosition.y + 22 * units, bottom: frame.pagePosition.y + 144 * units });
    }).catch(() => {});
  }
  return <View class="absolute items-center" style={{ left: 0, right: 0, bottom: 0, pointerEvents: 'none' }}>
    <View ref={view => { stage = view; }} onLayout={measure} style={{ width: 400 * scale(), height: 226 * scale() }}>
      <Canvas accessible={false} class="absolute inset-0" draw={(cx, size) => {
        const units = size.width / 400;
        cx.scale(units, units);
        const arc = cx.createLinearGradient(0, 120, 0, 226);
        arc.addColorStop(0, tone(.55)); arc.addColorStop(1, tone(.72));
        cx.fillStyle = arc; cx.fill(paths.hold);
        cx.strokeStyle = tone(.65); cx.lineWidth = 4; cx.stroke(paths.hold);
        cx.fillStyle = tone(.12); cx.fill(paths.cancel); cx.fill(paths.edit);
        cx.fillStyle = tone(.4);
        cx.globalAlpha = cancelProgress; cx.fill(paths.cancel);
        cx.globalAlpha = editProgress; cx.fill(paths.edit);
      }} />
      <Text style={{ position: 'absolute', left: 15 * scale(), top: 54 * scale(), width: 160 * scale(), color: light, fontSize: 20 * scale(), fontWeight: '600', textAlign: 'center', transform: [{ rotate: '-11deg' }] }}>{t('chat.dictation.cancelGesture')}</Text>
      <Text style={{ position: 'absolute', left: 225 * scale(), top: 54 * scale(), width: 160 * scale(), color: light, fontSize: 20 * scale(), fontWeight: '600', textAlign: 'center', transform: [{ rotate: '11deg' }] }}>{t('chat.dictation.edit')}</Text>
    </View>
    <View style={{ width: '100%', height: safeArea().bottom + 32, backgroundColor: tone(.72) }} />
  </View>;
}

export function NativeHoldToTalkOverlay(props: { owner: HoldToTalk }) {
  const opacity = new AnimatedValue(0);
  const glow = new AnimatedValue(0);
  effect(() => {
    if (reduceMotion()) { opacity.set(1); return; }
    const fade = Animated.timing(opacity, { toValue: 1, duration: 240, easing: 'easeOut' });
    fade.start();
    return () => fade.stop();
  });
  effect(() => {
    const energy = Math.pow(props.owner.level(), .6);
    if (reduceMotion()) { glow.set(energy); return; }
    const response = Animated.timing(glow, { toValue: energy, duration: 100, easing: 'easeOut' });
    void response.start();
    return () => response.stop();
  });
  const loading = () => props.owner.phase() !== 'recording';
  const hint = () => props.owner.intent() === 'cancel' ? 'chat.dictation.releaseCancel' : props.owner.intent() === 'edit' ? 'chat.dictation.releaseEdit' : 'chat.dictation.releaseSend';
  return <Overlay testID="voice-hold-overlay" class="inset-0" style={{ position: 'fixed', opacity, pointerEvents: 'none' }}>
    <Canvas accessible={false} class="absolute inset-0" draw={(cx, { width, height }) => {
      const gradient = cx.createLinearGradient(0, 0, 0, height);
      for (const [stop, alpha] of [[0, .94], [.3, .82], [.5, .48], [.7, .82], [1, .94]]) gradient.addColorStop(stop, shade(alpha));
      cx.fillStyle = gradient; cx.fillRect(0, 0, width, height);
    }} />
    <Canvas accessible={false} class="absolute" style={{ top: 0, left: 0, right: 0, height: 225,
      opacity: glow.interpolate({ inputRange: [0, 1], outputRange: [.38, 1] }),
      transformOrigin: '50% 0%', transform: [{ scale: glow.interpolate({ inputRange: [0, 1], outputRange: [.74, 1.58] }) }],
    }} draw={(cx, { width, height }) => {
      cx.scale(1, .5);
      const gradient = cx.createRadialGradient(width / 2, 12, 0, width / 2, 12, width * .55);
      gradient.addColorStop(0, `${light}73`);
      gradient.addColorStop(1, `${light}00`);
      cx.fillStyle = gradient; cx.fillRect(0, 0, width, height * 2);
    }} />
    <View class="absolute items-center" style={{ top: Math.max(safeArea().top, 20) + 68, left: 32, right: 32 }}>
      <If when={loading()} else={<Text testID="voice-hold-transcript" accessibilityLiveRegion="polite" style={{ color: light, fontSize: 18, lineHeight: 32, fontWeight: '600', textAlign: 'center', numberOfLines: 3, textDecorationLine: props.owner.caption() ? 'underline' : 'none' }}>{props.owner.caption() || t('chat.dictation.listening')}</Text>}>
        <VoiceLoading label={t(props.owner.phase() === 'processing' ? 'chat.dictation.processing' : 'common.loading')} />
      </If>
    </View>
    <If when={props.owner.held()}><VoiceTargets owner={props.owner} /><View accessible accessibilityLiveRegion="polite" accessibilityLabel={t(hint())} style={{ width: 0, height: 0 }} /></If>
  </Overlay>;
}
