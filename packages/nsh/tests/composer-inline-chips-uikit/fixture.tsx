import { batch, cleanup, host, mount, signal, Text, View } from 'nsh';
import { Input } from 'nsh/base';
import { NativeComposerInlineChips } from '../../native-composer-inline-chips';
import { editNativeReferences, insertNativeReference, type ReferenceDocument } from '../../composer-references';
import { NativeMessageText } from '../../message-text';
import { nativeMessageReferenceContext } from '../../message-references';
import { insertAttachmentCitations, removeAttachmentCitation } from '../../composer-attachments';
import type { Attachment } from '../../model';

function Fixture() {
  const doc = signal<ReferenceDocument>({ text: '检查 ', references: [] }), active = signal(true), phase = signal(0);
  const files = signal<Attachment[]>([]);
  cleanup(host.on('fixture.chips.step', value => {
    const next = Number((value as { phase: number }).phase); phase.set(next);
    if (next === 1) doc.set(insertNativeReference(doc(), { kind: 'skill', value: 'review', label: 'review' }));
    if (next === 2) doc.set(insertNativeReference(doc(), { kind: 'file', value: 'notes.txt', label: 'notes.txt' }));
    if (next === 3) doc.set(editNativeReferences(doc(), doc().text.replace('@review', 'review')));
    if (next === 4) active.set(false);
    if (next === 5) active.set(true);
    if (next === 6) doc.set({ text: '完成', references: [] });
    if (next === 7) {
      const picked = insertAttachmentCitations(doc(), files(), [
        { uri: 'file:///fixture/diagram.png', name: 'diagram.png', mime: 'image/png' },
        { uri: 'file:///fixture/report.pdf', name: 'report.pdf', mime: 'application/pdf' },
      ]);
      batch(() => { doc.set(picked.document); files.set(picked.files); });
    }
    if (next === 8) batch(() => { doc.set(removeAttachmentCitation(doc(), 'diagram.png')); files.set(files().slice(1)); });
  }));
  return <View class="flex-1 bg-background p-5 gap-6" style={{ paddingTop: 80 }}>
    <Text class="text-xl font-semibold text-foreground">Native inline reference validation</Text>
    <Text testID="chip-phase" class="text-foreground">{`phase:${phase()}`}</Text>
    <View testID="chip-owner" class="bg-secondary rounded-xl p-3">
      <View testID="chip-editor" class={phase() === 7 ? 'min-h-40' : undefined}>
        <NativeComposerInlineChips ownerID="chip-editor" inputID="chip-input" textLength={doc().text.length} text={doc().text} attachments={files()} references={doc().references} active={active()} />
        <Input testID="chip-input" multiline value={doc().text} class="text-foreground min-h-20" style={{ fontSize: 18, lineHeight: 29, backgroundColor: 'transparent' }} onChange={event => doc.set(editNativeReferences(doc(), event.value))} />
      </View>
    </View>
    <NativeMessageText testID="chip-message" markdown="消息中的 **[skill:review]** 和 [photo.png]" referenceContext={nativeMessageReferenceContext([], '')} selectable class="text-foreground" />
  </View>;
}
mount(Fixture);
