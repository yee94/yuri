import { describe, expect, test } from 'vitest';
import { mobileTabHeaderMotion, mobileTabHeaderProgress } from '../ui/src/mobile/mobileTabHeaderGeometry';
import { HEADER_FADE_LENGTH, headerFadeGradient, headerFadeMask, outerHeaderContentTop, outerHeaderHeight } from './outer-header-core';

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

});
