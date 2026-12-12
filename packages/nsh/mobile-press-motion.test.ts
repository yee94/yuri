import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const reduced = vi.hoisted(() => ({ value: false }));

vi.mock('nsh', () => ({
  platform: { desktop: false },
  reduceMotion: () => reduced.value,
}));

import {
  mobilePressActiveStyle,
  mobilePressClass,
  mobilePressTransition,
  type MobilePressPreset,
} from './mobile-press-motion';

const ALL_PRESETS: readonly MobilePressPreset[] = ['header', 'row', 'card', 'control', 'icon'];

describe('mobile-press-motion', () => {
  beforeEach(() => {
    reduced.value = false;
  });

  it('uses compositor-only native spring transitions with zero per-call allocation', () => {
    for (const preset of ALL_PRESETS) {
      const first = mobilePressTransition(preset);
      const second = mobilePressTransition(preset);
      expect(first).toBe(second);
      expect(Object.isFrozen(first)).toBe(true);
      expect(first.transitionProperty).toBe('transform, opacity');
      expect(mobilePressClass(preset)).toContain('transition-[transform,opacity] ease-spring-');
      expect(String(first.transitionTimingFunction)).toMatch(/^spring\(\d+,\s*\d+\)$/);
    }
  });

  it('uses elastic scale + opacity active styles with no flat backgroundColor flash and zero per-call allocation', () => {
    for (const preset of ALL_PRESETS) {
      const first = mobilePressActiveStyle(preset);
      const second = mobilePressActiveStyle(preset);
      expect(first).toBe(second);
      expect(Object.isFrozen(first)).toBe(true);
      expect(first).not.toHaveProperty('backgroundColor');
      expect(first.opacity).toBeTypeOf('number');
      expect(first.opacity as number).toBeGreaterThan(0.5);
      expect(first.opacity as number).toBeLessThan(1);
      expect(first.transform).toEqual([{ scale: expect.any(Number) }]);
      const scale = (first.transform as Array<{ scale: number }>)[0]!.scale;
      expect(scale).toBeGreaterThan(0.8);
      expect(scale).toBeLessThan(1);
    }
  });

  it('scales active opacity proportionally when a resting card is already dimmed', () => {
    const dimmed = mobilePressActiveStyle('card', 0.65);
    expect(dimmed.transform).toEqual([{ scale: 0.976 }]);
    expect(dimmed.opacity as number).toBeLessThan(0.65);
    expect(dimmed.opacity as number).toBeGreaterThanOrEqual(0.25);
    expect(mobilePressActiveStyle('card', 1)).toBe(mobilePressActiveStyle('card'));
  });

  it('degrades to opacity-only without transform scale when reduceMotion is active', () => {
    reduced.value = true;
    for (const preset of ALL_PRESETS) {
      const transition = mobilePressTransition(preset);
      expect(transition).toEqual({
        transitionProperty: 'opacity',
        transitionDuration: 100,
        transitionTimingFunction: 'ease-out',
      });
      const active = mobilePressActiveStyle(preset);
      expect(active).not.toHaveProperty('transform');
      expect(mobilePressClass(preset)).toMatch(/^transition-opacity duration-100 ease-out active:opacity-\d+$/);
      expect(active).not.toHaveProperty('backgroundColor');
      expect(active.opacity).toBeTypeOf('number');
    }
  });

  it('removes flat rectangular press highlights and JS pressed signals from projects/task rows', () => {
    const root = path.dirname(fileURLToPath(import.meta.url));
    const projectsSrc = readFileSync(path.join(root, 'projects.tsx'), 'utf8');
    const taskCardSrc = readFileSync(path.join(root, 'projects-task-card.tsx'), 'utf8');
    const remoteSrc = readFileSync(path.join(root, 'projects-remote-list.tsx'), 'utf8');
    const taskPresSrc = readFileSync(path.join(root, 'projects-task-presentation.tsx'), 'utf8');

    expect(projectsSrc).not.toContain('homePressStyle');
    expect(projectsSrc).not.toContain('pressed = signal(false)');
    expect(projectsSrc).not.toContain('projects-task-filter-${opt().id}` class="relative flex-1 flex-row items-center justify-center gap-1 active:bg-accent"');
    expect(taskCardSrc).not.toContain('active:bg-accent');
    expect(remoteSrc).not.toContain('rowPress');
    expect(taskPresSrc).not.toContain('active:bg-accent');
  });
});
