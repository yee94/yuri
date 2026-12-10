import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tryEnterNativeShellMode } from './composer-command-router';
import { messageFrom } from './model';
import { nativeBodyPlan, nativeBodyRows, nativeMessageEntry, nativeUserCopyText } from './transcript-body-model';
import { buildNativeShellPreview, readNativeShellAction } from './transcript-shell-model';
import { parseShellOutput } from '../ui/src/components/chat/message/parts/shellOutputModel';
import { isUserShellMessage } from '../ui/src/components/chat/lib/shellBridge';

const root = path.dirname(fileURLToPath(import.meta.url));

describe('NSH native `!` Shell message projection & card model', () => {
  it('preserves shellAction command, output, status, exit code, and shellID through body planning', () => {
    const raw = messageFrom({
      id: 'msg_shell_1',
      type: 'shell',
      sessionID: 'ses_1',
      shellID: 'sh_123',
      command: 'git status --short',
      status: 'exited',
      exit: 0,
      output: { output: ' M packages/nsh/state.ts\n?? packages/nsh/transcript-shell-card.tsx\n' },
      time: { created: 1000, completed: 1450 },
    })!;

    expect(raw.role).toBe('user');
    expect(raw.projectionInfo?.nativeType).toBe('shell');
    expect(raw.projectionInfo?.shellID).toBe('sh_123');

    const entry = nativeMessageEntry(raw);
    expect(isUserShellMessage(entry)).toBe(true);

    const rows = nativeBodyRows([raw]);
    expect(rows).toHaveLength(1);
    const plan = nativeBodyPlan(rows[0]!);
    expect(plan.inline).toHaveLength(1);
    expect(plan.inline[0]!.kind).toBe('part');

    const part = (plan.inline[0] as Extract<(typeof plan.inline)[number], { kind: 'part' }>).part;
    const action = readNativeShellAction(part.source);
    expect(action).toEqual({
      command: 'git status --short',
      output: ' M packages/nsh/state.ts\n?? packages/nsh/transcript-shell-card.tsx\n',
      status: 'completed',
      exit: 0,
      shellID: 'sh_123',
    });

    // Clipboard copy prefers output when present
    expect(nativeUserCopyText(raw)).toBe('M packages/nsh/state.ts\n?? packages/nsh/transcript-shell-card.tsx');
  });

  it('keeps running and empty-output failed shell rows visible and preserves exit codes', () => {
    const running = messageFrom({
      id: 'msg_shell_run',
      type: 'shell',
      sessionID: 'ses_1',
      shellID: 'sh_run',
      command: 'sleep 2',
      status: 'running',
      time: { created: 2000 },
    })!;

    const runningRows = nativeBodyRows([running]);
    const runningPlan = nativeBodyPlan(runningRows[0]!);
    expect(runningPlan.inline).toHaveLength(1);
    const runningPart = (runningPlan.inline[0] as Extract<(typeof runningPlan.inline)[number], { kind: 'part' }>).part;
    expect(readNativeShellAction(runningPart.source)).toEqual({
      command: 'sleep 2',
      output: '',
      status: 'running',
      exit: null,
      shellID: 'sh_run',
    });
    expect(nativeUserCopyText(running)).toBe('sleep 2');

    const failed = messageFrom({
      id: 'msg_shell_fail',
      type: 'shell',
      sessionID: 'ses_1',
      shellID: 'sh_fail',
      command: 'false',
      status: 'exited',
      exit: 127,
      output: { output: '' },
      time: { created: 3000, completed: 3100 },
    })!;
    const failedPart = (nativeBodyPlan(nativeBodyRows([failed])[0]!).inline[0] as Extract<
      ReturnType<typeof nativeBodyPlan>['inline'][number],
      { kind: 'part' }
    >).part;
    expect(readNativeShellAction(failedPart.source)).toEqual({
      command: 'false',
      output: '',
      status: 'error',
      exit: 127,
      shellID: 'sh_fail',
    });
  });

  it('builds bounded inline previews with error line highlighting and remaining line counts for NativeShellOutputInspector handoff', () => {
    const body = [
      'Running suite...',
      '✓ ok 1',
      'Error: connection refused at 127.0.0.1:8080',
      'line 4',
      'line 5',
      'line 6',
      'line 7',
      'line 8',
      'line 9',
      'line 10',
    ].join('\n');
    const parsed = parseShellOutput(body, 1);
    const preview = buildNativeShellPreview(parsed, 8);

    expect(preview.hasOutput).toBe(true);
    expect(preview.lines).toHaveLength(8);
    expect(preview.totalLines).toBe(10);
    expect(preview.remainingLines).toBe(2);
    expect(preview.lines[2]?.isError).toBe(true);
    expect(parsed.exitCode).toBe(1);
    expect(parsed.errorLineCount).toBeGreaterThanOrEqual(1);

    const jsonParsed = parseShellOutput('{"status":"running","count":42}', 0);
    expect(jsonParsed.isJson).toBe(true);
    expect(jsonParsed.isFlatObject).toBe(true);
    expect(buildNativeShellPreview(jsonParsed).hasOutput).toBe(true);
  });

  it('keeps minimalist active-only shell mode UI without extra persistent toolbar buttons and wires NativeShellOutputInspector', () => {
    const transcriptBody = readFileSync(path.join(root, 'transcript-body.tsx'), 'utf8');
    expect(transcriptBody).toContain('NativeUserShellCard');
    expect(transcriptBody).toContain('readNativeShellAction');

    const shellCard = readFileSync(path.join(root, 'transcript-shell-card.tsx'), 'utf8');
    expect(shellCard).toContain('NativeShellOutputInspector');
    expect(shellCard).toContain('NativeShellExitBadge');

    const desktopChat = readFileSync(path.join(root, 'desktop-chat.tsx'), 'utf8');
    expect(desktopChat).toContain('DesktopComposerShellIndicator');
    expect(desktopChat).not.toContain('DesktopComposerShellBanner');
    expect(desktopChat).not.toContain('DesktopComposerShellButton');

    const desktopNewSession = readFileSync(path.join(root, 'desktop-new-session.tsx'), 'utf8');
    expect(desktopNewSession).toContain('DesktopComposerShellIndicator');
    expect(desktopNewSession).not.toContain('DesktopComposerShellBanner');
    expect(desktopNewSession).not.toContain('DesktopComposerShellButton');
    expect(desktopNewSession).toContain("inputMode: isShell ? 'shell' : 'normal'");

    const sessionComposer = readFileSync(path.join(root, 'session-composer.tsx'), 'utf8');
    expect(sessionComposer).toContain('props.shellMode === true');
    expect(sessionComposer).toContain('onExitShellMode');
    expect(sessionComposer).not.toContain('onToggleShellMode');
    // iOS 26+ glassReady clears nativeComposerSurface, so shellMode must preserve borderRadius
    expect(sessionComposer).toContain('borderRadius: nativeComposerSurface.borderRadius, borderWidth: 1, borderColor: mobileShellBorder()');
    // Solid glowing small icon + Escape exit on both onKeyPress and keymap.bind
    expect(sessionComposer).toContain('backgroundColor: mobileShellAccent(), ...mobileShellGlow()');
    expect(sessionComposer).toContain("props.shellMode && e.key === 'Escape'");
    expect(sessionComposer).toContain("keymap.bind(\n        'escape'");

    const chatPage = readFileSync(path.join(root, 'chat-page.tsx'), 'utf8');
    expect(chatPage).toContain('compact-shell-badge');
    expect(chatPage).toContain('onExitShellMode');
    expect(chatPage).toContain('tryEnterNativeShellMode');
    expect(chatPage).toContain('input: editor');

    const newSessionPage = readFileSync(path.join(root, 'new-session-page.tsx'), 'utf8');
    expect(newSessionPage).toContain('onExitShellMode');
    expect(newSessionPage).toContain('tryEnterNativeShellMode');
    expect(newSessionPage).toContain('input: editor');

    const stateTs = readFileSync(path.join(root, 'state.ts'), 'utf8');
    expect(stateTs).toContain("event.type === 'session.shell.started'");
    expect(stateTs).toContain("event.type === 'session.shell.ended'");
  });

  it('strips leading `!` from both draft state and native InputRef buffer when entering mobile Shell Mode', () => {
    let mode: 'normal' | 'shell' = 'normal';
    const drafts: string[] = [];
    const setSelection = vi.fn();
    const insertText = vi.fn();
    const restoreSelection = vi.fn();

    // Bare `!` on empty draft: controlled value stays `''`, so native InputRef must clear `'!'` directly
    const enteredBare = tryEnterNativeShellMode({
      enabled: true,
      isShellMode: false,
      composing: false,
      previousDraft: '',
      nextValue: '!',
      setShellMode: () => { mode = 'shell'; },
      setDraftText: next => { drafts.push(next); },
      input: { setSelection, insertText },
      restoreSelection,
    });
    expect(enteredBare).toBe(true);
    expect(mode).toBe('shell');
    expect(drafts).toEqual(['!', '']);
    expect(setSelection).toHaveBeenCalledWith(0, 1);
    expect(insertText).toHaveBeenCalledWith('');
    expect(restoreSelection).not.toHaveBeenCalled();

    // Leading `!` followed by pasted/typed command strips `!` and moves caret to end of command
    mode = 'normal';
    drafts.length = 0;
    setSelection.mockClear();
    insertText.mockClear();
    const enteredWithCommand = tryEnterNativeShellMode({
      enabled: true,
      isShellMode: false,
      composing: false,
      previousDraft: '',
      nextValue: '!opencode serve',
      setShellMode: () => { mode = 'shell'; },
      setDraftText: next => { drafts.push(next); },
      input: { setSelection, insertText },
      restoreSelection,
    });
    expect(enteredWithCommand).toBe(true);
    expect(mode).toBe('shell');
    expect(drafts).toEqual(['opencode serve']);
    expect(setSelection).not.toHaveBeenCalled();
    expect(insertText).not.toHaveBeenCalled();
    expect(restoreSelection).toHaveBeenCalledWith('opencode serve'.length);

    // Guards: non-empty draft, composing IME, or already in shell mode must not re-strip `!`
    expect(tryEnterNativeShellMode({
      enabled: true,
      isShellMode: false,
      composing: false,
      previousDraft: 'hello',
      nextValue: '!hello',
      setShellMode: () => {},
      setDraftText: () => {},
    })).toBe(false);
    expect(tryEnterNativeShellMode({
      enabled: true,
      isShellMode: false,
      composing: true,
      previousDraft: '',
      nextValue: '!',
      setShellMode: () => {},
      setDraftText: () => {},
    })).toBe(false);
    expect(tryEnterNativeShellMode({
      enabled: true,
      isShellMode: true,
      composing: false,
      previousDraft: '',
      nextValue: '!test',
      setShellMode: () => {},
      setDraftText: () => {},
    })).toBe(false);
  });
});
