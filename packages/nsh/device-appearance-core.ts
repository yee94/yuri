export type DeviceAppearance = { codeFontSize: number; editorFontSize: number; fileEditorKeymap: 'default' | 'vim' };
export const deviceAppearanceKey = 'device-appearance-v1';

const invalid = (): never => { throw new Error('device-appearance-invalid'); };
const deviceCodeFontSize = (v: unknown): number => typeof v === 'number' && Number.isFinite(v) && v >= 50 && v <= 200 ? v : invalid();
export const deviceEditorFontSize = (v: unknown): number => typeof v === 'number' && Number.isFinite(v) ? Math.max(9, Math.min(32, Math.round(v))) : invalid();
export const deviceFileEditorKeymap = (v: unknown): DeviceAppearance['fileEditorKeymap'] => v === 'default' || v === 'vim' ? v : invalid();

/** Like Web's persisted UI typography, device-local and shared across Host switches. */
export function createDeviceAppearance(input: { get: (key: string) => Promise<string | null>; set: (key: string, value: string) => Promise<unknown>; changed: (value: DeviceAppearance) => void }) {
  let value: DeviceAppearance | null = null, flight: Promise<unknown> = Promise.resolve();
  const decode = (raw: string | null): DeviceAppearance => {
    if (raw === null) return { codeFontSize: 100, editorFontSize: 13, fileEditorKeymap: 'default' };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) invalid();
    const r = parsed as Record<string, unknown>, ed = r.editorFontSize;
    if (ed !== undefined && (typeof ed !== 'number' || !Number.isInteger(ed) || ed < 9 || ed > 32)) invalid();
    return { codeFontSize: deviceCodeFontSize(r.codeFontSize), editorFontSize: (ed as number | undefined) ?? 13, fileEditorKeymap: r.fileEditorKeymap === undefined ? 'default' : deviceFileEditorKeymap(r.fileEditorKeymap) };
  };
  const serialize = <T>(work: () => Promise<T>): Promise<T> => (flight = flight.then(work, work)) as Promise<T>;
  const publish = (next: DeviceAppearance) => { value = next; input.changed(next); return next; };
  // Read before writing even on a cold save. A failed read cannot erase persisted preferences.
  const save = (patch: () => Partial<DeviceAppearance>) => serialize(async () => {
    const next = { ...decode(await input.get(deviceAppearanceKey)), ...patch() };
    await input.set(deviceAppearanceKey, JSON.stringify(next));
    return publish(next);
  });
  return {
    snapshot: () => value,
    load: () => serialize(async () => publish(decode(await input.get(deviceAppearanceKey)))),
    saveCodeFontSize: (size: number) => save(() => ({ codeFontSize: deviceCodeFontSize(size) })),
    saveEditorFontSize: (size: number) => save(() => ({ editorFontSize: deviceEditorFontSize(size) })),
    saveFileEditorKeymap: (keymap: DeviceAppearance['fileEditorKeymap']) => save(() => ({ fileEditorKeymap: deviceFileEditorKeymap(keymap) })),
  };
}
