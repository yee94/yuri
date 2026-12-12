import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';
import ts from 'typescript';
import { beforeEach, expect, it, vi } from 'vitest';

const boundary = vi.hoisted(() => ({ device: null as { codeFontSize: number; editorFontSize: number } | null, family: 'Canonical Mono', scale: 200, load: vi.fn(), write: vi.fn() }));
vi.mock('./device-appearance', () => ({ deviceAppearance: () => boundary.device, loadDeviceAppearance: boundary.load, saveDeviceEditorFontSize: boundary.write }));
vi.mock('./appearance', () => ({ nativeAppearance: {}, nativeChatTextStyle: () => ({ fontSize: 13 * boundary.scale / 100, fontFamily: boundary.family }) }));
import { nativeEditorTextStyle } from './native-editor-style';

const root = path.dirname(fileURLToPath(import.meta.url));
type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };
function source(file: string) { return ts.createSourceFile(file, readFileSync(path.join(root, file), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX); }
function declaration(file: string, name: string) {
  const tree = source(file); let result = '';
  const visit = (node: ts.Node) => { if (ts.isFunctionDeclaration(node) && node.name?.text === name) result = node.getText(tree); ts.forEachChild(node, visit); };
  visit(tree); if (!result) throw new Error(`Missing actual ${name} declaration`); return result;
}
function compile(code: string) {
  return ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React, jsxFactory: 'jsx' },
    transformers: { after: [context => tree => {
      const visit: ts.Visitor = node => {
        const next = ts.visitEachChild(node, visit, context);
        if (!ts.isCallExpression(next) || !ts.isIdentifier(next.expression) || next.expression.text !== 'jsx') return next;
        const props = next.arguments[1]; if (!props || !ts.isObjectLiteralExpression(props)) return next;
        const getter = (property: ts.ObjectLiteralElementLike) => ts.isPropertyAssignment(property) ? ts.factory.createGetAccessorDeclaration(undefined, property.name, [], undefined,
          ts.factory.createBlock([ts.factory.createReturnStatement(property.initializer)])) : property;
        if (!props.properties.some(ts.isSpreadAssignment)) return ts.factory.updateCallExpression(next, next.expression, next.typeArguments, [next.arguments[0], ts.factory.updateObjectLiteralExpression(props,
          props.properties.map(getter)), ...next.arguments.slice(2)]);
        // NSH keeps spread props reactive; merge sources through forwarding getters instead of snapshotting them.
        const sources: ts.Expression[] = []; let group: ts.ObjectLiteralElementLike[] = [];
        for (const property of props.properties) {
          if (!ts.isSpreadAssignment(property)) { group.push(getter(property)); continue; }
          if (group.length) sources.push(ts.factory.createObjectLiteralExpression(group)); group = [];
          sources.push(property.expression);
        }
        if (group.length) sources.push(ts.factory.createObjectLiteralExpression(group));
        return ts.factory.updateCallExpression(next, next.expression, next.typeArguments, [next.arguments[0], ts.factory.createCallExpression(ts.factory.createIdentifier('mergeProps'), undefined, sources), ...next.arguments.slice(2)]);
      };
      return ts.visitNode(tree, visit) as ts.SourceFile;
    }] },
  }).outputText;
}
function descendants(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(descendants);
  if (!value || typeof value !== 'object' || !('props' in value)) return [];
  const node = value as Node; return [node, ...node.children.flatMap(descendants)];
}
// Settings label typography the shared SettingsTextInput starts from before any caller inputStyle.
const labelType = { fontFamily: 'Settings UI', fontSize: 17, lineHeight: 22, fontWeight: '400' };
function mergeProps(...sources: object[]) {
  const merged = {};
  for (const source of sources) for (const key of Reflect.ownKeys(source)) Object.defineProperty(merged, key, { configurable: true, enumerable: true, get: () => (source as Record<PropertyKey, unknown>)[key] });
  return merged;
}
function inputFixture(kind: 'editor' | 'input' | 'supporting', domain = 'skills.installed', key = 'instructions') {
  const change = vi.fn(), contents = { value: 'original content' };
  const environment: Record<string, unknown> = {
    exports: {}, jsx: (type: unknown, props: Node['props'], ...children: unknown[]): Node => ({ type, props: props ?? {}, children }), mergeProps,
    View: 'View', Text: 'Text', Input: 'Input', If: 'If', TextView: 'TextView', SettingsGroup: 'SettingsGroup', SettingsRow: 'SettingsRow', nativeEditorTextStyle,
    nativeCodeTextViewStyles: () => ({}), isDesktop: () => false,
    nativeDensity: () => ({ scale: 1, settings: { multiline: { padding: 12 }, control: { padding: 8 }, inputWidth: 160 } }),
    settingsType: () => labelType, settingsBorder: () => 'border', settingsInteraction: () => 'hover', t: (key: string) => key,
  };
  const textInput = new Script(compile(declaration('settings-controls.tsx', 'SettingsTextInput') + '\nSettingsTextInput;')).runInNewContext(environment);
  Object.assign(environment, { SettingsTextInput: textInput, readOnly: () => false, domain,
    value: () => contents.value, locked: () => false, anchor: () => () => {}, reveal: () => {},
    target: (_id: string, content: () => unknown) => content(),
    set: (_key: string, value: string) => { contents.value = value; change(value); },
    props: { target: '', disabled: false }, content: Object.assign(() => contents.value, { set: (value: string) => { contents.value = value; change(value); } }),
    state: { busy: () => false },
  });
  let code: string;
  if (kind === 'editor') code = declaration('settings-collections.tsx', 'editor') + `\neditor(${JSON.stringify(domain + '.' + key)}, ${JSON.stringify(key)}, "title");`;
  else if (kind === 'input') code = declaration('settings-collections.tsx', 'input') + `\ninput(${JSON.stringify(key)}, "title", true, true);`;
  else {
    const tree = source('settings-skill-files.tsx'); let expression = '';
    const visit = (node: ts.Node) => {
      if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(tree) === 'SettingsTextInput' && node.attributes.properties.some(prop => ts.isJsxAttribute(prop) && prop.name.getText(tree) === 'multiline')) expression = node.getText(tree);
      ts.forEachChild(node, visit);
    };
    visit(tree); if (!expression) throw new Error('Missing actual supporting-file multiline Input'); code = `(${expression});`;
  }
  const settings = descendants(new Script(compile(code)).runInNewContext(environment)).find(node => node.type === textInput)!;
  const input = descendants(textInput(settings.props)).find(node => node.type === 'Input')!;
  return { input, settings, contents, change };
}

