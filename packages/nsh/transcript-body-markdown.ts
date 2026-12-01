import { token } from 'nsh';
import type { TextViewStyles } from 'nsh/base';
import { nativeChatTextStyle, nativeCodeTextViewStyles } from './appearance';

export const nativeRemoteTranscriptMarkdownOptions = { links: false, html: false };

type TableVariant = 'reply' | 'framed';

export function nativeMarkdownTableStyles(body = nativeChatTextStyle('markdown'), variant: TableVariant = 'framed'): TextViewStyles {
  const border = token('border');
  const foreground = token('foreground');
  const tableGrid = { borderTopWidth: 0, borderLeftWidth: 0 };
  if (variant === 'reply') {
    // WebView's default assistant renderer uses text-sm and horizontal rules.
    const fontSize = 14;
    const typography = { fontSize, lineHeight: fontSize * 1.625 };
    return {
      // NSH already adds an 11.25pt gap between Markdown blocks.
      table: { ...typography, marginBottom: 3 },
      tableGrid,
      tableRow: { borderTopWidth: 1, borderColor: border },
      tableHead: { borderTopWidth: 0, backgroundColor: 'transparent' },
      tableCell: { padding: fontSize * 4 / 7, justifyContent: 'center', borderRightWidth: 0, borderBottomWidth: 0 },
      tableHeaderCell: { ...typography, fontWeight: 600, color: body.color ?? foreground },
    };
  }

  const divider = `color-mix(in srgb, ${border} 60%, transparent)`;
  const typography = { fontSize: body.fontSize, lineHeight: body.lineHeight };
  return {
    table: { ...typography, marginVertical: 14.4 },
    tableScroll: { borderWidth: 1, borderColor: `color-mix(in srgb, ${border} 80%, transparent)`, borderRadius: 12, backgroundColor: token('card'), overflow: 'hidden' },
    tableGrid,
    tableRow: { borderTopWidth: 1, borderColor: divider },
    tableHead: { borderTopWidth: 0, backgroundColor: `color-mix(in srgb, ${token('muted')} 55%, transparent)` },
    tableCell: { paddingHorizontal: 12, paddingVertical: 8, justifyContent: 'center', borderColor: divider, borderRightWidth: 1, borderBottomWidth: 0, color: `color-mix(in srgb, ${foreground} 90%, transparent)` },
    tableHeaderCell: { ...typography, fontWeight: 600, color: foreground },
  };
}

/** Match Web's list/row indent; intrinsic marker width keeps 10. from being ellipsized. */
export function nativeTranscriptMarkdownStyles(role: 'user' | 'assistant', compact = false, color?: string, tableVariant: TableVariant = role === 'assistant' ? 'reply' : 'framed'): TextViewStyles {
  const body = nativeChatTextStyle(role);
  const root = color === undefined ? body : { ...body, color };
  return {
    root,
    ...nativeCodeTextViewStyles(),
    ...nativeMarkdownTableStyles(root, tableVariant),
    orderedList: { paddingLeft: 19 },
    unorderedList: { paddingLeft: 18 },
    listItem: { paddingLeft: 1 },
    listMarker: { width: 'max-content', paddingRight: 0, marginRight: 6, textAlign: 'right', flexShrink: 0, fontSize: body.fontSize === undefined ? undefined : body.fontSize * .72, lineHeight: body.lineHeight },
    ...(compact ? { paragraph: { marginTop: 0, marginBottom: 0 } } : {}),
  };
}
