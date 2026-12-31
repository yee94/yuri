import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assistantReplyExcerpts } from './assistants-presentation';
import { messageFrom } from './model';
import { createNshDesktopRemoteHostsAdapter } from './desktop/local-server.mjs';

const directory = path.dirname(fileURLToPath(import.meta.url));
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

it('ignores saved SSH hosts without consulting paired connections', async () => {
  const appDataDir = mkdtempSync(path.join(os.tmpdir(), 'swarm-ssh-'));
  tempDirs.push(appDataDir);
  writeFileSync(path.join(appDataDir, 'ssh-hosts.json'), JSON.stringify({ hosts: [{ id: 'dev', host: 'dev.invalid' }] }));
  writeFileSync(path.join(appDataDir, 'connections.json'), JSON.stringify({ connections: [{ id: 'old', relay: {} }] }));
  const getSelfPort = vi.fn(() => 0);
  const adapter = createNshDesktopRemoteHostsAdapter({ appDataDir, getSelfPort, rpc: {} });
  expect(await adapter.listHosts('ssh')).toEqual([]);
  expect(getSelfPort).not.toHaveBeenCalled();
});

it('ignores legacy paired Relay and direct connections in connections.json', async () => {
  const appDataDir = mkdtempSync(path.join(os.tmpdir(), 'relay-hosts-'));
  tempDirs.push(appDataDir);
  const file = path.join(appDataDir, 'connections.json');
  const relay = { id: 'paired', label: 'Box', token: 'fixture-only', relay: { serverId: 'server' }, transportId: 'generation' };
  writeFileSync(file, JSON.stringify({ connections: [relay, { id: 'http', url: 'https://direct.invalid' }] }));
  const call = vi.fn();
  const getSelfPort = vi.fn(() => 0);
  const adapter = createNshDesktopRemoteHostsAdapter({ appDataDir, getSelfPort, rpc: { call } });
  expect(await adapter.listHosts()).toEqual([]);
  await expect(adapter.prepareHost('paired')).rejects.toMatchObject({ code: 'host_unavailable', status: 404 });
  await expect(adapter.prepareHost('http')).rejects.toMatchObject({ code: 'host_unavailable', status: 404 });
  expect(call).not.toHaveBeenCalled();
  expect(getSelfPort).not.toHaveBeenCalled();
});

