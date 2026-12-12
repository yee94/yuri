import { token } from './appearance-colors';
import type { TextViewStyles } from 'nsh/base';
import { nativeChatTextStyle, nativeCodeTextViewStyles } from './appearance';

export const nativeRemoteTranscriptMarkdownOptions = { links: false, html: false };

/** Host `style` for assistant Markdown TextViews: keeps live text color so NSH host `SetStyle` never reverts `styles.root.color` to the mount-time theme. */
export function nativeAssistantMarkdownTextStyle(base = nativeChatTextStyle('markdown')): ReturnType<typeof nativeChatTextStyle> {
  return { ...base, color: nativeChatTextStyle('assistant').color ?? token('foreground') };
}
type TableVariant = 'reply' | 'framed';
const scaled = (size: number | undefined, factor: number) => size === undefined ? undefined : size * factor;

export function nativeMarkdownTableStyles(body = nativeChatTextStyle('markdown'), variant: TableVariant = 'framed'): TextViewStyles {
  const border = token('border'), foreground = token('foreground'), tableGrid = { borderTopWidth: 0, borderLeftWidth: 0 };
  if (variant === 'reply') {
    // WebView's default assistant renderer uses text-sm and horizontal rules.
    const fontSize = 14, typography = { fontSize, lineHeight: fontSize * 1.625 };
    return {
      // NSH already adds an 11.25pt gap between Markdown blocks.
      table: { ...typography, marginBottom: 3 }, tableGrid,
      tableRow: { borderTopWidth: 1, borderColor: border },
      tableHead: { borderTopWidth: 0, backgroundColor: 'transparent' },
      tableCell: { padding: fontSize * 4 / 7, justifyContent: 'center', borderRightWidth: 0, borderBottomWidth: 0 },
      tableHeaderCell: { ...typography, fontWeight: 600, color: body.color ?? foreground },
    };
  }
  const divider = `color-mix(in srgb, ${border} 60%, transparent)`, typography = { fontSize: body.fontSize, lineHeight: body.lineHeight };
  return {
    table: { ...typography, marginVertical: 14.4 }, tableGrid,
    tableScroll: { borderWidth: 1, borderColor: `color-mix(in srgb, ${border} 80%, transparent)`, borderRadius: 12, backgroundColor: token('card'), overflow: 'hidden' },
    tableRow: { borderTopWidth: 1, borderColor: divider },
    tableHead: { borderTopWidth: 0, backgroundColor: `color-mix(in srgb, ${token('muted')} 55%, transparent)` },
    tableCell: { paddingHorizontal: 12, paddingVertical: 8, justifyContent: 'center', borderColor: divider, borderRightWidth: 1, borderBottomWidth: 0, color: `color-mix(in srgb, ${foreground} 90%, transparent)` },
    tableHeaderCell: { ...typography, fontWeight: 600, color: foreground },
  };
}

/**
 * Match Web's list/row indent; intrinsic marker width keeps 10. from being ellipsized.
 * TextView's built-in item row uses logical `paddingStart` (1.4em) and the marker `paddingEnd` (6pt); a physical
 * `paddingLeft`/`paddingRight` loses to them, which stacked 18/19pt on top of the 21pt default.
 */
export function nativeTranscriptMarkdownStyles(role: 'user' | 'assistant', compact = false, color?: string, tableVariant: TableVariant = role === 'assistant' ? 'reply' : 'framed'): TextViewStyles {
  const body = nativeChatTextStyle(role), root = color === undefined ? body : { ...body, color };
  return {
    root, ...nativeCodeTextViewStyles(), ...nativeMarkdownTableStyles(root, tableVariant),
    // Markers inherit the list's font size and paragraphs restore the body's, so bullets and numbers can
    // match Chrome's `.72em` disc (≈3.3pt) and decimal (≈7.7pt wide); SF's `•` glyph is much smaller than the disc.
    orderedList: { paddingLeft: 19, fontSize: scaled(body.fontSize, .8) },
    unorderedList: { paddingLeft: 18, fontSize: scaled(body.fontSize, 1.3) },
    listItem: { paddingStart: 1 },
    listMarker: { width: 'max-content', paddingEnd: 0, marginRight: 6, textAlign: 'right', flexShrink: 0, lineHeight: body.lineHeight },
    // A task box is an empty view after `listMarker`; restore TextView's 15pt box and its row gap.
    taskMarker: { width: 15, marginRight: 0 },
    paragraph: { fontSize: body.fontSize, lineHeight: body.lineHeight, ...(compact ? { marginTop: 0, marginBottom: 0 } : {}) },
  };
}
