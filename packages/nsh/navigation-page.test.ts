import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { expect, test, vi } from 'vitest';

type Node = { type: string; props: Record<string, unknown>; children: Node[] };
type PageProps = Parameters<typeof import('./navigation-page').NavPage>[0];
const source = ts.transpileModule(readFileSync(new URL('./navigation-page.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React, jsxFactory: 'jsx' },
}).outputText;

function page(props: PageProps, os = 'ios', installed = true) {
  const dependencies: Record<string, unknown> = {
    nsh: { platform: { os, version: '26.5' }, host: { params: { fixedNavigationBack: installed } } },
    'nsh/base': { NavPage: 'BaseNavPage' },
    './chat-chrome-native': { NativeChatBackButton: 'FixedBack' },
    './i18n': { t: (key: string) => key },
  };
  const exports = {} as { NavPage: (props: PageProps) => Node };
  vm.runInNewContext(source, { exports, If: 'If', require: (id: string) => dependencies[id],
    jsx: (type: string, props: Record<string, unknown>, ...children: Node[]): Node => ({ type, props, children }) });
  return exports.NavPage(props);
}

function button(page: Node) {
  const conditional = page.children[0];
  expect(conditional.props.when).toBe(true);
  const props = conditional.children[0].props;
  const command = vi.fn();
  (props.ref as (ref: { command: typeof command }) => void)({ command });
  return { props, command, press: props.onPress as () => void };
}

test('iOS fixed back replaces the system button and preserves the swipe and dismiss contracts', () => {
  const onDismiss = vi.fn(), onBackPress = vi.fn();
  const view = page({ onDismiss, onBackPress, popOnSwipe: false });
  expect(view.props).toMatchObject({ headerBackVisible: false, onDismiss, onBackPress, popOnSwipe: false });
  const fixed = button(view);
  fixed.press();
  expect(onBackPress).toHaveBeenCalledOnce();
  expect(fixed.command).toHaveBeenCalledExactlyOnceWith('pop');
  expect(onDismiss).not.toHaveBeenCalled();
});

test('blocked pages delegate Back to the existing handler without popping', () => {
  const onBackPress = vi.fn();
  const fixed = button(page({ popOnBack: false, onBackPress }));
  fixed.press();
  expect(onBackPress).toHaveBeenCalledOnce();
  expect(fixed.command).not.toHaveBeenCalled();
});

test('custom Back keeps its identity and guard, including on a hidden-header page', () => {
  const onPress = vi.fn();
  let disabled = true;
  const fixedBack = { id: 'preview-back', label: 'Exit preview', onPress, standalone: true, get disabled() { return disabled; } };
  const fixed = button(page({ headerVisible: false, fixedBack }));
  expect(fixed.props).toMatchObject({ identifier: 'preview-back', label: 'Exit preview', standalone: true, disabled: true });
  fixed.press();
  expect(onPress).not.toHaveBeenCalled();
  disabled = false;
  fixed.press();
  expect(onPress).toHaveBeenCalledOnce();
  expect(fixed.command).not.toHaveBeenCalled();
});

test('pages with their own back chrome and older hosts retain their configured page', () => {
  expect(page({ headerBackVisible: false }).children[0].props.when).toBe(false);
  expect(page({ headerVisible: false }).children[0].props.when).toBe(false);
  for (const [os, installed] of [['ios', false], ['android', true]] as const) {
    const view = page({ headerBackVisible: true }, os, installed);
    expect(view.props.headerBackVisible).toBe(true);
    expect(view.children).toEqual([]);
  }
});
