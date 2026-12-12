import { expect, test, vi } from 'vitest';

vi.mock('nsh', () => ({ token: (name: string) => ({ border: '#808080', foreground: '#222222', card: '#ffffff', muted: '#eeeeee' })[name] }));
vi.mock('./appearance', () => ({
  nativeChatTextStyle: (role: string) => role === 'code' ? { fontSize: 13, fontFamily: 'monospace' } : { fontSize: 15.75, lineHeight: 25.59375 },
  nativeCodeTextViewStyles: () => ({ code: { fontSize: '1em', fontFamily: 'monospace' }, codeBlockCode: { fontSize: 13, fontFamily: 'monospace', lineHeight: 20 } }),
}));
import { nativeTranscriptMarkdownStyles } from './transcript-body-markdown';

test('list geometry matches Web 19/18px gutters and 1px item inset without narrowing native marker text boxes', () => {
  const styles = nativeTranscriptMarkdownStyles('assistant');
  expect(styles.orderedList).toEqual({ paddingLeft: 19, fontSize: 15.75 * .8 });
  expect(styles.unorderedList).toEqual({ paddingLeft: 18, fontSize: 15.75 * 1.3 });
  expect(styles.listItem).toEqual({ paddingStart: 1 });
  expect(styles.paragraph).toEqual({ fontSize: 15.75, lineHeight: 25.59375 });
  expect(styles.listMarker).toMatchObject({ width: 'max-content', paddingEnd: 0, marginRight: 6, lineHeight: 25.59375 });
  expect(styles.listMarker).not.toHaveProperty('fontSize');
  expect(styles.taskMarker).toEqual({ width: 15, marginRight: 0 });
  expect(styles.code).toEqual({ fontSize: '1em', fontFamily: 'monospace' });
  expect(styles.codeBlockCode).toEqual({ fontSize: 13, fontFamily: 'monospace', lineHeight: 20 });
  expect(nativeTranscriptMarkdownStyles('user', true).paragraph).toEqual({ ...styles.paragraph, marginTop: 0, marginBottom: 0 });
});

test('reply tables use the WebView horizontal rules and framed tables use the mobile Markdown surface', () => {
  const reply = nativeTranscriptMarkdownStyles('assistant', false, '#444444');
  expect(reply.tableScroll).toBeUndefined();
  expect(reply.tableCell).toMatchObject({ padding: 8, borderRightWidth: 0, borderBottomWidth: 0 });
  expect(reply.tableHead).toMatchObject({ backgroundColor: 'transparent', borderTopWidth: 0 });
  expect(reply.tableRow).toMatchObject({ borderTopWidth: 1, borderColor: '#808080' });
  expect(reply.tableHeaderCell).toMatchObject({ fontWeight: 600, color: '#444444', fontSize: 14, lineHeight: 22.75 });

  const framed = nativeTranscriptMarkdownStyles('user');
  expect(framed.tableScroll).toMatchObject({ borderRadius: 12, backgroundColor: '#ffffff', overflow: 'hidden' });
  expect(framed.tableCell).toMatchObject({ paddingHorizontal: 12, paddingVertical: 8 });
  expect(framed.tableHeaderCell).toMatchObject({ fontWeight: 600, fontSize: 15.75, lineHeight: 25.59375 });
  expect(nativeTranscriptMarkdownStyles('assistant', false, undefined, 'framed').tableScroll).toEqual(framed.tableScroll);
});
