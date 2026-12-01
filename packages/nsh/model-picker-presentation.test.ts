import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import ts from 'typescript';
import { expect, test, vi } from 'vitest';
import { pickerSheetHeight } from './chat-models-helpers';
import { releaseHeightVelocity, resolveHeightSnap, sampleHeight } from '../ui/src/components/ui/heightSnapPhysics';

// Run the production controller, not UIKit. Gesture delivery is a separate device gate.
function controller(native = false) {
  const source = ts.createSourceFile('model-picker-presentation.tsx', readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'model-picker-presentation.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const node = source.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === 'createModelPickerSheet')!;
  const code = ts.transpileModule(node.getText(source).replace('export function', 'function'), { compilerOptions: { target: ts.ScriptTarget.ES2023 } }).outputText;
  const signal = <T>(initial: T) => { let value = initial; return Object.assign(() => value, { set: (next: T) => { value = next; } }); };
  let size = { height: 874 }, insets = { top: 62, bottom: 34 };
  let keyboardHeight = 0;
  const close = vi.fn();
  const factory = new Function('signal', 'windowSize', 'safeArea', 'pickerSheetHeight', 'releaseHeightVelocity', 'resolveHeightSnap', 'sampleHeight', 'keyboardFrame', 't', `${code}; return createModelPickerSheet;`)(signal, () => size, () => insets, pickerSheetHeight, releaseHeightVelocity, resolveHeightSnap, sampleHeight, () => ({ height: keyboardHeight }), (key: string) => key);
  return { sheet: factory(close, native), close, keyboard: (height: number) => { keyboardHeight = height; }, rotate: () => { size = { height: 402 }; insets = { top: 0, bottom: 21 }; } };
}
test('dragging expands/collapses to the two detents, clamps overshoot, and resets on a new presentation', () => {
  const { sheet, close } = controller();
  expect(sheet.height()).toBeCloseTo(594.16);
  sheet.start(); sheet.move(-180); expect(sheet.height()).toBeCloseTo(774.16);
  sheet.move(-180, true); expect(sheet.height()).toBeCloseTo(796.44);
  sheet.start(); sheet.move(180, true); expect(sheet.height()).toBeCloseTo(594.16);
  sheet.start(); sheet.move(-900); expect(sheet.height()).toBeCloseTo(796.44);
  sheet.cancel(); expect(sheet.height()).toBeCloseTo(594.16);
  sheet.start(); sheet.move(-180, true); sheet.reset(); expect(sheet.height()).toBeCloseTo(594.16);
  expect(close).not.toHaveBeenCalled();
});
test('downward drag below collapsed dismisses, cancellation does not, and rotation re-resolves the safe-area geometry', () => {
  const { sheet, close, rotate } = controller();
  sheet.start(); sheet.move(100); sheet.cancel(); expect(close).not.toHaveBeenCalled();
  sheet.start(); sheet.move(100, true); expect(close).toHaveBeenCalledOnce();
  sheet.reset(); rotate(); expect(sheet.height()).toBeCloseTo(295.32);
  sheet.start(); sheet.move(-100, true); expect(sheet.height()).toBeCloseTo(394.38);
});
test('short flicks use the same Web snap projection and downward collapsed flick-dismiss threshold', () => {
  const { sheet, close } = controller();
  sheet.start(0); sheet.move(-20, false, 20); sheet.move(-20, true, 25);
  expect(sheet.height()).toBeCloseTo(796.44);
  sheet.reset(); sheet.start(100); sheet.move(20, false, 120); sheet.move(20, true, 125);
  expect(close).toHaveBeenCalledOnce();
});

test('Android uses the native detent and reserves clipped space only at the resting lower detent', () => {
  const { sheet, keyboard, rotate } = controller(true);
  const view = sheet.nativeProps();
  expect(view).toMatchObject({ detent: { fraction: .72 }, grabber: true });
  expect(sheet.clippedBottom()).toBeCloseTo(211.12);
  keyboard(260); expect(sheet.clippedBottom()).toBe(0);
  keyboard(0); expect(sheet.clippedBottom()).toBeCloseTo(211.12);
  // Android serializes the detent through its native f32 representation.
  view.onDetentChange({ detent: { fraction: Math.fround(.98) } });
  expect(sheet.nativeProps().detent).toEqual({ fraction: .98 });
  expect(sheet.clippedBottom()).toBe(0);
  sheet.reset(); rotate();
  expect(sheet.nativeProps().detent).toEqual({ fraction: .72 });
  expect(sheet.clippedBottom()).toBeCloseTo(104.52);
});

test('blur resumes only after both picker scroll views have settled', () => {
  const { sheet } = controller(true);
  expect(sheet.scrolling()).toBe(false);
  sheet.setProvidersScrolling(true);
  sheet.setResultsScrolling(true);
  sheet.setProvidersScrolling(false);
  expect(sheet.scrolling()).toBe(true);
  sheet.setResultsScrolling(false);
  expect(sheet.scrolling()).toBe(false);
  sheet.setResultsScrolling(true);
  sheet.reset();
  expect(sheet.scrolling()).toBe(false);
});
