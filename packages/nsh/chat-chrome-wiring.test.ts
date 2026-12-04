import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { expect, test, vi } from 'vitest';
import { nativeLayoutDensity } from './native-density';

test('visible expanded composer controls keep touch admission while chrome begins to collapse', () => {
  const file = ts.createSourceFile('chat-chrome-surfaces.tsx', readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'chat-chrome-surfaces.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const declaration = file.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'NativeComposerChrome')!;
  const output = ts.transpileModule(declaration.getText(file), { compilerOptions: { jsx: ts.JsxEmit.React, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports: { NativeComposerChrome?: (props: unknown) => { children: Array<{ props: { style: { opacity: number; pointerEvents: string } } }> } } = {};
  vm.runInNewContext(output, { exports, platform: { os: 'ios' }, View: 'View', token: () => '#ffffffff', nativeComposerSurface: {}, computed: (read: () => unknown) => read, nativeDensity: () => nativeLayoutDensity(), signal: (value: unknown) => Object.assign(() => value, { set: () => {} }), React: { createElement: (_type: unknown, props: unknown, ...children: unknown[]) => ({ props, children }) } });
  const result = exports.NativeComposerChrome!({ state: { swap: { progress: .1, phase: 'dragging' } }, bottom: 0 });
  expect(result.children[0].props.style.opacity).toBeGreaterThan(.5);
  expect(result.children[0].props.style.pointerEvents).not.toBe('none');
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
  const scrollToIndex = vi.fn(), scrollToEnd = vi.fn(), expand = vi.fn();
  const following = Object.assign(() => false, { set: vi.fn() });
  let active = true;
  const code = ts.transpileModule(`${resume}\nconst scroll = { resumeLatest };\nexports.press = ${handler};`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports: { press?: () => void } = {};
  vm.runInNewContext(code, { exports, deps: { current: () => active, active: () => active }, chrome: { expand, atLatest: () => false }, following, transcriptRef: () => ({ scrollToIndex, scrollToEnd }) });
  exports.press!(); expect(scrollToEnd).toHaveBeenCalledExactlyOnceWith({ animated: true });
  expect(scrollToIndex).not.toHaveBeenCalled(); expect(expand).toHaveBeenCalledTimes(1);
  expect(following.set).toHaveBeenCalledExactlyOnceWith(true);
  active = false; exports.press!(); expect(scrollToEnd).toHaveBeenCalledTimes(1);
});
