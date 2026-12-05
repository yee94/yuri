import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { expect, test, vi } from 'vitest';
import { nativeLayoutDensity } from './native-density';

test('preview and editor keep separate touch admission from the accessory dock', () => {
  const file = ts.createSourceFile('chat-chrome-surfaces.tsx', readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'chat-chrome-surfaces.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const declaration = file.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'NativeComposerChrome')!;
  const output = ts.transpileModule(declaration.getText(file), { compilerOptions: { jsx: ts.JsxEmit.React, module: ts.ModuleKind.CommonJS } }).outputText;
  type Node = { props: { style: Record<string, unknown> }; children: Node[] };
  const exports: { NativeComposerChrome?: (props: unknown) => Node } = {};
  const platform = { os: 'ios' };
  vm.runInNewContext(output, { exports, platform, View: 'View', token: () => '#ffffffff', nativeComposerSurface: {}, androidChatComposerSurface: () => ({}), reduceMotion: () => false, computed: (read: () => unknown) => read, effect: () => {}, untracked: (read: () => unknown) => read(), cleanup: () => {}, nativeDensity: () => nativeLayoutDensity(), signal: (value: unknown) => Object.assign(() => value, { set: () => {} }), React: { createElement: (_type: unknown, props: unknown, ...children: unknown[]) => ({ props, children }) } });
  function render(dock: number, expanded: boolean) {
    const [scrim, shell] = exports.NativeComposerChrome!({ state: { dock }, expanded, bottomPadding: 0 }).children;
    const [accessories, slot] = shell.children;
    const [editor, preview] = slot.children;
    return { scrim: scrim.props.style, accessories: accessories.props.style, editor: editor.props.style, preview: preview.props.style };
  }
  expect(render(0, false)).toMatchObject({ scrim: { opacity: 1 }, accessories: { opacity: 1, pointerEvents: 'box-none' }, editor: { opacity: 0, pointerEvents: 'none' }, preview: { display: 'flex' } });
  expect(render(1, false)).toMatchObject({ scrim: { opacity: 0 }, accessories: { opacity: 0, pointerEvents: 'none' }, preview: { display: 'flex' } });
  expect(render(1, true)).toMatchObject({ scrim: { opacity: 0 }, accessories: { pointerEvents: 'none' }, editor: { opacity: 1, pointerEvents: 'box-none' }, preview: { display: 'none' } });
  // Android keeps the hidden preview's frame: a `display: none` frame would animate to an empty one over the editor.
  platform.os = 'android';
  expect(render(0, false).preview).not.toHaveProperty('display');
  expect(render(0, false).preview).not.toHaveProperty('opacity');
  expect(render(0, true).preview).toMatchObject({ position: 'absolute', left: 0, right: 0, bottom: 0, opacity: 0, pointerEvents: 'none' });
  expect(render(0, true).preview).not.toHaveProperty('display');
});

test('production latest action scrolls to the forward list end and resumes following', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const pageSource = readFileSync(path.join(dir, 'chat-page.tsx'), 'utf8');
  const pageFile = ts.createSourceFile('chat-page.tsx', pageSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const scrollSource = readFileSync(path.join(dir, 'chat-scroll-controller.ts'), 'utf8');
  const scrollFile = ts.createSourceFile('chat-scroll-controller.ts', scrollSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let handler: string | undefined, resume: string | undefined;
  function visitPage(node: ts.Node) {
    if (ts.isJsxOpeningElement(node) && node.attributes.properties.some(attribute => ts.isJsxAttribute(attribute) && attribute.name.getText(pageFile) === 'testID' && attribute.initializer && ts.isStringLiteral(attribute.initializer) && attribute.initializer.text === 'compact-latest')) {
      const attribute = node.attributes.properties.find(attribute => ts.isJsxAttribute(attribute) && attribute.name.getText(pageFile) === 'onPress');
      if (attribute && ts.isJsxAttribute(attribute) && attribute.initializer && ts.isJsxExpression(attribute.initializer)) handler = attribute.initializer.expression?.getText(pageFile);
    }
    ts.forEachChild(node, visitPage);
  }
  function visitScroll(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'resumeLatest') resume = node.getText(scrollFile);
    ts.forEachChild(node, visitScroll);
  }
  visitPage(pageFile); visitScroll(scrollFile); expect(handler).toBeDefined(); expect(resume).toBeDefined();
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
