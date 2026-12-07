import { batch, mount, signal, Text, View, type InputRef } from 'nsh';
import { Button, Input } from 'nsh/base';
import { createNativeReferenceKeyboard } from './composer-reference-keyboard-native';
import { editNativeReferences, insertNativeReference, type ReferenceDocument, type ReferenceKind } from './composer-references';
import { insertAttachmentCitations, reconcileAttachmentCitations } from './composer-attachments';
import type { Attachment } from './model';

function Fixture() {
  const doc = signal<ReferenceDocument>({ text: '', references: [] }), selection = signal({ start: 0, end: 0 });
  const suffix = signal(true);
  const files = signal<Attachment[]>([]);
  const keyboard = createNativeReferenceKeyboard({ active: () => true, scope: () => ({ host: 'fixture', draft: 'delete', directory: '/work' }),
    text: () => doc().text, references: () => doc().references, insert: () => false,
    editAttachmentCitations(next, opts) {
      const change = reconcileAttachmentCitations(doc(), next, files(), opts);
      if (change) files.set(change.files);
      return change;
    } });
  let input: InputRef | undefined;
  const seed = (kind: ReferenceKind, composing = false) => {
    const value = insertNativeReference({ text: '前 ', references: [] }, { kind, value: kind, label: 'review' });
    doc.set({ ...value, text: suffix() ? value.text + '后' : value.text.trimEnd() });
    input?.focus(); keyboard.onFocus(); input?.setSelection(value.references[0].end);
    keyboard.onCompositionChange({ composing });
  };
  const seedAttachment = () => {
    const picked = insertAttachmentCitations({ text: suffix() ? '前 后' : '前', references: [] }, [],
      [{ uri: 'file:///fixture/diagram.png', name: 'diagram.png', mime: 'image/png' }], { start: suffix() ? 2 : 1, end: suffix() ? 2 : 1 });
    batch(() => { files.set(picked.files); doc.set({ ...picked.document, text: suffix() ? picked.document.text : picked.document.text.trimEnd() }); });
    keyboard.onCompositionChange({ composing: false });
    input?.focus();
  };
  return <View class="flex-1 bg-background p-4" style={{ paddingTop: 60 }}>
    <Input testID="atomic-input" multiline value={doc().text} selectedRange={keyboard.selectedRange()} ref={node => { input = node; keyboard.ref(node); }}
      onFocus={keyboard.onFocus} onBlur={keyboard.onBlur} onCompositionChange={keyboard.onCompositionChange}
      onSelectionChange={value => { selection.set(value); keyboard.onSelectionChange(value); }}
      onChange={event => { doc.set(editNativeReferences(doc(), keyboard.beforeChange(event.value) ?? event.value)); keyboard.refresh(); }} />
    <Text>{`refs:${doc().references.length}`}</Text><Text>{`files:${files().length}`}</Text><Text>{`caret:${selection().start}:${selection().end}`}</Text>
    <Each of={['skill', 'file', 'directory', 'agent', 'session'] as const}>{kind => <Button testID={`seed-${kind()}`} onPress={() => seed(kind())}><Text>{kind()}</Text></Button>}</Each>
    <Button testID="seed-composing" onPress={() => seed('skill', true)}><Text>Composing</Text></Button>
    <Button testID="seed-attachment" onPress={seedAttachment}><Text>Attachment</Text></Button>
    <Button testID="place-caret" onPress={() => { input?.focus(); input?.setSelection(doc().references[0]?.end ?? doc().text.indexOf(']') + 1); }}><Text>Place caret</Text></Button>
    <Button testID="without-suffix" onPress={() => suffix.set(false)}><Text>No suffix</Text></Button>
  </View>;
}
mount(Fixture);
