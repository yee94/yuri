import { Capacitor, registerPlugin } from '@capacitor/core';

import { getClientPlatform, isCapacitorApp } from '@/lib/platform';

const NATIVE_IOS_LIVE_ACTIVITY_PLUGIN = 'YuriLiveActivity';
import type { NativeLiveActivityPlugin } from './live-activity-state';
export * from './live-activity-state';

const YuriLiveActivity = registerPlugin<NativeLiveActivityPlugin>(NATIVE_IOS_LIVE_ACTIVITY_PLUGIN);

type NativeLiveActivityAvailabilityInput = {
  isCapacitor: boolean;
  platform: string;
  pluginAvailable: boolean;
};

export const evaluateNativeIosLiveActivityAvailability = (
  input: NativeLiveActivityAvailabilityInput,
): boolean => (
  input.isCapacitor
  && input.platform === 'ios'
  && input.pluginAvailable
);

/** True on Capacitor iOS when the Live Activity plugin is registered. Independent of native UI chrome. */
export function canUseNativeIosLiveActivity(): boolean {
  if (typeof window === 'undefined') return false;
  return evaluateNativeIosLiveActivityAvailability({
    isCapacitor: isCapacitorApp(),
    platform: getClientPlatform(),
    pluginAvailable: Capacitor.isPluginAvailable(NATIVE_IOS_LIVE_ACTIVITY_PLUGIN),
  });
}

export const getNativeIosLiveActivityPlugin = (): NativeLiveActivityPlugin => YuriLiveActivity;
