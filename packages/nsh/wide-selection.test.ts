import { describe, expect, it } from 'vitest';
import { createTestNshRuntime } from './kit/test-signals';
import { createSelectionFlags } from './wide-selection';

function setup() {
  const rt = createTestNshRuntime();
  return { rt, selection: createSelectionFlags(rt) };
}

describe('createSelectionFlags', () => {
  it('flags only the selected key', () => {
    const { selection } = setup();
    selection.select('a');
    expect(selection.isSelected('a')).toBe(true);
    expect(selection.isSelected('b')).toBe(false);
  });

  it('notifies just the previous and the next row when the selection moves', () => {
    const { rt, selection } = setup();
    const runs = { a: 0, b: 0, c: 0 };
    for (const key of ['a', 'b', 'c'] as const) rt.effect(() => { selection.isSelected(key); runs[key]++; });
    selection.select('a');
    expect(runs).toEqual({ a: 2, b: 1, c: 1 });
    selection.select('b');
    expect(runs).toEqual({ a: 3, b: 2, c: 1 });
    selection.select('b');
    expect(runs).toEqual({ a: 3, b: 2, c: 1 });
    rt.disposeAll();
  });

  it('clears the flag when nothing is selected', () => {
    const { rt, selection } = setup();
    const seen: boolean[] = [];
    rt.effect(() => { seen.push(selection.isSelected('a')); });
    selection.select('a');
    selection.select(null);
    expect(seen).toEqual([false, true, false]);
    rt.disposeAll();
  });

  it('starts a late subscriber from the current selection', () => {
    const { selection } = setup();
    selection.select('late');
    expect(selection.isSelected('late')).toBe(true);
  });
});
