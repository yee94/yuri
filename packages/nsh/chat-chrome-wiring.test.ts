import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { expect, test, vi } from 'vitest';
import { nativeLayoutDensity } from './native-density';

test.each(['ios', 'android'])('%s preview and editor keep separate touch admission from the accessory dock', os => {
  const file = ts.createSourceFile('chat-chrome-surfaces.tsx', readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'chat-chrome-surfaces.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const declaration = file.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'NativeComposerChrome')!;
  const output = ts.transpileModule(declaration.getText(file), { compilerOptions: { jsx: ts.JsxEmit.React, module: ts.ModuleKind.CommonJS } }).outputText;
  type Node = { props: { style: Record<string, unknown>; accessibilityElementsHidden?: boolean }; children: Node[] };
  const exports: { NativeComposerChrome?: (props: unknown) => Node } = {};
  const platform = { os };
  const surfaceCalls: boolean[] = [];
  vm.runInNewContext(output, { exports, platform, lifecycle: () => 'active', androidGlass: () => false, AndroidComposerGlass: 'AndroidComposerGlass', View: 'View', If: 'If', DesktopChromeSlot: 'DesktopChromeSlot', token: () => '#ffffffff', nativeComposerSurface: {}, androidChatComposerSurface: (separate = false) => { surfaceCalls.push(separate); return { separate }; }, mobileComposerFrostBorderStyle: () => ({}), reduceMotion: () => false, computed: (read: () => unknown) => read, effect: () => {}, untracked: (read: () => unknown) => read(), cleanup: () => {}, nativeDensity: () => nativeLayoutDensity(), signal: (value: unknown) => Object.assign(() => value, { set: () => {} }), React: { createElement: (_type: unknown, props: unknown, ...children: unknown[]) => ({ props, children }) } });
  function render(dock: number, expanded: boolean, voiceInline = false) {
    surfaceCalls.length = 0;
    const [scrim, shell] = exports.NativeComposerChrome!({ state: { dock }, expanded, voiceInline, bottomPadding: 0 }).children;
    const [accessories, slot] = shell.children;
    const [plate, editor, preview, frameSlot] = slot.children;
    expect(plate.props.visible).toBe(expanded && !voiceInline);
    if (os === 'android') expect(surfaceCalls).toEqual([expanded || voiceInline]);
    const frameProps = frameSlot.props as { active?: () => boolean; containerStyle?: Record<string, unknown> };
    return { scrim: scrim.props.style, accessories: accessories.props.style, editor: editor.props.style, preview: preview.props.style, previewHidden: preview.props.accessibilityElementsHidden, frameActive: frameProps.active?.(), frameOpacity: frameProps.containerStyle?.opacity, framePointerEvents: frameProps.containerStyle?.pointerEvents };
  }
  const compact = render(0, false), docked = render(1, false), expanded = render(1, true), recording = render(0, false, true);
  expect(compact).toMatchObject({ scrim: { opacity: 1 }, accessories: { opacity: 1, pointerEvents: 'box-none' }, editor: { opacity: 0, pointerEvents: 'none' }, previewHidden: false, frameActive: true, frameOpacity: 1 });
  expect(compact.framePointerEvents).toBe('none');
  expect(docked).toMatchObject({ scrim: { opacity: 0 }, accessories: { opacity: 0, pointerEvents: 'none' }, previewHidden: false, frameActive: true, frameOpacity: 1 });
  expect(expanded).toMatchObject({ scrim: { opacity: 0 }, accessories: { pointerEvents: 'none' }, editor: { opacity: 1, pointerEvents: 'box-none' }, preview: { position: 'absolute', left: 0, right: 0, bottom: 0, opacity: 0, pointerEvents: 'none' }, previewHidden: true, frameActive: false, frameOpacity: 0 });
  expect(recording).toMatchObject({ frameActive: false, frameOpacity: 0 });
  expect(compact.preview).not.toHaveProperty('opacity');
  expect(expanded.preview).not.toHaveProperty('display');
});

test('wide iOS chat keeps the composer expanded without editor engagement', () => {
  const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'chat-page.tsx'), 'utf8');
  const file = ts.createSourceFile('chat-page.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const chat = file.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'Chat') as ts.FunctionDeclaration;
  const names = ['keepComposerExpanded', 'editorEngaged', 'editorExpanded'];
  const declarations = chat.body!.statements.flatMap(statement => ts.isVariableStatement(statement)
    ? statement.declarationList.declarations.filter(node => names.includes(node.name.getText(file)))
    : []);
  expect(declarations.map(node => node.name.getText(file))).toEqual(names);
  expect(source).toContain('expanded={editorExpanded()}');
  expect(source).toContain('!editorEngaged() && keyboardFrame().height === 0');

  const render = (os: string, embedded: boolean) => {
    let pinned = false;
    let recording = false;
    const { editorExpanded, editorEngaged } = vm.runInNewContext(
      `const ${declarations.map(node => node.getText(file)).join(', ')}; ({ editorExpanded, editorEngaged });`,
      { embedded, platform: { os }, pageUi: { openingEditor: () => false }, overlays: { tapRecording: () => recording, composerPinned: () => pinned } },
    );
    const idle = editorExpanded();
    expect(editorEngaged()).toBe(false);
    pinned = true;
    expect(editorExpanded()).toBe(true);
    pinned = false;
    const blurred = editorExpanded();
    recording = true;
    expect(editorExpanded()).toBe(false);
    recording = false;
    return [idle, blurred, editorExpanded()];
  };

  expect(render('ios', true)).toEqual([true, true, true]);
  expect(render('ios', false)).toEqual([false, false, false]);
  expect(render('android', true)).toEqual([false, false, false]);
});

