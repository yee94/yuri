import { describe, expect, it, vi } from 'vitest';

vi.mock('nsh', () => ({ host: { available: () => true, call: vi.fn() } }));

import { composerSourceFromMessage, restoreNativeComposer } from './composer-restoration';
import { nativeUserCopyText } from './transcript-body-model';
import { compileNativeReferences, editNativeReferences, validateNativeReferences } from './composer-references';
import { buildInlineChips } from './composer-inline-chips';
import { promptAttachmentReferenceReminder } from './attachments';
import { inboxDraft } from './inbox';
import { messageFrom } from './model';
import { nativeMessageReferenceContext } from './message-references';
import { nativeTimelineEntries } from './chat-timeline-model';
import { buildSessionMentionInstruction } from '../ui/src/composer/session-mention-instruction';

const directory = '/work/repo';
const scope = { host: 'h', draft: 'd', directory };
const card = (id: string, title: string) => buildSessionMentionInstruction([{ id, title, directory: '/other', messages: [] }])!;
const fileAt = (path: string, mime = 'text/plain') => ({ uri: `file://${path.split('/').map(encodeURIComponent).join('/')}`, name: path.split('/').pop()!, mime });
const authored = `问下 @中文 会话标题 和 [skill:review]，让 @build 看 @docs/my file.md 以及 @src/ 。`;
const files = [fileAt('/work/repo/docs/my file.md'), fileAt('/work/repo/src', 'application/x-directory'), fileAt('/work/repo/extra.pdf')];

