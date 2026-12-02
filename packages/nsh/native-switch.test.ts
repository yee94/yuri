import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';

type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };
const root = path.dirname(fileURLToPath(import.meta.url));

function loadNativeSwitch(os: 'ios' | 'android' | 'macos' | 'web', nativeSwitch = true) {
  const exports: Record<string, (...args: never[]) => Node> = {};
  const jsx = (type: unknown, props: Node['props'] | null, ...children: unknown[]): Node => ({ type, props: props ?? {}, children });
  const output = ts.transpileModule(readFileSync(path.join(root, 'native-switch.tsx'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React, jsxFactory: 'jsx' },
  }).outputText;
  vm.runInNewContext(output, {
    exports,
    jsx,
    require(id: string) {
      if (id === 'nsh') return { platform: { os }, host: { params: { nativeSwitch } }, View: 'View',
        nativeComponent: (name: string) => name, token: () => '#212121ff',
        signal: (initial: number) => {
          let value = initial;
          return Object.assign(() => value, { update: (fn: (current: number) => number) => { value = fn(value); } });
        },
      };
      if (id === 'nsh/base') return { Switch: 'BaseSwitch' };
      throw new Error(`Unexpected native-switch dependency: ${id}`);
    },
  });
  return exports.NativeSwitch;
}

it.each(['ios', 'android'] as const)('renders the registered host switch on %s and flips flex-row-reverse for trailing alignment', os => {
  const NativeSwitch = loadNativeSwitch(os);
  const onChange = vi.fn();
  const onLayout = vi.fn();
  const style = { minHeight: 48 };
  const withChild = NativeSwitch({ testID: 'toggle', class: 'min-h-12 flex-row-reverse items-center gap-3', style, onLayout, checked: true, disabled: true, accessibilityLabel: 'Alerts', onChange, children: 'Label' }) as Node;
  expect(withChild.type).toBe('View');
  expect(withChild.props.class).toBe('min-h-12 flex-row items-center gap-3');
  expect(withChild.props.style).toBe(style);
  expect(withChild.props.onLayout).toBe(onLayout);
  expect(withChild.children[0]).toBe('Label');
  const mobile = withChild.children[1] as Node;
  expect(mobile.type).toBe('yuri.switch');
  expect(mobile.props.testID).toBe('toggle');
  expect(mobile.props.checked).toBe(true);
  expect(mobile.props.disabled).toBe(true);
  expect(mobile.props.accessibilityLabel).toBe('Alerts');
  const change = mobile.props.onChange as (event: { checked: boolean }) => void;
  change({ checked: false });
  expect(onChange).toHaveBeenCalledWith({ checked: false });
  expect(mobile.props.style).toBeUndefined();
  expect(mobile.props.onLayout).toBeUndefined();

  const bare = NativeSwitch({ testID: 'bare', checked: false, class: 'ml-auto', style, onLayout }) as Node;
  expect(bare.type).toBe('yuri.switch');
  expect(bare.props.class).toBe('ml-auto');
  expect(bare.props.style).toBe(style);
  expect(bare.props.onLayout).toBe(onLayout);
});

it.each([['macos', true], ['web', true], ['ios', false], ['android', false]] as const)('falls back to nsh/base Switch on %s with host registration %s', (os, registered) => {
  const NativeSwitch = loadNativeSwitch(os, registered);
  const tree = NativeSwitch({ testID: 'toggle', class: 'min-h-12 flex-row-reverse items-center gap-3', checked: false, trackClass: 't', thumbClass: 'b', children: 'Label' }) as Node;
  expect(tree.type).toBe('BaseSwitch');
  expect(tree.props.trackClass).toBe('t');
  expect(tree.props.thumbClass).toBe('b');
  expect(tree.props.class).toBe('min-h-12 flex-row-reverse items-center gap-3');
  expect(tree.props.children).toBe('Label');
});
