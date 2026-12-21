import { signal, Storage } from 'nsh';

const STORAGE_KEY = 'yuri.chatAmbientBackdropEnabled';

const enabled = signal<boolean>(true);
const loaded = signal<boolean>(false);
let loading: Promise<void> | undefined;
let edited = false;

/**
 * Load the persisted device-level ambient backdrop preference once.
 * Defaults to `true` when unset or unreadable.
 */
export function loadChatAmbientBackdropPreference(): Promise<void> {
  return (loading ??= Storage.getItem(STORAGE_KEY)
    .then(value => {
      if (!edited && value !== null) {
        enabled.set(value !== 'false');
      }
      loaded.set(true);
    })
    .catch(() => {
      loaded.set(true);
    }));
}

/** Reactive mobile/device preference getter (defaults to enabled). */
export const chatAmbientBackdropEnabled = (): boolean => enabled();

/** Whether the initial Storage read has completed (avoids cold-start flash when disabled). */
export const chatAmbientBackdropLoaded = (): boolean => loaded();

/** Persist the mobile/device preference and publish immediately to all open conversation views. */
export async function setChatAmbientBackdropEnabled(next: boolean): Promise<void> {
  const prev = enabled();
  edited = true;
  enabled.set(next);
  loaded.set(true);
  try {
    await Storage.setItem(STORAGE_KEY, next ? 'true' : 'false');
  } catch (error) {
    enabled.set(prev);
    throw error;
  }
}
