import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { normalizeUserDisplayParts } from '../ui/src/components/chat/message/normalizeUserDisplayParts';
import { buildWorkspacePromptContext } from '../ui/src/lib/workspacePaths';
import { stripSystemReminders } from '../ui/src/lib/systemReminder';

describe('desktop multi-path workspace chat wiring', () => {
  it('builds a hidden <system-reminder> covering every directory and strips it cleanly for user display', () => {
    const context = buildWorkspacePromptContext(
      {
        id: 'ws_alpha_beta',
        path: '/tmp/proj-alpha',
        paths: ['/tmp/proj-alpha', '/tmp/proj-beta'],
        label: 'Alpha + Beta',
      },
      '/tmp/proj-alpha',
    );
    expect(context).toBeTruthy();
    expect(context).toContain('<system-reminder>');
    expect(context).toContain('- proj-alpha: /tmp/proj-alpha');
    expect(context).toContain('- proj-beta: /tmp/proj-beta');
    expect(context).toContain('all 2 directories above as one unit');

    const combined = ['What directories belong to this project?', context].join('\n\n');
    expect(stripSystemReminders(combined)).toBe('What directories belong to this project?');

    const normalized = normalizeUserDisplayParts([
      { id: 'prt_1', sessionID: 'ses_1', messageID: 'msg_1', type: 'text', text: combined },
    ]);
    expect(normalized).toHaveLength(1);
    expect(normalized[0]?.type).toBe('text');
    expect((normalized[0] as { text?: string }).text).toBe('What directories belong to this project?');
  });

  it('wires workspaceId + workspaceContext handoff from desktop-new-session into desktop-chat first send and empty-session send', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const newSessionSource = readFileSync(path.join(dir, 'desktop-new-session.tsx'), 'utf8');
    const chatSource = readFileSync(path.join(dir, 'desktop-chat.tsx'), 'utf8');
    const stateSource = readFileSync(path.join(dir, 'state.ts'), 'utf8');
    const hostPoolSource = readFileSync(path.join(dir, 'desktop-host-pool.ts'), 'utf8');

    expect(stateSource).toContain('buildSessionWorkspaceMetadataPatch(project.id)');
    expect(hostPoolSource).toContain('buildSessionWorkspaceMetadataPatch(project.id)');

    expect(newSessionSource).toContain('buildWorkspacePromptContext(');
    expect(newSessionSource).toContain('workspaceId');
    expect(newSessionSource).toContain('workspaceContext');

    expect(chatSource).toContain('buildWorkspacePromptContext(');
    expect(chatSource).toContain('appendWorkspacePromptContext(');
    expect(chatSource).toContain('initialFirstSend.workspaceContext');
    expect(chatSource).toContain('initialFirstSend?.workspaceId');
    expect(chatSource).toContain('firstTurnWorkspaceContext');
  });
});
