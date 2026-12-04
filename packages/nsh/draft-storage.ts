import { Storage } from 'nsh';

type DraftStorageCall = (name: string, args: { key: string; value?: string }) => Promise<unknown>;
let call: DraftStorageCall | undefined;

export function installNativeDraftStorage(bridge: DraftStorageCall) {
  call = bridge;
}

async function write(bridge: DraftStorageCall, key: string, value: string) {
  if (await bridge('draftStorage.write', { key, value }) !== true) throw new Error('draft_storage_unconfirmed');
}

export const draftStorage = {
  async getItem(key: string): Promise<string | null> {
    const bridge = call;
    if (!bridge) return Storage.getItem(key);
    const saved = await bridge('draftStorage.read', { key });
    if (typeof saved === 'string') return saved;
    if (saved !== null) throw new Error('draft_storage_invalid_response');
    const legacy = await Storage.getItem(key);
    if (legacy === null) return null;
    // Copy first. The original remains authoritative until the file write succeeds.
    await write(bridge, key, legacy);
    await Storage.removeItem(key).catch(() => {});
    return legacy;
  },
  setItem(key: string, value: string): Promise<void> {
    const bridge = call;
    return bridge ? write(bridge, key, value) : Storage.setItem(key, value);
  },
};
