import { cleanup, computed, effect, Image, locale, platform, signal, Text, untracked, View, type AnimatedNode, type JSX, type ViewRef, type ViewStyle } from 'nsh';
import { colorScheme, token } from './appearance-colors';
import { assistantAvatarMessageColors } from '../ui/src/lib/assistant-avatar/palette';
import { resolveAssistantAvatar } from '../ui/src/lib/assistant-avatar/recipe';
import { nativeChatTextStyle } from './appearance';
import { assistantBubblePath, assistantBubbleRadius } from './assistants-presentation';
import { assistantPanelStyle } from './assistants-workspace';
import { language } from './i18n';
import type { TranscriptPartSearchHighlight } from './transcript-search';
import { resolveTranscriptFindHighlightColors, splitPlainTextForSearch } from './transcript-search-document';
import {
  applyStreamFadeToPlainText,
  createStreamFadeFrameDriver,
  createStreamTextFadeTracker,
  isStreamFadeEnvironmentLive,
  parseFadeColor,
  sameStreamFadeRuns,
  STREAM_FADE_MAX_DOC_CHARS,
  streamFadeNow,
  type PlainTextFadeSegment,
  type StreamFadeRun,
  type StreamFadeSyncMode,
} from './stream-text-fade';

export function assistantContactTextStyle(outgoing: boolean, seed: string) {
  const body = nativeChatTextStyle(outgoing ? 'user' : 'assistant');
  const fontSize = body.fontSize ?? 14;
  return {
    ...body,
    lineHeight: platform?.desktop ? Math.round(fontSize * 1.5) : fontSize * 1.65,
    color: outgoing ? assistantAvatarMessageColors(resolveAssistantAvatar(seed).color).foreground : String(token('foreground')),
  };
}

type AssistantBubbleShape = { outgoing?: boolean; joinedBefore?: boolean; joinedAfter?: boolean };

/** Measurement paints the silhouette only; it never changes layout or scroll. */
export function AssistantBubbleSurface(props: AssistantBubbleShape & { variant?: 'bubble' | 'card'; fill?: string }) {
  const size = signal({ width: 0, height: 0 }), loaded = signal('');
  const fill = () => props.fill ?? assistantPanelStyle().backgroundColor;
  // Outgoing text is light. Preserve its contrast while Android decodes the silhouette.
  const keepFillUntilLoaded = () => platform.os === 'android' && props.outgoing && props.variant !== 'card';
  const shadow = () => colorScheme() === 'dark' ? undefined : String(token('foreground')).slice(0, 7);
  // A filter shadow blurs every bubble offscreen on Android, so the same edge is part of the picture there.
  const edge = () => platform.os === 'android' && shadow() ? 1 : 0;
  const outline = computed(() => {
    const { width, height } = size();
    if (!width || !height) return '';
    const shape = (c: string) => props.variant === 'card'
      ? `<rect x="8" width="${width}" height="${height}" rx="${assistantBubbleRadius}" fill="${c}"/>`
      : `<path fill="${c}" d="${assistantBubblePath(width, height, props.outgoing ?? false, props.joinedBefore, props.joinedAfter)}"/>`;
    return 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${width + 16}" height="${height + edge()}" viewBox="0 0 ${width + 16} ${height + edge()}">${edge() ? `<g transform="translate(0 1)" opacity="0.16">${shape(shadow()!)}</g>` : ''}${shape(fill())}</svg>`);
  });
  return <View accessible={false} accessibilityElementsHidden style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, pointerEvents: 'none', overflow: 'visible', borderRadius: assistantBubbleRadius, backgroundColor: outline() && (!keepFillUntilLoaded() || loaded() === outline()) ? 'transparent' : fill() }}
    onLayout={e => { const n = e.bounds.size; if (n.width !== size().width || n.height !== size().height) size.set(n); }}>
    <If when={!!outline()}><Image src={outline()} accessible={false} fadeDuration={keepFillUntilLoaded() ? 0 : undefined} onLoad={keepFillUntilLoaded() ? () => loaded.set(outline()) : undefined}
      style={{ position: 'absolute', left: -8, top: 0, width: size().width + 16, height: size().height + edge(), objectFit: 'fill', pointerEvents: 'none', filter: platform.os !== 'android' && shadow() ? `drop-shadow(0 1px 1px ${shadow()}29)` : undefined }} /></If>
  </View>;
}

