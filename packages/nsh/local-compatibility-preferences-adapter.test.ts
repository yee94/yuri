import { expect, it, vi } from 'vitest';

const disk = vi.hoisted(() => ({ values: new Map<string, string>(), get: vi.fn(), set: vi.fn() }));
vi.mock('nsh', () => ({ Storage: {
  getItem: disk.get.mockImplementation(async (key: string) => disk.values.get(key) ?? null),
  setItem: disk.set.mockImplementation(async (key: string, value: string) => { disk.values.set(key, value); }),
} }));
import { localCompatibilityPreferences, onLocalCompatibilityPreferenceSaved } from './local-compatibility-preferences';

it('production adapter uses NSH Storage for both injectable owners without starting a root or invoking Host APIs', async () => {
  const scope = { hostID: 'connection', lease: 'lease' }, changes = vi.fn(), saved = vi.fn();
  const stop = onLocalCompatibilityPreferenceSaved(saved);
  const brand = localCompatibilityPreferences.openSidebarBrand({ transportID: 'opaque-route', expectedHost: scope,
    current: () => true, currentHost: () => scope, currentTransportID: () => 'opaque-route' }, changes);
  const flag = localCompatibilityPreferences.openIosNativeUi({ current: () => true, changed: changes });
  await brand.save({ sidebarBrandName: '  ' }); await flag.save({ iosNativeUiEnabled: true });
  stop();
  await brand.save({ sidebarBrandName: 'Yuri' });
  brand.dispose(); flag.dispose();
  const reopened = localCompatibilityPreferences.openIosNativeUi({ current: () => true, changed: changes });
  expect(await reopened.load()).toEqual({ iosNativeUiEnabled: true });
  expect(disk.get).toHaveBeenCalledTimes(4); expect(disk.set).toHaveBeenCalledTimes(3);
  expect(saved.mock.calls).toEqual([
    ['sidebar-brand-transport-v1.opaque-route', '{"sidebarBrandName":"  "}'],
    ['ios-native-ui-compat-v1', '{"iosNativeUiEnabled":true}'],
  ]);
  expect([...disk.values.values()].map(raw => JSON.parse(raw))).toEqual([{ sidebarBrandName: 'Yuri' }, { iosNativeUiEnabled: true }]);
  reopened.dispose();
});
