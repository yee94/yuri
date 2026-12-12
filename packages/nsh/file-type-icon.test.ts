import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const root = path.dirname(fileURLToPath(import.meta.url));
type Element = { type: string; props: { src: string } };

function render(iconName: string, color: string) {
  const exports: Record<string, (props: Record<string, unknown>) => Element> = {};
  const h = (type: unknown, props: Record<string, unknown> | null) => ({ type, props: props ?? {} });
  const js = ts.transpileModule(readFileSync(path.join(root, 'file-type-icon.tsx'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: 'h' } }).outputText;
  vm.runInNewContext(js, { exports, h, Object, String, encodeURIComponent, require: (id: string) => {
    if (id === 'nsh' || id === './appearance-colors') return { colorScheme: () => 'light', computed: (work: () => unknown) => work, Image: 'Image', token: () => color };
    if (id === '../ui/src/lib/fileTypeIconResolution') return { getFileTypeIconHref: () => `#${iconName}` };
    if (id === './assets/file-type-icons.json') return { default: { document: '<svg/>', folder: '<svg><path fill="currentColor"/></svg>' } };
    throw new Error(`Unexpected module ${id}`);
  } });
  return decodeURIComponent(exports.NativeFileTypeIcon({ path: 'packages/nsh/', isDirectory: true }).props.src);
}

describe('NativeFileTypeIcon', () => {
  it('paints currentColor artwork with the theme token instead of the default black', () => {
    const svg = render('folder', '#667788');
    expect(svg).not.toContain('currentColor');
    expect(svg).toContain('fill="#667788"');
  });

  it('normalizes unknown icon fallbacks and bounds the cached SVG entries', () => {
    const exports: Record<string, (props: Record<string, unknown>) => Element> = {};
    const h = (type: unknown, props: Record<string, unknown> | null) => ({ type, props: props ?? {} });
    const js = ts.transpileModule(readFileSync(path.join(root, 'file-type-icon.tsx'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: 'h' } }).outputText;
    let currentIcon = 'unknown-a';
    let currentColor = '#112233';
    const sizes: number[] = [];
    const TrackedMap = class<K, V> extends Map<K, V> {
      override set(k: K, v: V) {
        super.set(k, v);
        sizes.push(this.size);
        return this;
      }
    };
    vm.runInNewContext(js, { exports, h, Map: TrackedMap, Object, String, encodeURIComponent, require: (id: string) => {
      if (id === 'nsh' || id === './appearance-colors') return { colorScheme: () => 'light', computed: (work: () => unknown) => work, Image: 'Image', token: () => currentColor };
      if (id === '../ui/src/lib/fileTypeIconResolution') return { getFileTypeIconHref: () => `#${currentIcon}` };
      if (id === './assets/file-type-icons.json') return { default: { document: '<svg><path fill="currentColor"/></svg>' } };
      throw new Error(`Unexpected module ${id}`);
    } });
    exports.NativeFileTypeIcon({ path: 'a.foo' });
    currentIcon = 'unknown-b';
    exports.NativeFileTypeIcon({ path: 'b.bar' });
    expect(sizes).toEqual([1, 1]);
    for (let index = 0; index < 300; index++) {
      currentColor = `#${index.toString(16).padStart(6, '0')}`;
      exports.NativeFileTypeIcon({ path: 'c.baz' });
    }
    expect(Math.max(...sizes)).toBeLessThanOrEqual(257);
  });
});
