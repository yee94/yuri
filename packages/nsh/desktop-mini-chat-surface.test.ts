import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

const root = path.dirname(fileURLToPath(import.meta.url));
const parse = (file: string) =>
  ts.createSourceFile(file, readFileSync(path.join(root, file), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

function find<T extends ts.Node>(source: ts.SourceFile, match: (node: ts.Node) => node is T): T[] {
  const found: T[] = [];
  const visit = (node: ts.Node) => {
    if (match(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Runs production source text with its free names supplied as ports. */
function evaluate(code: string, ports: Record<string, unknown>) {
  const output = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2023 } }).outputText;
  return new Function(...Object.keys(ports), output)(...Object.values(ports));
}

describe('MiniChat surface: work status panel', () => {
  const source = parse('desktop-chat.tsx');
  const guards = find(source, ts.isJsxElement).filter(
    node =>
      node.openingElement.tagName.getText(source) === 'If' &&
      node.children.some(child => ts.isJsxSelfClosingElement(child) && child.tagName.getText(source) === 'DesktopWorkStatusPanel'),
  );
  const attribute = guards[0]!.openingElement.attributes.properties[0] as ts.JsxAttribute;
  const when = (attribute.initializer as ts.JsxExpression).expression!.getText(source);
  const rendered = (miniChat: boolean, contextPanel: boolean) =>
    Boolean(evaluate(`return (${when});`, {
      session: true,
      assistantSurface: () => false,
      contextPanel: () => contextPanel,
      props: { miniChat },
    }));

  it('mounts only in the main session surface', () => {
    expect(guards).toHaveLength(1);
    expect(rendered(false, false)).toBe(true);
    expect(rendered(true, false)).toBe(false);
    expect(rendered(false, true)).toBe(false);
  });
});

function shortcutListener(file: string, ports: Record<string, unknown>) {
  const source = parse(file);
  const call = find(source, ts.isCallExpression).find(
    node => node.expression.getText(source) === 'subscribeDesktopShortcutCommand',
  )!;
  return evaluate(`return (${call.arguments[0]!.getText(source)});`, ports) as (cmd: string, windowId?: string) => void;
}

describe('MiniChat surface: window-scoped shortcuts', () => {
  const chat = (miniChat: boolean, windowId: string) => {
    const focus = vi.fn();
    const listener = shortcutListener('desktop-chat.tsx', {
      mounted: () => true,
      chat: { active: () => true },
      props: { miniChat },
      effectiveWindowId: windowId,
      assistantSurface: () => false,
      // The main window is on another tab, which only the main surface cares about.
      desktopState: { activeMainTab: () => 'files' },
      readOnlyPrompt: () => false,
      composerInputRef: { focus },
    });
    return { listener, focus };
  };

  it('requires an exact target in a MiniChat chat and ignores the main tab', () => {
    const mini = chat(true, 'mini-1');
    mini.listener('focus-input');
    mini.listener('focus-input', 'main');
    mini.listener('focus-input', 'mini-2');
    expect(mini.focus).not.toHaveBeenCalled();
    mini.listener('focus-input', 'mini-1');
    expect(mini.focus).toHaveBeenCalledTimes(1);

    const main = chat(false, 'main');
    main.listener('focus-input');
    expect(main.focus).not.toHaveBeenCalled();
  });

  it('requires an exact target in a MiniChat draft', () => {
    const focus = vi.fn(), cycle = vi.fn();
    const listener = shortcutListener('desktop-new-session.tsx', {
      miniChat: true,
      props: { windowId: 'mini-1' },
      ownerWindow: { windowId: 'main' },
      alive: () => true,
      isDraftActive: () => true,
      draft: { submitting: () => false },
      draftInputRef: { focus },
      cycleFavoriteModel: cycle,
    });
    listener('focus-input');
    listener('cycle-favorite-model-forward', 'main');
    expect(focus).not.toHaveBeenCalled();
    expect(cycle).not.toHaveBeenCalled();
    listener('focus-input', 'mini-1');
    listener('cycle-favorite-model-backward', 'mini-1');
    expect(focus).toHaveBeenCalledTimes(1);
    expect(cycle).toHaveBeenCalledWith(-1);
  });
});

describe('MiniChat surface: draft first send', () => {
  const shortcuts = parse('desktop-shortcuts.tsx');
  const handoffCode = shortcuts.statements
    .filter(node =>
      (ts.isVariableStatement(node) && /\bwindowFirstSend/.test(node.getText(shortcuts))) ||
      (ts.isFunctionDeclaration(node) && /WindowFirstSend$/.test(node.name?.text ?? '')))
    .map(node => node.getText(shortcuts).replace(/^export /, ''))
    .join('\n');
  const handoffs = evaluate(`${handoffCode}\nreturn { stageDesktopWindowFirstSend, consumeDesktopWindowFirstSend };`, {}) as {
    stageDesktopWindowFirstSend: (...args: unknown[]) => void;
    consumeDesktopWindowFirstSend: (windowId: string, target: unknown) => unknown;
  };

  const draftSource = parse('desktop-new-session.tsx');
  const branch = find(draftSource, ts.isIfStatement)
    .find(node => node.expression.getText(draftSource) === 'props?.onSessionCreated')!
    .getText(draftSource);
  const created = { id: 'ses-new', title: 'New', directory: '/repo' };
  const handoff = { messageID: 'msg-1', text: 'hello' };
  const submit = (onSessionCreated?: (session: unknown) => void) => {
    const desktopOpenSession = vi.fn();
    evaluate(branch, {
      ...handoffs,
      props: { windowId: 'mini-1', onSessionCreated },
      ownerWindow: { windowId: 'main' },
      remoteCreated: null,
      created,
      createdAt: 1,
      handoff,
      desktopOpenSession,
      runWithDesktopWindowState: (_window: unknown, work: () => void) => work(),
    });
    return desktopOpenSession;
  };

  it('stages the handoff for its own window before reporting the session, without navigating', () => {
    let seen: unknown;
    const onSessionCreated = vi.fn((session: unknown) => {
      expect(handoffs.consumeDesktopWindowFirstSend('main', session)).toBeNull();
      seen = handoffs.consumeDesktopWindowFirstSend('mini-1', session);
    });
    const navigate = submit(onSessionCreated);
    expect(onSessionCreated).toHaveBeenCalledWith({ ...created, updated: 1 });
    expect(seen).toBe(handoff);
    expect(handoffs.consumeDesktopWindowFirstSend('mini-1', created)).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('keeps main-window navigation when no host callback is given', () => {
    expect(submit()).toHaveBeenCalledWith(created, { firstSend: handoff });
  });
});
