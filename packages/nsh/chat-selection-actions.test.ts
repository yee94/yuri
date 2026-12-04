import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import vm from 'node:vm';

const root = path.dirname(fileURLToPath(import.meta.url));
const source = ts.createSourceFile('chat-selection-controller.ts', readFileSync(path.join(root, 'chat-selection-controller.ts'), 'utf8'), ts.ScriptTarget.ES2023, true, ts.ScriptKind.TS);
const controllerNode = source.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === 'createChatSelectionController')!;
const printer = ts.createPrinter();
const print = (node: ts.Node) => printer.printNode(ts.EmitHint.Unspecified, node, source);
const transpile = (text: string) => ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS } }).outputText;
const signal = <T>(initial: T) => { let value = initial; return Object.assign(() => value, { set: (next: T) => { value = next; } }); };

function buildSelectionFixture() {
  const topConsts = source.statements.filter(stmt => ts.isVariableStatement(stmt) && stmt.declarationList.declarations.some(d => ts.isIdentifier(d.name) && (d.name.text === 'SELECTION_CLEAR_DELAY_MS' || d.name.text === 'SELECTION_BAR_RELEASE_DELAY_MS')));
  const statements = controllerNode.body!.statements;
  const keepNames = new Set([
    'selectedQuote', 'selectionAllowed', 'selectionBar',
    'selectionClearTimer', 'selectionBarReleaseTimer', 'selectionBarPressed', 'selectionClearedWhilePressed',
    'cancelSelectionBarTimers', 'holdSelectionBarPress', 'releaseSelectionBarPress',
    'clearQuoteSelection', 'onQuoteSelection', 'resolveQuoteText', 'quoteSelection',
  ]);
  const parts: string[] = topConsts.map(stmt => print(stmt).replace(/^\s*export\s+/m, ''));
  for (const stmt of statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && keepNames.has(stmt.name.text)) {
      parts.push(print(stmt));
    } else if (ts.isVariableStatement(stmt) && stmt.declarationList.declarations.some(d => ts.isIdentifier(d.name) && keepNames.has(d.name.text))) {
      parts.push(print(stmt));
    }
  }
  const conversationQuotes = signal<readonly string[]>([]);
  const btwQuotes: string[] = [];
  const editCompactDraft = vi.fn();
  const clearSelection = vi.fn();
  const selectedText = vi.fn<() => Promise<string>>(async () => '**Selectable**');
  const operation = { current: () => true };
  const btwBinding = {
    operation,
    owner: {
      isCurrent: () => true,
      addQuote: vi.fn((text: string) => { btwQuotes.push(text); return true; }),
    },
    state: () => ({ open: false }),
  };
  const deps = {
    mode: { isSession: true, isRemote: false },
    operation: () => operation,
    operationCurrent: () => true,
    btwOperation: () => operation,
    btw: () => btwBinding,
    statusCurrent: () => true,
    isRouteOnTop: () => true,
    readOnlyPrompt: () => false,
    resizedComposer: () => false,
    recording: () => false,
    editorFocused: () => false,
    sending: () => false,
    canSend: () => true,
    inputMode: () => 'normal' as const,
    conversationQuotes,
    editCompactDraft,
  };
  const env = {
    signal,
    computed: <T>(fn: () => T) => fn,
    setTimeout,
    clearTimeout,
    deps,
    Keyboard: { dismiss: vi.fn() },
    appendComposerQuote: (existing: readonly string[], text: string) => [...existing, text],
  };
  const code = `(() => {\n${parts.join('\n')}\nreturn { selectedQuote, selectionBar, holdSelectionBarPress, releaseSelectionBarPress, onQuoteSelection, quoteSelection };\n})()`;
  const api = vm.runInNewContext(transpile(code), env) as {
    selectedQuote: ReturnType<typeof signal<{ source: unknown; text: string; markdown?: string } | null>>;
    selectionBar: () => boolean;
    holdSelectionBarPress: () => void;
    releaseSelectionBarPress: () => void;
    onQuoteSelection: (source: { node: { clearSelection: () => void }; selectedText: (o?: unknown) => Promise<string> }, text: string) => void;
    quoteSelection: (toBtw: boolean) => Promise<void>;
  };
  const tv = { node: { clearSelection }, selectedText };
  return { api, tv, conversationQuotes, btwQuotes, editCompactDraft, clearSelection, selectedText };
}

describe('Chat text selection actions on Android/iOS press-clear race', () => {
  it('commits quote to main chat even when native TextView clears selection on button pressDown', async () => {
    vi.useFakeTimers();
    const f = buildSelectionFixture();
    f.api.onQuoteSelection(f.tv, 'Selectable');
    await Promise.resolve();
    expect(f.api.selectionBar()).toBe(true);

    // Android sequence: button pressDown -> native clears TextView selection -> onSelectionChange('') -> onPress
    f.api.holdSelectionBarPress();
    f.selectedText.mockResolvedValue('');
    f.api.onQuoteSelection(f.tv, '');
    expect(f.api.selectionBar()).toBe(true);

    await f.api.quoteSelection(false);
    expect(f.conversationQuotes()).toEqual(['**Selectable**']);
    expect(f.editCompactDraft).toHaveBeenCalledTimes(1);
    expect(f.api.selectionBar()).toBe(false);
    vi.useRealTimers();
  });

  it('commits quote to BTW even when native TextView clears selection on button pressDown', async () => {
    vi.useFakeTimers();
    const f = buildSelectionFixture();
    f.api.onQuoteSelection(f.tv, 'Selectable');
    await Promise.resolve();

    f.api.holdSelectionBarPress();
    f.selectedText.mockResolvedValue('');
    f.api.onQuoteSelection(f.tv, '');
    await f.api.quoteSelection(true);

    expect(f.btwQuotes).toEqual(['**Selectable**']);
    expect(f.api.selectionBar()).toBe(false);
    vi.useRealTimers();
  });

  it('dismisses selection bar when user taps outside or cancels press without triggering onPress', async () => {
    vi.useFakeTimers();
    const f = buildSelectionFixture();
    f.api.onQuoteSelection(f.tv, 'Selectable');
    await Promise.resolve();
    expect(f.api.selectionBar()).toBe(true);

    // Press bar then slide finger away (no onPress)
    f.api.holdSelectionBarPress();
    f.api.onQuoteSelection(f.tv, '');
    f.api.releaseSelectionBarPress();
    vi.advanceTimersByTime(150);
    expect(f.api.selectionBar()).toBe(false);

    // Select again, tap outside directly (no holdSelectionBarPress)
    f.api.onQuoteSelection(f.tv, 'Outside');
    expect(f.api.selectionBar()).toBe(true);
    f.api.onQuoteSelection(f.tv, '');
    vi.advanceTimersByTime(100);
    expect(f.api.selectionBar()).toBe(false);
    vi.useRealTimers();
  });
});
