import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { mobileTabHeaderMotion, mobileTabHeaderProgress } from '../ui/src/mobile/mobileTabHeaderGeometry';
import { HEADER_FADE_LENGTH, headerFadeGradient, headerFadeMask, outerHeaderContentTop, outerHeaderHeight } from './outer-header-core';

const root = path.dirname(fileURLToPath(import.meta.url));

describe('outer header collapse', () => {
  test('progress is clamped, including rubber-band overscroll and bad input', () => {
    expect(mobileTabHeaderProgress(-80)).toBe(0);
    expect(mobileTabHeaderProgress(0)).toBe(0);
    expect(mobileTabHeaderProgress(24)).toBe(0.5);
    expect(mobileTabHeaderProgress(48)).toBe(1);
    expect(mobileTabHeaderProgress(5000)).toBe(1);
    expect(mobileTabHeaderProgress(Number.NaN)).toBe(0);
  });

  test('only transforms and fade change from expanded to compact', () => {
    const expanded = mobileTabHeaderMotion(0, false), compact = mobileTabHeaderMotion(1, false);
    expect(expanded).toEqual({ progress: 0, translateY: 10, titleScale: 1, actionsScale: 1 });
    expect(mobileTabHeaderMotion(.5, false)).toEqual({ progress: .5, translateY: 5, titleScale: .8125, actionsScale: .9 });
    expect(compact).toEqual({ progress: 1, translateY: 0, titleScale: .625, actionsScale: .8 });
    expect(mobileTabHeaderMotion(.49, true)).toEqual(expanded);
    expect(mobileTabHeaderMotion(.5, true)).toEqual(compact);
    expect(outerHeaderHeight(62)).toBeCloseTo(126.4);
    expect(outerHeaderContentTop(62)).toBeCloseTo(150.4);
  });

  test('fade is the Web translucent 85% hold then a full transparent ramp, never opaque', () => {
    const total = 56 + HEADER_FADE_LENGTH;
    expect(headerFadeMask(total)).toBe('linear-gradient(to bottom, #000000d9 0%, #000000d9 35.00%, #00000000 100%)');
    // Web holds until safe-area-top + 35% of the whole fade height, which includes the safe area.
    const withSafeArea = 59 + total;
    expect(headerFadeMask(withSafeArea, 59)).toContain(`#000000d9 ${((59 + withSafeArea * .35) / withSafeArea * 100).toFixed(2)}%`);
    expect(headerFadeMask(total, 400)).toContain('#000000d9 100.00%');
    expect(headerFadeMask(total)).not.toContain('#000000ff');
    expect(headerFadeMask(0)).toContain(' 0.00%');
  });

  test('Android gradient has the same stops with the page color, ending fully transparent', () => {
    expect(headerFadeGradient('#101010ff', 84)).toBe('linear-gradient(to bottom, #101010d9 0%, #101010d9 35.00%, #10101000 100%)');
  });

  test('the Android edge-to-edge fade can shield the status icons before fading the header', () => {
    expect(headerFadeGradient('#101010', 120, 30, true)).toBe('linear-gradient(to bottom, #101010 0%, #101010 25.00%, #101010d9 60.00%, #10101000 100%)');
  });

  test('iOS 26 outer headers align with session soft scroll-edge blur across all top-level tabs', () => {
    const outerHeaderSource = readFileSync(path.join(root, 'outer-header.tsx'), 'utf8');
    const swiftEdgeSource = readFileSync(path.join(root, 'ios/OuterHeaderEdge.swift'), 'utf8');
    const mainSwiftSource = readFileSync(path.join(root, 'ios/main.swift'), 'utf8');

    expect(outerHeaderSource).toContain("'yuri.outer.headerEdge'");
    expect(outerHeaderSource).toContain('host.params.outerHeaderEdge === true');
    expect(outerHeaderSource).toContain('<NativeOuterHeaderEdge');
    expect(swiftEdgeSource).toContain('surface.register(component: "yuri.outer.headerEdge")');
    expect(swiftEdgeSource).toContain('surface.params["outerHeaderEdge"] = true');
    expect(swiftEdgeSource).toContain('UIScrollEdgeElementContainerInteraction');
    expect(swiftEdgeSource).toContain('effect.style = .soft');
    expect(mainSwiftSource).toContain('NativeOuterHeaderEdge.install(on: surface)');

    expect(readFileSync(path.join(root, 'projects.tsx'), 'utf8')).toContain('scrollTargets="projects-home-scroll"');
    expect(readFileSync(path.join(root, 'assistants.tsx'), 'utf8')).toContain('scrollTargets="assistant-catalog"');
    expect(readFileSync(path.join(root, 'schedules.tsx'), 'utf8')).toContain("scrollTargets={ui.view() === 'tasks' ? 'scheduled-tasks' : 'scheduled-history'}");
    expect(readFileSync(path.join(root, 'settings.tsx'), 'utf8')).toContain('scrollTargets="settings-home-scroll"');
    expect(readFileSync(path.join(root, 'usage-insights.tsx'), 'utf8')).toContain("scrollTargets={s.segment() === 'overview' ? 'usage-insights-scroll' : 'usage-insights-limits-scroll'}");
  });

});