test('production latest action scrolls to the forward list end and resumes following without compact-latest button', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const pageSource = readFileSync(path.join(dir, 'chat-page.tsx'), 'utf8');
  const pageFile = ts.createSourceFile('chat-page.tsx', pageSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const scrollSource = readFileSync(path.join(dir, 'chat-scroll-controller.ts'), 'utf8');
  const scrollFile = ts.createSourceFile('chat-scroll-controller.ts', scrollSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let hasCompactLatest = false, handler: string | undefined, resume: string | undefined;
  function visitPage(node: ts.Node) {
    if (ts.isJsxOpeningElement(node) && node.attributes.properties.some(attribute => ts.isJsxAttribute(attribute) && attribute.name.getText(pageFile) === 'testID' && attribute.initializer && ts.isStringLiteral(attribute.initializer) && attribute.initializer.text === 'compact-latest')) {
      hasCompactLatest = true;
    }
    if (ts.isCallExpression(node) && node.expression.getText(pageFile) === 'createChatTurnHandleController') {
      const arg = node.arguments[0];
      if (arg && ts.isObjectLiteralExpression(arg)) {
        const prop = arg.properties.find(p => ts.isPropertyAssignment(p) && p.name.getText(pageFile) === 'resumeLatest');
        if (prop && ts.isPropertyAssignment(prop)) handler = prop.initializer.getText(pageFile);
      }
    }
    ts.forEachChild(node, visitPage);
  }
  function visitScroll(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'resumeLatest') resume = node.getText(scrollFile);
    ts.forEachChild(node, visitScroll);
  }
  visitPage(pageFile); visitScroll(scrollFile);
  expect(hasCompactLatest).toBe(false);
  expect(handler).toBeDefined(); expect(resume).toBeDefined();
  const scrollToIndex = vi.fn(), scrollToEnd = vi.fn();
  const following = Object.assign(() => false, { set: vi.fn() });
  let active = true;
  const code = ts.transpileModule(`${resume}\nconst scroll = { resumeLatest };\nexports.press = ${handler};`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports: { press?: () => void } = {};
  vm.runInNewContext(code, { exports, deps: { current: () => active, active: () => active }, following, transcriptRef: () => ({ scrollToIndex, scrollToEnd }) });
  exports.press!(); expect(scrollToEnd).toHaveBeenCalledExactlyOnceWith({ animated: true });
  expect(scrollToIndex).not.toHaveBeenCalled();
  expect(following.set).toHaveBeenCalledExactlyOnceWith(true);
  active = false; exports.press!(); expect(scrollToEnd).toHaveBeenCalledTimes(1);
});

test('chat-page keeps NSH signal setters bound and session-composer never double-evaluates resizeHandle', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const pageSource = readFileSync(path.join(dir, 'chat-page.tsx'), 'utf8');
  const composerSource = readFileSync(path.join(dir, 'session-composer.tsx'), 'utf8');
  expect(pageSource).not.toContain('onDrag={overlays.composerDragTop.set}');
  expect(pageSource).not.toContain('onSnap={overlays.fullscreenComposer.set}');
  expect(composerSource).not.toContain('props.resizeHandle ? 4 : 0');
  expect(composerSource).toContain('props.hasResizeHandle ? 4 : 0');
});

test('Android compact composer pill owns its glass material while collapsed and releases it when hidden', () => {
  const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'chat-page.tsx'), 'utf8');
  const file = ts.createSourceFile('chat-page.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const chat = file.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'Chat') as ts.FunctionDeclaration;
  const names = ['compactGlassActive', 'compactSurface'];
  const declarations = chat.body!.statements.flatMap(statement => ts.isVariableStatement(statement)
    ? statement.declarationList.declarations.filter(node => names.includes(node.name.getText(file)))
    : []);
  expect(declarations.map(node => node.name.getText(file))).toEqual(names);

  const state = { active: true, expanded: false, fullscreen: false, dragTop: null as number | null, tapRecording: false, held: false, selection: false, answerKeyboard: false };
  const calls: boolean[] = [];
  const { compactSurface } = vm.runInNewContext(
    `const ${declarations.map(node => node.getText(file)).join(', ')}; ({ compactSurface });`,
    {
      androidSession: true,
      nativeComposerSurface: { ios: true },
      androidChatComposerSurface: (separate = false) => { calls.push(separate); return { separate }; },
      statusCurrent: () => state.active,
      editorExpanded: () => state.expanded,
      overlays: {
        fullscreenComposer: () => state.fullscreen,
        composerDragTop: () => state.dragTop,
        tapRecording: () => state.tapRecording,
      },
      voice: { holdToTalk: { held: () => state.held } },
      selection: { selectionBar: () => state.selection },
      answerOwnsKeyboard: () => state.answerKeyboard,
    },
  ) as { compactSurface: () => { separate: boolean } };

  // Collapsed visible pill must own its Android glass/background directly (separatePlate = false).
  expect(compactSurface()).toEqual({ separate: false });
  // Any state that hides the compact pill or mounts another glass owner releases it (separatePlate = true).
  for (const patch of [
    { expanded: true },
    { fullscreen: true },
    { dragTop: 48 },
    { tapRecording: true },
    { held: true },
    { selection: true },
    { answerKeyboard: true },
    { active: false },
  ]) {
    Object.assign(state, patch);
    expect(compactSurface()).toEqual({ separate: true });
    Object.assign(state, { active: true, expanded: false, fullscreen: false, dragTop: null, tapRecording: false, held: false, selection: false, answerKeyboard: false });
  }
  expect(calls.length).toBe(9);
});
