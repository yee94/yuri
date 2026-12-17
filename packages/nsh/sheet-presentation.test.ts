import { expect, test } from 'vitest';
import { createSheetPresentation, systemSheetContentStyle, systemSheetOpeningDetents, systemSheetPreferredWidth, wideSheetPopupStyle, type SheetPresentation } from './sheet-presentation';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

test('the iOS system Dialog receives its opening geometry and reserves the native keyboard environment outside scrolling content', () => {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'native-sheet.tsx');
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const dialogs: ts.JsxOpeningElement[] = [];
  const visit = (node: ts.Node) => { if (ts.isJsxOpeningElement(node) && node.tagName.getText() === 'Dialog') dialogs.push(node); ts.forEachChild(node, visit); };
  visit(source);
  dialogs.splice(0, dialogs.length, ...dialogs.filter(node => node.attributes.properties.some(p => ts.isJsxAttribute(p) && p.name.getText() === 'presentation')));
  expect(dialogs).toHaveLength(1);
  const attributes = dialogs[0].attributes.properties.filter(ts.isJsxAttribute);
  const attribute = (name: string) => attributes.find(node => node.name.getText() === name)?.initializer?.getText();
  expect(attribute('style')).toContain("paddingBottom: 'env(keyboard-inset-height)'");
  expect(attribute('detents')).toBe('{opening.detents}');
  expect(attribute('defaultDetent')).toBe('{opening.defaultDetent}');
  expect(attributes.some(node => node.name.getText() === 'grabber')).toBe(true);
  expect(source.text).not.toContain('keyboardFrame()');
});

test('opening detents match the system bridge for model pickers, viewport sizes and legacy iOS', () => {
  expect(systemSheetOpeningDetents([.98, .72, .72, NaN], 0, 26)).toEqual({
    detents: [{ fraction: .72 }, { fraction: .98 }], defaultDetent: { fraction: .72 },
  });
  expect(systemSheetOpeningDetents([.72, .98], 1, 26, 800)).toEqual({
    detents: [{ height: 576 }, { height: 784 }], defaultDetent: { height: 784 },
  });
  expect(systemSheetOpeningDetents([1], 0, 26)).toEqual({ detents: ['large'], defaultDetent: 'large' });
  expect(systemSheetOpeningDetents([.42, .72, 1], 2, 15)).toEqual({ detents: ['medium', 'large'], defaultDetent: 'large' });
  expect(systemSheetOpeningDetents([.98], 0, 15)).toEqual({ detents: ['large'], defaultDetent: 'large' });
});

test('system container strips legacy height and keyboard margins without losing content styling', () => {
  expect(systemSheetContentStyle([{ height: 700, maxHeight: 800, marginBottom: 320, padding: 20 }, null, [{ borderRadius: 24, gap: 12 }]])).toEqual([{ padding: 20 }, null, [{ gap: 12 }]]);
});

test('wide layout centers the bottom sheet panel with side insets and phones add no style', () => {
  expect(wideSheetPopupStyle(false, 1000)).toBeUndefined();
  expect(wideSheetPopupStyle(true, 1000)).toEqual({ left: 200, right: 200 });
  expect(wideSheetPopupStyle(true, 640)).toEqual({ left: 32, right: 32 });
});

test('wide layout bounds the iOS system sheet width and phones keep the system width', () => {
  expect(systemSheetPreferredWidth(false, 1000)).toBe(0);
  expect(systemSheetPreferredWidth(true, 834)).toBe(600);
  expect(systemSheetPreferredWidth(true, 640)).toBe(576);
});

test('the iOS presentation owner applies the preferred width so an edge-attached iPad sheet follows it', () => {
  const root = path.dirname(fileURLToPath(import.meta.url));
  const swift = readFileSync(path.join(root, 'ios/SheetPresentation.swift'), 'utf8');
  expect(swift).toMatch(/case "preferredWidth":/);
  expect(swift).toMatch(/preferredContentSize = CGSize\(width: preferredWidth/);
  const sheet = readFileSync(path.join(root, 'native-sheet.tsx'), 'utf8');
  expect(sheet).toMatch(/<Presentation [^>]*preferredWidth=\{systemSheetPreferredWidth\(wideLayout\(\), windowSize\(\)\.width\)\}/);
  // Regular-width pageSheets ignore the preferred width; a formSheet is the centered card that honors it. Phones keep pageSheet.
  expect(sheet).toMatch(/presentation=\{wideLayout\(\) \? 'formSheet' : 'pageSheet'\}/);
});

test('system sheet waits for real dismissal before reopening and fences old completions', () => {
  let state: SheetPresentation | null = null;
  const owner = createSheetPresentation(next => { state = next; });
  owner.request(true); expect(state).toEqual({ generation: 1, phase: 'opening' });
  owner.request(false); owner.request(true);
  expect(state).toEqual({ generation: 1, phase: 'closing' });
  expect(owner.opened(1)).toBe(false);
  expect(owner.dismissed(1)).toBe(true);
  expect(state).toEqual({ generation: 2, phase: 'opening' });
  expect(owner.dismissed(1)).toBe(false);
  expect(owner.opened(2)).toBe(true);
  expect(owner.dismissed(2, true)).toBe(true);
  expect(state).toBeNull();
});

test('cancel during appearance and disposal never resurrect a controller', () => {
  const states: Array<SheetPresentation | null> = [];
  const owner = createSheetPresentation(value => states.push(value));
  owner.request(true); owner.request(false); owner.opened(1); owner.dismissed(1);
  expect(states.at(-1)).toBeNull();
  owner.request(true); owner.dispose(); owner.request(true); owner.dismissed(2);
  expect(states.at(-1)).toBeNull();
});