export function AssistantTextBubble(props: AssistantBubbleShape & { outgoing: boolean; seed: string; createdAt?: number; media?: boolean; hidden?: boolean; flightTranslation?: ViewStyle['transform']; flightOpacity?: AnimatedNode; onFlightLayout?: (view: ViewRef) => void; plainText?: string; textID?: string; streamFade?: boolean; streamFadeKey?: string; current?: () => boolean; searchHighlight?: TranscriptPartSearchHighlight; children?: JSX.Element }) {
  let view: ViewRef | null = null;
  let searchAnchorView: ViewRef | null = null;
  let searchAnchorRegisteredKey: string | undefined;
  const syncSearchAnchor = () => {
    const sh = props.searchHighlight;
    const key = sh?.anchorKey;
    if (searchAnchorRegisteredKey && searchAnchorRegisteredKey !== key) {
      sh?.onAnchor?.(null, searchAnchorRegisteredKey);
      searchAnchorRegisteredKey = undefined;
    }
    if (searchAnchorView && key) {
      searchAnchorRegisteredKey = key;
      sh?.onAnchor?.(searchAnchorView, key);
    }
  };
  cleanup(() => {
    if (searchAnchorRegisteredKey) {
      props.searchHighlight?.onAnchor?.(null, searchAnchorRegisteredKey);
      searchAnchorRegisteredKey = undefined;
    }
  });
  const time = computed(() => {
    if (props.media || props.createdAt === undefined) return '';
    const date = new Date(props.createdAt);
    return Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat(language() === 'system' ? locale() : language(), { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date) : '';
  });
  const type = () => assistantContactTextStyle(props.outgoing, props.seed);
  const desktop = platform?.desktop === true;
  const inlinePlain = () => props.plainText !== undefined;
  const fadeTracker = createStreamTextFadeTracker();
  const fadeSettling = signal(false);
  let lastPlainFade: { content: string; colorKey: string; runs: StreamFadeRun[]; segments: PlainTextFadeSegment[] | null } | undefined;
  const fadeDriver = createStreamFadeFrameDriver();
  cleanup(() => { fadeTracker.reset(); lastPlainFade = undefined; });
  const plainSearch = computed(() => {
    const sh = props.searchHighlight;
    const content = props.plainText;
    if (!sh || !sh.query.trim() || content === undefined) return null;
    const split = splitPlainTextForSearch(content, sh.query, sh.activeOccurrence);
    if (!split.segments) return null;
    const dark = colorScheme() === 'dark';
    return {
      segments: split.segments,
      colors: resolveTranscriptFindHighlightColors(dark),
      activeInk: dark ? '#1f1e1c' : '#f4f3f0',
    };
  });
  effect(() => {
    props.searchHighlight?.anchorKey;
    plainSearch();
    syncSearchAnchor();
  });
  const plainFadeEnvReady = computed(() =>
    !props.outgoing
      && props.plainText !== undefined
      && !plainSearch()
      && props.plainText.length <= STREAM_FADE_MAX_DOC_CHARS
      && isStreamFadeEnvironmentLive(props.current),
  );
  const plainFadeMode = computed<StreamFadeSyncMode>(() => {
    if (!plainFadeEnvReady()) return false;
    if (props.streamFade === true) return true;
    return fadeSettling() ? 'finishing' : false;
  });
  const plainSync = computed(() => {
    const mode = plainFadeMode();
    const content = props.plainText ?? '';
    const now = streamFadeNow();
    const active = fadeTracker.sync(content, mode, now, props.streamFadeKey);
    if (mode === false || !active) lastPlainFade = undefined;
    return mode !== false && active ? { content, now, tick: untracked(fadeDriver.frame) } : null;
  });
  const plainFadeSegments = computed(() => {
    const synced = plainSync();
    if (!synced) { lastPlainFade = undefined; return null; }
    const colorKey = String(type().color ?? token('foreground'));
    const baseColor = parseFadeColor(type().color) ?? parseFadeColor(token('foreground'));
    if (!baseColor) { lastPlainFade = undefined; return null; }
    const tick = fadeDriver.frame();
    const now = tick === synced.tick ? synced.now : streamFadeNow();
    const runs = fadeTracker.sample(now);
    if (!runs.length) { lastPlainFade = undefined; return null; }
    if (
      lastPlainFade
      && lastPlainFade.content === synced.content
      && lastPlainFade.colorKey === colorKey
      && sameStreamFadeRuns(lastPlainFade.runs, runs)
    ) {
      return lastPlainFade.segments;
    }
    const segments = applyStreamFadeToPlainText(synced.content, runs, baseColor);
    lastPlainFade = { content: synced.content, colorKey, runs, segments };
    return segments;
  });
  effect(() => {
    const mode = plainFadeMode();
    const synced = plainSync();
    const segments = plainFadeSegments();
    untracked(() => {
      const hasMore = Boolean(synced && segments && fadeTracker.hasActive(streamFadeNow()));
      if (mode === true) {
        if (!fadeSettling()) fadeSettling.set(true);
      } else if (!hasMore && fadeSettling()) {
        fadeSettling.set(false);
      }
      if (hasMore) {
        fadeDriver.ensureRunning(() => plainFadeMode() !== false && fadeTracker.hasActive(streamFadeNow()));
      } else {
        fadeDriver.stop();
      }
    });
  });
  return <View testID="assistant-text-bubble" ref={n => { view = n; }} accessibilityElementsHidden={props.hidden}
    style={{ alignSelf: props.outgoing ? 'flex-end' : 'flex-start', width: props.outgoing || (desktop && inlinePlain()) ? 'max-content' : '100%', maxWidth: '100%', minWidth: 48, paddingHorizontal: props.media ? 0 : (desktop ? 12 : 10), paddingTop: props.media ? 0 : (desktop ? 6 : 5), paddingBottom: props.media ? 0 : time() && !inlinePlain() ? 20 : 6, borderRadius: props.media ? assistantBubbleRadius : undefined, overflow: props.media ? 'hidden' : 'visible', opacity: props.hidden ? 0 : (props.flightOpacity ?? 1), ...(props.flightTranslation ? { transformOrigin: desktop ? '0% 100%' : '50% 100%' } : {}), transform: props.flightTranslation }}
    onLayout={() => { if (view && props.hidden) props.onFlightLayout?.(view); }}>
    <If when={!props.media}><AssistantBubbleSurface outgoing={props.outgoing} joinedBefore={props.joinedBefore} joinedAfter={props.joinedAfter} fill={props.outgoing ? assistantAvatarMessageColors(resolveAssistantAvatar(props.seed).color).background : undefined} /></If>
    <If when={props.plainText !== undefined} else={props.children}><View selectable><Text testID={props.textID} accessibilityLabel={props.plainText} style={type()}><If when={plainSearch()} else={<If when={plainFadeSegments()} else={props.plainText}>{segments => <Each of={segments()}>{seg => <Text style={seg().color ? { color: seg().color } : undefined}>{seg().text}</Text>}</Each>}</If>}>{found => <Each of={found().segments}>{seg => <><If when={seg().anchor}><View accessible={false} style={{ width: 0, height: 0, pointerEvents: 'none' }} ref={n => { searchAnchorView = n; syncSearchAnchor(); }} /></If><Text style={seg().matched ? { backgroundColor: seg().active ? found().colors.active : found().colors.match, color: seg().active ? found().activeInk : '#1f1e1c', ...(seg().active ? { textDecorationLine: 'underline' as const } : {}) } : undefined}>{seg().text}</Text></>}</Each>}</If><If when={!!time()}><View accessible={false} accessibilityElementsHidden copyText="" style={{ width: 40, height: 1 }} /></If></Text></View></If>
    <If when={!!time()}><Text testID="assistant-bubble-time" style={{ position: 'absolute', right: 10, bottom: inlinePlain() ? 6 : 3, fontSize: desktop ? 11 : 10, lineHeight: inlinePlain() ? type().lineHeight : 16, opacity: desktop ? 0.45 : 0.4, color: type().color }}>{time()}</Text></If>
  </View>;
}
