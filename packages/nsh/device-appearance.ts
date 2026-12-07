import { signal, Storage } from 'nsh';
import { createDeviceAppearance, type DeviceAppearance } from './device-appearance-core';

export const deviceAppearance = signal<DeviceAppearance | null>(null), deviceAppearanceError = signal('');
const store = createDeviceAppearance({ get: k => Storage.getItem(k), set: (k, v) => Storage.setItem(k, v), changed: v => { deviceAppearance.set(v); deviceAppearanceError.set(''); } });
const run = async <T>(code: string, work: () => Promise<T>): Promise<T> => { try { return await work(); } catch (e) { deviceAppearanceError.set(code); throw e; } };

export const loadDeviceAppearance = () => run('device-appearance-read-failed', () => store.load());
export const saveDeviceCodeFontSize = (size: number) => run('device-appearance-write-failed', () => store.saveCodeFontSize(size));
export const saveDeviceEditorFontSize = (size: number) => run('device-appearance-write-failed', () => store.saveEditorFontSize(size));
export const saveDeviceFileEditorKeymap = (keymap: DeviceAppearance['fileEditorKeymap']) => run('device-appearance-write-failed', () => store.saveFileEditorKeymap(keymap));
