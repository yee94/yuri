import { describe, expect, it } from 'vitest';
import {
  decodeRemoteDesktopBarPlace, encodeRemoteDesktopBarPlace, nextRemoteDesktopOrientation,
  remoteDesktopBarCenter, remoteDesktopBarNearest, remoteDesktopBarStandard, remoteDesktopUsesNativeOrientation,
} from './remote-desktop-geometry';

const area = { x: 10, y: 50, width: 400, height: 800 };

describe('remote desktop control bar placement', () => {
  it('starts bottom right upright and trailing bottom on its side', () => {
    expect(remoteDesktopBarStandard(false)).toEqual({ edge: 'bottom', along: 1 });
    expect(remoteDesktopBarStandard(true)).toEqual({ edge: 'trailing', along: 1 });
  });

  it('keeps the bar inside the safe area with its margin', () => {
    const size = { width: 200, height: 44 };
    expect(remoteDesktopBarCenter({ edge: 'bottom', along: 1 }, size, area, 8)).toEqual({ x: 10 + 400 - 8 - 100, y: 50 + 800 - 8 - 22 });
    expect(remoteDesktopBarCenter({ edge: 'top', along: 0 }, size, area, 8)).toEqual({ x: 10 + 8 + 100, y: 50 + 8 + 22 });
    expect(remoteDesktopBarCenter({ edge: 'leading', along: 0.5 }, { width: 44, height: 200 }, area, 8)).toEqual({ x: 10 + 8 + 22, y: 50 + 400 });
  });

  it('centres a bar longer than its edge instead of pushing it out', () => {
    expect(remoteDesktopBarCenter({ edge: 'bottom', along: 1 }, { width: 600, height: 44 }, area, 8).x).toBe(10 + 200);
  });

  it('snaps a release point to the nearest edge', () => {
    expect(remoteDesktopBarNearest({ x: 15, y: 450 }, area)).toEqual({ edge: 'leading', along: 0.5 });
    expect(remoteDesktopBarNearest({ x: 210, y: 845 }, area)).toEqual({ edge: 'bottom', along: 0.5 });
    expect(remoteDesktopBarNearest({ x: 405, y: 60 }, area).edge).toBe('trailing');
    expect(remoteDesktopBarNearest({ x: -500, y: -500 }, area)).toEqual({ edge: 'top', along: 0 });
  });

  it('round-trips the stored place and falls back on malformed values', () => {
    const place = { edge: 'leading' as const, along: 0.25 };
    expect(decodeRemoteDesktopBarPlace(encodeRemoteDesktopBarPlace(place), false)).toEqual(place);
    expect(decodeRemoteDesktopBarPlace('top:7', false)).toEqual({ edge: 'top', along: 1 });
    for (const bad of [null, '', 'middle:0.5', 'top:', 'top:abc']) {
      expect(decodeRemoteDesktopBarPlace(bad, true)).toEqual(remoteDesktopBarStandard(true));
    }
  });
});

describe('remote desktop native orientation', () => {
  it('enables native orientation on Android and upgraded iOS shells only when the route hosts it', () => {
    expect(remoteDesktopUsesNativeOrientation('android', {}, true)).toBe(true);
    expect(remoteDesktopUsesNativeOrientation('android', {}, false)).toBe(false);
    expect(remoteDesktopUsesNativeOrientation('ios', { nativeOrientation: true }, true)).toBe(true);
    expect(remoteDesktopUsesNativeOrientation('ios', {}, true)).toBe(false);
    expect(remoteDesktopUsesNativeOrientation('ios', { nativeOrientation: true }, false)).toBe(false);
    expect(remoteDesktopUsesNativeOrientation('web', { nativeOrientation: true }, true)).toBe(false);
  });

  it('toggles against the locked orientation or unshrunk window aspect', () => {
    expect(nextRemoteDesktopOrientation(undefined, { width: 412, height: 915 }, 0)).toBe('landscape');
    expect(nextRemoteDesktopOrientation(undefined, { width: 915, height: 412 }, 0)).toBe('portrait');
    // Portrait window shrunk by a tall soft keyboard must still toggle to landscape.
    expect(nextRemoteDesktopOrientation(undefined, { width: 412, height: 390 }, 460)).toBe('landscape');
    expect(nextRemoteDesktopOrientation(undefined, { width: 915, height: 200 }, 212)).toBe('portrait');
    expect(nextRemoteDesktopOrientation('landscape', { width: 412, height: 915 }, 0)).toBe('portrait');
    expect(nextRemoteDesktopOrientation('portrait', { width: 915, height: 412 }, 0)).toBe('landscape');
  });
});