describe('Assistant send-only UX contract (Desktop + Mobile + Workspace)', () => {
  it('keeps desktop assistant composer strictly send-only with no stop, abort prompt, escape abort, or queue UI', () => {
    const src = readFileSync(path.join(directory, 'desktop-chat.tsx'), 'utf8');

    // Escape abort and composer abort prompt are explicitly disabled in assistant mode.
    expect(src).toMatch(/const canAbortRun = computed\(\(\) => !assistantSurface\(\) && \(chat\.busy\(\) \|\| chat\.sending\(\) \|\| firstSendPending\(\)\)\);/);
    expect(src).toMatch(/const showComposerAbortPrompt = \(\) =>\s*!assistantSurface\(\) && abortPromptActive\(\) && !showTranscriptAbortPrompt\(\);/);

    // Hotkey handler preserves focus-input and toggle-dictation for assistants, and exits before abort-active-run.
    const shortcutBlock = src.slice(
      src.indexOf("if (cmd === 'focus-input')"),
      src.indexOf("if (cmd === 'toggle-prompt-navigator')"),
    );
    const focusIdx = shortcutBlock.indexOf("cmd === 'focus-input'");
    const dictationIdx = shortcutBlock.indexOf("cmd === 'toggle-dictation'");
    const guardIdx = shortcutBlock.indexOf('if (isAssistant) return;');
    const abortIdx = shortcutBlock.indexOf("cmd === 'abort-active-run'");
    expect(focusIdx).toBeGreaterThanOrEqual(0);
    expect(dictationIdx).toBeGreaterThan(focusIdx);
    expect(guardIdx).toBeGreaterThan(dictationIdx);
    expect(abortIdx).toBeGreaterThan(guardIdx);

    // Queue failures use floating error toasts rather than inline layout-occupying recovery blocks.
    expect(src).not.toContain('NativeQueueEditRecovery');

    // Desktop AssistantTranscriptRow never passes a queued badge prop.
    const rowStart = src.indexOf('<AssistantTranscriptRow');
    const rowEnd = src.indexOf('>', rowStart);
    expect(rowStart).toBeGreaterThan(-1);
    expect(src.slice(rowStart, rowEnd)).not.toContain('queued=');

    // Assistant composer branch renders send-only button without stop button, abort prompt, or queue.
    const assistantBranchStart = src.indexOf('{/* WebView-matched Floating Single-Line Pill Composer for Assistant Contact Mode */}');
    expect(assistantBranchStart).toBeGreaterThan(-1);
    const assistantContainerStart = src.lastIndexOf('<View style={{ width: \'100%\', gap: 8 }}>', assistantBranchStart);
    const assistantBranchEnd = src.indexOf('{/* Centered Attachment / File Preview Modal when in Assistant Contact Mode */}', assistantBranchStart);
    const assistantBranch = src.slice(assistantContainerStart, assistantBranchEnd);
    expect(assistantBranch).toContain('<DesktopComposerSendButton');
    expect(assistantBranch).not.toContain('DesktopComposerStopButton');
    expect(assistantBranch).not.toContain('desktop-composer-abort-prompt');
    expect(assistantBranch).not.toContain('NativeChatQueue');
  });

  it('keeps mobile assistant composer strictly send-only without queue UI or queued badge', () => {
    const src = readFileSync(path.join(directory, 'chat-page.tsx'), 'utf8');

    const rowStart = src.indexOf('<AssistantTranscriptRow');
    const rowEnd = src.indexOf('>', rowStart);
    expect(rowStart).toBeGreaterThan(-1);
    expect(src.slice(rowStart, rowEnd)).not.toContain('queued=');

    const botStart = src.indexOf('<View testID="bot-composer"');
    const botEnd = src.indexOf('</View>', botStart);
    expect(botStart).toBeGreaterThan(-1);
    expect(botEnd).toBeGreaterThan(botStart);
    const botComposer = src.slice(botStart, botEnd);
    expect(botComposer).not.toContain('NativeChatQueue');
    expect(botComposer).toContain('testIDPrefix="bot-"');
    expect(botComposer).toContain('canAbort={false}');
    expect(botComposer).not.toContain('onStop=');
  });

  it('never renders queued micro-label in AssistantTranscriptRow', () => {
    const src = readFileSync(path.join(directory, 'assistants-workspace.tsx'), 'utf8');
    expect(src).not.toContain('assistant-contact-queued');
    expect(src).not.toContain('assistants.contact.turn.queued');
  });
});

describe('assistantReplyExcerpts background turn compatibility', () => {
  it('excludes scheduled_, resume_, task:, watch_, and project_review_ background turns from reply attribution', () => {
    const assistantID = 'asst_1';
    const backgroundTurns = [
      `scheduled_${assistantID}_run_1`,
      'scheduled_legacy_run_2',
      `resume_${assistantID}_turn_1`,
      'resume_legacy_turn_2',
      'task:daily-digest-1',
      'watch_session_abc',
      'project_review_pr_42',
    ];
    const messages = [
      messageFrom({ id: 'u1', role: 'user', assistantID, turnID: 'turn-1', text: 'First user question' })!,
      // Even if a historical SQLite row somehow carried a matching background turnID on a user row,
      // background assistant turns must never be attributed as replying to an unrelated user message.
      ...backgroundTurns.map((turnID, idx) =>
        messageFrom({ id: `bg-user-${idx}`, role: 'user', assistantID, turnID, text: `Legacy prompt ${idx}` })!,
      ),
      messageFrom({ id: 'u2', role: 'user', assistantID, turnID: 'turn-2', text: 'Second user question' })!,
      messageFrom({ id: 'a-late', role: 'assistant', assistantID, turnID: 'turn-1', text: 'Late reply to first question' })!,
      ...backgroundTurns.map((turnID, idx) =>
        messageFrom({ id: `bg-reply-${idx}`, role: 'assistant', assistantID, turnID, text: `Background output ${idx}` })!,
      ),
    ];

    const excerpts = assistantReplyExcerpts(messages, assistantID);
    expect(excerpts.get('a-late')).toBe('First user question');
    for (let idx = 0; idx < backgroundTurns.length; idx++) {
      expect(excerpts.has(`bg-reply-${idx}`)).toBe(false);
    }
  });
});
