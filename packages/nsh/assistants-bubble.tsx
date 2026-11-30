import { colorScheme, computed, Image, locale, signal, Text, token, View, type JSX, type ViewRef } from 'nsh';
import { assistantAvatarMessageColors } from '../ui/src/lib/assistant-avatar/palette';
import { resolveAssistantAvatar } from '../ui/src/lib/assistant-avatar/recipe';
import { nativeChatTextStyle } from './appearance';
import { assistantBubblePath } from './assistants-presentation';
import { assistantPanelStyle } from './assistants-workspace';
import { language } from './i18n';

export function assistantContactTextStyle(outgoing: boolean, seed: string) {
  const body = nativeChatTextStyle(outgoing ? 'user' : 'assistant');
  return { ...body, lineHeight: (body.fontSize ?? 14) * 1.65, color: outgoing ? assistantAvatarMessageColors(resolveAssistantAvatar(seed).color).foreground : String(token('foreground')) };
}

/** Measurement paints the silhouette only; it never changes layout or scroll. */
export function AssistantTextBubble(props: { outgoing: boolean; seed: string; createdAt?: number; joinedBefore?: boolean; joinedAfter?: boolean; media?: boolean; hidden?: boolean; onFlightLayout?: (view: ViewRef) => void; plainText?: string; textID?: string; children?: JSX.Element }) {
  const size = signal({ width: 0, height: 0 });
  let view: ViewRef | null = null;
  const fill = () => props.outgoing ? assistantAvatarMessageColors(resolveAssistantAvatar(props.seed).color).background : assistantPanelStyle().backgroundColor;
  const outline = computed(() => {
    const { width, height } = size();
    if (props.media || !width || !height) return '';
    return 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${width + 16}" height="${height}" viewBox="0 0 ${width + 16} ${height}"><path fill="${fill()}" d="${assistantBubblePath(width, height, props.outgoing, props.joinedBefore, props.joinedAfter)}"/></svg>`);
  });
  const time = computed(() => {
    if (props.media || props.createdAt === undefined) return '';
    const date = new Date(props.createdAt);
    if (!Number.isFinite(date.getTime())) return '';
    return new Intl.DateTimeFormat(language() === 'system' ? locale() : language(), {
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(date);
  });
  const type = () => assistantContactTextStyle(props.outgoing, props.seed);
  return <View testID="assistant-text-bubble" ref={node => { view = node; }} accessibilityElementsHidden={props.hidden} style={{ alignSelf: props.outgoing ? 'flex-end' : 'flex-start', width: props.outgoing ? 'max-content' : '100%', maxWidth: '100%', minWidth: 48, paddingHorizontal: props.media ? 0 : 10, paddingTop: props.media ? 0 : 5, paddingBottom: props.media ? 0 : time() && props.plainText === undefined ? 20 : 6, borderRadius: 18, overflow: props.media ? 'hidden' : 'visible', backgroundColor: props.media || outline() ? 'transparent' : fill(), opacity: props.hidden ? 0 : 1 }} onLayout={event => {
    const next = event.bounds.size;
    if (next.width !== size().width || next.height !== size().height) size.set(next);
    if (view && props.hidden) props.onFlightLayout?.(view);
  }}>
    <If when={!!outline()}><Image src={outline()} accessible={false} style={{ position: 'absolute', left: -8, top: 0, width: size().width + 16, height: size().height, objectFit: 'fill', pointerEvents: 'none', filter: colorScheme() === 'dark' ? undefined : `drop-shadow(0 1px 1px ${String(token('foreground')).slice(0, 7)}29)` }} /></If>
    <If when={props.plainText !== undefined} else={props.children}>
      <View selectable><Text testID={props.textID} accessibilityLabel={props.plainText} style={type()}>{props.plainText}<If when={!!time()}><View accessible={false} accessibilityElementsHidden copyText="" style={{ width: 40, height: 1 }} /></If></Text></View>
    </If>
    <If when={!!time()}><Text testID="assistant-bubble-time" style={{ position: 'absolute', right: 10, bottom: props.plainText !== undefined ? 6 : 3, fontSize: 10, lineHeight: props.plainText !== undefined ? type().lineHeight : 16, opacity: .4, color: type().color }}>{time()}</Text></If>
  </View>;
}
