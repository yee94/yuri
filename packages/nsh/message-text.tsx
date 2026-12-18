import { cleanup, Clipboard, computed, effect, platform, signal, Text, untracked, View, type ViewRef } from 'nsh';
import { colorScheme, token } from './appearance-colors';
import { Button, HoverCard, TextView, type MarkdownExtension, type TextViewDocument, type TextViewProps, type TextViewRef, type TextViewSelectionEvent } from 'nsh/base';
import { buildMessageReferenceParts } from '../ui/src/lib/messages/references/detect';
import { getDefaultTheme } from '../ui/src/lib/theme/themes';
import { splitQuotedConversationMessage } from '../ui/src/stores/composerQuotes';
import type { MessageReferenceDecoration, MessageReferenceDetectContext } from '../ui/src/lib/messages/references/types';
import { Icon } from './Icon';
import { desktopGlassPopoverStyle } from './desktop-theme';
import { NativeAgentAvatar } from './agent-avatar';
import * as appearanceModule from './appearance';
import { nativeAppearance, nativeChatTextStyle } from './appearance';
import { referenceChipColors } from './composer-inline-chips';
import { decorateNativeMessageDocument, nativeReferenceLabel, nativeReferenceNode, nativeReferencePath } from './message-references';
import { NativeMessageMermaid } from './message-mermaid';
import { t } from './i18n';
import { indexSpeechDocument, speechAnchor } from './speech-document';
import type { SpeechPassage } from './speech-core';
import type { createNativeSpeechFollow, NativeSpeech } from './speech';
import type { TranscriptPartSearchHighlight } from './transcript-search';
import {
  highlightTextViewDocument,
  resolveTranscriptFindHighlightColors,
  splitPlainTextForSearch,
  TRANSCRIPT_FIND_ANCHOR,
} from './transcript-search-document';
import {
  applyStreamFadeToDocument,
  createStreamFadeFrameDriver,
  createStreamTextFadeTracker,
  indexDocumentForStreamFade,
  isStreamFadeEnvironmentLive,
  parseFadeColor,
  resolveStreamFadeFrameMs,
  sameStreamFadeRuns,
  STREAM_FADE_MAX_DOC_BLOCKS,
  STREAM_FADE_MAX_DOC_CHARS,
  streamFadeNow,
  type IndexedFadeDocument,
  type StreamFadePalette,
  type StreamFadeRun,
  type StreamFadeSyncMode,
} from './stream-text-fade';

const mermaidExtension: MarkdownExtension = { name: 'yuri-mermaid', language: 'mermaid' };
const mermaidExtensions = [mermaidExtension];
const defaultMarkdownOptions: NonNullable<TextViewProps['options']> = { math: true };
const searchMarkdownOptions: NonNullable<TextViewProps['options']> = { math: true, preserveLineBreaks: true, streaming: false };

/** Parses Markdown using the exact options/extensions of `NativeMessageText` so search counts match highlights 1:1. */
export function parseNativeMessageMarkdown(markdown: string): TextViewDocument | null {
  if (!markdown || typeof TextView?.parse !== 'function') return null;
  try {
    return TextView.parse(markdown, searchMarkdownOptions, mermaidExtensions);
  } catch {
    return null;
  }
}
const mergedOptionsCache = new WeakMap<object, NonNullable<TextViewProps['options']>>();
const themeColors = () => {
  const s = colorScheme(), appearance = nativeAppearance.current(), wt = appearance?.webTheme?.[s];
  let builtIn: ReturnType<typeof getDefaultTheme> | undefined;
  if (!wt || wt.metadata?.variant !== s) {
    try {
      const resolveBuiltIn = (appearanceModule as {
        resolveBuiltInNativeTheme?: (id: string | undefined, variant: 'light' | 'dark') => ReturnType<typeof getDefaultTheme> | undefined;
      }).resolveBuiltInNativeTheme;
      builtIn = typeof resolveBuiltIn === 'function' ? resolveBuiltIn(appearance?.themeIDs?.[s], s) : undefined;
    } catch {
      builtIn = undefined;
    }
  }
  const resolved = wt && wt.metadata?.variant === s ? wt : builtIn ?? getDefaultTheme(s === 'dark');
  return resolved.colors;
};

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

