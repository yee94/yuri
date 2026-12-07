import { cleanup, colorScheme, computed, effect, Text, token, View, type ViewRef } from 'nsh';
import { TextView, type MarkdownExtension, type TextViewProps, type TextViewRef } from 'nsh/base';
import { buildMessageReferenceParts } from '../ui/src/lib/messages/references/detect';
import { getDefaultTheme } from '../ui/src/lib/theme/themes';
import { splitQuotedConversationMessage } from '../ui/src/stores/composerQuotes';
import type { MessageReferenceDecoration, MessageReferenceDetectContext } from '../ui/src/lib/messages/references/types';
import { Icon } from './Icon';
import { NativeFileTypeIcon } from './file-type-icon';
import { nativeAppearance, nativeChatTextStyle } from './appearance';
import { referenceChipColors } from './composer-inline-chips';
import { decorateNativeMessageDocument, nativeReferenceLabel, nativeReferenceNode } from './message-references';
import { NativeMessageMermaid } from './message-mermaid';
import { t } from './i18n';
import { indexSpeechDocument, speechAnchor } from './speech-document';
import type { SpeechPassage } from './speech-core';
import type { createNativeSpeechFollow, NativeSpeech } from './speech';

const mermaidExtension: MarkdownExtension = { name: 'yuri-mermaid', language: 'mermaid' };
const mermaidExtensions = [mermaidExtension];
const defaultMarkdownOptions: NonNullable<TextViewProps['options']> = { math: true };
const mergedOptionsCache = new WeakMap<object, NonNullable<TextViewProps['options']>>();

function sameMergedOptions(previous: Record<string, unknown>, incoming: Record<string, unknown>): boolean {
  const prevKeys = Object.keys(previous);
  const incomingKeys = Object.keys(incoming);
  const hasMath = Object.prototype.hasOwnProperty.call(incoming, 'math');
  const expectedCount = incomingKeys.length + (hasMath ? 0 : 1);
  if (prevKeys.length !== expectedCount) return false;
  if (previous.math !== (hasMath ? incoming.math : true)) return false;
  for (let i = 0; i < incomingKeys.length; i++) {
    const key = incomingKeys[i]!;
    if (previous[key] !== incoming[key]) return false;
  }
  return true;
}

export function NativeMessageReference(props: { decoration: MessageReferenceDecoration; onOpenSkill?: (name: string) => void; onOpenFile?: (path: string) => void }) {
  const imageReference = () => props.decoration.kind === 'image';
  const color = () => {
    const scheme = colorScheme();
    const colors = referenceChipColors(nativeAppearance.current()?.webTheme?.[scheme], scheme === 'dark');
    return props.decoration.kind === 'skill' ? colors.skill : colors.primary;
  };
  return <View testID={`message-reference-${props.decoration.kind}`} class="flex-row items-center" style={{ gap: imageReference() ? 0 : 3, maxWidth: '100%', verticalAlign: 'middle' }}
    role={props.decoration.skillName && props.onOpenSkill || props.decoration.kind === 'file' && props.decoration.path && props.onOpenFile ? 'button' : undefined}
    accessibilityLabel={props.decoration.label} onPress={() => {
      if (props.decoration.skillName) props.onOpenSkill?.(props.decoration.skillName);
      if (props.decoration.kind === 'file' && props.decoration.path) props.onOpenFile?.(props.decoration.path);
    }}>
    <If when={props.decoration.kind === 'file' || props.decoration.kind === 'attachment'} else={<If when={!!props.decoration.icon}><Icon name={props.decoration.icon!} size={(nativeChatTextStyle('user').fontSize ?? 14) * (imageReference() ? 1 : .875)} color={color()} /></If>}><NativeFileTypeIcon path={props.decoration.path || props.decoration.label} isDirectory={props.decoration.path?.endsWith('/')} size={(nativeChatTextStyle('user').fontSize ?? 14) * .875} /></If><Text style={{ ...nativeChatTextStyle('user'), color: color(), flexShrink: 1 }}>{nativeReferenceLabel(props.decoration)}</Text>
  </View>;
}

