import { Storage } from 'nsh';
import { createLocalCompatibilityPreferences } from './local-compatibility-preferences-core';

type LocalCompatibilityPreferenceSavedListener = (key: string, value: string) => void;
const savedListeners = new Set<LocalCompatibilityPreferenceSavedListener>();

export function onLocalCompatibilityPreferenceSaved(listener: LocalCompatibilityPreferenceSavedListener): () => void {
  savedListeners.add(listener);
  return () => {
    savedListeners.delete(listener);
  };
}

/** Prefs opens/disposes these handles after capturing its operation. No root,
 * polling, Host request or Tab/composer side effect is installed by this adapter. */
export const localCompatibilityPreferences = createLocalCompatibilityPreferences({
  get: key => Storage.getItem(key),
  set: async (key, value) => {
    const result = await Storage.setItem(key, value);
    for (const listener of [...savedListeners]) {
      listener(key, value);
    }
    return result;
  },
});