beforeEach(() => { vi.clearAllMocks(); boundary.device = null; boundary.family = 'Canonical Mono'; boundary.scale = 200; });

it('editor style stays unknown until device read and uses canonical mono without inheriting code percentage', () => {
  expect(nativeEditorTextStyle()).toEqual({ fontFamily: 'Canonical Mono' });
  boundary.device = { codeFontSize: 200, editorFontSize: 13 };
  expect(nativeEditorTextStyle()).toEqual({ fontFamily: 'Canonical Mono', fontSize: 13, lineHeight: 19.5 });
  boundary.scale = 50; expect(nativeEditorTextStyle().fontSize).toBe(13);
  expect(boundary.load).not.toHaveBeenCalled(); expect(boundary.write).not.toHaveBeenCalled();
});

it.each(['instructions', 'supporting'] as const)('actual Skills %s keeps one original multiline Input and callbacks as device/editor font and canonical family change', kind => {
  const mounted = inputFixture(kind === 'instructions' ? 'editor' : 'supporting'), input = mounted.input;
  expect(input.props.multiline).toBe(true); expect(input.props.value).toBe('original content');
  expect(input.props.style).toMatchObject({ fontFamily: 'Canonical Mono', padding: 12 });
  // Before the device read the size stays on the Settings label baseline, never the code percentage.
  expect(input.props.style).toMatchObject({ fontSize: labelType.fontSize });
  const onChange = input.props.onChange as (event: { value: string }) => void;
  onChange({ value: 'draft and IME text' }); expect(mounted.contents.value).toBe('draft and IME text');
  for (const size of [9, 13, 32]) {
    boundary.device = { codeFontSize: 50, editorFontSize: size }; boundary.scale = 50;
    expect(mounted.input).toBe(input);
    expect(input.props.style).toMatchObject({ fontSize: size, lineHeight: size * 1.5, fontFamily: 'Canonical Mono', padding: 12 });
    expect(input.props.value).toBe('draft and IME text'); expect(input.props.disabled).toBe(false);
    boundary.scale = 200; boundary.device = { codeFontSize: 200, editorFontSize: size };
    expect(input.props.style).toMatchObject({ fontSize: size, lineHeight: size * 1.5 });
  }
  boundary.family = 'Updated Canonical Mono'; expect(input.props.style).toMatchObject({ fontFamily: 'Updated Canonical Mono', fontSize: 32 });
  onChange({ value: 'still the same editor' }); expect(mounted.change.mock.calls).toEqual([['draft and IME text'], ['still the same editor']]);
  expect(boundary.load).not.toHaveBeenCalled(); expect(boundary.write).not.toHaveBeenCalled();
});

// Agents system prompt and command templates became editor() surfaces in the Settings redesign; plain input() fields stay unrelated.
it.each([['agents', 'description'], ['commands', 'description'], ['skills.installed', 'description']])('editor preference does not restyle unrelated %s/%s collection fields', (domain, key) => {
  boundary.device = { codeFontSize: 200, editorFontSize: 32 };
  const { input, settings } = inputFixture('input', domain, key);
  expect(settings.props.inputStyle).toBeUndefined();
  expect(input.props.style).toMatchObject({ fontSize: labelType.fontSize, fontFamily: labelType.fontFamily });
});

it.each([['agents', 'system'], ['commands', 'template']])('%s/%s editor follows the device editor font', (domain, key) => {
  boundary.device = { codeFontSize: 200, editorFontSize: 32 };
  const { input } = inputFixture('editor', domain, key);
  expect(input.props.style).toMatchObject({ fontFamily: 'Canonical Mono', fontSize: 32, lineHeight: 48 });
});