/** Keeps the cheap native Markdown path when there are no reference decorations. */
export function NativeMessageText(props: TextViewProps & { referenceContext?: MessageReferenceDetectContext; onOpenSkill?: (name: string) => void; onOpenReferenceFile?: (path: string) => void; current?: () => boolean;
  speech?: NativeSpeech; speechMessageID?: string; speechFollow?: ReturnType<typeof createNativeSpeechFollow>;
  onQuoteSelection?: (source: TextViewRef, text: string) => void;
}) {
  let selectionView: TextViewRef | undefined;
  cleanup(() => { if (selectionView) props.onQuoteSelection?.(selectionView, ''); });
  const options = computed<NonNullable<TextViewProps['options']>>(previous => {
    const incoming = props.options;
    if (!incoming) return defaultMarkdownOptions;
    const cached = mergedOptionsCache.get(incoming);
    if (cached) return cached;
    if (previous && sameMergedOptions(previous as Record<string, unknown>, incoming as Record<string, unknown>)) return previous;
    const next = { math: true, ...incoming };
    mergedOptionsCache.set(incoming, next);
    return next;
  });
  let prevStyles: { linkColor: string; primaryColor: string; incoming: TextViewProps['styles']; result: TextViewProps['styles'] } | undefined;
  const styles = computed(() => {
    const scheme = colorScheme();
    const { markdown, primary } = (nativeAppearance.current()?.webTheme?.[scheme] ?? getDefaultTheme(scheme === 'dark')).colors;
    const linkColor = markdown?.link || primary.base;
    const primaryColor = primary.base;
    const incoming = props.styles;
    if (prevStyles && prevStyles.linkColor === linkColor && prevStyles.primaryColor === primaryColor && prevStyles.incoming === incoming) {
      return prevStyles.result;
    }
    // WebView paints `li::marker` in solid `primary.base`, ignoring the theme's translucent `listMarker`.
    const result = { link: { color: linkColor }, ...incoming, listMarker: [{ color: primaryColor }, incoming?.listMarker] };
    prevStyles = { linkColor, primaryColor, incoming, result };
    return result;
  });
  let prevExtensions: { incoming: TextViewProps['extensions']; result: MarkdownExtension[] } | undefined;
  const extensions = computed(() => {
    const incoming = props.extensions;
    if (!incoming) return mermaidExtensions;
    if (prevExtensions && (prevExtensions.incoming === incoming || (prevExtensions.incoming && prevExtensions.incoming.length === incoming.length && prevExtensions.incoming.every((ext, i) => ext === incoming[i])))) {
      return prevExtensions.result;
    }
    const result = [...incoming, mermaidExtension];
    prevExtensions = { incoming, result };
    return result;
  });
  const document = computed(() => {
    const source = props.markdown ?? '';
    if (!props.referenceContext || !buildMessageReferenceParts(source, props.referenceContext)) return undefined;
    return decorateNativeMessageDocument(TextView.parse(source, options(), extensions()), props.referenceContext);
  });
  const tracking = computed(() => props.speechMessageID !== undefined && props.speech?.target() === props.speechMessageID);
  const indexed = computed(() => {
    if (!tracking() || !props.markdown) return;
    return indexSpeechDocument(document() ?? TextView.parse(props.markdown, options(), extensions()), props.markdown);
  });
  const passage = () => tracking() ? props.speech?.passage() : null;
  const marked = computed(() => { const value = passage(); return value ? indexed()?.(value) : undefined; });
  return <TextView {...props} options={options()} class={props.class} style={props.style}
    ref={props.onQuoteSelection ? view => { selectionView = view; } : props.ref}
    onSelectionChange={props.onQuoteSelection ? event => { if (selectionView) props.onQuoteSelection?.(selectionView, event.text); } : props.onSelectionChange}
    styles={styles()} classes={marked() ? { ...props.classes, highlight: `${props.classes?.highlight ?? ''} bg-voice-active-fill/35` } : props.classes}
    renderImage={props.renderImage} selectable={props.selectable} links={props.links} extensions={extensions()}
    markdown={marked() || document() ? undefined : props.markdown} document={marked() ?? document() ?? props.document}
    renderCustom={node => {
      if (node.name === speechAnchor) return <SpeechAnchor passage={passage()} follow={props.speechFollow} />;
      if (node.name === nativeReferenceNode) return <NativeMessageReference decoration={node.data as MessageReferenceDecoration} onOpenSkill={props.onOpenSkill} onOpenFile={props.onOpenReferenceFile} />;
      if (node.name === mermaidExtension.name) return <NativeMessageMermaid source={node.text ?? ''} meta={node.attributes?.meta} current={props.current} styles={props.styles} />;
      return props.renderCustom?.(node);
    }} />;
}

export function nativeQuoteBorderColor(): string {
  const scheme = colorScheme();
  const colors = (nativeAppearance.current()?.webTheme?.[scheme] ?? getDefaultTheme(scheme === 'dark')).colors;
  const candidate = colors.markdown?.blockquoteBorder || colors.interactive.border;
  if (candidate && /^#(?:[\da-f]{4}|[\da-f]{8})$/i.test(candidate)) {
    const alpha = candidate.length === 5
      ? parseInt(candidate[4] + candidate[4], 16) / 255
      : parseInt(candidate.slice(7, 9), 16) / 255;
    if (alpha < 0.35) {
      const hex = candidate.length === 5
        ? candidate[1] + candidate[1] + candidate[2] + candidate[2] + candidate[3] + candidate[3]
        : candidate.slice(1, 7);
      return `#${hex}73`;
    }
  }
  return candidate || String(token('border'));
}

export function NativeConversationMessageText(props: Parameters<typeof NativeMessageText>[0]) {
  const quoted = computed(() => splitQuotedConversationMessage(props.markdown ?? ''));
  return <If when={quoted()} else={<NativeMessageText {...props} />}>{value => <View onLayout={props.onLayout}>
    <View testID="conversation-quotes" class={value().body.trim() ? 'mb-2 gap-1' : 'gap-1'} accessibilityLabel={t('chat.message.conversationQuotesLabel')}>
      <Each of={value().quotes}>{(quote, index) => <View testID={`conversation-quote-${index()}`} class="border-l-2 border-border pl-3" style={{ borderLeftColor: nativeQuoteBorderColor() }}><Text class="text-muted-foreground" style={nativeChatTextStyle('meta')}>{quote()}</Text></View>}</Each>
    </View>
    <If when={!!value().body.trim()}><NativeMessageText {...props} markdown={value().body} onLayout={undefined} /></If>
  </View>}</If>;
}

function SpeechAnchor(props: { passage?: SpeechPassage | null; follow?: ReturnType<typeof createNativeSpeechFollow> }) {
  let view: ViewRef | null = null;
  const register = () => { const value = props.passage; if (view && value) props.follow?.anchor(view, value); };
  effect(register);
  return <View accessible={false} style={{ width: 0, height: 0, pointerEvents: 'none' }} ref={value => { view = value; register(); }} />;
}