describe('native composer restoration', () => {
  it('rebuilds all five reference domains and compiles back to the same wire semantics', () => {
    const restored = restoreNativeComposer({ text: `${authored}\n${card('ses_1', '中文 会话标题')}`, files, agents: [{ name: 'build' }], directory });
    expect(restored.text).toBe('问下 @中文 会话标题 和 @review，让 @build 看 @docs/my file.md 以及 @src/ 。');
    expect(restored.references.map(r => [r.kind, r.value, r.display])).toEqual([
      ['session', 'ses_1', '@中文 会话标题'], ['skill', 'review', '@review'], ['agent', 'build', '@build'],
      ['file', 'docs/my file.md', '@docs/my file.md'], ['directory', 'src/', '@src/'],
    ]);
    expect(restored.references[0]!.directory).toBe('/other');
    expect(restored.files).toEqual([files[2]]);
    const document = { text: restored.text, scope, references: restored.references.map(r => ({ ...r, scope })) };
    expect(validateNativeReferences(document)).toHaveLength(5);
    expect(buildInlineChips({ references: document.references, textLength: document.text.length, colors: { primary: '#000000', skill: '#111111' } }).map(c => c.kind))
      .toEqual(['session', 'skill', 'agent', 'file', 'directory']);
    const compiled = compileNativeReferences(document, scope);
    expect(compiled.text.startsWith(`${authored}\n`)).toBe(true);
    expect(compiled.text).toContain('"id":"ses_1"');
    expect(compiled.skills).toEqual([{ id: 'review' }]);
    expect(compiled.agents).toEqual([{ name: 'build' }]);
    expect(compiled.files?.map(f => f.kind !== 'contact' && f.uri)).toEqual([files[0]!.uri, files[1]!.uri]);
  });

  it('keeps punctuation-adjacent chips while the user types elsewhere, and drops a chip glued to new text', () => {
    const restored = restoreNativeComposer({ text: '用[skill:review]，谢谢', files: [], directory });
    const document = { text: restored.text, references: restored.references };
    expect(editNativeReferences(document, `${restored.text}！`).references).toHaveLength(1);
    expect(editNativeReferences(document, restored.text.replace('@review', '@reviewx')).references).toEqual([]);
  });

  it('never invents semantics from plain @ text and keeps unmentioned files as attachments', () => {
    const restored = restoreNativeComposer({ text: 'mail @someone about @nothing', files: [files[2]!], directory });
    expect(restored).toEqual({ text: 'mail @someone about @nothing', references: [], files: [files[2]] });
  });

  it('prefers the longest title, keeps equal titles apart and resolves canonical session tokens', () => {
    const contexts = [['a', 'Plan'], ['b', 'Plan B'], ['c', 'Same'], ['d', 'Same']].map(([id, title]) => ({ id: id!, title: title!, messages: [] }));
    const restored = restoreNativeComposer({ text: `@Plan B @Plan @Same @Same @session:ses_9\n${buildSessionMentionInstruction(contexts)}`, files: [], directory, sessions: [{ id: 'ses_9', title: 'Named' }] });
    expect(restored.text).toBe('@Plan B @Plan @Same @Same @Named');
    expect(restored.references.map(r => r.value)).toEqual(['b', 'a', 'c', 'd', 'ses_9']);
  });

  it('turns path reminders back into attachments instead of leaking them into the input', () => {
    const image = { uri: 'file:///host/big%20one.png', name: 'big.png' };
    const restored = restoreNativeComposer({ text: `see [/host/big one.png]\n${promptAttachmentReferenceReminder(image)}`, files: [], directory });
    expect(restored.text).toBe('see [\u2003big.png]');
    expect(restored.files).toEqual([{ ...image, mime: 'image/png' }]);
  });

  it('reads OpenCode 1 projected parts: synthetic card feeds the session chip, agent part feeds the agent chip', () => {
    const raw = { id: 'm', role: 'user', parts: [
      { type: 'text', text: '@Old ask @plan' },
      { type: 'text', synthetic: true, text: card('ses_old', 'Old') },
      { type: 'agent', name: 'plan', source: { value: '@plan' } },
    ] };
    const restored = restoreNativeComposer({ ...composerSourceFromMessage(raw, messageFrom(raw)!), files: [], directory });
    expect(restored.text).toBe('@Old ask @plan');
    expect(restored.references.map(r => r.kind)).toEqual(['session', 'agent']);
  });

  it('edits a queued prompt with skills, agents, session card and Web selection metadata', () => {
    const restored = inboxDraft({ payload: { text: `[skill:review] @build @T\n${card('ses_t', 'T')}`, skills: [{ id: 'review', name: 'review' }], agents: [{ name: 'build' }], metadata: { agent: 'x', model: {} } } }, { directory });
    expect(restored.text).toBe('@review @build @T');
    expect(restored.references.map(r => r.kind)).toEqual(['skill', 'agent', 'session']);
    expect(() => inboxDraft({ payload: { text: 'x', skills: [{ id: 'hidden' }] } }, { directory })).toThrow();
    expect(() => inboxDraft({ payload: { text: 'x', metadata: { format: {} } } }, { directory })).toThrow();
  });

  it('copies and searches only authored text, keeping [skill:] literal as on Web', () => {
    const message = messageFrom({ id: 'm', type: 'user', text: `[skill:review] ask @T\n\n@build\n${card('ses_t', 'T')}` })!;
    expect(nativeUserCopyText(message)).toBe('[skill:review] ask @T\n@build');
    expect(nativeTimelineEntries([message], '')[0]!.text).not.toContain('referenced these OpenCode sessions');
    expect(nativeTimelineEntries([message], 'SQLite')).toEqual([]);
  });

  it('highlights OpenCode 2 agents and confirmed spaced or extensionless paths in sent bubbles', () => {
    const context = nativeMessageReferenceContext([
      { type: 'file', source: { type: 'uri', uri: files[0]!.uri } },
      { type: 'file', url: 'file:///work/repo/Makefile' },
    ] as never, '@build @docs/my file.md @Makefile', { agents: [{ name: 'build' }], skills: [{ id: 'review', name: 'review' }] });
    expect([...context.skillNames!]).toEqual(['review']);
    expect([...context.agentNames!]).toEqual(['build']);
    expect([...context.filePaths!]).toEqual(['docs/my file.md', 'Makefile']);
  });

  it('collapses yuri-prompt-attachments temp paths, /private/var aliases, and fs/serve URIs into image chips on edit', () => {
    const hashPath = '/var/folders/5l/tlc329r51b17td86h3klclbw0000gn/T/yuri-prompt-attachments/28b425d3295a06e3b78346504f49218a0a1d635eab60cecb8bad24752d21960a.png';
    // Case 1: OpenCode 2 projects the image part as a data: URI with friendly name `image-1.png`.
    const fromDataUri = restoreNativeComposer({
      text: `[${hashPath}] 这里就没有必要显示 worktree 目录了呀`,
      files: [{ uri: 'data:image/png;base64,iVBORw0KGgo=', name: 'image-1.png', mime: 'image/png' }],
      directory,
    });
    expect(fromDataUri.text).toBe('[\u2003image-1.png] 这里就没有必要显示 worktree 目录了呀');
    expect(buildInlineChips({
      references: fromDataUri.references,
      text: fromDataUri.text,
      attachments: fromDataUri.files,
      textLength: fromDataUri.text.length,
      colors: { primary: '#4c9df3', skill: '#ff8800' },
    })).toEqual([
      { start: 0, end: 14, kind: 'attachment', icon: 'file-image', color: '#4c9df3' },
    ]);

    // Case 2: macOS /private/var file:// URI matches /var citation path.
    const fromPrivateAlias = restoreNativeComposer({
      text: `[${hashPath}] check`,
      files: [{ uri: `file:///private${hashPath}`, name: 'shot.png', mime: 'image/png' }],
      directory,
    });
    expect(fromPrivateAlias.text).toBe('[\u2003shot.png] check');

    // Case 3: /api/fs/serve?path=... URI collapses to its attachment name.
    const fromServeUri = restoreNativeComposer({
      text: `[${hashPath}] serve`,
      files: [{ uri: `/api/fs/serve?path=${encodeURIComponent(hashPath)}`, name: 'served.png', mime: 'image/png' }],
      directory,
    });
    expect(fromServeUri.text).toBe('[\u2003served.png] serve');
  });
});
