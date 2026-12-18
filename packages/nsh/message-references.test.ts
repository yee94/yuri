import { describe, expect, it } from 'vitest';
import { buildSessionMentionInstruction } from '../ui/src/composer/session-mention-instruction';
import { decorateNativeMessageDocument, nativeAssistantSessionReferenceContext, nativeMessageReferenceContext, nativeReferenceLabel, nativeReferencePath, nativeSessionMentionsFromText, stripNativeSessionMentionInstruction } from './message-references';
import { messageFrom, messagesFrom } from './model';
import { nativeBodyPlan, nativeBodyRows, nativeMessageEntry } from './transcript-body-model';

describe('native message references', () => {
  it('keeps path copy independent of the displayed filename', () => {
    const path = 'C:\\work files\\report 1.zip';
    const file = { kind: 'file', icon: 'file', path, label: `@${path}`, className: '' } as const;
    expect(nativeReferenceLabel(file)).toBe('report 1.zip');
    expect(nativeReferencePath(file)).toBe(path);
    const image = { kind: 'image', icon: 'file-image', label: 'shot.png', className: '' } as const;
    expect(nativeReferencePath(image, '[file:///work/my%20shot.png]')).toBe('/work/my shot.png');
    expect(nativeReferencePath(image, '[shot.png]')).toBeUndefined();
    const long = `/tmp/${'a'.repeat(64)}.zip`;
    const attachment = { kind: 'attachment', icon: 'attachment-2', label: long, className: '' } as const;
    expect(nativeReferenceLabel(attachment)).toBe('aaaaaaaaaaaaaaaa…aaaaaa.zip');
    expect(nativeReferencePath(attachment, `[${long}]`)).toBe(long);
  });
  it('shares durable skill/command/citation rules while retaining Markdown and literal code/link sources', () => {
    const context = nativeMessageReferenceContext([{ id: 'f', sessionID: 's', messageID: 'm', type: 'file', filename: 'image-1.png', mime: 'image/png', url: 'file:///work/hash.png' }], '[/work/hash.png]');
    const doc = decorateNativeMessageDocument({ blocks: [{ type: 'paragraph', content: [
      { type: 'text', text: '使用 [skill:review] [command:/commands/build.md] [/work/hash.png]' },
      { type: 'code', code: '[skill:literal]' },
      { type: 'link', url: 'https://example.com/[skill:literal]', content: [{ type: 'text', text: '[skill:literal]' }] },
      { type: 'strong', content: [{ type: 'text', text: '[skill:strong]' }] },
    ] }] }, context);
    const serialized = JSON.stringify(doc);
    expect(serialized).toContain('"skillName":"review"');
    expect(serialized).toContain('"label":"/build"');
    expect(serialized).toContain('"label":"image-1.png"');
    expect(serialized).toContain('"code":"[skill:literal]"');
    expect(serialized).toContain('"text":"[skill:literal]"');
    expect(serialized).toContain('"skillName":"strong"');
  });
  it('propagates authoritative contact generation to preview descriptors without mutating the wire', () => {
    const part = { type: 'file', attachmentID: 'opaque', sha256: 'a'.repeat(64), size: 12, mime: 'image/png', filename: 'a.png' };
    const page = messagesFrom({ generation: 9, messages: [{ id: 'm', role: 'user', ordinal: 1, parts: [part] }] }, true);
    expect(page.messages[0].files[0].generation).toBe(9);
    expect(part).not.toHaveProperty('generation');
    expect(nativeBodyPlan(nativeBodyRows(page.messages)[0]).inline).toMatchObject([{ kind: 'part', part: { source: { attachmentID: 'opaque', generation: 9 } } }]);
  });
  it('keeps canonical skill prose and image parts while hiding synthetic instructions', () => {
    const msg = messageFrom({ id: 'u', type: 'user', parts: [{ id: 'txt', type: 'text', text: '[skill:review] 看看 [photo.png]' },
      { id: 'hidden', type: 'text', synthetic: true, text: 'private skill instructions' }, { id: 'img', type: 'file', filename: 'photo.png', mime: 'image/png', url: 'data:image/png;base64,AAAA' }] })!;
    const plan = nativeBodyPlan(nativeBodyRows([msg])[0]);
    expect(plan.inline.map(node => node.kind === 'part' && node.part.source.type)).toEqual(['text', 'file']);
    expect(JSON.stringify(plan.inline)).not.toContain('private skill instructions');
  });
  it('decorates @Session title chips from OpenCode 2 joined instructions and OpenCode 1 synthetic sourceParts', () => {
    const instruction = buildSessionMentionInstruction([{ id: 'ses_scroll', title: 'Session 自动滚动', directory: '/repo', messages: [] }])!;
    // OpenCode 2 / NSH compileNativeReferences joins the retrieval card onto authored text.
    const joined = messageFrom({
      id: 'u-joined',
      type: 'user',
      text: `@Session 自动滚动 看看这个还是\n${instruction}`,
    })!;
    const joinedPlan = nativeBodyPlan(nativeBodyRows([joined])[0]);
    const joinedText = String(joinedPlan.inline[0]?.kind === 'part' ? joinedPlan.inline[0].part.source.text : '');
    expect(joinedText).toBe('@Session 自动滚动 看看这个还是');
    const joinedEntry = nativeMessageEntry(joined);
    const joinedDoc = decorateNativeMessageDocument(
      { blocks: [{ type: 'paragraph', content: [{ type: 'text', text: joinedText }] }] },
      nativeMessageReferenceContext(joinedEntry.sourceParts ?? joinedEntry.parts, joinedText),
    );
    expect(JSON.stringify(joinedDoc)).toContain('"kind":"session"');
    expect(JSON.stringify(joinedDoc)).toContain('"label":"Session 自动滚动"');
    expect(JSON.stringify(joinedDoc)).toContain('"icon":"chat-thread"');
    expect(JSON.stringify(joinedDoc)).toContain('"sessionId":"ses_scroll"');

    // OpenCode 1 / Electron keeps the retrieval card on a separate synthetic text part.
    const synthetic = messageFrom({
      id: 'u-syn',
      type: 'user',
      parts: [
        { id: 't1', type: 'text', text: '@Session 自动滚动 看看这个还是' },
        { id: 't2', type: 'text', synthetic: true, text: instruction },
      ],
    })!;
    const synEntry = nativeMessageEntry(synthetic);
    expect(synEntry.sourceParts?.length).toBe(2);
    const synDoc = decorateNativeMessageDocument(
      { blocks: [{ type: 'paragraph', content: [{ type: 'text', text: '@Session 自动滚动 看看这个还是' }] }] },
      nativeMessageReferenceContext(synEntry.sourceParts ?? synEntry.parts, '@Session 自动滚动 看看这个还是'),
    );
    expect(JSON.stringify(synDoc)).toContain('"kind":"session"');
    expect(JSON.stringify(synDoc)).toContain('"sessionId":"ses_scroll"');
  });
  it('supports session catalog fallback, agent parts, and queue preview session stripping', () => {
    const fallbackContext = nativeMessageReferenceContext([], '@Session 自动滚动 看看这个还是', {
      sessions: [{ id: 'ses_scroll', title: 'Session 自动滚动' }],
    });
    const fallbackDoc = decorateNativeMessageDocument(
      { blocks: [{ type: 'paragraph', content: [{ type: 'text', text: '@Session 自动滚动 看看这个还是' }] }] },
      fallbackContext,
    );
    expect(JSON.stringify(fallbackDoc)).toContain('"kind":"session"');
    expect(JSON.stringify(fallbackDoc)).toContain('"label":"Session 自动滚动"');

    const agentContext = nativeMessageReferenceContext(
      [{ id: 'a1', sessionID: 's', messageID: 'm', type: 'agent', name: 'reviewer' }],
      '请 @reviewer 检查一下',
    );
    const agentDoc = decorateNativeMessageDocument(
      { blocks: [{ type: 'paragraph', content: [{ type: 'text', text: '请 @reviewer 检查一下' }] }] },
      agentContext,
    );
    expect(JSON.stringify(agentDoc)).toContain('"kind":"agent"');
    expect(JSON.stringify(agentDoc)).toContain('"agentName":"reviewer"');
    expect(JSON.stringify(agentDoc)).toContain('"icon":"ai-agent"');
    expect(nativeReferenceLabel({ kind: 'agent', label: '@reviewer', icon: 'ai-agent', className: '', agentName: 'reviewer' })).toBe('reviewer');
    expect(nativeReferenceLabel({ kind: 'file', label: '@src/a.ts', icon: 'file', className: '', path: 'src/a.ts' })).toBe('src/a.ts');
    expect(nativeReferenceLabel({ kind: 'file', label: '@src/', icon: 'folder', className: '', path: 'src/' })).toBe('src/');

    const instruction = buildSessionMentionInstruction([{ id: 'ses_q', title: 'Queue Session', directory: '/repo', messages: [] }])!;
    const queuedRaw = `@Queue Session 继续处理\n${instruction}`;
    const visible = stripNativeSessionMentionInstruction(queuedRaw);
    expect(visible).toBe('@Queue Session 继续处理');
    expect(nativeSessionMentionsFromText(queuedRaw, visible)).toEqual({
      sessionMentions: [{ sessionId: 'ses_q', sessionLabel: 'Queue Session', directory: '/repo' }],
    });
  });
  it('renders OpenCode 2 pasted image citations using the composer short `name` instead of the sha256 upload path', () => {
    const hashPath = `/var/folders/5l/tlc/T/yuri-prompt-attachments/${'a'.repeat(64)}.png`;
    const userMessage = messageFrom({
      id: 'u-pasted',
      type: 'user',
      text: `[${hashPath}] 定位看看这个更新错误是什么\nbug`,
      files: [
        {
          name: 'image-1.png',
          mime: 'image/png',
          data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
          source: { type: 'uri', uri: `file:///private${hashPath}` },
        },
      ],
    })!;
    const entry = nativeMessageEntry(userMessage);
    const rawParts = entry.sourceParts ?? entry.parts;
    expect(rawParts.find(p => p.type === 'file')).toMatchObject({
      type: 'file',
      filename: 'image-1.png',
      url: `file:///private${hashPath}`,
    });
    const context = nativeMessageReferenceContext(rawParts, userMessage.text);
    const doc = decorateNativeMessageDocument(
      { blocks: [{ type: 'paragraph', content: [{ type: 'text', text: userMessage.text }] }] },
      context,
    );
    const serialized = JSON.stringify(doc);
    expect(serialized).toContain('"label":"image-1.png"');
    expect(serialized).not.toContain(`"label":"${'a'.repeat(64)}.png"`);
  });

  it('decorates assistant @session JSON and bare tokens into chat-thread chips without highlighting unrelated @ tokens', () => {
    const raw = '帮我检查 @session:{"sessionID":"ses_1","directory":"/repo/my app"} 和 @session:ses_2，联系 @src/a.ts';
    const ctx = nativeAssistantSessionReferenceContext(raw, [
      { id: 'ses_1', title: '登录重构', directory: '/repo/my app' },
      { id: 'ses_2', title: '部署脚本', directory: '/repo/ops' },
    ]);
    expect(ctx).toBeDefined();
    const doc = decorateNativeMessageDocument(
      { blocks: [{ type: 'paragraph', content: [{ type: 'text', text: raw }] }] },
      ctx!,
    );
    const customNodes = (doc.blocks[0] as { content: Array<Record<string, unknown>> }).content.filter(n => n.type === 'custom');
    expect(customNodes).toHaveLength(2);
    expect(customNodes[0]?.data).toMatchObject({
      kind: 'session',
      label: '登录重构',
      icon: 'chat-thread',
      sessionId: 'ses_1',
      sessionDirectory: '/repo/my app',
    });
    expect(customNodes[1]?.data).toMatchObject({
      kind: 'session',
      label: '部署脚本',
      icon: 'chat-thread',
      sessionId: 'ses_2',
    });
    expect(nativeAssistantSessionReferenceContext('普通消息 @src/a.ts', [])).toBeUndefined();
  });
});
