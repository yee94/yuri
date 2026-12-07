import { colorScheme, computed, Image, locale, platform, signal, Text, token, View, type JSX, type ViewRef, type ViewStyle } from 'nsh';
import { assistantAvatarMessageColors } from '../ui/src/lib/assistant-avatar/palette';
import { resolveAssistantAvatar } from '../ui/src/lib/assistant-avatar/recipe';
import { nativeChatTextStyle } from './appearance';
import { assistantBubblePath, assistantBubbleRadius } from './assistants-presentation';
import { assistantPanelStyle } from './assistants-workspace';
import { language } from './i18n';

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
  const size = signal({ width: 0, height: 0 });
  const loaded = signal('');
  const fill = () => props.fill ?? assistantPanelStyle().backgroundColor;
  // Outgoing text is light. Preserve its contrast while Android decodes the silhouette.
  const keepFillUntilLoaded = () => platform.os === 'android' && props.outgoing && props.variant !== 'card';
  const shadow = () => colorScheme() === 'dark' ? undefined : String(token('foreground')).slice(0, 7);
  // A filter shadow blurs every bubble offscreen on Android, so the same edge is part of the picture there.
  const edge = () => platform.os === 'android' && shadow() ? 1 : 0;
  const outline = computed(() => {
    const { width, height } = size();
    if (!width || !height) return '';
    const shape = (color: string) => props.variant === 'card'
      ? `<rect x="8" width="${width}" height="${height}" rx="${assistantBubbleRadius}" fill="${color}"/>`
      : `<path fill="${color}" d="${assistantBubblePath(width, height, props.outgoing ?? false, props.joinedBefore, props.joinedAfter)}"/>`;
    return 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${width + 16}" height="${height + edge()}" viewBox="0 0 ${width + 16} ${height + edge()}">${edge() ? `<g transform="translate(0 1)" opacity="0.16">${shape(shadow()!)}</g>` : ''}${shape(fill())}</svg>`);
  });
  return <View accessible={false} accessibilityElementsHidden style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, pointerEvents: 'none', overflow: 'visible', borderRadius: assistantBubbleRadius, backgroundColor: outline() && (!keepFillUntilLoaded() || loaded() === outline()) ? 'transparent' : fill() }} onLayout={event => {
    const next = event.bounds.size;
    if (next.width !== size().width || next.height !== size().height) size.set(next);
  }}>
    <If when={!!outline()}><Image src={outline()} accessible={false} fadeDuration={keepFillUntilLoaded() ? 0 : undefined}
      onLoad={keepFillUntilLoaded() ? () => loaded.set(outline()) : undefined}
      style={{ position: 'absolute', left: -8, top: 0, width: size().width + 16, height: size().height + edge(), objectFit: 'fill', pointerEvents: 'none', filter: platform.os !== 'android' && shadow() ? `drop-shadow(0 1px 1px ${shadow()}29)` : undefined }} /></If>
  </View>;
}

export function AssistantTextBubble(props: AssistantBubbleShape & { outgoing: boolean; seed: string; createdAt?: number; media?: boolean; hidden?: boolean; flightTranslation?: ViewStyle['transform']; onFlightLayout?: (view: ViewRef) => void; plainText?: string; textID?: string; children?: JSX.Element }) {
  let view: ViewRef | null = null;
  const time = computed(() => {
    if (props.media || props.createdAt === undefined) return '';
    const date = new Date(props.createdAt);
    if (!Number.isFinite(date.getTime())) return '';
    return new Intl.DateTimeFormat(language() === 'system' ? locale() : language(), {
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(date);
  });
  const type = () => assistantContactTextStyle(props.outgoing, props.seed);
  const desktop = platform?.desktop === true;
  const inlinePlain = () => props.plainText !== undefined;
  return <View testID="assistant-text-bubble" ref={node => { view = node; }} accessibilityElementsHidden={props.hidden} style={{ alignSelf: props.outgoing ? 'flex-end' : 'flex-start', width: props.outgoing || (desktop && inlinePlain()) ? 'max-content' : '100%', maxWidth: '100%', minWidth: 48, paddingHorizontal: props.media ? 0 : (desktop ? 12 : 10), paddingTop: props.media ? 0 : (desktop ? 6 : 5), paddingBottom: props.media ? 0 : time() && !inlinePlain() ? 20 : 6, borderRadius: props.media ? assistantBubbleRadius : undefined, overflow: props.media ? 'hidden' : 'visible', opacity: props.hidden ? 0 : 1, transform: props.flightTranslation }} onLayout={() => {
    if (view && props.hidden) props.onFlightLayout?.(view);
  }}>
    <If when={!props.media}><AssistantBubbleSurface outgoing={props.outgoing} joinedBefore={props.joinedBefore} joinedAfter={props.joinedAfter}
      fill={props.outgoing ? assistantAvatarMessageColors(resolveAssistantAvatar(props.seed).color).background : undefined} /></If>
    <If when={props.plainText !== undefined} else={props.children}>
      <View selectable><Text testID={props.textID} accessibilityLabel={props.plainText} style={type()}>{props.plainText}<If when={!!time()}><View accessible={false} accessibilityElementsHidden copyText="" style={{ width: 40, height: 1 }} /></If></Text></View>
    </If>
    <If when={!!time()}><Text testID="assistant-bubble-time" style={{ position: 'absolute', right: 10, bottom: inlinePlain() ? 6 : 3, fontSize: desktop ? 11 : 10, lineHeight: inlinePlain() ? type().lineHeight : 16, opacity: desktop ? 0.45 : 0.4, color: type().color }}>{time()}</Text></If>
  </View>;
}