function extractStyleMetric(style: unknown, key: 'fontSize' | 'lineHeight'): number | undefined {
  if (!style) return undefined;
  if (typeof style === 'function') return extractStyleMetric((style as () => unknown)(), key);
  if (Array.isArray(style)) {
    for (let i = style.length - 1; i >= 0; i--) {
      const found = extractStyleMetric(style[i], key);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (typeof style === 'object') {
    const value = (style as Record<string, unknown>)[key];
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
  }
  return undefined;
}

export function NativeMessageReference(props: { decoration: MessageReferenceDecoration; rawText?: string; textMetrics?: { fontSize?: number; lineHeight?: number }; toneColor?: string; onOpenSkill?: (name: string) => void; onOpenFile?: (path: string) => void; onOpenSession?: (sessionId: string, directory?: string) => void }) {
  const color = () => {
    if (props.toneColor) return props.toneColor;
    const scheme = colorScheme(), appearance = nativeAppearance.current(), wt = appearance?.webTheme?.[scheme];
    let resolved = wt && wt.metadata?.variant === scheme ? wt : undefined;
    if (!resolved) {
      try {
        const resolveBuiltIn = (appearanceModule as {
          resolveBuiltInNativeTheme?: (id: string | undefined, variant: 'light' | 'dark') => ReturnType<typeof getDefaultTheme> | undefined;
        }).resolveBuiltInNativeTheme;
        resolved = typeof resolveBuiltIn === 'function' ? resolveBuiltIn(appearance?.themeIDs?.[scheme], scheme) : undefined;
      } catch {
        resolved = undefined;
      }
    }
    const colors = referenceChipColors(resolved, scheme === 'dark');
    return props.decoration.kind === 'skill' ? colors.skill : colors.primary;
  };
  const iconName = () => {
    if (props.decoration.icon) return props.decoration.icon;
    if (props.decoration.kind === 'agent') return 'ai-agent' as const;
    if (props.decoration.kind === 'file') return (props.decoration.path || props.decoration.label).endsWith('/') ? 'folder' as const : 'file' as const;
    if (props.decoration.kind === 'attachment') return 'attachment-2' as const;
    return null;
  };
  const copyPrefix = () => {
    switch (props.decoration.kind) {
      case 'agent':
      case 'session':
      case 'file':
        return '@';
      case 'skill':
        return props.decoration.label.startsWith('/') ? '/' : '@';
      case 'command':
        return '/';
      default:
        return '';
    }
  };
  const interactive = () => Boolean(
    (props.decoration.skillName && props.onOpenSkill)
    || (props.decoration.kind === 'file' && props.decoration.path && props.onOpenFile)
    || (props.decoration.kind === 'session' && props.decoration.sessionId && props.onOpenSession),
  );
  const labelStyle = () => {
    const base = nativeChatTextStyle('user');
    const fontSize = props.textMetrics?.fontSize ?? base.fontSize;
    const lineHeight = props.textMetrics?.lineHeight ?? (props.textMetrics?.fontSize !== undefined ? undefined : base.lineHeight);
    return { ...base, ...(fontSize !== undefined ? { fontSize } : {}), ...(lineHeight !== undefined ? { lineHeight } : {}), color: color(), flexShrink: 1 };
  };
  const iconSize = () => (props.textMetrics?.fontSize ?? nativeChatTextStyle('user').fontSize ?? 14) * .875;
  const label = () => nativeReferenceLabel(props.decoration);
  const agentName = () => props.decoration.kind === 'agent' ? (props.decoration.agentName || label()).replace(/^@/, '').trim() : '';
  const copyValue = () => props.rawText || (props.decoration.kind === 'file' ? props.decoration.label : `${copyPrefix()}${label()}`);
  const chip = () => <View testID={`message-reference-${props.decoration.kind}`} class="flex-row items-center"
    style={{ gap: 3, maxWidth: '100%', verticalAlign: 'baseline' }}
    copyText={copyValue()}
    role={interactive() ? 'button' : undefined}
    accessibilityLabel={props.decoration.label}
    onPress={interactive() ? () => {
      if (props.decoration.skillName) props.onOpenSkill?.(props.decoration.skillName);
      if (props.decoration.kind === 'file' && props.decoration.path) props.onOpenFile?.(props.decoration.path);
      if (props.decoration.kind === 'session' && props.decoration.sessionId) props.onOpenSession?.(props.decoration.sessionId, props.decoration.sessionDirectory);
    } : undefined}>
    <If when={!!agentName()} else={<If when={!!iconName()}><Icon name={iconName()!} size={iconSize()} color={color()} /></If>}>
      <NativeAgentAvatar name={agentName()} size={iconSize()} radius={2.5} fallback={<Icon name="ai-agent" size={iconSize()} color={color()} />} />
    </If>
    <Text style={labelStyle()}>{label()}</Text>
  </View>;
  const path = () => nativeReferencePath(props.decoration, props.rawText);
  if (!platform?.desktop || !path()) return chip();
  const feedback = signal<'sidebarFilesTree.toast.pathCopied' | 'sidebarFilesTree.toast.copyFailed' | null>(null);
  return <HoverCard placement="top" align="start" offset={7} trigger={chip()} openDelay={350} onClose={() => feedback.set(null)}
    popupStyle={{ ...desktopGlassPopoverStyle(11), borderWidth: 0, maxWidth: 324 }}>
    <Button testID="message-reference-copy-path" class="flex-row items-center min-h-0" accessibilityLabel={t(feedback() ?? 'sidebarFilesTree.menu.copyPath')}
      style={{ gap: 10, paddingHorizontal: 12, paddingVertical: 8 }} onPress={async () => {
      const value = path();
      if (!value) return;
      try { await Clipboard.writeText(value); feedback.set('sidebarFilesTree.toast.pathCopied'); }
      catch { feedback.set('sidebarFilesTree.toast.copyFailed'); }
    }}>
      <Text style={{ flexShrink: 1, fontSize: 11, lineHeight: 15, color: token('foreground') }}>{path()}</Text>
      <Icon name={feedback() === 'sidebarFilesTree.toast.pathCopied' ? 'check' : feedback() ? 'error-warning-fill' : 'file-copy'} size={14} color={feedback() === 'sidebarFilesTree.toast.copyFailed' ? token('destructive') : token('muted-foreground')} />
    </Button>
  </HoverCard>;
}

function extractStyleColor(style: unknown): string | undefined {
  if (!style) return undefined;
  if (typeof style === 'function') return extractStyleColor((style as () => unknown)());
  if (Array.isArray(style)) {
    for (let i = style.length - 1; i >= 0; i--) {
      const found = extractStyleColor(style[i]);
      if (found) return found;
    }
    return undefined;
  }
  if (typeof style === 'object') {
    const color = (style as { color?: unknown }).color;
    return typeof color === 'string' ? color : undefined;
  }
  return undefined;
}

/** Keeps the cheap native Markdown path when there are no reference decorations or active stream fades. */
export function NativeMessageText(props: TextViewProps & {
  referenceContext?: MessageReferenceDetectContext; referenceToneColor?: string; onOpenSkill?: (name: string) => void; onOpenReferenceFile?: (path: string) => void; onOpenSession?: (sessionId: string, directory?: string) => void;
  current?: () => boolean; speech?: NativeSpeech; speechMessageID?: string; speechFollow?: ReturnType<typeof createNativeSpeechFollow>;
  onQuoteSelection?: (source: TextViewRef, text: string, event?: TextViewSelectionEvent) => void;
  streamFade?: boolean; streamFadeInitial?: boolean; streamFadeKey?: string; streamFadeTone?: 'foreground' | 'muted';
  searchHighlight?: TranscriptPartSearchHighlight;
}) {
  let selectionView: TextViewRef | undefined;
  let lastSearchParsed: { source: string; options: unknown; extensions: unknown; doc: TextViewDocument } | undefined;
  cleanup(() => {
    lastSearchParsed = undefined;
    if (selectionView) props.onQuoteSelection?.(selectionView, '');
  });
  const options = computed((previous: NonNullable<TextViewProps['options']> | undefined): NonNullable<TextViewProps['options']> => {
    const incoming = props.options;
    if (!incoming) return defaultMarkdownOptions;
    const cached = mergedOptionsCache.get(incoming);
    if (cached) return cached;
    if (previous && sameMergedOptions(previous as Record<string, unknown>, incoming as Record<string, unknown>)) return previous;
    const next = { math: true, ...incoming };
    mergedOptionsCache.set(incoming, next);
    return next;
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
  const referenceDocument = computed(() => {
    if (!props.referenceContext) return undefined;
    const source = props.markdown ?? '';
    return buildMessageReferenceParts(source, props.referenceContext)
      ? decorateNativeMessageDocument(TextView.parse(source, options(), extensions()), props.referenceContext) : undefined;
  });
  const searchHighlighted = computed(() => {
    const sh = props.searchHighlight;
    if (!sh || !sh.query.trim()) {
      lastSearchParsed = undefined;
      return undefined;
    }
    let baseDoc = props.document ?? referenceDocument();
    if (!baseDoc) {
      const source = props.markdown ?? '';
      if (!source || typeof TextView?.parse !== 'function') return undefined;
      const opts = options();
      const exts = extensions();
      if (lastSearchParsed && lastSearchParsed.source === source && lastSearchParsed.options === opts && lastSearchParsed.extensions === exts) {
        baseDoc = lastSearchParsed.doc;
      } else {
        baseDoc = TextView.parse(source, opts, exts);
        lastSearchParsed = { source, options: opts, extensions: exts, doc: baseDoc };
      }
    }
    const result = highlightTextViewDocument(baseDoc, sh.query, {
      activeOccurrence: sh.activeOccurrence,
      colors: resolveTranscriptFindHighlightColors(colorScheme() === 'dark'),
      anchorName: TRANSCRIPT_FIND_ANCHOR,
    });
    return result.matchCount > 0 ? result : undefined;
  });
  const tracking = computed(() => props.speechMessageID !== undefined && props.speech?.target() === props.speechMessageID);
  const hasInlineViewRisk = computed(() => {
    if (platform?.os !== 'macos') return false;
    if (referenceDocument() || props.document || props.renderCustom || tracking() || searchHighlighted()?.hasActiveAnchor) return true;
    const source = props.markdown ?? '';
    if (!source) return false;
    const opts = options();
    if (opts.math !== false && (source.includes('$') || source.includes('\\('))) return true;
    if (source.includes('![')) return true;
    if (opts.html !== false && /<img\b/i.test(source)) return true;
    return false;
  });
  let prevStyles: { linkColor: string; primaryColor: string; incoming: TextViewProps['styles']; inlineViews: boolean; result: TextViewProps['styles'] } | undefined;
  const styles = computed(() => {
    const { markdown, primary } = themeColors();
    const linkColor = markdown?.link || primary.base;
    const primaryColor = primary.base;
    const incoming = props.styles;
    const inlineViews = hasInlineViewRisk();
    if (prevStyles && prevStyles.linkColor === linkColor && prevStyles.primaryColor === primaryColor && prevStyles.incoming === incoming && prevStyles.inlineViews === inlineViews) {
      return prevStyles.result;
    }
    // WebView paints `li::marker` in solid `primary.base`, ignoring the theme's translucent `listMarker`.
    const result: TextViewProps['styles'] = { link: { color: linkColor }, ...incoming, listMarker: [{ color: primaryColor }, incoming?.listMarker] };
    // On AppKit an unclipped paragraph with an inline view can lose its entire text layer.
    if (inlineViews) result.paragraph = [incoming?.paragraph, { overflow: 'hidden' }];
    prevStyles = { linkColor, primaryColor, incoming, inlineViews, result };
    return result;
  });
  const indexed = computed(() => tracking() && props.markdown
    ? indexSpeechDocument(referenceDocument() ?? TextView.parse(props.markdown, options(), extensions()), props.markdown) : undefined);
  const passage = () => tracking() ? props.speech?.passage() : null;
  const marked = computed(() => { const value = passage(); return value ? indexed()?.(value) : undefined; });

  const fadeTracker = createStreamTextFadeTracker();
  const fadeSettling = signal(false);
  let streamBlockCount = 0;
  let streamCharCount = 0;
  let oversizedKey: string | undefined;
  let lastParsed: { source: string; options: unknown; extensions: unknown; result: IndexedFadeDocument } | undefined;
  let lastFaded: { doc: IndexedFadeDocument; palette: StreamFadePalette; runs: StreamFadeRun[]; result: ReturnType<typeof applyStreamFadeToDocument> } | undefined;
  const fadeDriver = createStreamFadeFrameDriver(() =>
    resolveStreamFadeFrameMs(streamBlockCount, streamCharCount),
  );
  cleanup(() => { fadeTracker.reset(); lastParsed = undefined; lastFaded = undefined; });

  const streamFadeEnvReady = computed(() =>
    !props.document
      && !referenceDocument()
      && !marked()
      && !searchHighlighted()
      && isStreamFadeEnvironmentLive(props.current),
  );
  const streamFadeMode = computed<StreamFadeSyncMode>(() => {
    if (!streamFadeEnvReady()) return false;
    if (props.streamFade === true) return true;
    return fadeSettling() ? 'finishing' : false;
  });
  const streamFadeActive = computed(() => streamFadeMode() !== false);
  const streamIndexed = computed(() => {
    if (!streamFadeActive()) {
      lastParsed = undefined;
      return undefined;
    }
    const key = props.streamFadeKey;
    if (oversizedKey !== undefined && oversizedKey === key) return undefined;
    const source = props.markdown ?? '';
    if (!source) return undefined;
    streamCharCount = source.length;
    if (source.length > STREAM_FADE_MAX_DOC_CHARS) {
      oversizedKey = key;
      lastParsed = undefined;
      return undefined;
    }
    const opts = options();
    const exts = extensions();
    if (lastParsed && lastParsed.source === source && lastParsed.options === opts && lastParsed.extensions === exts) {
      return lastParsed.result;
    }
    const parsed = TextView.parse(source, opts, exts);
    streamBlockCount = parsed.blocks.length;
    if (parsed.blocks.length > STREAM_FADE_MAX_DOC_BLOCKS) {
      oversizedKey = key;
      lastParsed = undefined;
      return undefined;
    }
    oversizedKey = undefined;
    const result = indexDocumentForStreamFade(parsed);
    lastParsed = { source, options: opts, extensions: exts, result };
    return result;
  });
  const fadePalette = computed<StreamFadePalette | null>(() => {
    if (!streamFadeActive()) return null;
    const colors = themeColors();
    const muted = props.streamFadeTone === 'muted' || (typeof props.class === 'string' && props.class.includes('text-muted-foreground'));
    const explicit = extractStyleColor(props.styles?.root) ?? extractStyleColor(props.style);
    const textColor =
      parseFadeColor(explicit)
      ?? parseFadeColor(muted ? token('muted-foreground') : token('foreground'))
      ?? parseFadeColor(muted ? colors.surface.mutedForeground : colors.surface.foreground);
    if (!textColor) return null;
    const linkColor =
      parseFadeColor(colors.markdown?.link)
      ?? parseFadeColor(colors.primary.base)
      ?? textColor;
    return { text: textColor, link: linkColor };
  });
  const streamSync = computed(() => {
    const mode = streamFadeMode();
    const key = props.streamFadeKey;
    const doc = streamIndexed();
    const now = streamFadeNow();
    if (mode === false || !doc) {
      lastFaded = undefined;
      fadeTracker.sync(doc?.plainText ?? '', false, now, key);
      return null;
    }
    const active = fadeTracker.sync(doc.plainText, mode, now, key, props.streamFadeInitial === true);
    return active ? { doc, now, tick: untracked(fadeDriver.frame) } : null;
  });
  const fadedDocument = computed(() => {
    const synced = streamSync();
    if (!synced) { lastFaded = undefined; return undefined; }
    const palette = fadePalette();
    if (!palette) { lastFaded = undefined; return undefined; }
    const tick = fadeDriver.frame();
    const now = tick === synced.tick ? synced.now : streamFadeNow();
    const runs = fadeTracker.sample(now);
    if (!runs.length) { lastFaded = undefined; return undefined; }
    if (
      lastFaded
      && lastFaded.doc === synced.doc
      && lastFaded.palette === palette
      && sameStreamFadeRuns(lastFaded.runs, runs)
    ) {
      return lastFaded.result;
    }
    const result = applyStreamFadeToDocument(synced.doc, runs, palette);
    lastFaded = { doc: synced.doc, palette, runs, result };
    return result;
  });
  effect(() => {
    const mode = streamFadeMode();
    const synced = streamSync();
    const doc = fadedDocument();
    untracked(() => {
      const hasMore = Boolean(synced && doc && fadeTracker.hasActive(streamFadeNow()));
      if (mode === true) {
        if (!fadeSettling()) fadeSettling.set(true);
      } else if (!hasMore && fadeSettling()) {
        fadeSettling.set(false);
      }
      if (hasMore) {
        fadeDriver.ensureRunning(() => streamFadeMode() !== false && fadeTracker.hasActive(streamFadeNow()));
      } else {
        fadeDriver.stop();
      }
    });
  });

  const referenceTextMetrics = () => {
    const resolvedStyles = styles();
    const fontSize = extractStyleMetric(resolvedStyles?.paragraph, 'fontSize') ?? extractStyleMetric(resolvedStyles?.root, 'fontSize') ?? extractStyleMetric(props.style, 'fontSize');
    const lineHeight = extractStyleMetric(resolvedStyles?.paragraph, 'lineHeight') ?? extractStyleMetric(resolvedStyles?.root, 'lineHeight') ?? extractStyleMetric(props.style, 'lineHeight');
    return fontSize !== undefined || lineHeight !== undefined ? { fontSize, lineHeight } : undefined;
  };
  const document = computed(() => searchHighlighted()?.document ?? referenceDocument() ?? fadedDocument());
  return <TextView {...props} options={options()} styles={styles()} extensions={extensions()}
    ref={props.onQuoteSelection ? view => { selectionView = view; } : props.ref}
    onSelectionChange={props.onQuoteSelection ? event => { if (selectionView) props.onQuoteSelection?.(selectionView, event.text, event); } : props.onSelectionChange}
    classes={marked() ? { ...props.classes, highlight: `${props.classes?.highlight ?? ''} bg-voice-active-fill/35` } : props.classes}
    markdown={marked() || document() ? undefined : props.markdown} document={marked() ?? document() ?? props.document}
    renderCustom={node => node.name === speechAnchor ? <SpeechAnchor passage={passage()} follow={props.speechFollow} />
      : node.name === TRANSCRIPT_FIND_ANCHOR ? <TranscriptFindAnchor anchorKey={props.searchHighlight?.anchorKey} onAnchor={props.searchHighlight?.onAnchor} />
      : node.name === nativeReferenceNode ? <NativeMessageReference decoration={node.data as MessageReferenceDecoration} rawText={node.text} textMetrics={referenceTextMetrics()} toneColor={props.referenceToneColor} onOpenSkill={props.onOpenSkill} onOpenFile={props.onOpenReferenceFile} onOpenSession={props.onOpenSession} />
      : node.name === mermaidExtension.name ? <NativeMessageMermaid source={node.text ?? ''} meta={node.attributes?.meta} current={props.current} styles={props.styles} />
      : props.renderCustom?.(node)} />;
}

export function nativeQuoteBorderColor(): string {
  const colors = themeColors(), candidate = colors.markdown?.blockquoteBorder || colors.interactive.border;
  if (candidate && /^#(?:[\da-f]{4}|[\da-f]{8})$/i.test(candidate)) {
    const short = candidate.length === 5;
    const alpha = parseInt(short ? candidate[4] + candidate[4] : candidate.slice(7, 9), 16) / 255;
    if (alpha < 0.35) return `#${short ? candidate[1] + candidate[1] + candidate[2] + candidate[2] + candidate[3] + candidate[3] : candidate.slice(1, 7)}73`;
  }
  return candidate || String(token('border'));
}

export function NativeConversationMessageText(props: Parameters<typeof NativeMessageText>[0]) {
  const quoted = computed(() => splitQuotedConversationMessage(props.markdown ?? ''));
  const quoteSearch = computed(() => {
    const value = quoted();
    const sh = props.searchHighlight;
    if (!value || !sh || !sh.query.trim()) return null;
    const dark = colorScheme() === 'dark';
    const colors = resolveTranscriptFindHighlightColors(dark);
    const activeInk = dark ? '#1f1e1c' : '#f4f3f0';
    let offset = 0;
    const perQuote = value.quotes.map(quote => {
      const localActive = sh.activeOccurrence !== null ? sh.activeOccurrence - offset : null;
      const split = splitPlainTextForSearch(quote, sh.query, localActive);
      offset += split.matchCount;
      return split;
    });
    const bodyActive = sh.activeOccurrence !== null && sh.activeOccurrence >= offset
      ? sh.activeOccurrence - offset
      : null;
    return {
      colors,
      activeInk,
      perQuote,
      bodyHighlight: {
        ...sh,
        activeOccurrence: bodyActive,
      } satisfies TranscriptPartSearchHighlight,
    };
  });
  return <If when={quoted()} else={<NativeMessageText {...props} />}>{value => <View onLayout={props.onLayout}>
    <View testID="conversation-quotes" class={value().body.trim() ? 'mb-2 gap-1' : 'gap-1'} accessibilityLabel={t('chat.message.conversationQuotesLabel')}>
      <Each of={value().quotes}>{(quote, index) => {
        const split = () => quoteSearch()?.perQuote[index()] ?? null;
        return <View testID={`conversation-quote-${index()}`} class="border-l-2 border-border pl-3" style={{ borderLeftColor: nativeQuoteBorderColor() }}>
          <If when={split()?.segments} else={<Text class="text-muted-foreground" style={nativeChatTextStyle('meta')}>{quote()}</Text>}>
            {segments => (
              <Text class="text-muted-foreground" style={nativeChatTextStyle('meta')}>
                <Each of={segments()}>{seg => (
                  <>
                    <If when={seg().anchor}>
                      <TranscriptFindAnchor anchorKey={props.searchHighlight?.anchorKey} onAnchor={props.searchHighlight?.onAnchor} />
                    </If>
                    <Text
                      style={seg().matched ? {
                        backgroundColor: seg().active ? quoteSearch()!.colors.active : quoteSearch()!.colors.match,
                        color: seg().active ? quoteSearch()!.activeInk : '#1f1e1c',
                        ...(seg().active ? { textDecorationLine: 'underline' as const } : {}),
                      } : undefined}
                    >
                      {seg().text}
                    </Text>
                  </>
                )}</Each>
              </Text>
            )}
          </If>
        </View>;
      }}</Each>
    </View>
    <If when={!!value().body.trim()}><NativeMessageText {...props} markdown={value().body} searchHighlight={quoteSearch()?.bodyHighlight ?? props.searchHighlight} onLayout={undefined} /></If>
  </View>}</If>;
}

function SpeechAnchor(props: { passage?: SpeechPassage | null; follow?: ReturnType<typeof createNativeSpeechFollow> }) {
  let view: ViewRef | null = null;
  const register = () => { const value = props.passage; if (view && value) props.follow?.anchor(view, value); };
  effect(register);
  return <View accessible={false} style={{ width: 0, height: 0, pointerEvents: 'none' }} ref={value => { view = value; register(); }} />;
}

export function TranscriptFindAnchor(props: { anchorKey?: string; onAnchor?: (view: ViewRef | null, key: string) => void }) {
  let view: ViewRef | null = null;
  let registeredKey: string | undefined;
  const sync = () => {
    const key = props.anchorKey;
    if (registeredKey && registeredKey !== key) {
      props.onAnchor?.(null, registeredKey);
      registeredKey = undefined;
    }
    if (view && key) {
      registeredKey = key;
      props.onAnchor?.(view, key);
    }
  };
  effect(sync);
  cleanup(() => {
    if (registeredKey) {
      props.onAnchor?.(null, registeredKey);
      registeredKey = undefined;
    }
  });
  return <View accessible={false} style={{ width: 0, height: 0, pointerEvents: 'none' }} ref={value => { view = value; sync(); }} />;
}
